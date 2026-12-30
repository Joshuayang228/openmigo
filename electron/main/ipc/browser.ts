import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { registerSecureIpcHandler } from './ipc-security'
import { inspectProjectFilePath } from './project-path-resolver'
import { checkFileReadSandbox, isPathInsideRoot, resolveToolReadPath } from '../sandbox/file-path-guard'
import { PREVIEW_ENGINE_LIMITS, resolvePreviewSubresourceMime } from '../preview/csp'
/**
 * 工作区安全网页查看器 IPC。
 *
 * 背景：正式右坞需要读取用户明确输入的网页，但 Renderer 不能直接访问外站，
 *       也不能让外站内容继承 Electron 能力。
 * 设计意图：主进程复用 URL 抓取的 DNS / 内网校验，手动拒绝重定向，只返回受大小限制的
 *       文档文本；Renderer 再放入无权限 sandbox 和 CSP 文档中。放弃直接 loadURL，避免
 *       外站页面接触应用桥接层。
 * 关键约束：只允许 HTTP(S)、不允许账号密码和内网地址、不跟随重定向；响应超过上限直接失败。
 *       Renderer 只将结果放入无权限 sandbox，不能把该查看器当作完整浏览器或登录容器。
 */

import { validateFetchUrl } from '../tools/builtins/url-fetch'
import { createLogger, hashForLog } from '../utils/logger'

const log = createLogger('BrowserIPC')
const MAX_URL_LENGTH = 4_096
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
const MAX_STAGED_HTML_BYTES = 10 * 1024 * 1024
const MAX_STAGED_PREVIEWS = 4
const DOCK_PREVIEW_HOST_PREFIX = 'dock-'

interface StagedHtmlPreviewEntry {
  token: string
  host: string
  entryPathname: string
  html: string
  realProjectRoot?: string
}

const stagedHtmlPreviews = new Map<string, StagedHtmlPreviewEntry>()
const stagedHtmlPreviewByHost = new Map<string, StagedHtmlPreviewEntry>()

type ProjectRootProvider = () => Promise<string | null>
let projectRootProviderOverride: ProjectRootProvider | null = null

/** 供单测或无头夹具注入受控项目根解析器；生产默认惰性读取 `project.ts` 的授权项目根。 */
export function setStagedPreviewProjectRootProvider(provider: ProjectRootProvider | null): void {
  projectRootProviderOverride = provider
}

async function resolveAuthorizedProjectRoot(): Promise<string | null> {
  if (projectRootProviderOverride) return projectRootProviderOverride()
  const { getCurrentProjectRoot } = await import('./project')
  return getCurrentProjectRoot()
}

function encodeRelativePathForPreviewUrl(relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
  const encoded = normalized
    .split('/')
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join('/')
  return `/${encoded || 'index.html'}`
}

const EXTRA_STATIC_IMAGE_MIME: Readonly<Record<string, string>> = {
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
}

/** 右侧工作区 HTML 预览静态子资源 MIME 白名单：复用隔离预览引擎白名单并禁用 `.html`/`.htm` 文档穿越。 */
export function resolveDockPreviewSubresourceMime(filePath: string): string | null {
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.html' || ext === '.htm') return null
  return resolvePreviewSubresourceMime(filePath) ?? EXTRA_STATIC_IMAGE_MIME[ext] ?? null
}

/**
 * 构造右侧工作区 HTML 预览离线 CSP。
 *
 * 背景：右侧 HTML 预览运行在 `<iframe sandbox="allow-scripts">`（无 `allow-same-origin`）内，
 *       原有 `img-src data: blob:` 会直接拦截同目录/子目录相对图片。
 * 设计意图：仅当绑定到独占 `myagent-preview://dock-<token>` 源时，精确放行该独占 origin 的离线静态资源；
 *           绝不放开外网、file: 协议、其他预览句柄 origin、connect-src、frame-src 或表单提交。
 * 关键约束：不放松主窗口 CSP，不添加 `allow-same-origin`，不放行 `http:` / `https:` / `file:`。
 */
export function buildDockPreviewCsp(allowedOrigin?: string): string {
  const originToken = allowedOrigin ? `${allowedOrigin} ` : ''
  return [
    "default-src 'none'",
    `script-src ${originToken}'unsafe-inline' 'unsafe-eval' data: blob:`,
    `style-src ${originToken}'unsafe-inline' data: blob:`,
    `img-src ${originToken}data: blob:`,
    `font-src ${originToken}data: blob:`,
    `media-src ${originToken}data: blob:`,
    "connect-src 'none'",
    "frame-src 'none'",
    "child-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ')
}

/** 按 token 读取主进程暂存的本地 HTML 预览内容（供独立 `myagent-preview://` 协议读取）。 */
export function getStagedHtmlPreview(token: string): string | null {
  if (!token || token.length > 80 || !/^[a-zA-Z0-9-]+$/.test(token)) return null
  return stagedHtmlPreviews.get(token)?.html ?? null
}

/** 校验 URL 是否精确命中当前仍有效的暂存 HTML 预览入口（供主窗口 `will-frame-navigate` 白名单使用）。 */
export function isStagedHtmlPreviewEntryUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'myagent-preview:') return false
    if (parsed.hostname === 'html') {
      const token = parsed.pathname.replace(/^\/+/, '')
      return getStagedHtmlPreview(token) !== null
    }
    if (parsed.hostname.startsWith(DOCK_PREVIEW_HOST_PREFIX)) {
      const entry = stagedHtmlPreviewByHost.get(parsed.hostname)
      return Boolean(entry && parsed.pathname === entry.entryPathname)
    }
    return false
  } catch {
    return false
  }
}

export function clearStagedHtmlPreviews(): void {
  stagedHtmlPreviews.clear()
  stagedHtmlPreviewByHost.clear()
}

function storeStagedHtmlPreview(entry: StagedHtmlPreviewEntry): void {
  if (stagedHtmlPreviews.size >= MAX_STAGED_PREVIEWS) {
    const oldestKey = stagedHtmlPreviews.keys().next().value
    if (oldestKey) {
      const removed = stagedHtmlPreviews.get(oldestKey)
      stagedHtmlPreviews.delete(oldestKey)
      if (removed && stagedHtmlPreviewByHost.get(removed.host) === removed) {
        stagedHtmlPreviewByHost.delete(removed.host)
      }
    }
  }
  stagedHtmlPreviews.set(entry.token, entry)
  if (entry.host.startsWith(DOCK_PREVIEW_HOST_PREFIX)) {
    stagedHtmlPreviewByHost.set(entry.host, entry)
  }
}

/**
 * 暂存右侧 HTML 预览快照：
 * - 无 `sourceFilePath` 时沿用纯内存 `myagent-preview://html/<token>`（无任何本地子资源权限）；
 * - 携带授权项目内 `sourceFilePath` 时签发独占源 `myagent-preview://dock-<token>/<relativePath>`，
 *   保留相对路径层级供同目录/子目录受控静态资源离线加载，且绝不修改源文件。
 */
export async function stageLocalHtmlPreview(
  rawHtml: unknown,
  rawSourceFilePath?: unknown,
): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  if (typeof rawHtml !== 'string' || Buffer.byteLength(rawHtml, 'utf8') > MAX_STAGED_HTML_BYTES) {
    return { ok: false, error: 'HTML 预览内容过大（>10MB）或格式无效' }
  }

  const token = randomUUID()
  if (rawSourceFilePath === undefined || rawSourceFilePath === null || rawSourceFilePath === '') {
    storeStagedHtmlPreview({
      token,
      host: 'html',
      entryPathname: `/${token}`,
      html: rawHtml,
    })
    return { ok: true, url: `myagent-preview://html/${token}` }
  }

  if (typeof rawSourceFilePath !== 'string' || !rawSourceFilePath.trim()) {
    return { ok: false, error: 'HTML 源文件路径无效' }
  }

  const currentProjectRoot = await resolveAuthorizedProjectRoot()
  const inspected = inspectProjectFilePath(rawSourceFilePath, currentProjectRoot)
  let realProjectRoot: string | undefined
  let targetFile: string | undefined
  if (inspected.ok) {
    realProjectRoot = inspected.root
    targetFile = inspected.resolvedPath
  } else if (inspected.code === 'NOT_FOUND' && inspected.root && inspected.boundaryPath) {
    // 允许对已删除文件的未保存草稿继续预览其相对静态资源（仍严格锁在授权项目根内）
    realProjectRoot = inspected.root
    targetFile = inspected.boundaryPath
  } else {
    return { ok: false, error: inspected.error }
  }

  const host = `${DOCK_PREVIEW_HOST_PREFIX}${token.replace(/-/g, '')}`
  const entryPathname = encodeRelativePathForPreviewUrl(path.relative(realProjectRoot, targetFile))
  storeStagedHtmlPreview({
    token,
    host,
    entryPathname,
    html: rawHtml,
    realProjectRoot,
  })
  return { ok: true, url: `myagent-preview://${host}${entryPathname}` }
}

/**
 * 处理主进程 `myagent-preview://` 协议请求（供 `electron/main/index.ts` 与测试直接复用）。
 */
export async function handleStagedPreviewProtocolRequest(request: Request): Promise<Response> {
  try {
    const method = (request.method || 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405 })
    }

    const parsed = new URL(request.url)
    if (parsed.protocol !== 'myagent-preview:') {
      return new Response('Forbidden', { status: 403 })
    }

    if (parsed.hostname === 'html') {
      const token = parsed.pathname.replace(/^\/+/, '')
      const html = getStagedHtmlPreview(token)
      if (html == null) {
        return new Response('Preview expired or not found', { status: 404 })
      }
      return new Response(method === 'HEAD' ? null : html, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': buildDockPreviewCsp(),
        },
      })
    }

    if (!parsed.hostname.startsWith(DOCK_PREVIEW_HOST_PREFIX)) {
      return new Response('Not Found', { status: 404 })
    }

    const entry = stagedHtmlPreviewByHost.get(parsed.hostname)
    if (!entry) {
      return new Response('Preview expired or not found', { status: 404 })
    }

    const origin = `myagent-preview://${entry.host}`
    const csp = buildDockPreviewCsp(origin)

    const currentProjectRoot = await resolveAuthorizedProjectRoot()
    if (entry.realProjectRoot && (!currentProjectRoot || currentProjectRoot !== entry.realProjectRoot)) {
      return new Response('Forbidden', { status: 403 })
    }

    if (parsed.pathname === entry.entryPathname) {
      return new Response(method === 'HEAD' ? null : entry.html, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': csp,
        },
      })
    }

    // 禁止通过子资源协议执行文档/子帧导航（如 <a href="other.html">）
    const fetchDest = (request.headers.get('sec-fetch-dest') || '').toLowerCase()
    if (fetchDest === 'document' || fetchDest === 'iframe' || fetchDest === 'frame' || fetchDest === 'nested-document') {
      return new Response('Forbidden', { status: 403 })
    }

    if (!entry.realProjectRoot) {
      return new Response('Forbidden', { status: 403 })
    }

    const rawSegments = parsed.pathname.replace(/^\/+/, '').split('/').filter(Boolean)
    if (rawSegments.length === 0) {
      return new Response('Forbidden', { status: 403 })
    }

    let decodedSegments: string[]
    try {
      decodedSegments = rawSegments.map((seg) => decodeURIComponent(seg))
    } catch {
      return new Response('Bad Request', { status: 400 })
    }

    if (decodedSegments.some((seg) => (
      seg === '.'
      || seg === '..'
      || seg.includes('\0')
      || seg.includes('/')
      || seg.includes('\\')
      || /^[a-zA-Z]:/.test(seg)
    ))) {
      return new Response('Forbidden', { status: 403 })
    }

    const candidatePath = path.resolve(entry.realProjectRoot, ...decodedSegments)
    if (!isPathInsideRoot(candidatePath, entry.realProjectRoot)) {
      return new Response('Forbidden', { status: 403 })
    }

    let lstat: fs.Stats
    try {
      lstat = fs.lstatSync(candidatePath)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      return new Response(code === 'ENOENT' ? 'Not Found' : 'Forbidden', { status: code === 'ENOENT' ? 404 : 403 })
    }

    const realSubresource = resolveToolReadPath(candidatePath)
    if (!realSubresource) {
      return new Response(lstat.isSymbolicLink() ? 'Forbidden' : 'Not Found', { status: lstat.isSymbolicLink() ? 403 : 404 })
    }

    const sandboxError = checkFileReadSandbox(realSubresource, 'workspace-write', entry.realProjectRoot)
    if (!isPathInsideRoot(realSubresource, entry.realProjectRoot) || sandboxError) {
      return new Response('Forbidden', { status: 403 })
    }

    const mime = resolveDockPreviewSubresourceMime(realSubresource)
    if (!mime) {
      return new Response('Forbidden', { status: 403 })
    }

    const stat = fs.statSync(realSubresource)
    if (!stat.isFile()) {
      return new Response('Forbidden', { status: 403 })
    }
    if (stat.size > PREVIEW_ENGINE_LIMITS.maxSubresourceBytes) {
      return new Response('Payload Too Large', { status: 413 })
    }

    const body = method === 'HEAD' ? null : new Uint8Array(fs.readFileSync(realSubresource))
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': mime,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': csp,
      },
    })
  } catch {
    return new Response('Bad Request', { status: 400 })
  }
}
const TIMEOUT_MS = 15_000
const MAX_REQUEST_ID_LENGTH = 200
const MAX_REDIRECTS = 3
const activeRequests = new Map<string, AbortController>()

function requestKey(senderId: number, requestId: string): string {
  return `${senderId}:${requestId}`
}

async function readBody(response: Response): Promise<string | null> {
  if (!response.body) {
    const text = await response.text()
    return new TextEncoder().encode(text).byteLength <= MAX_RESPONSE_BYTES ? text : null
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let total = 0
  let text = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel()
        return null
      }
      text += decoder.decode(value, { stream: true })
    }
    return text + decoder.decode()
  } finally {
    reader.releaseLock()
  }
}

/**
 * 将地址栏中的常见裸域名补成 HTTPS 地址。
 *
 * 背景：用户通常输入 `baidu.com` 或 `www.example.com`，而 `URL` 构造器只接受带协议的绝对 URL，
 *       直接传入会在真正发起网络请求前返回“URL 格式无效”。
 * 设计意图：仅对没有协议分隔符且不含空白的裸域名补 `https://`；带协议的输入仍完整交给统一 SSRF 校验，
 *       不接受 `javascript:`、`file:` 等伪装协议。
 * 关键约束：不改写带协议的用户输入，不放宽 `validateFetchUrl` 的协议、凭据、内网和 DNS 检查。
 */
export function normalizeBrowserUrl(raw: string): string {
  const value = raw.trim()
  if (!value || /\s/.test(value) || value.includes('://')) return value
  if (/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(value)) {
    return `http://${value}`
  }
  return `https://${value}`
}

export function registerBrowserIPC(): void {
  registerSecureIpcHandler('browser:load', async (event, rawUrl: unknown, rawRequestId: unknown) => {
    if (typeof rawRequestId !== 'string' || rawRequestId.length === 0 || rawRequestId.length > MAX_REQUEST_ID_LENGTH) {
      return { ok: false, error: '网页请求标识无效' }
    }
    if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0 || rawUrl.length > MAX_URL_LENGTH) {
      return { ok: false, error: '网页地址无效或过长' }
    }
    let validation = await validateFetchUrl(normalizeBrowserUrl(rawUrl))
    if (!validation.ok) return { ok: false, error: validation.reason }

    const controller = new AbortController()
    const key = requestKey(event.sender.id, rawRequestId)
    // 同 requestId 覆盖前先中止旧请求，防止旧连接泄漏且无法取消
    activeRequests.get(key)?.abort()
    activeRequests.set(key, controller)
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
    try {
      let response: Response | null = null
      for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount++) {
        response = await fetch(validation.url, {
          signal: controller.signal,
          redirect: 'manual',
          headers: {
            'User-Agent': 'Mozilla/5.0 (compatible; MyAgent/1.0)',
            Accept: 'text/html,application/xhtml+xml,text/plain',
          },
        })
        if (response.status < 300 || response.status >= 400) break
        const location = response.headers.get('location')
        // 释放重定向响应体，避免连接池句柄悬挂
        void response.body?.cancel().catch(() => {})
        if (redirectCount === MAX_REDIRECTS) return { ok: false, error: '网页跳转次数过多，已停止加载' }
        if (!location) return { ok: false, error: '网页跳转地址缺失，无法加载' }
        const redirectUrl = new URL(location, validation.url).toString()
        validation = await validateFetchUrl(redirectUrl)
        if (!validation.ok) return { ok: false, error: `网页跳转被安全策略拦截：${validation.reason}` }
      }
      if (!response) return { ok: false, error: '网页加载失败，请重试' }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {})
        return { ok: false, error: `网页暂时无法打开（HTTP ${response.status}）` }
      }
      const contentType = response.headers.get('content-type') || ''
      if (!contentType.includes('text/html') && !contentType.includes('application/xhtml+xml') && !contentType.includes('text/plain')) {
        void response.body?.cancel().catch(() => {})
        return { ok: false, error: '该地址不是可预览的网页文档' }
      }
      const body = await readBody(response)
      if (body == null) return { ok: false, error: '网页内容过大，无法在工作区显示' }
      return { ok: true, url: validation.url, contentType, body }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return { ok: false, error: '网页加载已取消' }
      log.warn('Browser load failed', { urlHash: hashForLog(validation.ok ? validation.url : ''), errorType: error instanceof Error ? error.name : 'unknown' })
      return { ok: false, error: '网页加载失败，请检查地址或网络连接' }
    } finally {
      clearTimeout(timer)
      if (activeRequests.get(key) === controller) activeRequests.delete(key)
    }
  })
  registerSecureIpcHandler('browser:cancel', (event, rawRequestId: unknown) => {
    if (typeof rawRequestId !== 'string' || rawRequestId.length === 0 || rawRequestId.length > MAX_REQUEST_ID_LENGTH) return { ok: false }
    const key = requestKey(event.sender.id, rawRequestId)
    const controller = activeRequests.get(key)
    if (!controller) return { ok: false }
    controller.abort()
    return { ok: true }
  })
  registerSecureIpcHandler('browser:stage-html-preview', async (_event, rawHtml: unknown, rawSourceFilePath?: unknown) => {
    return stageLocalHtmlPreview(rawHtml, rawSourceFilePath)
  })
  registerSecureIpcHandler('browser:open-external', async (_event, rawUrl: unknown) => {
    if (typeof rawUrl !== 'string' || !rawUrl.trim() || rawUrl.length > MAX_URL_LENGTH) {
      return { ok: false, error: '无效的网页地址' }
    }
    try {
      const parsed = new URL(normalizeBrowserUrl(rawUrl))
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
        return { ok: false, error: '仅支持打开 HTTP 或 HTTPS 网页' }
      }
      const { shell } = await import('electron')
      await shell.openExternal(parsed.toString())
      return { ok: true }
    } catch {
      return { ok: false, error: '无法在系统浏览器中打开该地址' }
    }
  })
  log.info('Browser IPC registered')
}
