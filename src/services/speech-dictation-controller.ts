/**
 * 语音听写与草稿控制器（支持「边说边转」智能分段与「结束后转写」整段双模式）。
 *
 * 背景：语音输入需要在聊天输入框内把「本次听写预览」与用户手动编辑的草稿完全分开管理，
 *       支持边说边分段上传并按段序展示，同时保证：
 *       - 重复/乱序响应按序合并且每段最多写入一次；
 *       - 120s 上限时停止采集并让用户确认或放弃尚未上传的尾段（或整段）；
 *       - 断网/429 限流/队列超限时立即停传，标明未完成部分，保留已识别内容供用户插入或丢弃（零静默重试）；
 *       - 完成后按原会话插入位置合并一次，保留录音期间的编辑与附件；取消只清预览；
 *       - 切换会话/角色/连接/模式、撤销授权或组件卸载时立即停采、清队列、中止在途请求并丢弃迟到结果，绝不跨会话插入。
 * 设计意图：通过依赖注入解耦底层录音器与 IPC 转写通道，既可用于步骤 2 正式 ChatComposer，
 *           也可在 Playground 中注入纯内存模拟录音器与模拟通道真实演练全链路状态机。
 * 关键约束：
 * - 不直接访问 window.electronAPI、localStorage、navigator.mediaDevices 或 fetch；
 * - 任何异步回调必须核对代际（generation）与归属（sessionId/roleId/recordingId）。
 */

import {
  insertTranscriptIntoDraft,
  SPEECH_ASR_MAX_BYTES,
  SPEECH_ASR_MAX_DURATION_SEC,
  SPEECH_MAX_CONCURRENT_ASR_SEGMENTED,
  SPEECH_SEGMENT_MAX_PENDING_QUEUE,
  type SpeechAsrRequest,
  type SpeechAsrResult,
  type SpeechCancelInput,
  type SpeechCancelResult,
  type SpeechErrorCode,
  type SpeechInputMode,
} from '../shared/speech'
import {
  type RecordedWavPayload,
  type SpeechRecorderErrorCode,
  type SpeechRecorderSnapshot,
  type SpeechRecorderStartOptions,
} from './speech-recorder'
import {
  LocalVadAudioSegmenter,
  type LocalVadSegmenterOptions,
  type VadAudioSegment,
} from './speech-vad-segmenter'

export type DictationPhase =
  | 'idle'
  | 'recording'
  | 'finishing'
  | 'awaiting-tail-confirm'
  | 'partial-failed'
  | 'error'

export type DictationContextChangeReason =
  | 'session-changed'
  | 'role-changed'
  | 'connection-changed'
  | 'mode-changed'
  | 'consent-revoked'
  | 'unmount'

export interface DictationSegmentView {
  segmentIndex: number
  status: 'queued' | 'uploading' | 'done' | 'failed' | 'unsubmitted'
  text: string
  durationSec: number
  error?: string
  errorCode?: SpeechErrorCode
}

export interface SpeechDictationScope {
  sessionId: string
  roleId: string
  connectionId: string
  mode: SpeechInputMode
}

export interface SpeechDictationSnapshot {
  phase: DictationPhase
  mode: SpeechInputMode
  recordingId: string | null
  scope: SpeechDictationScope | null
  elapsedSec: number
  maxDurationSec: number
  /** 按段序稳定展示的本次听写预览（与用户草稿分离） */
  previewText: string
  /** 已经收到但尚在等待前面更小序号段完成的乱序缓冲段数 */
  bufferedOutOfOrderCount: number
  segments: readonly DictationSegmentView[]
  inFlightCount: number
  queuedCount: number
  /** 尚未完成或因限流/断网/超队未上传的片段数 */
  unfinishedSegmentCount: number
  hasPendingTail: boolean
  pendingTailDurationSec: number
  reachedDurationLimit: boolean
  errorCode: SpeechErrorCode | SpeechRecorderErrorCode | null
  errorMessage: string | null
  noticeMessage: string | null
}

export interface SpeechRecorderLike {
  subscribe: (listener: (snapshot: SpeechRecorderSnapshot) => void) => () => void
  getSnapshot: () => SpeechRecorderSnapshot
  start: (
    options?: SpeechRecorderStartOptions,
  ) => Promise<{ ok: true } | { ok: false; code: SpeechRecorderErrorCode; message: string }>
  stopCaptureOnly: () => Promise<{ ok: true } | { ok: false; code: SpeechRecorderErrorCode; message: string }>
  stopAndEncode: () => Promise<
    | { ok: true; payload: RecordedWavPayload }
    | { ok: false; code: SpeechRecorderErrorCode; message: string }
  >
  cancel: () => Promise<void>
}

export interface SpeechDictationControllerDeps {
  recorder: SpeechRecorderLike
  transcribe: (req: SpeechAsrRequest) => Promise<SpeechAsrResult>
  cancelAsr: (input?: SpeechCancelInput) => Promise<SpeechCancelResult | void>
  getActiveContext: () => SpeechDictationScope
  getCurrentDraft: () => string
  applyMergedDraft: (targetSessionId: string, nextDraft: string, caret: number) => void
  maxConcurrency?: number
  maxPendingQueue?: number
  maxDurationSec?: number
  vadOptions?: LocalVadSegmenterOptions
  now?: () => number
}

interface QueuedSegmentJob {
  segment: VadAudioSegment
  taskId: string
}

interface DraftInsertAnchor {
  initialDraft: string
  selection?: { start: number; end: number }
}

function joinSegmentTexts(parts: readonly string[]): string {
  let result = ''
  for (const raw of parts) {
    const cleaned = raw.trim()
    if (!cleaned) continue
    if (!result) {
      result = cleaned
      continue
    }
    const needSpace = /[A-Za-z0-9]$/.test(result) && /^[A-Za-z0-9]/.test(cleaned)
    result = `${result}${needSpace ? ' ' : ''}${cleaned}`
  }
  return result
}

/**
 * 计算合并听写结果时的无损插入位置：
 * - 录音启动时光标在末尾（或未传）时，始终追加到最新草稿末尾，完整保留录音期间的全部编辑；
 * - 录音启动时光标在草稿中间时，若用户未破坏前后缀则在原插入区域后无损插入，绝不覆盖录音期间新输入文字。
 */
function resolveSafeInsertionSelection(
  currentDraft: string,
  anchor: DraftInsertAnchor | null,
): { start: number; end: number } {
  if (!anchor?.selection) {
    return { start: currentDraft.length, end: currentDraft.length }
  }
  const { initialDraft, selection } = anchor
  const clampedStart = Math.max(0, Math.min(selection.start, initialDraft.length))
  const clampedEnd = Math.max(clampedStart, Math.min(selection.end, initialDraft.length))

  if (clampedEnd === initialDraft.length && clampedStart === initialDraft.length) {
    return { start: currentDraft.length, end: currentDraft.length }
  }
  if (currentDraft === initialDraft) {
    return { start: clampedStart, end: clampedEnd }
  }
  const initialBefore = initialDraft.slice(0, clampedStart)
  const initialAfter = initialDraft.slice(clampedEnd)
  if (
    currentDraft.startsWith(initialBefore)
    && currentDraft.endsWith(initialAfter)
    && currentDraft.length >= initialBefore.length + initialAfter.length
  ) {
    const pos = currentDraft.length - initialAfter.length
    return { start: pos, end: pos }
  }
  const fallbackPos = Math.min(clampedStart, currentDraft.length)
  return { start: fallbackPos, end: fallbackPos }
}

export class SpeechDictationController {
  private readonly recorder: SpeechRecorderLike
  private readonly transcribe: SpeechDictationControllerDeps['transcribe']
  private readonly cancelAsr: SpeechDictationControllerDeps['cancelAsr']
  private readonly getActiveContext: SpeechDictationControllerDeps['getActiveContext']
  private readonly getCurrentDraft: SpeechDictationControllerDeps['getCurrentDraft']
  private readonly applyMergedDraft: SpeechDictationControllerDeps['applyMergedDraft']
  private readonly maxConcurrency: number
  private readonly maxPendingQueue: number
  private readonly maxDurationSec: number
  private readonly segmenter: LocalVadAudioSegmenter
  private readonly now: () => number

  private generation = 0
  private phase: DictationPhase = 'idle'
  private mode: SpeechInputMode = 'segmented'
  private recordingId: string | null = null
  private scope: SpeechDictationScope | null = null
  private anchor: DraftInsertAnchor | null = null
  private hasMerged = false

  private elapsedSec = 0
  private reachedDurationLimit = false
  private uploadsHalted = false
  private finishRequested = false
  private cumulativeUploadedSec = 0
  private cumulativeUploadedBytes = 0

  private segmentViews = new Map<number, DictationSegmentView>()
  private writtenSegments = new Map<number, string>()
  private pendingQueue: QueuedSegmentJob[] = []
  private inFlightCount = 0
  private pendingTailSegment: VadAudioSegment | null = null
  private pendingWholePayload: RecordedWavPayload | null = null

  private errorCode: SpeechErrorCode | SpeechRecorderErrorCode | null = null
  private errorMessage: string | null = null
  private noticeMessage: string | null = null

  private readonly listeners = new Set<(snapshot: SpeechDictationSnapshot) => void>()
  private readonly unsubscribeRecorder: () => void
  private finishWaiters: Array<(res: { ok: boolean; merged?: boolean; error?: string }) => void> = []

  constructor(deps: SpeechDictationControllerDeps) {
    this.recorder = deps.recorder
    this.transcribe = deps.transcribe
    this.cancelAsr = deps.cancelAsr
    this.getActiveContext = deps.getActiveContext
    this.getCurrentDraft = deps.getCurrentDraft
    this.applyMergedDraft = deps.applyMergedDraft
    this.maxConcurrency = Math.max(1, deps.maxConcurrency ?? SPEECH_MAX_CONCURRENT_ASR_SEGMENTED)
    this.maxPendingQueue = Math.max(1, deps.maxPendingQueue ?? SPEECH_SEGMENT_MAX_PENDING_QUEUE)
    this.maxDurationSec = Math.min(deps.maxDurationSec ?? SPEECH_ASR_MAX_DURATION_SEC, SPEECH_ASR_MAX_DURATION_SEC)
    this.segmenter = new LocalVadAudioSegmenter(deps.vadOptions)
    this.now = deps.now ?? (() => Date.now())

    this.unsubscribeRecorder = this.recorder.subscribe((snap) => {
      if (this.phase === 'idle') return
      if (snap.state === 'recording' && this.phase === 'recording') {
        if (snap.elapsedSec !== this.elapsedSec) {
          this.elapsedSec = snap.elapsedSec
          this.emit()
        }
      } else if (snap.state === 'error' && this.phase === 'recording') {
        this.handleRecorderError(snap.errorCode ?? 'DEVICE_DISCONNECTED', snap.errorMessage ?? '麦克风设备异常，已停止录音。')
      }
    })
  }

  dispose(): void {
    this.unsubscribeRecorder()
    void this.handleContextChange('unmount')
  }

  subscribe(listener: (snapshot: SpeechDictationSnapshot) => void): () => void {
    this.listeners.add(listener)
    listener(this.getSnapshot())
    return () => { this.listeners.delete(listener) }
  }

  private computeOrderedPreview(): { previewText: string; bufferedOutOfOrderCount: number } {
    const sorted = [...this.segmentViews.values()].sort((a, b) => a.segmentIndex - b.segmentIndex)
    if (sorted.length === 0) return { previewText: '', bufferedOutOfOrderCount: 0 }

    // 正常录音/收尾/尾段待确认期间，严格按连续前缀 0..k 顺序展示，乱序先到的后续段暂缓显露避免跳句
    const strictPrefixMode =
      !this.uploadsHalted
      && (this.phase === 'recording' || this.phase === 'finishing' || this.phase === 'awaiting-tail-confirm')
    const orderedParts: string[] = []
    let blockedByEarlierPending = false
    let bufferedOutOfOrderCount = 0

    for (const item of sorted) {
      if (strictPrefixMode && (item.status === 'queued' || item.status === 'uploading')) {
        blockedByEarlierPending = true
        continue
      }
      if (item.status === 'done') {
        const text = this.writtenSegments.get(item.segmentIndex) ?? item.text
        if (strictPrefixMode && blockedByEarlierPending) {
          bufferedOutOfOrderCount += 1
        } else if (text.trim()) {
          orderedParts.push(text)
        }
      }
    }

    return {
      previewText: joinSegmentTexts(orderedParts),
      bufferedOutOfOrderCount,
    }
  }

  private computeUnfinishedCount(): number {
    let count = 0
    for (const item of this.segmentViews.values()) {
      if (item.status === 'failed' || item.status === 'unsubmitted') {
        count += 1
      }
    }
    if (this.pendingTailSegment) count += 1
    return count
  }

  getSnapshot(): SpeechDictationSnapshot {
    const segments = [...this.segmentViews.values()].sort((a, b) => a.segmentIndex - b.segmentIndex)
    const { previewText, bufferedOutOfOrderCount } = this.computeOrderedPreview()
    return {
      phase: this.phase,
      mode: this.mode,
      recordingId: this.recordingId,
      scope: this.scope ? { ...this.scope } : null,
      elapsedSec: this.elapsedSec,
      maxDurationSec: this.maxDurationSec,
      previewText,
      bufferedOutOfOrderCount,
      segments,
      inFlightCount: this.inFlightCount,
      queuedCount: this.pendingQueue.length,
      unfinishedSegmentCount: this.computeUnfinishedCount(),
      hasPendingTail: this.pendingTailSegment !== null || this.pendingWholePayload !== null,
      pendingTailDurationSec: this.pendingTailSegment?.durationSec ?? this.pendingWholePayload?.durationSec ?? 0,
      reachedDurationLimit: this.reachedDurationLimit,
      errorCode: this.errorCode,
      errorMessage: this.errorMessage,
      noticeMessage: this.noticeMessage,
    }
  }

  private emit(): void {
    const snap = this.getSnapshot()
    for (const listener of this.listeners) {
      listener(snap)
    }
  }

  private resolveAllFinishWaiters(result: { ok: boolean; merged?: boolean; error?: string }): void {
    const waiters = this.finishWaiters
    this.finishWaiters = []
    for (const resolve of waiters) resolve(result)
  }

  private resetInternalState(notice: string | null = null): void {
    this.segmenter.reset()
    this.phase = 'idle'
    this.recordingId = null
    this.scope = null
    this.anchor = null
    this.hasMerged = false
    this.elapsedSec = 0
    this.reachedDurationLimit = false
    this.uploadsHalted = false
    this.finishRequested = false
    this.cumulativeUploadedSec = 0
    this.cumulativeUploadedBytes = 0
    this.segmentViews.clear()
    this.writtenSegments.clear()
    this.pendingQueue = []
    this.inFlightCount = 0
    this.pendingTailSegment = null
    this.pendingWholePayload = null
    this.errorCode = null
    this.errorMessage = null
    this.noticeMessage = notice
  }

  private mergeTextIntoOriginalSessionOnce(text: string): boolean {
    if (this.hasMerged || !this.scope) return false
    const cleaned = text.trim()
    if (!cleaned) {
      this.hasMerged = true
      return false
    }
    // 严禁跨会话、跨角色插入
    const active = this.getActiveContext()
    if (active.sessionId !== this.scope.sessionId || active.roleId !== this.scope.roleId) {
      return false
    }
    const currentDraft = this.getCurrentDraft()
    const selection = resolveSafeInsertionSelection(currentDraft, this.anchor)
    const inserted = insertTranscriptIntoDraft(currentDraft, cleaned, selection)
    this.hasMerged = true
    this.applyMergedDraft(this.scope.sessionId, inserted.nextDraft, inserted.caret)
    return true
  }

  private collectAllRecognizedTextInOrder(): string {
    const indices = [...this.writtenSegments.keys()].sort((a, b) => a - b)
    return joinSegmentTexts(indices.map((idx) => this.writtenSegments.get(idx) ?? ''))
  }

  private handleRecorderError(code: SpeechRecorderErrorCode, message: string): void {
    const recognized = this.collectAllRecognizedTextInOrder()
    this.uploadsHalted = true
    this.markPendingQueueUnsubmitted()
    const prevRecId = this.recordingId
    const prevScope = this.scope
    if (prevRecId) {
      void this.cancelAsr({
        recordingId: prevRecId,
        sessionId: prevScope?.sessionId,
        roleId: prevScope?.roleId,
        kind: 'asr',
      }).catch(() => undefined)
    }
    this.inFlightCount = 0
    if (recognized) {
      this.phase = 'partial-failed'
      this.errorCode = code
      this.errorMessage = `${message} 已保留前面识别出的内容，可选择插入或丢弃。`
    } else {
      this.phase = 'error'
      this.errorCode = code
      this.errorMessage = message
    }
    this.emit()
    this.resolveAllFinishWaiters({ ok: false, error: this.errorMessage })
  }

  private markPendingQueueUnsubmitted(): void {
    while (this.pendingQueue.length > 0) {
      const job = this.pendingQueue.shift()!
      const view = this.segmentViews.get(job.segment.segmentIndex)
      if (view && view.status === 'queued') {
        view.status = 'unsubmitted'
      }
    }
    for (const view of this.segmentViews.values()) {
      if (view.status === 'queued') {
        view.status = 'unsubmitted'
      }
    }
  }

  private haltSegmentedUploads(
    myGen: number,
    code: SpeechErrorCode,
    message: string,
    failedSegmentIndex?: number,
  ): void {
    if (myGen !== this.generation) return
    const alreadyHalted = this.uploadsHalted
    this.uploadsHalted = true

    if (failedSegmentIndex !== undefined) {
      const view = this.segmentViews.get(failedSegmentIndex)
      if (view && view.status !== 'done') {
        view.status = 'failed'
        view.errorCode = code
        view.error = message
      }
    }

    // 停传且清空待发队列、停止麦克风采集并中止其他在途分段请求（零静默重传）
    this.markPendingQueueUnsubmitted()
    for (const view of this.segmentViews.values()) {
      if (view.status === 'uploading' && view.segmentIndex !== failedSegmentIndex) {
        view.status = 'unsubmitted'
      }
    }
    this.inFlightCount = 0

    if (!alreadyHalted) {
      const recId = this.recordingId
      const sc = this.scope
      void this.recorder.cancel().catch(() => undefined)
      if (recId) {
        void this.cancelAsr({
          recordingId: recId,
          sessionId: sc?.sessionId,
          roleId: sc?.roleId,
          kind: 'asr',
        }).catch(() => undefined)
      }
    }

    const recognized = this.collectAllRecognizedTextInOrder()
    this.errorCode = code
    if (recognized) {
      this.phase = 'partial-failed'
      this.errorMessage = `${message} 已停止继续上传，保留已识别内容供你选择插入或丢弃。`
    } else {
      this.phase = 'error'
      this.errorMessage = message
    }
    this.emit()
    this.resolveAllFinishWaiters({ ok: false, error: this.errorMessage })
  }

  private enqueueSegment(myGen: number, segment: VadAudioSegment): void {
    if (myGen !== this.generation || !this.scope || !this.recordingId) return
    if (this.segmentViews.has(segment.segmentIndex)) return

    if (this.uploadsHalted) {
      this.segmentViews.set(segment.segmentIndex, {
        segmentIndex: segment.segmentIndex,
        status: 'unsubmitted',
        text: '',
        durationSec: segment.durationSec,
      })
      this.emit()
      return
    }

    // 累计 120s / 8 MiB 双端配额保护
    if (this.cumulativeUploadedSec + segment.durationSec > this.maxDurationSec + 0.05) {
      this.segmentViews.set(segment.segmentIndex, {
        segmentIndex: segment.segmentIndex,
        status: 'unsubmitted',
        text: '',
        durationSec: segment.durationSec,
      })
      this.haltSegmentedUploads(myGen, 'AUDIO_TOO_LONG', '本次录音累计时长已达 2 分钟上限，已停止继续上传。')
      return
    }
    if (this.cumulativeUploadedBytes + segment.totalBytes > SPEECH_ASR_MAX_BYTES) {
      this.segmentViews.set(segment.segmentIndex, {
        segmentIndex: segment.segmentIndex,
        status: 'unsubmitted',
        text: '',
        durationSec: segment.durationSec,
      })
      this.haltSegmentedUploads(myGen, 'AUDIO_TOO_LARGE', '本次录音累计音频体积超过 8 MB 上限，已停止继续上传。')
      return
    }

    // 队列上限保护：超过上限立即停传并标记未完成部分，保留已识别内容
    if (this.inFlightCount + this.pendingQueue.length >= this.maxPendingQueue) {
      this.segmentViews.set(segment.segmentIndex, {
        segmentIndex: segment.segmentIndex,
        status: 'unsubmitted',
        text: '',
        durationSec: segment.durationSec,
      })
      this.haltSegmentedUploads(
        myGen,
        'QUEUE_LIMIT_EXCEEDED',
        '待转写片段已达队列上限，未继续上传且不会静默重传。',
      )
      return
    }

    this.cumulativeUploadedSec += segment.durationSec
    this.cumulativeUploadedBytes += segment.totalBytes

    this.segmentViews.set(segment.segmentIndex, {
      segmentIndex: segment.segmentIndex,
      status: 'queued',
      text: '',
      durationSec: segment.durationSec,
    })
    this.pendingQueue.push({
      segment,
      taskId: `${this.recordingId}-seg-${segment.segmentIndex}`,
    })
    this.emit()
    this.pumpQueue(myGen)
  }

  private pumpQueue(myGen: number): void {
    if (myGen !== this.generation || this.uploadsHalted || !this.scope || !this.recordingId) return
    while (this.inFlightCount < this.maxConcurrency && this.pendingQueue.length > 0) {
      const job = this.pendingQueue.shift()!
      this.startSegmentUpload(myGen, job)
    }
    this.tryCompleteFinishing(myGen)
  }

  private startSegmentUpload(myGen: number, job: QueuedSegmentJob): void {
    if (!this.scope || !this.recordingId) return
    const view = this.segmentViews.get(job.segment.segmentIndex)
    if (view) view.status = 'uploading'
    this.inFlightCount += 1
    this.emit()

    const req: SpeechAsrRequest = {
      taskId: job.taskId,
      sessionId: this.scope.sessionId,
      roleId: this.scope.roleId,
      recordingId: this.recordingId,
      mode: 'segmented',
      segmentIndex: job.segment.segmentIndex,
      isFinalSegment: job.segment.isFinal,
      wavBytes: job.segment.wavBytes,
      ...(this.scope.connectionId ? { connectionId: this.scope.connectionId } : {}),
    }

    void this.transcribe(req)
      .then((res) => {
        if (myGen !== this.generation || this.uploadsHalted) return
        // 二次校验归属与段序号，严防迟到或跨录音/跨会话/错段响应污染
        if (
          (res.recordingId && res.recordingId !== this.recordingId)
          || res.sessionId !== this.scope?.sessionId
          || (res.roleId && res.roleId !== this.scope?.roleId)
          || (res.segmentIndex !== undefined && res.segmentIndex !== job.segment.segmentIndex)
        ) {
          return
        }
        this.inFlightCount = Math.max(0, this.inFlightCount - 1)
        const segIdx = job.segment.segmentIndex

        if (!res.ok) {
          if (res.code === 'CANCELLED') return
          if (res.code === 'DUPLICATE_SEGMENT') {
            // 幂等保护：若本段已有结果则忽略重复告警
            if (this.writtenSegments.has(segIdx)) {
              this.pumpQueue(myGen)
              return
            }
          }
          this.haltSegmentedUploads(myGen, res.code, res.error || '分段语音转写失败。', segIdx)
          return
        }

        // 每段最多写入一次：重复响应直接忽略
        if (!this.writtenSegments.has(segIdx)) {
          this.writtenSegments.set(segIdx, res.text.trim())
          const item = this.segmentViews.get(segIdx)
          if (item) {
            item.status = 'done'
            item.text = res.text.trim()
          }
        }
        this.emit()
        this.pumpQueue(myGen)
      })
      .catch(() => {
        if (myGen !== this.generation || this.uploadsHalted) return
        this.inFlightCount = Math.max(0, this.inFlightCount - 1)
        this.haltSegmentedUploads(myGen, 'NETWORK_ERROR', '语音转写连接异常，请稍后重试。', job.segment.segmentIndex)
      })
  }

  private tryCompleteFinishing(myGen: number): void {
    if (myGen !== this.generation || !this.finishRequested || this.uploadsHalted) return
    if (this.inFlightCount > 0 || this.pendingQueue.length > 0 || this.pendingTailSegment !== null) return

    const finalText = this.collectAllRecognizedTextInOrder()
    const merged = this.mergeTextIntoOriginalSessionOnce(finalText)
    const notice = merged
      ? '听写结果已插入草稿，保留了原有内容与附件。'
      : '本次未识别到可插入的语音内容。'
    this.resetInternalState(notice)
    this.emit()
    this.resolveAllFinishWaiters({ ok: true, merged })
  }

  /**
   * 显式开始一次录音（按当前模式绑定会话、角色、连接与草稿插入点，不后台监听）。
   */
  async start(options?: {
    selection?: { start: number; end: number }
  }): Promise<{ ok: true } | { ok: false; error: string }> {
    const myGen = ++this.generation
    const prevRecId = this.recordingId
    const prevScope = this.scope
    if (prevRecId) {
      void this.cancelAsr({
        recordingId: prevRecId,
        sessionId: prevScope?.sessionId,
        roleId: prevScope?.roleId,
        kind: 'asr',
      }).catch(() => undefined)
    }

    const active = this.getActiveContext()
    this.resetInternalState(null)
    this.mode = active.mode
    this.scope = { ...active }
    this.recordingId = `rec-${myGen}-${this.now()}`
    this.anchor = {
      initialDraft: this.getCurrentDraft(),
      selection: options?.selection ? { ...options.selection } : undefined,
    }

    const isSegmented = active.mode === 'segmented'
    const startRes = await this.recorder.start({
      mode: active.mode,
      skipWholeBuffer: isSegmented,
      onMonoChunk: isSegmented
        ? (mono, elapsedSec) => {
            if (myGen !== this.generation || this.phase !== 'recording') return
            this.elapsedSec = elapsedSec
            const emitted = this.segmenter.push(mono)
            for (const seg of emitted) {
              this.enqueueSegment(myGen, seg)
            }
          }
        : undefined,
      onLimitReached: (elapsedSec) => {
        if (myGen !== this.generation) return
        this.handleDurationLimitReached(myGen, elapsedSec)
      },
    })

    if (myGen !== this.generation) {
      return { ok: false, error: '录音已取消。' }
    }
    if (!startRes.ok) {
      this.phase = 'error'
      this.errorCode = startRes.code
      this.errorMessage = startRes.message
      this.emit()
      return { ok: false, error: startRes.message }
    }

    this.phase = 'recording'
    this.noticeMessage = isSegmented
      ? '边说边转中，停顿后将逐句显示预览，可继续编辑草稿或随时取消。'
      : '录音中，结束后将整段转写，可继续编辑草稿或随时取消。'
    this.emit()
    return { ok: true }
  }

  private handleDurationLimitReached(myGen: number, elapsedSec: number): void {
    if (myGen !== this.generation || this.uploadsHalted) return
    this.reachedDurationLimit = true
    this.elapsedSec = elapsedSec

    if (this.mode === 'whole') {
      const snap = this.recorder.getSnapshot()
      if (snap.pendingWav) {
        this.pendingWholePayload = snap.pendingWav
        this.phase = 'awaiting-tail-confirm'
        this.noticeMessage = '已达 2 分钟录音上限，已停止采集，请确认上传转写或放弃。'
        this.emit()
      } else {
        this.phase = 'error'
        this.errorCode = snap.errorCode ?? 'AUDIO_INVALID'
        this.errorMessage = snap.errorMessage ?? '未录到有效语音，请重新录制。'
        this.emit()
      }
      return
    }

    // 分段模式到 120s 时限：停止采集，尚未上传的尾段交由用户确认，不自动上传
    const tail = this.segmenter.flushRemaining()
    if (tail) {
      this.pendingTailSegment = tail
      this.phase = 'awaiting-tail-confirm'
      this.noticeMessage = '已达 2 分钟上限并停止采集，尚未上传的尾段等待你确认上传或放弃。'
      this.emit()
      return
    }

    // 若 120s 到达前最后一句已因停顿上传完毕且无剩余尾段，等待在途请求结束后合并一次
    this.phase = 'finishing'
    this.finishRequested = true
    this.noticeMessage = '已达 2 分钟上限并停止采集，正在收尾最后一段…'
    this.emit()
    this.tryCompleteFinishing(myGen)
  }

  /**
   * 主动结束录音：
   * - 边说边转模式：停止采集，仅冲刷并上传剩余尾段语音，待所有分段完成后按序合并一次到原会话草稿；
   * - 结束后转写模式：停止采集并编码整段 WAV，提交一次转写并合并到原会话草稿。
   */
  async finish(): Promise<{ ok: boolean; merged?: boolean; error?: string }> {
    if (this.phase !== 'recording') {
      return { ok: false, error: '当前未在录音中。' }
    }
    const myGen = this.generation

    if (this.mode === 'whole') {
      const encoded = await this.recorder.stopAndEncode()
      if (myGen !== this.generation) {
        return { ok: false, error: '录音已取消。' }
      }
      if (!encoded.ok) {
        this.phase = 'error'
        this.errorCode = encoded.code
        this.errorMessage = encoded.message
        this.emit()
        return { ok: false, error: encoded.message }
      }
      return this.submitWholeWav(myGen, encoded.payload)
    }

    await this.recorder.stopCaptureOnly()
    if (myGen !== this.generation || this.uploadsHalted) {
      return { ok: false, error: this.errorMessage ?? '录音已取消。' }
    }

    this.phase = 'finishing'
    this.finishRequested = true
    const tail = this.segmenter.flushRemaining()
    if (tail) {
      this.enqueueSegment(myGen, tail)
    }
    if (myGen !== this.generation || this.uploadsHalted) {
      return { ok: false, error: this.errorMessage ?? '分段转写中断。' }
    }

    if (this.inFlightCount === 0 && this.pendingQueue.length === 0) {
      const finalText = this.collectAllRecognizedTextInOrder()
      const merged = this.mergeTextIntoOriginalSessionOnce(finalText)
      const notice = merged
        ? '听写结果已插入草稿，保留了原有内容与附件。'
        : '本次未识别到可插入的语音内容。'
      this.resetInternalState(notice)
      this.emit()
      return { ok: true, merged }
    }

    this.noticeMessage = '正在完成剩余片段转写…'
    this.emit()
    return new Promise((resolve) => {
      this.finishWaiters.push(resolve)
    })
  }

  private async submitWholeWav(
    myGen: number,
    payload: RecordedWavPayload,
  ): Promise<{ ok: boolean; merged?: boolean; error?: string }> {
    if (!this.scope || !this.recordingId) {
      return { ok: false, error: '录音上下文已失效。' }
    }
    this.phase = 'finishing'
    this.pendingWholePayload = null
    this.inFlightCount = 1
    this.noticeMessage = '正在转写整段录音，可随时取消。'
    this.emit()

    const req: SpeechAsrRequest = {
      taskId: `${this.recordingId}-whole`,
      sessionId: this.scope.sessionId,
      roleId: this.scope.roleId,
      recordingId: this.recordingId,
      mode: 'whole',
      wavBytes: payload.wavBytes,
      ...(this.scope.connectionId ? { connectionId: this.scope.connectionId } : {}),
    }

    try {
      const res = await this.transcribe(req)
      if (myGen !== this.generation) {
        return { ok: false, error: '语音转写已取消。' }
      }
      this.inFlightCount = 0
      if (!res.ok) {
        if (res.code === 'CANCELLED') {
          this.resetInternalState('已取消转写，原草稿未改动。')
          this.emit()
          return { ok: false, error: '已取消转写。' }
        }
        this.phase = 'error'
        this.errorCode = res.code
        this.errorMessage = res.error
        this.emit()
        return { ok: false, error: res.error }
      }
      const merged = this.mergeTextIntoOriginalSessionOnce(res.text)
      this.resetInternalState(merged ? '转写已插入草稿，保留了原有内容与附件。' : '未识别到有效文字。')
      this.emit()
      return { ok: true, merged }
    } catch {
      if (myGen !== this.generation) {
        return { ok: false, error: '语音转写已取消。' }
      }
      this.inFlightCount = 0
      this.phase = 'error'
      this.errorCode = 'NETWORK_ERROR'
      this.errorMessage = '无法连接到 DeepSeek 语音识别服务，请稍后重试。'
      this.emit()
      return { ok: false, error: this.errorMessage }
    }
  }

  /**
   * 到达 2 分钟上限后，用户确认上传待确认尾段（分段模式）或整段录音（整段模式）。
   */
  async confirmTailUpload(): Promise<{ ok: boolean; merged?: boolean; error?: string }> {
    if (this.phase !== 'awaiting-tail-confirm') {
      return { ok: false, error: '当前没有待确认上传的音频。' }
    }
    const myGen = this.generation

    if (this.mode === 'whole' && this.pendingWholePayload) {
      const payload = this.pendingWholePayload
      this.pendingWholePayload = null
      return this.submitWholeWav(myGen, payload)
    }

    if (this.mode === 'segmented' && this.pendingTailSegment) {
      const tail = this.pendingTailSegment
      this.pendingTailSegment = null
      this.phase = 'finishing'
      this.finishRequested = true
      this.enqueueSegment(myGen, tail)
      if (myGen !== this.generation || this.uploadsHalted) {
        return { ok: false, error: this.errorMessage ?? '尾段上传中断。' }
      }
      if (this.inFlightCount === 0 && this.pendingQueue.length === 0) {
        const finalText = this.collectAllRecognizedTextInOrder()
        const merged = this.mergeTextIntoOriginalSessionOnce(finalText)
        this.resetInternalState(merged ? '含尾段的听写结果已插入草稿。' : '未识别到可插入内容。')
        this.emit()
        return { ok: true, merged }
      }
      this.noticeMessage = '正在转写确认后的尾段…'
      this.emit()
      return new Promise((resolve) => {
        this.finishWaiters.push(resolve)
      })
    }

    return { ok: false, error: '当前没有待确认上传的音频。' }
  }

  /**
   * 到达 2 分钟上限后，放弃未上传尾段，仅将前面已识别结果合并进草稿（不上传尾段、不产生尾段费用）。
   */
  async discardTailAndInsertRecognized(): Promise<{ ok: boolean; merged?: boolean }> {
    if (this.phase !== 'awaiting-tail-confirm') return { ok: false }
    const myGen = this.generation
    this.pendingTailSegment = null
    this.pendingWholePayload = null

    if (this.mode === 'whole') {
      await this.cancel('已放弃超时录音，未上传计费。')
      return { ok: true, merged: false }
    }

    this.phase = 'finishing'
    this.finishRequested = true
    if (this.inFlightCount === 0 && this.pendingQueue.length === 0) {
      const text = this.collectAllRecognizedTextInOrder()
      const merged = this.mergeTextIntoOriginalSessionOnce(text)
      this.resetInternalState(merged ? '已放弃尾段，并将前面已识别内容插入草稿。' : '已放弃尾段，原草稿未改动。')
      this.emit()
      return { ok: true, merged }
    }
    this.noticeMessage = '已放弃尾段，正在等待前面已完成片段收尾…'
    this.emit()
    return new Promise((resolve) => {
      this.finishWaiters.push(resolve)
    })
  }

  /**
   * 部分失败（断网/限流/队列超限）后，用户显式选择插入已识别的稳定部分。
   */
  insertPartialAndReset(): { merged: boolean } {
    if (this.phase !== 'partial-failed') return { merged: false }
    const recognized = this.collectAllRecognizedTextInOrder()
    const merged = this.mergeTextIntoOriginalSessionOnce(recognized)
    this.resetInternalState(merged ? '已插入前面识别出的内容，未完成部分未自动重传。' : '没有可插入的已识别内容。')
    this.emit()
    return { merged }
  }

  /**
   * 随时取消当前听写：只清空本次听写预览与待发队列，中止采集与在途请求，绝不改动用户草稿与附件。
   */
  async cancel(notice = '已取消本次听写并清空预览，原草稿与附件未改动。'): Promise<void> {
    this.generation += 1
    const prevRecId = this.recordingId
    const prevScope = this.scope
    this.resetInternalState(notice)
    this.emit()
    this.resolveAllFinishWaiters({ ok: false, error: notice })

    await this.recorder.cancel().catch(() => undefined)
    if (prevRecId) {
      await this.cancelAsr({
        recordingId: prevRecId,
        sessionId: prevScope?.sessionId,
        roleId: prevScope?.roleId,
        kind: 'asr',
      }).catch(() => undefined)
    }
  }

  /**
   * 切换会话、角色、连接或模式、撤销授权或卸载时的统一强制清理入口。
   */
  async handleContextChange(reason: DictationContextChangeReason): Promise<void> {
    const wasActive = this.phase !== 'idle' || this.recordingId !== null
    this.generation += 1
    const prevRecId = this.recordingId
    const prevScope = this.scope

    const reasonText: Record<DictationContextChangeReason, string> = {
      'session-changed': '已切换会话，已停止听写并清空待发队列。',
      'role-changed': '已切换伙伴，已停止听写并清空待发队列。',
      'connection-changed': '语音连接已变更，已停止听写并清空待发队列。',
      'mode-changed': '转写模式已切换，已停止旧听写并清空待发队列。',
      'consent-revoked': '已撤销云端语音授权，已停止听写并清空待发队列。',
      unmount: '',
    }

    this.resetInternalState(wasActive && reason !== 'unmount' ? reasonText[reason] : null)
    this.emit()
    this.resolveAllFinishWaiters({ ok: false, error: reasonText[reason] || '已中止听写。' })

    await this.recorder.cancel().catch(() => undefined)
    if (prevRecId) {
      await this.cancelAsr({
        recordingId: prevRecId,
        sessionId: prevScope?.sessionId,
        roleId: prevScope?.roleId,
        kind: 'asr',
      }).catch(() => undefined)
    }
  }
}
