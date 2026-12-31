/**
 * 主进程独立 DeepSeek 语音服务（ASR 语音转写 + 流式 PCM TTS 合成）。
 *
 * 背景：聊天朗读此前仅靠浏览器 speechSynthesis，麦克风无真实语音后端。
 *       语音服务需复用 DeepSeek 官方连接但与主对话模型路由解耦，确保切换聊天模型不改变语音连接。
 * 设计意图：
 * - 所有凭据装配只经 `loadDeepSeekSpeechConfig`，固定直连 `https://api.deepseek.com`；
 * - 严格对齐官方文档协议：
 *   * ASR：POST multipart/form-data 至 `/v1/tools/asr`，仅传 `file` 字段（不传 `language`），响应读取 `text`；
 *   * TTS：POST JSON `{ text, voice_id, format: 'pcm' }` 至 `/v1/tools/tts`（`voice_id` 仅 `stella` 海星 / `tide` 暗潮），
 *     计费字数汉字计 2 其余计 1 上限 10,000 且请求体 ≤ 64 KiB，按块流式吐出 24kHz signed 16-bit LE mono PCM；
 * - 任务在进入 `loadSettings` / `loadCredential` 任何 `await` 前即登记进 `activeTasks`，
 *   确保等待凭据/权限期间收到的取消请求同样立即生效且零网络请求发出；
 * - 强制 `redirect: 'manual'` 拒绝任意 3xx 重定向；支持 `onEvent` 返回 Promise 实现流读取背压；
 * - 音频只在内存中处理，零落盘、零自动重试、零静默切换，日志绝不输出密钥、音频、原文或转写文本。
 * 关键约束：
 * - 任何云端 ASR / TTS / 试听调用前均核验对应开关与显式知情授权；
 * - 禁止静默吞错或将内部堆栈、URL 凭据暴露到对外错误文案。
 */

import {
  DEEPSEEK_ASR_URL,
  DEEPSEEK_SPEECH_ORIGIN,
  DEEPSEEK_TTS_URL,
  isValidDeepSeekSpeechVoice,
  isValidSpeechInputMode,
  resolveCompanionSpeechVoice,
  SPEECH_ASR_MAX_BYTES,
  SPEECH_ASR_MAX_DURATION_SEC,
  SPEECH_MAX_CONCURRENT_ASR,
  SPEECH_MAX_CONCURRENT_ASR_SEGMENTED,
  SPEECH_MAX_CONCURRENT_TTS,
  SPEECH_REQUEST_TIMEOUT_MS,
  SPEECH_SEGMENT_MAX_COUNT,
  SPEECH_TTS_FORMAT,
  SPEECH_TTS_MIME_TYPE,
  SPEECH_TTS_PCM_BITS_PER_SAMPLE,
  SPEECH_TTS_PCM_CHANNELS,
  SPEECH_TTS_PCM_SAMPLE_RATE,
  validateDeepSeekTtsPayload,
  validateMonoPcm16Wav,
  type DeepSeekSpeechVoiceId,
  type SpeechAsrRequest,
  type SpeechAsrResult,
  type SpeechCancelInput,
  type SpeechCancelResult,
  type SpeechConfigStatus,
  type SpeechErrorCode,
  type SpeechInputMode,
  type SpeechTtsRequest,
  type SpeechTtsResult,
  type SpeechTtsStreamEvent,
} from '../../../src/shared/speech'
import {
  loadDeepSeekSpeechConfig,
  loadDeepSeekSpeechStatus,
  type DeepSeekSpeechCredentialResolution,
} from '../llm/aux-config'
import * as settingsStore from '../storage/settings-store'
import type { AppSettings } from '../storage/settings-store'
import { createLogger } from '../utils/logger'

const log = createLogger('SpeechService')

const MAX_TASK_ID_LENGTH = 128
const MAX_SESSION_ID_LENGTH = 128
const MAX_TTS_RESPONSE_BYTES = 32 * 1024 * 1024
const MAX_ASR_JSON_BYTES = 2 * 1024 * 1024
const RECORDING_LEDGER_TTL_MS = 10 * 60 * 1000
const MAX_RECORDING_LEDGER_ENTRIES = 128

export interface SpeechTaskContext {
  windowId: number
  isActive: () => boolean
}

interface ActiveSpeechTask {
  taskId: string
  sessionId: string
  roleId?: string
  recordingId?: string
  mode?: SpeechInputMode
  segmentIndex?: number
  windowId: number
  kind: 'asr' | 'tts'
  controller: AbortController
  cancelled: boolean
  timedOut: boolean
}

interface RecordingLedgerEntry {
  windowId: number
  sessionId: string
  roleId: string
  recordingId: string
  connectionId?: string
  submittedSegments: Set<number>
  cumulativeDurationSec: number
  cumulativeBytes: number
  cancelled: boolean
  lastTouchedAt: number
}

export interface DeepSeekSpeechServiceDeps {
  fetchImpl?: typeof fetch
  loadCredential?: (options?: { connectionId?: string }) => Promise<DeepSeekSpeechCredentialResolution>
  loadStatus?: () => Promise<SpeechConfigStatus>
  loadSettings?: () => Promise<
    Pick<
      AppSettings,
      | 'speechInputEnabled'
      | 'speechInputCloudConsent'
      | 'speechTtsMode'
      | 'speechTtsCloudConsent'
      | 'speechAutoReadEnabled'
      | 'speechAutoReadConsent'
      | 'speechDefaultVoice'
      | 'speechVoiceByRole'
    > & Partial<Pick<AppSettings, 'speechInputMode' | 'speechInputSegmentedConsent'>>
  >
  timeoutMs?: number
  now?: () => number
}

function isValidOpaqueId(value: unknown, maxLen: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= maxLen
}

function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined
  const seconds = Number(headerValue.trim())
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(Math.round(seconds * 1000), 300_000)
  }
  const timestamp = Date.parse(headerValue)
  if (Number.isFinite(timestamp)) {
    const delta = timestamp - Date.now()
    if (delta > 0) return Math.min(delta, 300_000)
  }
  return undefined
}

function isRedirectResponse(response: Response): boolean {
  if (response.type === 'opaqueredirect') return true
  if (response.status >= 300 && response.status < 400) return true
  if (response.url) {
    try {
      const parsed = new URL(response.url)
      if (parsed.origin !== DEEPSEEK_SPEECH_ORIGIN) return true
    } catch {
      return true
    }
  }
  return false
}

function mapCredentialFailure(resolution: Extract<DeepSeekSpeechCredentialResolution, { ok: false }>): {
  code: SpeechErrorCode
  error: string
} {
  if (resolution.reason === 'unselected' || resolution.reason === 'not-found') {
    return { code: 'UNCONFIGURED', error: resolution.error }
  }
  if (resolution.reason === 'missing-api-key') {
    return { code: 'MISSING_API_KEY', error: resolution.error }
  }
  return { code: 'NON_OFFICIAL_CONNECTION', error: resolution.error }
}

function mapHttpError(status: number, retryAfterHeader: string | null): {
  code: SpeechErrorCode
  error: string
  retryable: boolean
  retryAfterMs?: number
} {
  if (status === 401 || status === 403) {
    return {
      code: 'AUTH_ERROR',
      error: 'DeepSeek 官方连接凭据无效或无语音权限，请检查连接配置。',
      retryable: false,
    }
  }
  if (status === 429) {
    const retryAfterMs = parseRetryAfterMs(retryAfterHeader)
    return {
      code: 'RATE_LIMITED',
      error: 'DeepSeek 语音服务请求过于频繁，请稍后再试。',
      retryable: true,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    }
  }
  if (status >= 500) {
    return {
      code: 'UPSTREAM_ERROR',
      error: 'DeepSeek 语音服务暂时不可用，请稍后重试。',
      retryable: true,
    }
  }
  return {
    code: 'UPSTREAM_ERROR',
    error: 'DeepSeek 语音接口拒绝了当前请求，请检查配置或内容后重试。',
    retryable: false,
  }
}

/**
 * 严格按 DeepSeek ASR 官方响应结构读取顶层 `text` 字段（{ request_id, text, duration_ms }）。
 */
function extractAsrResponseText(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const record = payload as Record<string, unknown>
  return typeof record.text === 'string' ? record.text.trim() : null
}

async function readResponseTextBounded(response: Response, maxBytes: number): Promise<string | null> {
  if (!response.body) {
    const text = await response.text()
    return Buffer.byteLength(text, 'utf8') <= maxBytes ? text : null
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8')
}

export class DeepSeekSpeechService {
  private readonly fetchImpl: typeof fetch
  private readonly loadCredential: NonNullable<DeepSeekSpeechServiceDeps['loadCredential']>
  private readonly loadStatus: NonNullable<DeepSeekSpeechServiceDeps['loadStatus']>
  private readonly loadSettings: NonNullable<DeepSeekSpeechServiceDeps['loadSettings']>
  private readonly timeoutMs: number
  private readonly now: () => number
  private readonly activeTasks = new Map<string, ActiveSpeechTask>()
  private readonly recordingLedger = new Map<string, RecordingLedgerEntry>()

  constructor(deps: DeepSeekSpeechServiceDeps = {}) {
    this.fetchImpl = deps.fetchImpl ?? fetch
    this.loadCredential = deps.loadCredential ?? ((opts) => loadDeepSeekSpeechConfig(opts))
    this.loadStatus = deps.loadStatus ?? (() => loadDeepSeekSpeechStatus())
    this.loadSettings = deps.loadSettings ?? (() => settingsStore.getAllSettings())
    this.timeoutMs = deps.timeoutMs ?? SPEECH_REQUEST_TIMEOUT_MS
    this.now = deps.now ?? (() => Date.now())
  }

  async getConfigStatus(): Promise<SpeechConfigStatus> {
    return this.loadStatus()
  }

  getActiveTaskCount(): number {
    return this.activeTasks.size
  }

  private ledgerKey(windowId: number, recordingId: string): string {
    return `${windowId}:${recordingId}`
  }

  private pruneRecordingLedger(): void {
    if (this.recordingLedger.size <= MAX_RECORDING_LEDGER_ENTRIES / 2) return
    const nowMs = this.now()
    const activeRecordingKeys = new Set<string>()
    for (const task of this.activeTasks.values()) {
      if (task.recordingId) activeRecordingKeys.add(this.ledgerKey(task.windowId, task.recordingId))
    }
    for (const [key, entry] of this.recordingLedger.entries()) {
      if (activeRecordingKeys.has(key)) continue
      if (nowMs - entry.lastTouchedAt > RECORDING_LEDGER_TTL_MS || this.recordingLedger.size > MAX_RECORDING_LEDGER_ENTRIES) {
        this.recordingLedger.delete(key)
      }
    }
  }

  private registerTask(task: ActiveSpeechTask): boolean {
    if (this.activeTasks.has(task.taskId)) return false
    if (task.kind === 'tts') {
      let ttsCount = 0
      for (const existing of this.activeTasks.values()) {
        if (existing.windowId === task.windowId && existing.kind === 'tts' && !existing.cancelled) {
          ttsCount += 1
        }
      }
      if (ttsCount >= SPEECH_MAX_CONCURRENT_TTS) return false
      this.activeTasks.set(task.taskId, task)
      return true
    }

    const activeAsr: ActiveSpeechTask[] = []
    for (const existing of this.activeTasks.values()) {
      if (existing.windowId === task.windowId && existing.kind === 'asr' && !existing.cancelled) {
        activeAsr.push(existing)
      }
    }

    if (task.mode === 'segmented') {
      if (activeAsr.length >= SPEECH_MAX_CONCURRENT_ASR_SEGMENTED) return false
      for (const existing of activeAsr) {
        if (
          existing.mode !== 'segmented'
          || existing.recordingId !== task.recordingId
          || existing.sessionId !== task.sessionId
          || existing.roleId !== task.roleId
        ) {
          return false
        }
      }
      this.activeTasks.set(task.taskId, task)
      return true
    }

    if (activeAsr.length >= SPEECH_MAX_CONCURRENT_ASR) return false
    this.activeTasks.set(task.taskId, task)
    return true
  }

  private releaseTask(task: ActiveSpeechTask): void {
    if (this.activeTasks.get(task.taskId) === task) {
      this.activeTasks.delete(task.taskId)
    }
  }

  cancel(windowId: number, input?: SpeechCancelInput): SpeechCancelResult {
    const targetKind = input?.kind ?? 'all'
    const targetTaskId = input?.taskId?.trim()
    const targetSessionId = input?.sessionId?.trim()
    const targetRoleId = input?.roleId?.trim()
    const targetRecordingId = input?.recordingId?.trim()
    const cancelledTaskIds: string[] = []
    const cancelledRecordings = new Set<string>()

    for (const [id, task] of this.activeTasks.entries()) {
      if (task.windowId !== windowId) continue
      if (targetKind !== 'all' && task.kind !== targetKind) continue
      if (targetTaskId && task.taskId !== targetTaskId) continue
      if (targetSessionId && task.sessionId !== targetSessionId) continue
      if (targetRoleId && task.roleId !== targetRoleId) continue
      if (targetRecordingId && task.recordingId !== targetRecordingId) continue
      task.cancelled = true
      task.controller.abort()
      this.activeTasks.delete(id)
      cancelledTaskIds.push(task.taskId)
      if (task.recordingId) cancelledRecordings.add(task.recordingId)
    }

    // 同步标记录音账本为已取消（含取消到达早于迟到分段 IPC 的墓碑），阻断同一录音后续迟到段进入云端
    if (targetKind === 'all' || targetKind === 'asr') {
      const nowMs = this.now()
      for (const entry of this.recordingLedger.values()) {
        if (entry.windowId !== windowId) continue
        if (targetRecordingId && entry.recordingId !== targetRecordingId) continue
        if (targetSessionId && entry.sessionId !== targetSessionId) continue
        if (targetRoleId && entry.roleId !== targetRoleId) continue
        if (targetTaskId && !targetRecordingId && !cancelledRecordings.has(entry.recordingId)) continue
        entry.cancelled = true
        entry.lastTouchedAt = nowMs
      }
      if (targetRecordingId) {
        const key = this.ledgerKey(windowId, targetRecordingId)
        if (!this.recordingLedger.has(key)) {
          this.recordingLedger.set(key, {
            windowId,
            sessionId: targetSessionId || '',
            roleId: targetRoleId || '',
            recordingId: targetRecordingId,
            submittedSegments: new Set<number>(),
            cumulativeDurationSec: 0,
            cumulativeBytes: 0,
            cancelled: true,
            lastTouchedAt: nowMs,
          })
        }
      }
    }

    if (cancelledTaskIds.length > 0) {
      log.info('Speech tasks cancelled', { count: cancelledTaskIds.length, kind: targetKind })
    }
    return { ok: true, cancelledTaskIds }
  }

  cancelAllForWindow(windowId: number): string[] {
    return this.cancel(windowId, { kind: 'all' }).cancelledTaskIds
  }

  /** 撤销授权、关闭语音开关、切换模式或变更绑定连接时跨窗口立即中止对应在途请求（含等待凭据/权限阶段）。 */
  cancelAllByKind(kind: 'asr' | 'tts' | 'all'): string[] {
    const cancelledTaskIds: string[] = []
    for (const [id, task] of this.activeTasks.entries()) {
      if (kind !== 'all' && task.kind !== kind) continue
      task.cancelled = true
      task.controller.abort()
      this.activeTasks.delete(id)
      cancelledTaskIds.push(task.taskId)
    }
    if (kind === 'all' || kind === 'asr') {
      const nowMs = this.now()
      for (const entry of this.recordingLedger.values()) {
        entry.cancelled = true
        entry.lastTouchedAt = nowMs
      }
    }
    if (cancelledTaskIds.length > 0) {
      log.info('Speech tasks cancelled globally', { count: cancelledTaskIds.length, kind })
    }
    return cancelledTaskIds
  }

  shutdown(): void {
    for (const task of this.activeTasks.values()) {
      task.cancelled = true
      task.controller.abort()
    }
    this.activeTasks.clear()
    this.recordingLedger.clear()
  }

  async transcribe(ctx: SpeechTaskContext, req: SpeechAsrRequest): Promise<SpeechAsrResult> {
    const startedAt = this.now()
    const taskId = typeof req?.taskId === 'string' ? req.taskId.trim() : ''
    const sessionId = typeof req?.sessionId === 'string' ? req.sessionId.trim() : ''
    const roleId = typeof req?.roleId === 'string' ? req.roleId.trim() : undefined
    const recordingId = typeof req?.recordingId === 'string' ? req.recordingId.trim() : undefined
    const segmentIndex = typeof req?.segmentIndex === 'number' ? req.segmentIndex : undefined
    const requestedMode: SpeechInputMode | null = req?.mode === undefined
      ? 'whole'
      : isValidSpeechInputMode(req.mode)
        ? req.mode
        : null

    const metaFields = {
      ...(requestedMode ? { mode: requestedMode } : {}),
      ...(roleId ? { roleId } : {}),
      ...(recordingId ? { recordingId } : {}),
      ...(segmentIndex !== undefined ? { segmentIndex } : {}),
    }

    const fail = (
      code: SpeechErrorCode,
      error: string,
      extra?: { retryable?: boolean; retryAfterMs?: number },
    ): SpeechAsrResult => ({
      ok: false,
      taskId,
      sessionId,
      ...metaFields,
      code,
      error,
      ...extra,
    })

    if (!requestedMode) {
      return fail('INVALID_INPUT', '语音转写模式无效。')
    }
    if (!isValidOpaqueId(taskId, MAX_TASK_ID_LENGTH) || !isValidOpaqueId(sessionId, MAX_SESSION_ID_LENGTH)) {
      return fail('INVALID_INPUT', '语音识别请求缺少有效的会话或任务标识。')
    }
    if (roleId !== undefined && !isValidOpaqueId(roleId, MAX_TASK_ID_LENGTH)) {
      return fail('INVALID_INPUT', '语音识别请求的角色标识无效。')
    }
    if (recordingId !== undefined && !isValidOpaqueId(recordingId, MAX_TASK_ID_LENGTH)) {
      return fail('INVALID_INPUT', '语音识别请求的录音任务标识无效。')
    }
    if (requestedMode === 'segmented') {
      if (!recordingId || !roleId) {
        return fail('INVALID_INPUT', '分段转写请求必须绑定角色与录音任务标识。')
      }
      if (
        segmentIndex === undefined
        || !Number.isInteger(segmentIndex)
        || segmentIndex < 0
        || segmentIndex >= SPEECH_SEGMENT_MAX_COUNT
      ) {
        return fail('INVALID_INPUT', '分段转写请求缺少合法的分段序号。')
      }
    }
    if (!ctx.isActive()) {
      return fail('CANCELLED', '语音识别已取消。')
    }

    const wavBytes = req.wavBytes instanceof Uint8Array
      ? req.wavBytes
      : ArrayBuffer.isView(req.wavBytes)
        ? new Uint8Array(
            (req.wavBytes as ArrayBufferView).buffer,
            (req.wavBytes as ArrayBufferView).byteOffset,
            (req.wavBytes as ArrayBufferView).byteLength,
          )
        : null

    if (!wavBytes) {
      return fail('INVALID_AUDIO', '音频数据格式无效，需要单声道 16 位 PCM WAV。')
    }
    const wavCheck = validateMonoPcm16Wav(wavBytes)
    if (!wavCheck.ok) {
      const code: SpeechErrorCode =
        wavCheck.code === 'FILE_TOO_LARGE'
          ? 'AUDIO_TOO_LARGE'
          : wavCheck.code === 'DURATION_TOO_LONG'
            ? 'AUDIO_TOO_LONG'
            : 'INVALID_AUDIO'
      return fail(code, wavCheck.error)
    }

    // 分段模式在登记任务前先完成账本归属、去重（每段最多写入一次）与累计 120s / 8 MiB 校验
    let ledgerEntry: RecordingLedgerEntry | null = null
    let segmentReserved = false
    if (requestedMode === 'segmented' && recordingId && roleId && segmentIndex !== undefined) {
      this.pruneRecordingLedger()
      const key = this.ledgerKey(ctx.windowId, recordingId)
      const existing = this.recordingLedger.get(key)
      if (existing) {
        if (existing.cancelled) {
          return fail('CANCELLED', '当前录音任务已取消，已拦截迟到分段请求。')
        }
        if (existing.sessionId !== sessionId || existing.roleId !== roleId) {
          return fail('INVALID_INPUT', '分段归属与原会话或角色不一致，已阻止提交。')
        }
        if (existing.connectionId && req.connectionId && existing.connectionId !== req.connectionId.trim()) {
          return fail('INVALID_INPUT', '录音期间语音连接已变更，已阻止旧连接分段请求。')
        }
        if (existing.submittedSegments.has(segmentIndex)) {
          return fail('DUPLICATE_SEGMENT', '该语音分段已提交，每段最多写入一次。')
        }
        if (existing.cumulativeDurationSec + wavCheck.durationSec > SPEECH_ASR_MAX_DURATION_SEC + 1e-6) {
          return fail('AUDIO_TOO_LONG', `本次录音累计时长超过 ${SPEECH_ASR_MAX_DURATION_SEC} 秒上限，已拦截继续上传。`)
        }
        if (existing.cumulativeBytes + wavBytes.byteLength > SPEECH_ASR_MAX_BYTES) {
          return fail('AUDIO_TOO_LARGE', '本次录音累计音频体积超过 8 MiB 上限，已拦截继续上传。')
        }
        ledgerEntry = existing
      } else {
        ledgerEntry = {
          windowId: ctx.windowId,
          sessionId,
          roleId,
          recordingId,
          connectionId: req.connectionId?.trim() || undefined,
          submittedSegments: new Set<number>(),
          cumulativeDurationSec: 0,
          cumulativeBytes: 0,
          cancelled: false,
          lastTouchedAt: startedAt,
        }
      }
    }

    // 必须在进入任何 await（设置/凭据读取）之前登记任务，确保等待阶段触发的取消立即生效。
    const task: ActiveSpeechTask = {
      taskId,
      sessionId,
      roleId,
      recordingId,
      mode: requestedMode,
      segmentIndex,
      windowId: ctx.windowId,
      kind: 'asr',
      controller: new AbortController(),
      cancelled: false,
      timedOut: false,
    }
    if (!this.registerTask(task)) {
      return fail('CONCURRENCY_LIMIT', '当前已有正在进行的语音转写任务，请等待完成或先取消。')
    }

    // 原子占位段序号与累计配额，防止并发同段重复上传绕过校验
    if (ledgerEntry && recordingId && segmentIndex !== undefined) {
      this.recordingLedger.set(this.ledgerKey(ctx.windowId, recordingId), ledgerEntry)
      ledgerEntry.submittedSegments.add(segmentIndex)
      ledgerEntry.cumulativeDurationSec += wavCheck.durationSec
      ledgerEntry.cumulativeBytes += wavBytes.byteLength
      ledgerEntry.lastTouchedAt = startedAt
      segmentReserved = true
    }

    const rollbackPreFetchReservation = () => {
      if (!segmentReserved || !ledgerEntry || segmentIndex === undefined) return
      ledgerEntry.submittedSegments.delete(segmentIndex)
      ledgerEntry.cumulativeDurationSec = Math.max(0, ledgerEntry.cumulativeDurationSec - wavCheck.durationSec)
      ledgerEntry.cumulativeBytes = Math.max(0, ledgerEntry.cumulativeBytes - wavBytes.byteLength)
      segmentReserved = false
    }

    let timer: ReturnType<typeof setTimeout> | null = null

    try {
      const storedSettings = await this.loadSettings()
      if (task.cancelled || !ctx.isActive() || ledgerEntry?.cancelled) {
        rollbackPreFetchReservation()
        return fail('CANCELLED', '语音识别已取消。')
      }

      // 主进程复核模式与独立授权：已有整段授权严禁代替分段授权
      const storedMode: SpeechInputMode | null = storedSettings.speechInputMode === undefined
        ? 'whole'
        : isValidSpeechInputMode(storedSettings.speechInputMode)
          ? storedSettings.speechInputMode
          : null
      if (!storedMode || storedMode !== requestedMode) {
        rollbackPreFetchReservation()
        return fail('MODE_MISMATCH', '当前语音转写模式已切换，已阻止旧模式请求。')
      }

      if (storedSettings.speechInputEnabled !== 'true') {
        rollbackPreFetchReservation()
        return fail('CONSENT_REQUIRED', '语音输入尚未开启，已阻止发送请求。')
      }
      if (requestedMode === 'segmented') {
        if (storedSettings.speechInputSegmentedConsent !== 'true') {
          rollbackPreFetchReservation()
          return fail('CONSENT_REQUIRED', '尚未确认「边说边转」分段上传与按段计费授权，已阻止发送请求。')
        }
      } else if (storedSettings.speechInputCloudConsent !== 'true') {
        rollbackPreFetchReservation()
        return fail('CONSENT_REQUIRED', '尚未确认云端转写与计费授权，已阻止发送请求。')
      }

      const credential = await this.loadCredential(req.connectionId ? { connectionId: req.connectionId } : undefined)
      if (task.cancelled || !ctx.isActive() || ledgerEntry?.cancelled) {
        rollbackPreFetchReservation()
        return fail('CANCELLED', '语音识别已取消。')
      }
      if (!credential.ok) {
        rollbackPreFetchReservation()
        const mapped = mapCredentialFailure(credential)
        return fail(mapped.code, mapped.error)
      }
      if (ledgerEntry) {
        if (ledgerEntry.connectionId && ledgerEntry.connectionId !== credential.config.connectionId) {
          rollbackPreFetchReservation()
          return fail('INVALID_INPUT', '录音期间绑定的语音连接已变更，已阻止继续上传。')
        }
        ledgerEntry.connectionId = credential.config.connectionId
      }

      timer = setTimeout(() => {
        task.timedOut = true
        task.controller.abort()
      }, this.timeoutMs)

      // 严格按 DeepSeek ASR 官方契约：multipart 仅提交 file 字段，不传 language。
      const form = new FormData()
      const wavCopy = new Uint8Array(wavBytes.byteLength)
      wavCopy.set(wavBytes)
      form.append('file', new Blob([wavCopy], { type: 'audio/wav' }), 'recording.wav')

      const response = await this.fetchImpl(DEEPSEEK_ASR_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${credential.config.apiKey}`,
          Accept: 'application/json',
        },
        body: form,
        redirect: 'manual',
        signal: task.controller.signal,
      })

      if (task.cancelled || !ctx.isActive() || ledgerEntry?.cancelled) {
        return fail('CANCELLED', '语音转写已取消，已丢弃返回结果。')
      }
      if (isRedirectResponse(response)) {
        log.warn('Blocked redirect from ASR endpoint', { taskId, status: response.status })
        return fail('REDIRECT_BLOCKED', '语音接口发生了非预期的重定向，已出于安全原因中止请求。')
      }
      if (!response.ok) {
        const mapped = mapHttpError(response.status, response.headers.get('retry-after'))
        log.warn('ASR request failed', { taskId, status: response.status, code: mapped.code })
        return fail(mapped.code, mapped.error, {
          retryable: mapped.retryable,
          retryAfterMs: mapped.retryAfterMs,
        })
      }

      const rawText = await readResponseTextBounded(response, MAX_ASR_JSON_BYTES)
      if (task.cancelled || !ctx.isActive() || ledgerEntry?.cancelled) {
        return fail('CANCELLED', '语音转写已取消，已丢弃返回结果。')
      }
      if (rawText === null) {
        return fail('UPSTREAM_ERROR', '语音识别返回数据过大，请重试。', { retryable: true })
      }

      let parsed: unknown
      try {
        parsed = JSON.parse(rawText)
      } catch {
        return fail('UPSTREAM_ERROR', '语音识别响应格式无效，请稍后重试。', { retryable: true })
      }
      const transcript = extractAsrResponseText(parsed)
      if (transcript === null) {
        return fail('UPSTREAM_ERROR', '语音识别响应缺少转写文本，请稍后重试。', { retryable: true })
      }

      const ms = Math.max(0, this.now() - startedAt)
      log.info('ASR completed', {
        taskId,
        mode: requestedMode,
        ...(segmentIndex !== undefined ? { segmentIndex } : {}),
        byteLength: wavBytes.byteLength,
        durationSec: Number(wavCheck.durationSec.toFixed(2)),
        transcriptChars: transcript.length,
        ms,
      })
      return {
        ok: true,
        taskId,
        sessionId,
        ...metaFields,
        text: transcript,
        durationSec: wavCheck.durationSec,
        ms,
      }
    } catch {
      if (task.cancelled || !ctx.isActive() || ledgerEntry?.cancelled) {
        return fail('CANCELLED', '语音转写已取消。')
      }
      if (task.timedOut) {
        log.warn('ASR request timed out', { taskId, timeoutMs: this.timeoutMs })
        return fail('TIMEOUT', '语音转写超时，未自动重试，请确认网络后重新提交。', { retryable: true })
      }
      log.warn('ASR network error', { taskId })
      return fail('NETWORK_ERROR', '无法连接到 DeepSeek 语音识别服务，请检查网络后重试。', { retryable: true })
    } finally {
      if (timer) clearTimeout(timer)
      this.releaseTask(task)
    }
  }

  async synthesizeStream(
    ctx: SpeechTaskContext,
    req: SpeechTtsRequest,
    onEvent: (event: SpeechTtsStreamEvent) => void | Promise<void>,
  ): Promise<SpeechTtsResult> {
    const startedAt = this.now()
    const taskId = typeof req?.taskId === 'string' ? req.taskId.trim() : ''
    const sessionId = typeof req?.sessionId === 'string' ? req.sessionId.trim() : ''

    const fail = (
      code: SpeechErrorCode,
      error: string,
      extra?: { retryable?: boolean; retryAfterMs?: number },
    ): SpeechTtsResult => ({
      ok: false,
      taskId,
      sessionId,
      code,
      error,
      ...extra,
    })

    if (!isValidOpaqueId(taskId, MAX_TASK_ID_LENGTH) || !isValidOpaqueId(sessionId, MAX_SESSION_ID_LENGTH)) {
      return fail('INVALID_INPUT', '语音合成请求缺少有效的会话或任务标识。')
    }
    if (!ctx.isActive()) {
      return fail('CANCELLED', '语音朗读已取消。')
    }

    const purpose = req.purpose
    if (purpose !== 'manual' && purpose !== 'audition' && purpose !== 'auto') {
      return fail('INVALID_INPUT', '语音合成用途无效。')
    }

    if (req.voiceId !== undefined && !isValidDeepSeekSpeechVoice(req.voiceId)) {
      return fail('INVALID_VOICE', '不支持所选音色，仅支持海星（stella）或暗潮（tide）。')
    }

    const rawText = typeof req.text === 'string' ? req.text.trim() : ''
    if (!rawText) {
      return fail('INVALID_INPUT', '待朗读文本为空。')
    }

    // 预检载荷：未解析最终音色前使用最短合法 voice_id（tide，4 字节）做下界预检，避免误拒合法 64 KiB 边界输入
    const precheck = validateDeepSeekTtsPayload(rawText, req.voiceId ?? 'tide', purpose)
    if (!precheck.ok) {
      return fail(precheck.code, precheck.error)
    }

    // 必须在进入任何 await（设置/凭据读取）之前登记任务，确保等待阶段触发的取消立即生效。
    const task: ActiveSpeechTask = {
      taskId,
      sessionId,
      windowId: ctx.windowId,
      kind: 'tts',
      controller: new AbortController(),
      cancelled: false,
      timedOut: false,
    }
    if (!this.registerTask(task)) {
      return fail('CONCURRENCY_LIMIT', '当前已有正在进行的朗读合成任务，请先停止后再试。')
    }

    const emitSafe = async (event: SpeechTtsStreamEvent): Promise<void> => {
      if (!ctx.isActive()) return
      await Promise.resolve(onEvent(event))
    }

    let timer: ReturnType<typeof setTimeout> | null = null

    try {
      const storedSettings = await this.loadSettings()
      if (task.cancelled || !ctx.isActive()) {
        await emitSafe({ type: 'cancelled', taskId, sessionId })
        return fail('CANCELLED', '语音朗读已取消。')
      }

      if (purpose === 'audition') {
        if (storedSettings.speechTtsCloudConsent !== 'true') {
          return fail('CONSENT_REQUIRED', '试听云端音色前需先确认计费与上传说明。')
        }
      } else if (purpose === 'manual') {
        if (storedSettings.speechTtsMode !== 'deepseek' || storedSettings.speechTtsCloudConsent !== 'true') {
          return fail('CONSENT_REQUIRED', '当前未启用 DeepSeek 云端朗读或尚未确认授权，已阻止发送请求。')
        }
      } else {
        if (
          storedSettings.speechTtsMode !== 'deepseek'
          || storedSettings.speechTtsCloudConsent !== 'true'
          || storedSettings.speechAutoReadEnabled !== 'true'
          || storedSettings.speechAutoReadConsent !== 'true'
        ) {
          return fail('CONSENT_REQUIRED', '自动朗读未开启或未完成持续计费授权，已阻止发送请求。')
        }
      }

      const voiceId: DeepSeekSpeechVoiceId = req.voiceId
        ?? resolveCompanionSpeechVoice(req.roleId, storedSettings.speechVoiceByRole, storedSettings.speechDefaultVoice)

      const validatedPayload = validateDeepSeekTtsPayload(rawText, voiceId, purpose)
      if (!validatedPayload.ok) {
        return fail(validatedPayload.code, validatedPayload.error)
      }

      const credential = await this.loadCredential(req.connectionId ? { connectionId: req.connectionId } : undefined)
      if (task.cancelled || !ctx.isActive()) {
        await emitSafe({ type: 'cancelled', taskId, sessionId })
        return fail('CANCELLED', '语音朗读已取消。')
      }
      if (!credential.ok) {
        const mapped = mapCredentialFailure(credential)
        return fail(mapped.code, mapped.error)
      }

      timer = setTimeout(() => {
        task.timedOut = true
        task.controller.abort()
      }, this.timeoutMs)

      // 严格按 DeepSeek TTS 官方契约：POST JSON { text, voice_id, format: 'pcm' }
      const response = await this.fetchImpl(DEEPSEEK_TTS_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${credential.config.apiKey}`,
          'Content-Type': 'application/json',
          Accept: SPEECH_TTS_MIME_TYPE,
        },
        body: validatedPayload.serializedBody,
        redirect: 'manual',
        signal: task.controller.signal,
      })

      if (task.cancelled || !ctx.isActive()) {
        await emitSafe({ type: 'cancelled', taskId, sessionId })
        return fail('CANCELLED', '语音朗读已取消，已丢弃返回音频。')
      }
      if (isRedirectResponse(response)) {
        log.warn('Blocked redirect from TTS endpoint', { taskId, status: response.status })
        await emitSafe({ type: 'error', taskId, sessionId, code: 'REDIRECT_BLOCKED', error: '语音合成接口发生了非预期的重定向，已中止请求。' })
        return fail('REDIRECT_BLOCKED', '语音合成接口发生了非预期的重定向，已中止请求。')
      }
      if (!response.ok) {
        const mapped = mapHttpError(response.status, response.headers.get('retry-after'))
        log.warn('TTS request failed', { taskId, status: response.status, code: mapped.code })
        await emitSafe({ type: 'error', taskId, sessionId, code: mapped.code, error: mapped.error })
        return fail(mapped.code, mapped.error, {
          retryable: mapped.retryable,
          retryAfterMs: mapped.retryAfterMs,
        })
      }

      const contentType = (response.headers.get('content-type') || SPEECH_TTS_MIME_TYPE).split(';')[0].trim() || SPEECH_TTS_MIME_TYPE
      let totalBytes = 0
      let seq = 0

      if (response.body) {
        const reader = response.body.getReader()
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            if (!value || value.byteLength === 0) continue
            if (task.cancelled || !ctx.isActive()) {
              await reader.cancel().catch(() => undefined)
              await emitSafe({ type: 'cancelled', taskId, sessionId })
              return fail('CANCELLED', '语音朗读已取消。')
            }
            totalBytes += value.byteLength
            if (totalBytes > MAX_TTS_RESPONSE_BYTES) {
              await reader.cancel().catch(() => undefined)
              const errMsg = '语音流体积超出内存上限，已停止接收。'
              await emitSafe({ type: 'error', taskId, sessionId, code: 'UPSTREAM_ERROR', error: errMsg })
              return fail('UPSTREAM_ERROR', errMsg)
            }
            const chunkCopy = new Uint8Array(value.byteLength)
            chunkCopy.set(value)
            await emitSafe({
              type: 'chunk',
              taskId,
              sessionId,
              seq,
              audioBytes: chunkCopy,
              mimeType: contentType,
              sampleRate: SPEECH_TTS_PCM_SAMPLE_RATE,
              channels: SPEECH_TTS_PCM_CHANNELS,
              bitsPerSample: SPEECH_TTS_PCM_BITS_PER_SAMPLE,
            })
            seq += 1
            if (task.cancelled || !ctx.isActive()) {
              await reader.cancel().catch(() => undefined)
              await emitSafe({ type: 'cancelled', taskId, sessionId })
              return fail('CANCELLED', '语音朗读已取消。')
            }
          }
        } finally {
          reader.releaseLock()
        }
      } else {
        const buf = new Uint8Array(await response.arrayBuffer())
        if (task.cancelled || !ctx.isActive()) {
          await emitSafe({ type: 'cancelled', taskId, sessionId })
          return fail('CANCELLED', '语音朗读已取消。')
        }
        if (buf.byteLength > MAX_TTS_RESPONSE_BYTES) {
          const errMsg = '语音流体积超出内存上限，已停止接收。'
          await emitSafe({ type: 'error', taskId, sessionId, code: 'UPSTREAM_ERROR', error: errMsg })
          return fail('UPSTREAM_ERROR', errMsg)
        }
        if (buf.byteLength > 0) {
          totalBytes = buf.byteLength
          await emitSafe({
            type: 'chunk',
            taskId,
            sessionId,
            seq: 0,
            audioBytes: buf,
            mimeType: contentType,
            sampleRate: SPEECH_TTS_PCM_SAMPLE_RATE,
            channels: SPEECH_TTS_PCM_CHANNELS,
            bitsPerSample: SPEECH_TTS_PCM_BITS_PER_SAMPLE,
          })
        }
      }

      if (task.cancelled || !ctx.isActive()) {
        await emitSafe({ type: 'cancelled', taskId, sessionId })
        return fail('CANCELLED', '语音朗读已取消。')
      }
      if (totalBytes === 0) {
        const errMsg = '语音合成未返回音频数据，请稍后重试。'
        await emitSafe({ type: 'error', taskId, sessionId, code: 'UPSTREAM_ERROR', error: errMsg })
        return fail('UPSTREAM_ERROR', errMsg, { retryable: true })
      }

      const ms = Math.max(0, this.now() - startedAt)
      await emitSafe({
        type: 'done',
        taskId,
        sessionId,
        totalBytes,
        mimeType: contentType,
        sampleRate: SPEECH_TTS_PCM_SAMPLE_RATE,
        channels: SPEECH_TTS_PCM_CHANNELS,
        bitsPerSample: SPEECH_TTS_PCM_BITS_PER_SAMPLE,
      })
      log.info('TTS completed', {
        taskId,
        purpose,
        voiceId,
        weightedChars: validatedPayload.weightedChars,
        payloadBytes: validatedPayload.payloadBytes,
        totalBytes,
        ms,
      })
      return {
        ok: true,
        taskId,
        sessionId,
        voiceId,
        format: SPEECH_TTS_FORMAT,
        mimeType: contentType,
        sampleRate: SPEECH_TTS_PCM_SAMPLE_RATE,
        channels: SPEECH_TTS_PCM_CHANNELS,
        bitsPerSample: SPEECH_TTS_PCM_BITS_PER_SAMPLE,
        totalBytes,
        ms,
      }
    } catch {
      if (task.cancelled || !ctx.isActive()) {
        await emitSafe({ type: 'cancelled', taskId, sessionId })
        return fail('CANCELLED', '语音朗读已取消。')
      }
      if (task.timedOut) {
        const errMsg = '语音合成超时，未自动重试，请稍后手动重播。'
        log.warn('TTS request timed out', { taskId, timeoutMs: this.timeoutMs })
        await emitSafe({ type: 'error', taskId, sessionId, code: 'TIMEOUT', error: errMsg })
        return fail('TIMEOUT', errMsg, { retryable: true })
      }
      const errMsg = '无法连接到 DeepSeek 语音合成服务，请检查网络后重试。'
      log.warn('TTS network error', { taskId })
      await emitSafe({ type: 'error', taskId, sessionId, code: 'NETWORK_ERROR', error: errMsg })
      return fail('NETWORK_ERROR', errMsg, { retryable: true })
    } finally {
      if (timer) clearTimeout(timer)
      this.releaseTask(task)
    }
  }
}

export const speechService = new DeepSeekSpeechService()
