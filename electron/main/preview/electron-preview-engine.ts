/**
 * 主进程离线隔离 Electron HTML 预览自检渲染服务。
 *
 * 背景：工作区焦点仅能向 Agent 提供 HTML 路径与源码文本，无法验证真实排版、SVG 裁切、交互状态或动画变化；
 *       同时不依赖右侧工作区是否打开，也不能接触用户桌面、主窗口登录态或外部网络。
 * 设计意图：每次预览打开都创建独立非持久化 Electron Session（无 persist:）与离屏 BrowserWindow，
 *           禁用 Node/preload/webview/外网/导航/弹窗/下载/设备权限，通过独占 origin 的 myagent-preview 协议
 *           与离线 CSP 仅提供当前文件快照及工作区内受控静态子资源；同会话同运行复用单槽并作废旧句柄，
 *           文件修改后按 SHA-256 摘要立刻判定旧句柄失效，在取消、超时、崩溃或任务结束时彻底释放资源。
 * 关键约束：
 * - 不新增第三方浏览器依赖，完全基于内置 Electron 42 + sharp。
 * - 禁止跨 sessionId / runId 复用句柄；所有日志禁止输出截图 dataUrl 正文。
 * - 所有子资源请求强制校验 realpath 处于授权 workspaceRoot 内且通过沙箱敏感路径守卫。
 */

import { app, BrowserWindow, protocol, session, type Session } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { createLogger, hashForLog } from '../utils/logger'
import { checkFileReadSandbox, isPathInsideRoot, resolveToolReadPath } from '../sandbox/file-path-guard'
import {
  isAllowedPreviewRequestUrl,
  PREVIEW_ENGINE_LIMITS,
  PREVIEW_SELF_CHECK_CSP,
  PREVIEW_SELF_CHECK_HOST_PREFIX,
  PREVIEW_SELF_CHECK_SCHEME,
  redactUrlForDiagnostics,
  resolvePreviewSubresourceMime,
} from './csp'
import {
  buildInspectPageScript,
  buildLocateElementScript,
  buildSafeInputScript,
  buildSafeScrollScript,
  computeFrameDiffRatio,
  encodePreviewFrame,
} from './probe-scripts'
import {
  PreviewEngineError,
  type PreviewBlockedRequest,
  type PreviewConsoleEntry,
  type PreviewDiagnosticsSnapshot,
  type PreviewEngineService,
  type PreviewFrameEntry,
  type PreviewFramesInput,
  type PreviewFramesResult,
  type PreviewHandleMetadata,
  type PreviewInspectData,
  type PreviewInspectInput,
  type PreviewInspectResult,
  type PreviewInteractInput,
  type PreviewInteractResult,
  type PreviewOpenInput,
  type PreviewOpenResult,
  type PreviewScope,
  type PreviewScreenshotInput,
  type PreviewScreenshotResult,
} from './types'

const log = createLogger('PreviewEngine')

interface ManagedPreviewHandle {
  handleId: string
  token: string
  origin: string
  entryUrl: string
  sessionId: string
  runId?: string
  filePath: string
  displayPath: string
  realWorkspaceRoot: string
  fileHash: string
  fileSizeBytes: number
  htmlBytes: Buffer
  viewport: PreviewOpenInput['viewport']
  openedAt: number
  lastUsedAt: number
  status: 'loading' | 'ready' | 'crashed' | 'closed'
  allowInitialLoad: boolean
  window: BrowserWindow
  partitionSession: Session
  lifecycleAbort: AbortController
  diagnostics: PreviewDiagnosticsSnapshot
  opTail: Promise<void>
}

export interface ElectronPreviewEngineOptions {
  maxConcurrentInstances?: number
  idleTtlMs?: number
  loadTimeoutMs?: number
  operationTimeoutMs?: number
}

/**
 * 供独立 Electron 测试夹具在 app.whenReady() 前注册预览协议（正式应用已在 electron/main/index.ts 注册）。
 */
export function registerPreviewSchemeAsPrivileged(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: PREVIEW_SELF_CHECK_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
      },
    },
  ])
}

function createEmptyDiagnostics(): PreviewDiagnosticsSnapshot {
  return {
    consoleErrors: [],
    pageErrors: [],
    blockedNetworkRequests: [],
    blockedNavigations: [],
    blockedPopups: [],
    blockedDownloads: [],
    blockedPermissions: [],
    loadErrors: [],
  }
}

function cloneDiagnostics(src: PreviewDiagnosticsSnapshot): PreviewDiagnosticsSnapshot {
  return {
    consoleErrors: src.consoleErrors.map((e) => ({ ...e })),
    pageErrors: [...src.pageErrors],
    blockedNetworkRequests: src.blockedNetworkRequests.map((r) => ({ ...r })),
    blockedNavigations: [...src.blockedNavigations],
    blockedPopups: [...src.blockedPopups],
    blockedDownloads: [...src.blockedDownloads],
    blockedPermissions: [...src.blockedPermissions],
    loadErrors: [...src.loadErrors],
  }
}

function pushBounded<T>(arr: T[], item: T, limit = PREVIEW_ENGINE_LIMITS.maxDiagnosticsEntries): void {
  if (arr.length < limit) arr.push(item)
}

function clipMessage(raw: string, max = 220): string {
  const normalized = raw.replace(/\s+/g, ' ').trim()
  return normalized.length > max ? `${normalized.slice(0, max - 1)}…` : normalized
}

function toMetadata(handle: ManagedPreviewHandle): PreviewHandleMetadata {
  return {
    handleId: handle.handleId,
    displayPath: handle.displayPath,
    fileHash: handle.fileHash,
    fileSizeBytes: handle.fileSizeBytes,
    viewport: { ...handle.viewport },
    openedAt: handle.openedAt,
  }
}

function encodeRelativePathForUrl(relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
  return normalized
    .split('/')
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

async function waitWithSignals(ms: number, signals: Array<AbortSignal | undefined>): Promise<void> {
  if (ms <= 0) {
    for (const sig of signals) {
      if (sig?.aborted) throw sig.reason ?? new Error('aborted')
    }
    return
  }
  await new Promise<void>((resolve, reject) => {
    const active = signals.filter((s): s is AbortSignal => Boolean(s))
    for (const sig of active) {
      if (sig.aborted) {
        reject(sig.reason ?? new Error('aborted'))
        return
      }
    }
    const onAbort = (ev: Event) => {
      cleanup()
      const target = ev.target as AbortSignal | null
      reject(target?.reason ?? new Error('aborted'))
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    const cleanup = () => {
      clearTimeout(timer)
      for (const sig of active) sig.removeEventListener('abort', onAbort)
    }
    for (const sig of active) sig.addEventListener('abort', onAbort, { once: true })
  })
}

async function raceWithAbortAndTimeout<T>(
  work: () => Promise<T>,
  opts: {
    timeoutMs: number
    callerSignal?: AbortSignal
    lifecycleSignal: AbortSignal
    onTimeout?: () => void
  },
): Promise<T> {
  if (opts.callerSignal?.aborted) {
    throw new PreviewEngineError('cancelled', '预览操作已取消。')
  }
  if (opts.lifecycleSignal.aborted) {
    const reason = opts.lifecycleSignal.reason
    if (reason instanceof PreviewEngineError) throw reason
    throw new PreviewEngineError('renderer_crashed', '预览渲染进程已终止或关闭。')
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  let onCallerAbort: (() => void) | undefined
  let onLifecycleAbort: (() => void) | undefined

  const guard = new Promise<never>((_resolve, reject) => {
    onCallerAbort = () => reject(new PreviewEngineError('cancelled', '预览操作已取消。'))
    onLifecycleAbort = () => {
      const reason = opts.lifecycleSignal.reason
      if (reason instanceof PreviewEngineError) reject(reason)
      else reject(new PreviewEngineError('renderer_crashed', '预览渲染进程已终止或关闭。'))
    }
    opts.callerSignal?.addEventListener('abort', onCallerAbort, { once: true })
    opts.lifecycleSignal.addEventListener('abort', onLifecycleAbort, { once: true })
    timer = setTimeout(() => {
      opts.onTimeout?.()
      reject(new PreviewEngineError('timeout', `预览操作超过 ${opts.timeoutMs}ms 未响应，已终止并释放资源。`))
    }, opts.timeoutMs)
  })

  try {
    return await Promise.race([work(), guard])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (onCallerAbort) opts.callerSignal?.removeEventListener('abort', onCallerAbort)
    if (onLifecycleAbort) opts.lifecycleSignal.removeEventListener('abort', onLifecycleAbort)
  }
}

export class ElectronPreviewEngine implements PreviewEngineService {
  private readonly handles = new Map<string, ManagedPreviewHandle>()
  private readonly maxConcurrentInstances: number
  private readonly idleTtlMs: number
  private readonly loadTimeoutMs: number
  private readonly operationTimeoutMs: number
  private reaperTimer: ReturnType<typeof setInterval> | null = null

  constructor(options?: ElectronPreviewEngineOptions) {
    this.maxConcurrentInstances = options?.maxConcurrentInstances ?? PREVIEW_ENGINE_LIMITS.maxConcurrentInstances
    this.idleTtlMs = options?.idleTtlMs ?? PREVIEW_ENGINE_LIMITS.idleTtlMs
    this.loadTimeoutMs = options?.loadTimeoutMs ?? PREVIEW_ENGINE_LIMITS.loadTimeoutMs
    this.operationTimeoutMs = options?.operationTimeoutMs ?? PREVIEW_ENGINE_LIMITS.operationTimeoutMs
  }

  getActiveHandleCount(): number {
    return this.handles.size
  }

  private ensureReaperRunning(): void {
    if (this.reaperTimer) return
    const interval = Math.max(10_000, Math.min(60_000, Math.floor(this.idleTtlMs / 2)))
    this.reaperTimer = setInterval(() => {
      const now = Date.now()
      const expired: ManagedPreviewHandle[] = []
      for (const handle of this.handles.values()) {
        if (now - handle.lastUsedAt >= this.idleTtlMs) expired.push(handle)
      }
      for (const handle of expired) {
        void this.disposeHandle(handle, 'idle_expired').catch((err) => {
          log.warn('Failed to reap idle preview handle', {
            handleId: handle.handleId,
            errorType: err instanceof Error ? err.name : 'unknown',
          })
        })
      }
    }, interval)
    this.reaperTimer.unref?.()
  }

  private stopReaperIfEmpty(): void {
    if (this.handles.size === 0 && this.reaperTimer) {
      clearInterval(this.reaperTimer)
      this.reaperTimer = null
    }
  }

  private scopeSlotKey(sessionId: string, runId?: string): string {
    return runId ? `${sessionId}::${runId}` : sessionId
  }

  async open(input: PreviewOpenInput, scope: PreviewScope): Promise<PreviewOpenResult> {
    if (!app.isReady()) {
      throw new PreviewEngineError('execution_failed', 'Electron 主进程尚未就绪，无法启动离线预览渲染器。')
    }
    if (scope.signal?.aborted) {
      throw new PreviewEngineError('cancelled', '预览打开已取消。')
    }

    // 1. 读取并哈希目标 HTML 快照（确保渲染内容与 fileHash 完全一致）
    let htmlBytes: Buffer
    try {
      const stat = await fs.stat(input.filePath)
      if (!stat.isFile()) {
        throw new PreviewEngineError('invalid_args', '目标路径不是普通 HTML 文件。')
      }
      if (stat.size > PREVIEW_ENGINE_LIMITS.maxHtmlBytes) {
        throw new PreviewEngineError(
          'invalid_args',
          `HTML 文件过大（${(stat.size / (1024 * 1024)).toFixed(1)}MB，上限 ${PREVIEW_ENGINE_LIMITS.maxHtmlBytes / (1024 * 1024)}MB）。`,
        )
      }
      htmlBytes = await fs.readFile(input.filePath)
    } catch (err) {
      if (err instanceof PreviewEngineError) throw err
      throw new PreviewEngineError('execution_failed', '读取目标 HTML 文件失败，请确认文件存在且可读。')
    }
    if (htmlBytes.byteLength > PREVIEW_ENGINE_LIMITS.maxHtmlBytes) {
      throw new PreviewEngineError('invalid_args', 'HTML 文件体积超出 10MB 上限。')
    }

    const fileHash = createHash('sha256').update(htmlBytes).digest('hex')

    // 2. 同会话同运行复用槽位：先关闭旧句柄使旧 handleId 失效，避免泄漏多实例
    let replacedPreviousHandle = false
    const targetSlot = this.scopeSlotKey(scope.sessionId, scope.runId)
    for (const existing of [...this.handles.values()]) {
      if (this.scopeSlotKey(existing.sessionId, existing.runId) === targetSlot) {
        await this.disposeHandle(existing, 'replaced_by_reopen')
        replacedPreviousHandle = true
      }
    }

    // 3. 全局并发实例上限检查
    if (this.handles.size >= this.maxConcurrentInstances) {
      throw new PreviewEngineError(
        'concurrency_limit',
        `当前活跃离线预览实例已达并发上限（${this.maxConcurrentInstances}），请等待其他会话结束或稍后重试。`,
      )
    }

    // 4. 创建隔离非持久化 Session 与离屏 BrowserWindow
    const token = randomUUID().replace(/-/g, '')
    const handleId = `prv_${token.slice(0, 16)}`
    const host = `${PREVIEW_SELF_CHECK_HOST_PREFIX}${token.slice(0, 16)}`
    const origin = `${PREVIEW_SELF_CHECK_SCHEME}://${host}`
    const relForUrl = encodeRelativePathForUrl(path.relative(input.realWorkspaceRoot, input.filePath))
    const entryUrl = `${origin}/${relForUrl || 'index.html'}`

    const partitionSession = session.fromPartition(`preview-selfcheck-${token}`, { cache: false })
    const diagnostics = createEmptyDiagnostics()
    const lifecycleAbort = new AbortController()

    this.configureIsolatedSession(partitionSession, {
      host,
      origin,
      entryUrl,
      htmlBytes,
      entryFilePath: input.filePath,
      realWorkspaceRoot: input.realWorkspaceRoot,
      diagnostics,
    })

    const win = new BrowserWindow({
      show: false,
      width: input.viewport.width,
      height: input.viewport.height,
      useContentSize: true,
      enableLargerThanScreen: true,
      frame: false,
      resizable: false,
      skipTaskbar: true,
      focusable: false,
      paintWhenInitiallyHidden: true,
      backgroundColor: '#ffffff',
      webPreferences: {
        session: partitionSession,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        nodeIntegrationInSubFrames: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        javascript: true,
        plugins: false,
        offscreen: true,
        backgroundThrottling: false,
      },
    })

    // 明确锁定离屏内容区尺寸与帧率，避免受宿主显示器尺寸截断或后台节流影响动画采样
    win.setContentSize(input.viewport.width, input.viewport.height)
    win.webContents.setFrameRate(30)
    win.webContents.setZoomFactor(1)

    const handle: ManagedPreviewHandle = {
      handleId,
      token,
      origin,
      entryUrl,
      sessionId: scope.sessionId,
      runId: scope.runId,
      filePath: input.filePath,
      displayPath: input.displayPath,
      realWorkspaceRoot: input.realWorkspaceRoot,
      fileHash,
      fileSizeBytes: htmlBytes.byteLength,
      htmlBytes,
      viewport: { ...input.viewport },
      openedAt: Date.now(),
      lastUsedAt: Date.now(),
      status: 'loading',
      allowInitialLoad: true,
      window: win,
      partitionSession,
      lifecycleAbort,
      diagnostics,
      opTail: Promise.resolve(),
    }

    this.handles.set(handleId, handle)
    this.ensureReaperRunning()
    this.attachWebContentsGuards(handle)

    try {
      await raceWithAbortAndTimeout(
        async () => {
          await win.loadURL(entryUrl)
          handle.allowInitialLoad = false
          // 等待至少一次渲染帧稳定，再加上可选 waitMs
          await this.waitAnimationFrame(handle)
          if (input.waitMs > 0) {
            await waitWithSignals(input.waitMs, [scope.signal, handle.lifecycleAbort.signal])
          }
        },
        {
          timeoutMs: this.loadTimeoutMs,
          callerSignal: scope.signal,
          lifecycleSignal: handle.lifecycleAbort.signal,
        },
      )

      handle.status = 'ready'
      handle.lastUsedAt = Date.now()
      const title = await raceWithAbortAndTimeout(
        async () => String(await win.webContents.executeJavaScript('String(document.title || "").slice(0, 120)', false)),
        {
          timeoutMs: 2_000,
          callerSignal: scope.signal,
          lifecycleSignal: handle.lifecycleAbort.signal,
        },
      ).catch((err) => {
        log.debug('Preview title read skipped after load', {
          handleId,
          errorType: err instanceof Error ? err.name : 'unknown',
        })
        return ''
      })

      log.info('Isolated preview opened', {
        handleId,
        sessionId: scope.sessionId,
        pathHash: hashForLog(input.filePath),
        fileHashPrefix: fileHash.slice(0, 12),
        viewport: `${input.viewport.width}x${input.viewport.height}`,
        blockedNetworkCount: diagnostics.blockedNetworkRequests.length,
      })

      return {
        handle: toMetadata(handle),
        title: clipMessage(title, 120),
        diagnostics: cloneDiagnostics(handle.diagnostics),
        replacedPreviousHandle,
      }
    } catch (err) {
      await this.disposeHandle(handle, 'open_failed')
      if (err instanceof PreviewEngineError) throw err
      throw new PreviewEngineError(
        'execution_failed',
        `离线预览页面加载失败：${clipMessage(err instanceof Error ? err.message : String(err), 160)}`,
      )
    }
  }

  async inspect(input: PreviewInspectInput, scope: PreviewScope): Promise<PreviewInspectResult> {
    const handle = await this.requireFreshHandle(input.handleId, scope)
    return this.runSerialized(handle, async () => {
      const inspection = await this.executeInspect(handle, input.selector, input.maxElements, scope.signal)
      handle.lastUsedAt = Date.now()
      return {
        handle: toMetadata(handle),
        inspection,
        diagnostics: cloneDiagnostics(handle.diagnostics),
        inspectedAtMs: Date.now() - handle.openedAt,
      }
    })
  }

  async interact(input: PreviewInteractInput, scope: PreviewScope): Promise<PreviewInteractResult> {
    const handle = await this.requireFreshHandle(input.handleId, scope)
    return this.runSerialized(handle, async () => {
      const startedAt = Date.now()
      const actionSummary = await raceWithAbortAndTimeout(
        async () => this.performRestrictedInteraction(handle, input),
        {
          timeoutMs: this.operationTimeoutMs,
          callerSignal: scope.signal,
          lifecycleSignal: handle.lifecycleAbort.signal,
          onTimeout: () => {
            void this.disposeHandle(handle, 'interact_timeout')
          },
        },
      )

      if (input.waitMs > 0) {
        await waitWithSignals(input.waitMs, [scope.signal, handle.lifecycleAbort.signal]).catch((err) => {
          if (err instanceof PreviewEngineError) throw err
          throw new PreviewEngineError(
            scope.signal?.aborted ? 'cancelled' : 'renderer_crashed',
            scope.signal?.aborted ? '交互等待已取消。' : '预览渲染进程已终止。',
          )
        })
      }
      await this.waitAnimationFrame(handle).catch((err) => {
        log.debug('Post-interact animation frame wait skipped', {
          handleId: handle.handleId,
          errorType: err instanceof Error ? err.name : 'unknown',
        })
      })

      // 动作后重新检查，返回最新结构、尺寸、溢出与错误摘要
      const inspection = await this.executeInspect(
        handle,
        input.selector,
        PREVIEW_ENGINE_LIMITS.defaultInspectElements,
        scope.signal,
      )
      handle.lastUsedAt = Date.now()

      return {
        handle: toMetadata(handle),
        action: input.action,
        actionSummary,
        inspection,
        diagnostics: cloneDiagnostics(handle.diagnostics),
        elapsedMs: Date.now() - startedAt,
      }
    })
  }

  async screenshot(input: PreviewScreenshotInput, scope: PreviewScope): Promise<PreviewScreenshotResult> {
    const handle = await this.requireFreshHandle(input.handleId, scope)
    return this.runSerialized(handle, async () => {
      if (input.waitMs > 0) {
        await waitWithSignals(input.waitMs, [scope.signal, handle.lifecycleAbort.signal]).catch((err) => {
          if (err instanceof PreviewEngineError) throw err
          throw new PreviewEngineError(
            scope.signal?.aborted ? 'cancelled' : 'renderer_crashed',
            scope.signal?.aborted ? '截图等待已取消。' : '预览渲染进程已终止。',
          )
        })
      }

      const captured = await raceWithAbortAndTimeout(
        async () => {
          let cropRect: Electron.Rectangle | undefined
          if (input.selector) {
            const located = (await handle.window.webContents.executeJavaScript(
              buildLocateElementScript(input.selector),
              false,
            )) as { ok: boolean; reason?: string; rect?: Electron.Rectangle }
            if (!located?.ok || !located.rect) {
              throw new PreviewEngineError(
                located?.reason === 'invalid_selector' ? 'invalid_args' : 'execution_failed',
                located?.reason === 'invalid_selector'
                  ? `CSS 选择器语法无效：${input.selector}`
                  : `未找到可截取的目标元素（${input.selector}，原因：${located?.reason ?? 'not_found'}）。`,
              )
            }
            cropRect = located.rect
          }

          await this.waitAnimationFrame(handle)
          const nativeImg = cropRect
            ? await handle.window.webContents.capturePage(cropRect)
            : await handle.window.webContents.capturePage()

          if (nativeImg.isEmpty()) {
            throw new PreviewEngineError('empty_frame', '捕获到空帧（渲染画面为空，可能尚未完成绘制或区域不可见）。')
          }
          const pngBytes = nativeImg.toPNG()
          if (!pngBytes || pngBytes.byteLength === 0) {
            throw new PreviewEngineError('empty_frame', '捕获到空图像缓冲区。')
          }

          const baseName = path.basename(handle.displayPath, path.extname(handle.displayPath)) || 'page'
          return encodePreviewFrame({
            rawImageBytes: pngBytes,
            fileName: `preview-${baseName}-single.jpg`,
            maxEdgePx: input.maxEdgePx,
            maxBytes: PREVIEW_ENGINE_LIMITS.maxSingleScreenshotBytes,
          })
        },
        {
          timeoutMs: this.operationTimeoutMs,
          callerSignal: scope.signal,
          lifecycleSignal: handle.lifecycleAbort.signal,
          onTimeout: () => {
            void this.disposeHandle(handle, 'screenshot_timeout')
          },
        },
      )

      handle.lastUsedAt = Date.now()
      log.info('Isolated preview screenshot captured', {
        handleId: handle.handleId,
        width: captured.width,
        height: captured.height,
        byteLength: captured.byteLength,
        possiblyBlank: captured.possiblyBlank,
      })

      return {
        handle: toMetadata(handle),
        image: captured.image,
        width: captured.width,
        height: captured.height,
        byteLength: captured.byteLength,
        capturedAtMs: Date.now() - handle.openedAt,
        possiblyBlank: captured.possiblyBlank,
        ...(input.selector ? { croppedToSelector: input.selector } : {}),
        diagnostics: cloneDiagnostics(handle.diagnostics),
      }
    })
  }

  async frames(input: PreviewFramesInput, scope: PreviewScope): Promise<PreviewFramesResult> {
    const handle = await this.requireFreshHandle(input.handleId, scope)
    return this.runSerialized(handle, async () => {
      const sampleOriginTs = Date.now()
      const hardDeadline = sampleOriginTs + PREVIEW_ENGINE_LIMITS.maxFramesTotalWaitMs
      const frames: PreviewFrameEntry[] = []
      const images: PreviewFramesResult['images'] = []
      let prevFingerprint: Buffer | null = null
      let totalBytes = 0
      let emptyCount = 0
      let failedCount = 0
      let timedOut = false
      let budgetTruncated = false

      const baseName = path.basename(handle.displayPath, path.extname(handle.displayPath)) || 'page'

      if (input.initialWaitMs > 0) {
        const remaining = hardDeadline - Date.now()
        if (remaining <= 0) {
          timedOut = true
        } else {
          try {
            await waitWithSignals(Math.min(input.initialWaitMs, remaining), [scope.signal, handle.lifecycleAbort.signal])
          } catch (err) {
            if (scope.signal?.aborted) throw new PreviewEngineError('cancelled', '多帧采样已取消。')
            if (err instanceof PreviewEngineError) throw err
            throw new PreviewEngineError('renderer_crashed', '预览渲染进程已终止。')
          }
        }
      }

      for (let i = 0; i < input.count; i++) {
        if (scope.signal?.aborted) {
          throw new PreviewEngineError('cancelled', '多帧采样已取消。')
        }
        if (handle.lifecycleAbort.signal.aborted) {
          const reason = handle.lifecycleAbort.signal.reason
          if (reason instanceof PreviewEngineError) throw reason
          throw new PreviewEngineError('renderer_crashed', '多帧采样期间渲染进程异常退出。')
        }

        if (i > 0) {
          const targetTs = sampleOriginTs + input.initialWaitMs + i * input.intervalMs
          const sleepMs = targetTs - Date.now()
          if (sleepMs > 0) {
            const remaining = hardDeadline - Date.now()
            if (remaining <= 0) {
              timedOut = true
              frames.push({
                index: i + 1,
                status: 'timeout',
                elapsedMs: Date.now() - sampleOriginTs,
                sinceOpenMs: Date.now() - handle.openedAt,
                reason: '达到多帧采样总等待时间上限',
              })
              break
            }
            try {
              await waitWithSignals(Math.min(sleepMs, remaining), [scope.signal, handle.lifecycleAbort.signal])
            } catch (err) {
              if (scope.signal?.aborted) throw new PreviewEngineError('cancelled', '多帧采样已取消。')
              if (err instanceof PreviewEngineError) throw err
              throw new PreviewEngineError('renderer_crashed', '多帧采样期间渲染进程异常退出。')
            }
          }
        }

        const remainingForCapture = hardDeadline - Date.now()
        if (remainingForCapture <= 0) {
          timedOut = true
          frames.push({
            index: i + 1,
            status: 'timeout',
            elapsedMs: Date.now() - sampleOriginTs,
            sinceOpenMs: Date.now() - handle.openedAt,
            reason: '达到多帧采样总等待时间上限',
          })
          break
        }

        const remainingBytes = PREVIEW_ENGINE_LIMITS.maxFramesTotalBytes - totalBytes
        if (remainingBytes < 16 * 1024) {
          budgetTruncated = true
          frames.push({
            index: i + 1,
            status: 'budget_stopped',
            elapsedMs: Date.now() - sampleOriginTs,
            sinceOpenMs: Date.now() - handle.openedAt,
            reason: '达到多帧总字节预算上限',
          })
          break
        }

        const perFrameCap = Math.min(
          PREVIEW_ENGINE_LIMITS.maxSingleScreenshotBytes,
          remainingBytes,
        )

        try {
          const captured = await raceWithAbortAndTimeout(
            async () => {
              await this.waitAnimationFrame(handle)
              const nativeImg = await handle.window.webContents.capturePage()
              const capturedAt = Date.now()
              if (nativeImg.isEmpty()) {
                return { empty: true as const, capturedAt }
              }
              const pngBytes = nativeImg.toPNG()
              if (!pngBytes || pngBytes.byteLength === 0) {
                return { empty: true as const, capturedAt }
              }
              const encoded = await encodePreviewFrame({
                rawImageBytes: pngBytes,
                fileName: `preview-${baseName}-frame-${i + 1}.jpg`,
                maxEdgePx: input.maxEdgePx,
                maxBytes: perFrameCap,
              })
              return { empty: false as const, capturedAt, encoded }
            },
            {
              timeoutMs: Math.min(this.operationTimeoutMs, Math.max(500, remainingForCapture)),
              callerSignal: scope.signal,
              lifecycleSignal: handle.lifecycleAbort.signal,
            },
          )

          if (captured.empty) {
            emptyCount++
            frames.push({
              index: i + 1,
              status: 'empty',
              elapsedMs: captured.capturedAt - sampleOriginTs,
              sinceOpenMs: captured.capturedAt - handle.openedAt,
              reason: '捕获到空帧',
            })
            continue
          }

          const diffRatio = prevFingerprint
            ? computeFrameDiffRatio(prevFingerprint, captured.encoded.fingerprintRaw)
            : undefined
          prevFingerprint = captured.encoded.fingerprintRaw
          totalBytes += captured.encoded.byteLength
          images.push(captured.encoded.image)
          frames.push({
            index: i + 1,
            status: 'ok',
            elapsedMs: captured.capturedAt - sampleOriginTs,
            sinceOpenMs: captured.capturedAt - handle.openedAt,
            width: captured.encoded.width,
            height: captured.encoded.height,
            byteLength: captured.encoded.byteLength,
            possiblyBlank: captured.encoded.possiblyBlank,
            ...(diffRatio !== undefined ? { diffFromPreviousRatio: diffRatio } : {}),
          })
        } catch (err) {
          if (err instanceof PreviewEngineError && (err.code === 'cancelled' || err.code === 'renderer_crashed')) {
            throw err
          }
          if (err instanceof PreviewEngineError && err.code === 'timeout') {
            timedOut = true
            frames.push({
              index: i + 1,
              status: 'timeout',
              elapsedMs: Date.now() - sampleOriginTs,
              sinceOpenMs: Date.now() - handle.openedAt,
              reason: '单帧捕获超时',
            })
            break
          }
          const isBudgetErr = err instanceof Error && err.message === 'frame_exceeds_byte_budget'
          if (isBudgetErr) {
            budgetTruncated = true
            frames.push({
              index: i + 1,
              status: 'budget_stopped',
              elapsedMs: Date.now() - sampleOriginTs,
              sinceOpenMs: Date.now() - handle.openedAt,
              reason: '单帧压缩后仍超出剩余总字节预算',
            })
            break
          }
          failedCount++
          frames.push({
            index: i + 1,
            status: 'failed',
            elapsedMs: Date.now() - sampleOriginTs,
            sinceOpenMs: Date.now() - handle.openedAt,
            reason: clipMessage(err instanceof Error ? err.message : String(err), 120),
          })
        }
      }

      handle.lastUsedAt = Date.now()
      const okFrames = frames.filter((f) => f.status === 'ok')
      const sampledStartMs = okFrames.length > 0 ? okFrames[0].elapsedMs : 0
      const sampledEndMs = okFrames.length > 0 ? okFrames[okFrames.length - 1].elapsedMs : Date.now() - sampleOriginTs
      const partialFailure = okFrames.length < input.count || emptyCount > 0 || failedCount > 0 || timedOut || budgetTruncated

      log.info('Isolated preview frames sampled', {
        handleId: handle.handleId,
        requestedCount: input.count,
        capturedCount: okFrames.length,
        emptyCount,
        failedCount,
        timedOut,
        budgetTruncated,
        totalBytes,
      })

      return {
        handle: toMetadata(handle),
        images,
        frames,
        requestedCount: input.count,
        capturedCount: okFrames.length,
        emptyCount,
        failedCount,
        timedOut,
        budgetTruncated,
        partialFailure,
        sampledStartMs,
        sampledEndMs,
        totalBytes,
        diagnostics: cloneDiagnostics(handle.diagnostics),
      }
    })
  }

  async releaseSession(sessionId: string): Promise<void> {
    const targets = [...this.handles.values()].filter((h) => h.sessionId === sessionId)
    await Promise.all(targets.map((h) => this.disposeHandle(h, 'session_released')))
  }

  async releaseRun(sessionId: string, runId?: string): Promise<void> {
    const targets = [...this.handles.values()].filter(
      (h) => h.sessionId === sessionId && (!runId || !h.runId || h.runId === runId),
    )
    await Promise.all(targets.map((h) => this.disposeHandle(h, 'run_released')))
  }

  async disposeAll(): Promise<void> {
    const all = [...this.handles.values()]
    await Promise.all(all.map((h) => this.disposeHandle(h, 'engine_disposed')))
    this.stopReaperIfEmpty()
  }

  private async runSerialized<T>(handle: ManagedPreviewHandle, task: () => Promise<T>): Promise<T> {
    const prev = handle.opTail
    let release!: () => void
    handle.opTail = new Promise<void>((resolve) => {
      release = resolve
    })
    await prev.catch(() => undefined)
    try {
      return await task()
    } finally {
      release()
    }
  }

  /**
   * 校验句柄所有权（禁止跨会话/跨运行复用）、进程健康状态以及磁盘文件哈希一致性（文件变更即作废旧句柄）。
   */
  private async requireFreshHandle(handleId: string, scope: PreviewScope): Promise<ManagedPreviewHandle> {
    const handle = this.handles.get(handleId)
    if (!handle || handle.status === 'closed') {
      throw new PreviewEngineError('handle_not_found', `预览句柄 ${handleId} 不存在或已释放，请先调用 preview_open 打开页面。`)
    }
    if (handle.sessionId !== scope.sessionId) {
      throw new PreviewEngineError('handle_session_mismatch', '禁止跨会话复用预览句柄，请在当前会话重新调用 preview_open。')
    }
    if (handle.runId && scope.runId && handle.runId !== scope.runId) {
      await this.disposeHandle(handle, 'run_mismatch')
      throw new PreviewEngineError('handle_stale', '预览句柄属于上一轮运行，已失效；请重新调用 preview_open。')
    }
    if (handle.status === 'crashed' || handle.window.isDestroyed()) {
      await this.disposeHandle(handle, 'handle_dead')
      throw new PreviewEngineError('renderer_crashed', '预览渲染进程已崩溃或关闭，请重新调用 preview_open。')
    }
    if (scope.signal?.aborted) {
      throw new PreviewEngineError('cancelled', '预览操作已取消。')
    }

    // 文件变更检测：磁盘文件被修改、删除或符号链接逃逸工作区时立刻作废旧句柄
    const currentRealPath = resolveToolReadPath(handle.filePath)
    if (!currentRealPath || !isPathInsideRoot(currentRealPath, handle.realWorkspaceRoot)) {
      await this.disposeHandle(handle, 'file_missing_or_escaped')
      throw new PreviewEngineError('handle_stale', '预览对应的本地文件已移除或越出工作区，旧句柄已失效，请重新调用 preview_open。')
    }

    try {
      const currentBytes = await fs.readFile(currentRealPath)
      const currentHash = createHash('sha256').update(currentBytes).digest('hex')
      if (currentHash !== handle.fileHash) {
        await this.disposeHandle(handle, 'file_modified')
        throw new PreviewEngineError(
          'handle_stale',
          `文件 ${handle.displayPath} 已发生变更（旧摘要 ${handle.fileHash.slice(0, 12)} → 新摘要 ${currentHash.slice(0, 12)}），旧预览句柄与结果已失效；请重新调用 preview_open 复验最新版本。`,
        )
      }
    } catch (err) {
      if (err instanceof PreviewEngineError) throw err
      await this.disposeHandle(handle, 'file_read_error')
      throw new PreviewEngineError('handle_stale', '无法读取预览源文件校验版本，旧句柄已失效；请重新调用 preview_open。')
    }

    return handle
  }

  private async executeInspect(
    handle: ManagedPreviewHandle,
    selector: string | undefined,
    maxElements: number,
    callerSignal?: AbortSignal,
  ): Promise<PreviewInspectData> {
    return raceWithAbortAndTimeout(
      async () => {
        const raw = (await handle.window.webContents.executeJavaScript(
          buildInspectPageScript({ selector, maxElements }),
          false,
        )) as (PreviewInspectData & { __invalidSelector?: boolean; message?: string })
        if (raw && raw.__invalidSelector) {
          throw new PreviewEngineError('invalid_args', `CSS 选择器语法无效：${selector ?? ''}`)
        }
        return raw
      },
      {
        timeoutMs: this.operationTimeoutMs,
        callerSignal,
        lifecycleSignal: handle.lifecycleAbort.signal,
        onTimeout: () => {
          void this.disposeHandle(handle, 'inspect_timeout')
        },
      },
    )
  }

  private async performRestrictedInteraction(
    handle: ManagedPreviewHandle,
    input: PreviewInteractInput,
  ): Promise<string> {
    const wc = handle.window.webContents

    if (input.action === 'click') {
      let clickX: number
      let clickY: number
      let label: string

      if (input.selector) {
        const located = (await wc.executeJavaScript(buildLocateElementScript(input.selector), false)) as {
          ok: boolean
          reason?: string
          tag?: string
          centerX?: number
          centerY?: number
        }
        if (!located?.ok || typeof located.centerX !== 'number' || typeof located.centerY !== 'number') {
          throw new PreviewEngineError(
            located?.reason === 'invalid_selector' ? 'invalid_args' : 'execution_failed',
            located?.reason === 'invalid_selector'
              ? `CSS 选择器语法无效：${input.selector}`
              : `无法点击目标元素 ${input.selector}（原因：${located?.reason ?? 'not_found'}）。`,
          )
        }
        clickX = located.centerX
        clickY = located.centerY
        label = `元素 ${input.selector}（<${located.tag ?? 'element'}> @ ${clickX},${clickY}）`
      } else if (typeof input.x === 'number' && typeof input.y === 'number') {
        clickX = Math.max(0, Math.min(handle.viewport.width - 1, Math.round(input.x)))
        clickY = Math.max(0, Math.min(handle.viewport.height - 1, Math.round(input.y)))
        label = `视口坐标 (${clickX}, ${clickY})`
      } else {
        throw new PreviewEngineError('invalid_args', 'click 动作必须提供 selector 或有效的 x/y 坐标。')
      }

      // 使用真实 Chromium 输入事件触发完整点击命中、焦点及链接导航拦截
      wc.sendInputEvent({ type: 'mouseMove', x: clickX, y: clickY })
      wc.sendInputEvent({ type: 'mouseDown', x: clickX, y: clickY, button: 'left', clickCount: 1 })
      wc.sendInputEvent({ type: 'mouseUp', x: clickX, y: clickY, button: 'left', clickCount: 1 })
      return `已点击 ${label}`
    }

    if (input.action === 'input') {
      if (!input.selector) {
        throw new PreviewEngineError('invalid_args', 'input 动作必须提供 selector。')
      }
      if (typeof input.text !== 'string') {
        throw new PreviewEngineError('invalid_args', 'input 动作必须提供 text 字符串。')
      }
      const res = (await wc.executeJavaScript(
        buildSafeInputScript({ selector: input.selector, text: input.text, clear: input.clear !== false }),
        false,
      )) as { ok: boolean; reason?: string; tag?: string; length?: number }
      if (!res?.ok) {
        throw new PreviewEngineError(
          res?.reason === 'invalid_selector' ? 'invalid_args' : 'execution_failed',
          res?.reason === 'invalid_selector'
            ? `CSS 选择器语法无效：${input.selector}`
            : `无法向目标元素 ${input.selector} 输入文本（原因：${res?.reason ?? 'not_found'}）。`,
        )
      }
      return `已向 ${input.selector}（<${res.tag ?? 'input'}>）输入 ${input.text.length} 字符（当前总长 ${res.length ?? input.text.length}）`
    }

    if (input.action === 'scroll') {
      const mode = input.scrollMode ?? 'by'
      const x = typeof input.x === 'number' && Number.isFinite(input.x) ? Math.round(input.x) : 0
      const y = typeof input.y === 'number' && Number.isFinite(input.y) ? Math.round(input.y) : 0
      const res = (await wc.executeJavaScript(
        buildSafeScrollScript({ selector: input.selector, x, y, mode }),
        false,
      )) as { ok: boolean; reason?: string; target?: string; scrollX?: number; scrollY?: number }
      if (!res?.ok) {
        throw new PreviewEngineError(
          res?.reason === 'invalid_selector' ? 'invalid_args' : 'execution_failed',
          res?.reason === 'invalid_selector'
            ? `CSS 选择器语法无效：${input.selector ?? ''}`
            : `滚动失败（原因：${res?.reason ?? 'not_found'}）。`,
        )
      }
      return `已滚动 ${res.target ?? 'window'}（mode=${mode}, dx/x=${x}, dy/y=${y} → 当前滚动位置 ${res.scrollX ?? 0},${res.scrollY ?? 0}）`
    }

    throw new PreviewEngineError('invalid_args', `不支持的交互动作：${String(input.action)}`)
  }

  private async waitAnimationFrame(handle: ManagedPreviewHandle): Promise<void> {
    if (handle.window.isDestroyed() || handle.lifecycleAbort.signal.aborted) return
    await handle.window.webContents.executeJavaScript(
      'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
      false,
    )
  }

  private configureIsolatedSession(
    ses: Session,
    cfg: {
      host: string
      origin: string
      entryUrl: string
      htmlBytes: Buffer
      entryFilePath: string
      realWorkspaceRoot: string
      diagnostics: PreviewDiagnosticsSnapshot
    },
  ): void {
    // 1. 拒绝所有设备与浏览器权限（相机/麦克风/剪贴板/定位/通知/串口/USB/蓝牙/HID）
    ses.setPermissionRequestHandler((_webContents, permission, callback) => {
      pushBounded(cfg.diagnostics.blockedPermissions, String(permission))
      callback(false)
    })
    ses.setPermissionCheckHandler(() => false)
    ses.setDevicePermissionHandler(() => false)

    // 2. 拦截一切文件下载
    ses.on('will-download', (event, item) => {
      event.preventDefault()
      try {
        item.cancel()
      } catch (err) {
        log.debug('Download item cancel threw after preventDefault', {
          errorType: err instanceof Error ? err.name : 'unknown',
        })
      }
      pushBounded(cfg.diagnostics.blockedDownloads, redactUrlForDiagnostics(item.getURL()))
    })

    // 3. 拦截一切外部及跨源网络请求（离线硬防线）
    ses.webRequest.onBeforeRequest((details, callback) => {
      if (isAllowedPreviewRequestUrl(details.url, cfg.origin)) {
        callback({ cancel: false })
        return
      }
      pushBounded<PreviewBlockedRequest>(cfg.diagnostics.blockedNetworkRequests, {
        url: redactUrlForDiagnostics(details.url),
        resourceType: String(details.resourceType || 'other'),
        reason: 'offline_external_blocked',
      })
      callback({ cancel: true })
    })

    // 4. 在该隔离 Session 上独占挂载 myagent-preview 协议，仅提供当前 HTML 快照与工作区内受控静态子资源
    ses.protocol.handle(PREVIEW_SELF_CHECK_SCHEME, async (request) => {
      try {
        const parsed = new URL(request.url)
        if (parsed.host !== cfg.host) {
          pushBounded(cfg.diagnostics.blockedNetworkRequests, {
            url: redactUrlForDiagnostics(request.url),
            resourceType: 'protocol',
            reason: 'foreign_preview_origin_blocked',
          })
          return new Response('Forbidden', { status: 403 })
        }

        // 严格匹配入口文档时直接回放打开时的已校验快照字节，消除 TOCTOU
        const parsedEntry = new URL(cfg.entryUrl)
        if (parsed.pathname === parsedEntry.pathname) {
          return new Response(new Uint8Array(cfg.htmlBytes), {
            status: 200,
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
              'Content-Security-Policy': PREVIEW_SELF_CHECK_CSP,
            },
          })
        }

        // 解码并校验工作区静态子资源路径（防止 .. 遍历、编码斜杠、符号链接逃逸与敏感文件读取）
        const rawSegments = parsed.pathname.replace(/^\/+/, '').split('/').filter(Boolean)
        const decodedSegments = rawSegments.map((seg) => decodeURIComponent(seg))
        if (decodedSegments.some((seg) => seg === '..' || seg.includes('\0') || seg.includes('/') || seg.includes('\\'))) {
          pushBounded(cfg.diagnostics.blockedNetworkRequests, {
            url: redactUrlForDiagnostics(request.url),
            resourceType: 'subresource',
            reason: 'path_traversal_blocked',
          })
          return new Response('Forbidden', { status: 403 })
        }

        const candidatePath = path.resolve(cfg.realWorkspaceRoot, ...decodedSegments)
        const realSubresource = resolveToolReadPath(candidatePath)
        if (!realSubresource) {
          return new Response('Not Found', { status: 404 })
        }

        const sandboxError = checkFileReadSandbox(realSubresource, 'workspace-write', cfg.realWorkspaceRoot)
        if (!isPathInsideRoot(realSubresource, cfg.realWorkspaceRoot) || sandboxError) {
          pushBounded(cfg.diagnostics.blockedNetworkRequests, {
            url: redactUrlForDiagnostics(request.url),
            resourceType: 'subresource',
            reason: 'workspace_boundary_blocked',
          })
          return new Response('Forbidden', { status: 403 })
        }

        const mime = resolvePreviewSubresourceMime(realSubresource)
        if (!mime) {
          pushBounded(cfg.diagnostics.blockedNetworkRequests, {
            url: redactUrlForDiagnostics(request.url),
            resourceType: 'subresource',
            reason: 'unsupported_subresource_type',
          })
          return new Response('Forbidden', { status: 403 })
        }

        const stat = await fs.stat(realSubresource)
        if (!stat.isFile() || stat.size > PREVIEW_ENGINE_LIMITS.maxSubresourceBytes) {
          return new Response('Payload Too Large', { status: 413 })
        }

        const body = await fs.readFile(realSubresource)
        return new Response(new Uint8Array(body), {
          status: 200,
          headers: {
            'Content-Type': mime,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': PREVIEW_SELF_CHECK_CSP,
          },
        })
      } catch (err) {
        log.warn('Isolated preview protocol request failed', {
          errorType: err instanceof Error ? err.name : 'unknown',
        })
        return new Response('Bad Request', { status: 400 })
      }
    })
  }

  private attachWebContentsGuards(handle: ManagedPreviewHandle): void {
    const wc = handle.window.webContents

    wc.on('will-navigate', (event, url) => {
      if (handle.allowInitialLoad && url === handle.entryUrl) return
      event.preventDefault()
      pushBounded(handle.diagnostics.blockedNavigations, redactUrlForDiagnostics(url))
    })

    wc.on('will-redirect', (event, url) => {
      event.preventDefault()
      pushBounded(handle.diagnostics.blockedNavigations, redactUrlForDiagnostics(url))
    })

    wc.setWindowOpenHandler(({ url }) => {
      pushBounded(handle.diagnostics.blockedPopups, redactUrlForDiagnostics(url))
      return { action: 'deny' }
    })

    wc.on('will-attach-webview', (event) => {
      event.preventDefault()
    })

    wc.on('console-message', (details) => {
      const rawLevel = details.level
      if (rawLevel !== 'warning' && rawLevel !== 'error') return
      const source = details.sourceId
      // 过滤 Electron 开发态内部沙箱提示，避免污染被检页面自身诊断
      if (source && source.startsWith('node://electron/')) return
      const msg = String(details.message ?? '')
      const line = details.lineNumber
      const entry: PreviewConsoleEntry = {
        level: rawLevel,
        message: clipMessage(msg, 220),
        ...(source ? { source: redactUrlForDiagnostics(source) } : {}),
        ...(typeof line === 'number' && Number.isFinite(line) && line > 0 ? { line } : {}),
      }
      pushBounded(handle.diagnostics.consoleErrors, entry)
      const cspMatch = entry.message.match(
        /(?:Refused to load the (\w+)|Loading the (\w+)|Refused to connect to|Connecting to|Refused to frame|Framing)\s+'([^']+)'\s+(?:because it )?violates.*Content Security Policy/i,
      )
      if (cspMatch) {
        const resourceType = (cspMatch[1] || cspMatch[2] || (/frame|framing/i.test(cspMatch[0]) ? 'frame' : 'connect')).toLowerCase()
        pushBounded<PreviewBlockedRequest>(handle.diagnostics.blockedNetworkRequests, {
          url: redactUrlForDiagnostics(cspMatch[3]),
          resourceType,
          reason: 'csp_offline_blocked',
        })
      }
      if (rawLevel === 'error' && /uncaught|referenceerror|typeerror|syntaxerror/i.test(entry.message)) {
        pushBounded(handle.diagnostics.pageErrors, entry.message)
      }
    })

    wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      // -3 是 ERR_ABORTED（例如主动阻止导航或取消），不当作主页面加载异常重复上报
      if (errorCode === -3) return
      if (isMainFrame) {
        pushBounded(
          handle.diagnostics.loadErrors,
          `主文档加载失败（${errorCode}: ${clipMessage(errorDescription, 120)} @ ${redactUrlForDiagnostics(validatedURL)}）`,
        )
      }
    })

    wc.on('render-process-gone', (_event, details) => {
      if (handle.status === 'closed') return
      handle.status = 'crashed'
      log.warn('Isolated preview renderer process gone', {
        handleId: handle.handleId,
        reason: details.reason,
        exitCode: details.exitCode,
      })
      const crashErr = new PreviewEngineError(
        'renderer_crashed',
        `离线预览渲染进程异常退出（原因：${details.reason}），已自动清理资源，请重新调用 preview_open。`,
      )
      if (!handle.lifecycleAbort.signal.aborted) {
        handle.lifecycleAbort.abort(crashErr)
      }
      void this.disposeHandle(handle, `renderer_gone:${details.reason}`)
    })
  }

  private async disposeHandle(handle: ManagedPreviewHandle, reason: string): Promise<void> {
    if (handle.status === 'closed') return
    const wasCrashed = handle.status === 'crashed'
    handle.status = 'closed'
    this.handles.delete(handle.handleId)
    this.stopReaperIfEmpty()

    if (!handle.lifecycleAbort.signal.aborted) {
      handle.lifecycleAbort.abort(
        new PreviewEngineError(
          wasCrashed ? 'renderer_crashed' : 'handle_not_found',
          wasCrashed ? '预览渲染进程已崩溃。' : '预览句柄已关闭。',
        ),
      )
    }

    try {
      handle.partitionSession.webRequest.onBeforeRequest(null)
    } catch (err) {
      log.debug('Failed to detach preview webRequest listener', {
        handleId: handle.handleId,
        errorType: err instanceof Error ? err.name : 'unknown',
      })
    }

    try {
      handle.partitionSession.protocol.unhandle(PREVIEW_SELF_CHECK_SCHEME)
    } catch (err) {
      log.debug('Failed to unhandle preview protocol', {
        handleId: handle.handleId,
        errorType: err instanceof Error ? err.name : 'unknown',
      })
    }

    try {
      if (!handle.window.isDestroyed()) {
        handle.window.destroy()
      }
    } catch (err) {
      log.warn('Failed to destroy preview BrowserWindow', {
        handleId: handle.handleId,
        errorType: err instanceof Error ? err.name : 'unknown',
      })
    }

    try {
      await handle.partitionSession.clearStorageData()
      await handle.partitionSession.clearCache()
    } catch (err) {
      log.debug('Failed to clear ephemeral preview session storage', {
        handleId: handle.handleId,
        errorType: err instanceof Error ? err.name : 'unknown',
      })
    }

    log.debug('Isolated preview handle disposed', { handleId: handle.handleId, reason })
  }
}
