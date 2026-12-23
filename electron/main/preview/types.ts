/**
 * 隔离离线 HTML 预览引擎的领域契约与错误类型。
 *
 * 背景：主进程需要为五个 preview_* 工具提供隔离 Electron 渲染实例，同时保持 tools 层不直接依赖
 *       Electron/BrowserWindow 实现，便于单测注入替身与真机 Electron 夹具复用同一契约。
 * 设计意图：所有跨边界数据均使用纯 JSON 可序列化结构与现有 ImageAttachment，明确区分结构检查、
 *           单帧观察、多帧观察以及失败/过期/权限/崩溃等结构化错误码。
 * 关键约束：不修改 src/shared/types.ts，预览图像直接复用现有 ImageAttachment 类型。
 */

import type { ImageAttachment } from '../../../src/shared/types'
import type { SandboxMode } from '../sandbox/policy'

export type PreviewErrorCode =
  | 'invalid_args'
  | 'sandbox_blocked'
  | 'permission_denied'
  | 'handle_not_found'
  | 'handle_session_mismatch'
  | 'handle_stale'
  | 'renderer_crashed'
  | 'concurrency_limit'
  | 'empty_frame'
  | 'timeout'
  | 'cancelled'
  | 'execution_failed'

export class PreviewEngineError extends Error {
  readonly code: PreviewErrorCode

  constructor(code: PreviewErrorCode, message: string) {
    super(message)
    this.name = 'PreviewEngineError'
    this.code = code
  }
}

export interface PreviewScope {
  sessionId: string
  runId?: string
  workspaceRoot: string
  sandboxMode: SandboxMode
  signal?: AbortSignal
}

export interface PreviewViewport {
  width: number
  height: number
  deviceScaleFactor: 1 | 2
}

export interface PreviewBlockedRequest {
  url: string
  resourceType: string
  reason: string
}

export interface PreviewConsoleEntry {
  level: 'warning' | 'error'
  message: string
  source?: string
  line?: number
}

export interface PreviewDiagnosticsSnapshot {
  consoleErrors: PreviewConsoleEntry[]
  pageErrors: string[]
  blockedNetworkRequests: PreviewBlockedRequest[]
  blockedNavigations: string[]
  blockedPopups: string[]
  blockedDownloads: string[]
  blockedPermissions: string[]
  loadErrors: string[]
}

export interface PreviewElementRect {
  x: number
  y: number
  width: number
  height: number
}

export interface PreviewSvgSummary {
  isSingleFullscreenSvg: boolean
  svgCount: number
  viewBox: string | null
  preserveAspectRatio: string | null
  rect: PreviewElementRect
  clippedEdges: Array<'left' | 'right' | 'top' | 'bottom'>
}

export interface PreviewOverflowElementSummary {
  tag: string
  selector: string
  rect: PreviewElementRect
  clippedEdges: Array<'left' | 'right' | 'top' | 'bottom'>
  overflowPx: { left: number; right: number; top: number; bottom: number }
}

export interface PreviewInteractiveElementSummary {
  tag: string
  role?: string
  type?: string
  selector: string
  text: string
  rect: PreviewElementRect
  visible: boolean
  disabled?: boolean
}

export interface PreviewTargetElementSummary {
  found: boolean
  selector: string
  tag?: string
  text?: string
  value?: string
  rect?: PreviewElementRect
  visible?: boolean
  display?: string
  visibility?: string
  opacity?: string
  overflow?: string
  clippedEdges?: Array<'left' | 'right' | 'top' | 'bottom'>
  childCount?: number
}

export interface PreviewInspectData {
  title: string
  readyState: string
  viewport: {
    innerWidth: number
    innerHeight: number
    clientWidth: number
    clientHeight: number
    scrollWidth: number
    scrollHeight: number
    scrollX: number
    scrollY: number
  }
  overflow: {
    horizontalOverflowPx: number
    verticalOverflowPx: number
    hasHorizontalOverflow: boolean
    hasVerticalOverflow: boolean
  }
  svgSummary: PreviewSvgSummary | null
  clippedOrOverflowingElements: PreviewOverflowElementSummary[]
  interactiveElements: PreviewInteractiveElementSummary[]
  targetElement?: PreviewTargetElementSummary
}

export interface PreviewHandleMetadata {
  handleId: string
  displayPath: string
  fileHash: string
  fileSizeBytes: number
  viewport: PreviewViewport
  openedAt: number
}

export interface PreviewOpenInput {
  filePath: string
  displayPath: string
  realWorkspaceRoot: string
  viewport: PreviewViewport
  waitMs: number
}

export interface PreviewOpenResult {
  handle: PreviewHandleMetadata
  title: string
  diagnostics: PreviewDiagnosticsSnapshot
  replacedPreviousHandle: boolean
}

export interface PreviewInspectInput {
  handleId: string
  selector?: string
  maxElements: number
}

export interface PreviewInspectResult {
  handle: PreviewHandleMetadata
  inspection: PreviewInspectData
  diagnostics: PreviewDiagnosticsSnapshot
  inspectedAtMs: number
}

export type PreviewInteractAction = 'click' | 'input' | 'scroll'

export interface PreviewInteractInput {
  handleId: string
  action: PreviewInteractAction
  selector?: string
  text?: string
  clear?: boolean
  x?: number
  y?: number
  scrollMode?: 'by' | 'to'
  waitMs: number
}

export interface PreviewInteractResult {
  handle: PreviewHandleMetadata
  action: PreviewInteractAction
  actionSummary: string
  inspection: PreviewInspectData
  diagnostics: PreviewDiagnosticsSnapshot
  elapsedMs: number
}

export interface PreviewScreenshotInput {
  handleId: string
  waitMs: number
  selector?: string
  maxEdgePx: number
}

export interface PreviewScreenshotResult {
  handle: PreviewHandleMetadata
  image: ImageAttachment
  width: number
  height: number
  byteLength: number
  capturedAtMs: number
  possiblyBlank: boolean
  croppedToSelector?: string
  diagnostics: PreviewDiagnosticsSnapshot
}

export interface PreviewFramesInput {
  handleId: string
  count: number
  intervalMs: number
  initialWaitMs: number
  maxEdgePx: number
}

export interface PreviewFrameEntry {
  index: number
  status: 'ok' | 'empty' | 'failed' | 'timeout' | 'budget_stopped'
  elapsedMs: number
  sinceOpenMs: number
  width?: number
  height?: number
  byteLength?: number
  possiblyBlank?: boolean
  diffFromPreviousRatio?: number
  reason?: string
}

export interface PreviewFramesResult {
  handle: PreviewHandleMetadata
  images: ImageAttachment[]
  frames: PreviewFrameEntry[]
  requestedCount: number
  capturedCount: number
  emptyCount: number
  failedCount: number
  timedOut: boolean
  budgetTruncated: boolean
  partialFailure: boolean
  sampledStartMs: number
  sampledEndMs: number
  totalBytes: number
  diagnostics: PreviewDiagnosticsSnapshot
}

export interface PreviewEngineService {
  open(input: PreviewOpenInput, scope: PreviewScope): Promise<PreviewOpenResult>
  inspect(input: PreviewInspectInput, scope: PreviewScope): Promise<PreviewInspectResult>
  interact(input: PreviewInteractInput, scope: PreviewScope): Promise<PreviewInteractResult>
  screenshot(input: PreviewScreenshotInput, scope: PreviewScope): Promise<PreviewScreenshotResult>
  frames(input: PreviewFramesInput, scope: PreviewScope): Promise<PreviewFramesResult>
  releaseSession(sessionId: string): Promise<void>
  releaseRun(sessionId: string, runId?: string): Promise<void>
  disposeAll(): Promise<void>
  getActiveHandleCount(): number
}
