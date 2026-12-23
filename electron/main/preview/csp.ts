/**
 * 本地 HTML 隔离预览自检的安全策略、CSP 与运行预算常量（单一事实源）。
 *
 * 背景：离线自检渲染器执行不可信工作区 HTML/JS，必须与主应用窗口、用户登录态及外网彻底隔离，
 *       同时需要向测试、工具说明与诊断报告提供统一的常量边界。
 * 设计意图：集中维护协议名、离线 CSP、尺寸/帧数/字节/时长预算以及 URL 校验与脱敏纯函数，
 *           避免引擎实现、工具参数校验和自动化不变量测试各写一份漂移常量。
 * 关键约束：CSP 禁止 connect-src/frame-src/object-src/base-uri/form-action；
 *           `'self'` 仅指向每个句柄独占的 `myagent-preview://check-<token>` 源并受工作区 realpath 守卫约束。
 */

import path from 'node:path'

export const PREVIEW_SELF_CHECK_SCHEME = 'myagent-preview'
export const PREVIEW_SELF_CHECK_HOST_PREFIX = 'check-'

export const PREVIEW_SELF_CHECK_CSP = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:",
  "style-src 'self' 'unsafe-inline' data: blob:",
  "img-src 'self' data: blob:",
  "font-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "connect-src 'none'",
  "frame-src 'none'",
  "child-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ')

export const ALLOWED_PREVIEW_HTML_EXTENSIONS = new Set(['.html', '.htm'])

export const PREVIEW_ENGINE_LIMITS = {
  /** 允许打开的本地 HTML 及单子资源最大字节数（10MB，与工作区 HTML 预览上限对齐） */
  maxHtmlBytes: 10 * 1024 * 1024,
  maxSubresourceBytes: 10 * 1024 * 1024,
  /** 视口尺寸边界 */
  minViewportWidth: 240,
  maxViewportWidth: 2560,
  defaultViewportWidth: 1280,
  minViewportHeight: 240,
  maxViewportHeight: 2560,
  defaultViewportHeight: 720,
  allowedScaleFactors: [1, 2] as const,
  /** 加载/交互等待边界 */
  minWaitMs: 0,
  maxWaitMs: 3_000,
  defaultOpenWaitMs: 150,
  defaultInteractWaitMs: 150,
  loadTimeoutMs: 10_000,
  operationTimeoutMs: 8_000,
  /** 全局并发隔离渲染实例上限与空闲回收 TTL */
  maxConcurrentInstances: 3,
  idleTtlMs: 5 * 60 * 1000,
  /** 单帧截图限制 */
  minScreenshotEdgePx: 256,
  maxScreenshotEdgePx: 1280,
  defaultScreenshotEdgePx: 1024,
  maxSingleScreenshotBytes: 512 * 1024,
  /** 多帧采样限制 */
  minFrameCount: 2,
  maxFrameCount: 6,
  defaultFrameCount: 4,
  minFrameIntervalMs: 50,
  maxFrameIntervalMs: 2_000,
  defaultFrameIntervalMs: 250,
  minFrameEdgePx: 256,
  maxFrameEdgePx: 960,
  defaultFrameEdgePx: 768,
  maxFramesTotalWaitMs: 10_000,
  maxFramesTotalBytes: 1_200_000,
  /** 结构与诊断输出截断边界 */
  maxSelectorLength: 300,
  maxInputTextLength: 2_000,
  maxInspectElements: 60,
  defaultInspectElements: 30,
  maxDiagnosticsEntries: 50,
} as const

export function isAllowedPreviewExtension(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase()
  return ALLOWED_PREVIEW_HTML_EXTENSIONS.has(ext)
}

/**
 * 判断隔离渲染器内的请求 URL 是否属于离线白名单。
 *
 * 背景：渲染页可能通过 img/script/link/fetch/CSS url() 发起外网或跨句柄请求。
 * 设计意图：仅允许当前句柄独占 origin（`myagent-preview://check-<token>`）及内存内联 `data:`/`blob:`/`about:blank`，
 *           其余协议（http/https/ws/file/ftp/chrome/其他 preview origin）一律阻断。
 * 关键约束：strict origin 比较，不放行同 scheme 的其他 host/token。
 */
export function isAllowedPreviewRequestUrl(rawUrl: string, expectedOrigin: string): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false
  if (rawUrl === 'about:blank') return true
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol === 'data:') {
      return true
    }
    if (parsed.protocol === 'blob:') {
      return rawUrl.startsWith(`blob:${expectedOrigin}/`)
    }
    if (parsed.protocol === `${PREVIEW_SELF_CHECK_SCHEME}:`) {
      const expected = new URL(expectedOrigin)
      return (
        expected.protocol === `${PREVIEW_SELF_CHECK_SCHEME}:`
        && parsed.host.length > 0
        && parsed.host === expected.host
        && parsed.host.startsWith(PREVIEW_SELF_CHECK_HOST_PREFIX)
        && !parsed.username
        && !parsed.password
      )
    }
    return false
  } catch {
    return false
  }
}

/**
 * 对拦截到的外部 URL 做诊断脱敏（去除用户名/密码/查询参数/哈希并截断长度）。
 */
export function redactUrlForDiagnostics(rawUrl: string): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '(invalid-url)'
  if (rawUrl.startsWith('data:')) return 'data:[omitted]'
  if (rawUrl.startsWith('blob:')) return 'blob:[omitted]'
  try {
    const parsed = new URL(rawUrl)
    const base = `${parsed.protocol}//${parsed.host}${parsed.pathname}`
    return base.length > 160 ? `${base.slice(0, 159)}…` : base
  } catch {
    const cleaned = rawUrl.replace(/\s+/g, ' ').trim()
    return cleaned.length > 120 ? `${cleaned.slice(0, 119)}…` : cleaned
  }
}

/**
 * 根据扩展名推断离线静态子资源 MIME 类型；拒绝未知/可执行二进制扩展名伪装。
 */
const ALLOWED_SUBRESOURCE_MIME: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
}

export function resolvePreviewSubresourceMime(filePath: string): string | null {
  const ext = path.extname(filePath).toLowerCase()
  return ALLOWED_SUBRESOURCE_MIME[ext] ?? null
}
