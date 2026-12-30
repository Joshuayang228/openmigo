/**
 * 渲染层统一语音播放基础控制器（互斥协调系统朗读与 DeepSeek 流式 24kHz PCM 连续播放）。
 *
 * 背景：原有 src/App.tsx 直接调用 window.speechSynthesis，缺少播放状态与互斥管理；
 *       DeepSeek `/v1/tools/tts` 的 `format: "pcm"` 返回 24kHz signed 16-bit LE 单声道原始 PCM 流，
 *       必须按块连续调度播放，不能整段收齐再 `decodeAudioData`，并妥善处理跨块奇数字节、背压与取消。
 * 设计意图：
 * - 单一播放控制器持有当前活跃代际、sessionId、taskId 与顺序分段队列；
 * - 流式 PCM 会话（PcmStreamPlaybackSession）在收到首个音频块时立即调度播放，
 *   使用 `decodeSignedPcm16LeChunk` 处理跨块奇数字节拼接，通过 Web Audio `createBuffer` + 连续 `nextStartTime`
 *   实现无逢衔接，不走 `decodeAudioData`、不创建 blob URL、不放宽主窗口 CSP；
 * - 双重背压护栏：播放端按 `maxBufferedSec` 限制超前调度的未播时长（超出时挂起等待先播块 `onended` 腾出槽位），
 *   接收端按 `highWaterBytes`/`lowWaterBytes` 反馈 Promise 背压并在超过硬上限 `maxPendingBytes` 时安全熔断；
 * - 任意时刻调用 `stop()` 立即递增代际、唤醒并中止所有背压/播完等待、停播全部已调度节点、丢弃晚到块并通知远端取消。
 * 关键约束：
 * - 禁止自动重试失败片段，中途失败立即停止队列并上报可读提示，避免重复播报或计费；
 * - 纯服务层，禁止反向导入 App.tsx 或页面级组件。
 */

import {
  decodeSignedPcm16LeChunk,
  sanitizeTextForSpeech,
  SPEECH_TTS_PCM_BYTES_PER_SEC,
  SPEECH_TTS_PCM_SAMPLE_RATE,
  type DeepSeekSpeechVoiceId,
  type SpeechTtsPurpose,
  type SpeechTtsResult,
  type SpeechTtsStreamEvent,
} from '../shared/speech'

type SpeechPlaybackStatus = 'idle' | 'loading' | 'playing' | 'error'

export interface SpeechPlaybackSnapshot {
  status: SpeechPlaybackStatus
  mode: 'none' | 'system' | 'deepseek'
  purpose: SpeechTtsPurpose | null
  sessionId: string | null
  messageId: string | null
  activeTaskId: string | null
  queuedCount: number
  bufferedBytes: number
  errorMessage: string | null
}

interface PcmStreamPlaybackSession {
  /** 接收单块原始 signed 16-bit LE PCM 字节并按块连续调度播放；超前缓冲达上限时返回挂起 Promise 施加背压。 */
  pushPcmBytes: (bytes: Uint8Array) => Promise<void>
  /** 流结束：等待所有已调度音频块自然播完（若已取消则立刻返回）。 */
  finish: () => Promise<void>
  /** 立即停播全部已调度节点、释放音频上下文与背压等待。 */
  stop: () => void
}

export interface PcmStreamPlayerAdapter {
  createSession: (options: {
    sampleRate: number
    channels: 1
    maxBufferedSec: number
    signal: AbortSignal
  }) => PcmStreamPlaybackSession
}

export interface SystemSpeechAdapter {
  isSupported: () => boolean
  speak: (text: string, signal: AbortSignal) => Promise<void>
  cancel: () => void
}

export interface CloudTtsTransport {
  startTts: (req: {
    taskId: string
    sessionId: string
    text: string
    voiceId?: DeepSeekSpeechVoiceId
    roleId?: string
    purpose: SpeechTtsPurpose
    connectionId?: string
  }) => Promise<SpeechTtsResult>
  cancelRemote: (input: { taskId?: string; sessionId?: string; kind?: 'tts' | 'all' }) => Promise<unknown> | void
}

export interface SpeechPlayerDeps {
  pcmPlayer?: PcmStreamPlayerAdapter
  systemSpeech?: SystemSpeechAdapter
  cloudTransport?: CloudTtsTransport
  maxQueuedSegments?: number
  /** 播放端最大超前缓冲时长（秒），默认 3 秒，用于背压控制。 */
  maxBufferedSec?: number
  /** 接收端队列高水位（字节），超过时 handleStreamEvent 返回的 Promise 挂起直到消费至低水位。 */
  highWaterBytes?: number
  /** 接收端队列低水位（字节）。 */
  lowWaterBytes?: number
  /** 非等待调用方持续灌入时的绝对内存熔断上限（字节）。 */
  maxPendingBytes?: number
  createTaskId?: () => string
}

interface QueuedCloudSegment {
  taskId: string
  sessionId: string
  messageId: string | null
  text: string
  voiceId?: DeepSeekSpeechVoiceId
  roleId?: string
  purpose: SpeechTtsPurpose
  connectionId?: string
}

/**
 * 基于 Web Audio API 的 24kHz signed 16-bit LE 单声道 PCM 流式连续播放器（零 decodeAudioData）。
 */
export function createWebAudioPcmStreamPlayer(): PcmStreamPlayerAdapter {
  return {
    createSession({ sampleRate, channels, maxBufferedSec, signal }) {
      const AudioCtx = globalThis.AudioContext
        ?? (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      let ctx: AudioContext | null = null
      let carryByte: Uint8Array | null = null
      let nextStartTime = 0
      let closed = false
      const activeSources = new Set<AudioBufferSourceNode>()
      const drainWaiters = new Set<() => void>()
      const idleWaiters = new Set<() => void>()

      const wakeWaiters = (set: Set<() => void>) => {
        for (const resolve of [...set]) {
          set.delete(resolve)
          resolve()
        }
      }

      const getBufferedSec = (): number => {
        if (!ctx) return 0
        return Math.max(0, nextStartTime - ctx.currentTime)
      }

      const stop = () => {
        if (closed) return
        closed = true
        carryByte = null
        for (const source of [...activeSources]) {
          source.onended = null
          try { source.stop() } catch { /* ignore */ }
          try { source.disconnect() } catch { /* ignore */ }
        }
        activeSources.clear()
        wakeWaiters(drainWaiters)
        wakeWaiters(idleWaiters)
        if (ctx) {
          const toClose = ctx
          ctx = null
          void toClose.close().catch(() => undefined)
        }
      }

      const onAbort = () => stop()
      if (signal.aborted) {
        stop()
      } else {
        signal.addEventListener('abort', onAbort, { once: true })
      }

      const ensureContext = (): AudioContext => {
        if (ctx) return ctx
        if (!AudioCtx) {
          throw new Error('当前环境不支持 Web Audio PCM 播放。')
        }
        ctx = new AudioCtx({ sampleRate })
        return ctx
      }

      const waitForBackpressureDrain = async (): Promise<void> => {
        while (!closed && !signal.aborted && getBufferedSec() >= maxBufferedSec && activeSources.size > 0) {
          await new Promise<void>((resolve) => {
            drainWaiters.add(resolve)
          })
        }
      }

      return {
        async pushPcmBytes(bytes: Uint8Array): Promise<void> {
          if (closed || signal.aborted || bytes.byteLength === 0) return
          const decoded = decodeSignedPcm16LeChunk(bytes, carryByte)
          carryByte = decoded.nextCarryByte
          if (decoded.samples.length === 0) return

          await waitForBackpressureDrain()
          if (closed || signal.aborted) return

          const audioCtx = ensureContext()
          if (audioCtx.state === 'suspended' && typeof audioCtx.resume === 'function') {
            await audioCtx.resume().catch(() => undefined)
          }
          if (closed || signal.aborted) return

          const buffer = audioCtx.createBuffer(channels, decoded.samples.length, sampleRate)
          buffer.copyToChannel(decoded.samples as Float32Array<ArrayBuffer>, 0)

          const source = audioCtx.createBufferSource()
          source.buffer = buffer
          source.connect(audioCtx.destination)

          const now = audioCtx.currentTime
          const startAt = Math.max(now + 0.005, nextStartTime)
          nextStartTime = startAt + buffer.duration
          activeSources.add(source)

          source.onended = () => {
            activeSources.delete(source)
            try { source.disconnect() } catch { /* ignore */ }
            if (activeSources.size === 0 || getBufferedSec() < maxBufferedSec) {
              wakeWaiters(drainWaiters)
            }
            if (activeSources.size === 0) {
              wakeWaiters(idleWaiters)
            }
          }

          source.start(startAt)
        },

        async finish(): Promise<void> {
          carryByte = null
          while (!closed && !signal.aborted && activeSources.size > 0) {
            await new Promise<void>((resolve) => {
              idleWaiters.add(resolve)
            })
          }
          signal.removeEventListener('abort', onAbort)
          if (!closed && ctx) {
            const toClose = ctx
            ctx = null
            closed = true
            await toClose.close().catch(() => undefined)
          }
        },

        stop() {
          signal.removeEventListener('abort', onAbort)
          stop()
        },
      }
    },
  }
}

function splitSystemSpeechChunks(text: string, maxChunkChars = 160): string[] {
  const chunks: string[] = []
  let rest = text.trim()
  while (rest.length > 0) {
    if (rest.length <= maxChunkChars) {
      chunks.push(rest)
      break
    }
    let split = -1
    for (let i = maxChunkChars - 1; i >= Math.floor(maxChunkChars * 0.5); i -= 1) {
      if (/[。！？!?；;，,\n]/.test(rest[i])) {
        split = i + 1
        break
      }
    }
    const idx = split > 0 ? split : maxChunkChars
    chunks.push(rest.slice(0, idx).trim())
    rest = rest.slice(idx).trim()
  }
  return chunks.filter(Boolean)
}

function createDefaultSystemSpeech(): SystemSpeechAdapter {
  return {
    isSupported: () => typeof globalThis.window !== 'undefined' && 'speechSynthesis' in globalThis.window,
    cancel: () => {
      if (typeof globalThis.window !== 'undefined' && globalThis.window.speechSynthesis) {
        globalThis.window.speechSynthesis.cancel()
      }
    },
    async speak(text, signal) {
      const synth = globalThis.window?.speechSynthesis
      if (!synth) throw new Error('当前系统不支持浏览器语音朗读。')
      const segments = splitSystemSpeechChunks(text)
      for (const segment of segments) {
        if (signal.aborted) return
        await new Promise<void>((resolve, reject) => {
          const utterance = new SpeechSynthesisUtterance(segment)
          utterance.lang = 'zh-CN'
          utterance.rate = 1.05
          const onAbort = () => {
            synth.cancel()
            resolve()
          }
          signal.addEventListener('abort', onAbort, { once: true })
          utterance.onend = () => {
            signal.removeEventListener('abort', onAbort)
            resolve()
          }
          utterance.onerror = () => {
            signal.removeEventListener('abort', onAbort)
            if (signal.aborted) resolve()
            else reject(new Error('系统语音朗读失败，请检查系统语音包配置。'))
          }
          synth.speak(utterance)
        })
      }
    },
  }
}

interface ActivePcmTaskPipeline {
  taskId: string
  sessionId: string
  pcmSession: PcmStreamPlaybackSession
  pendingChunks: Uint8Array[]
  pendingBytes: number
  receivedAnyBytes: boolean
  streamDone: boolean
  streamError: string | null
  overflowError: string | null
  pumpError: string | null
  chunkAvailableWaiters: Set<() => void>
  backpressureWaiters: Set<() => void>
  pumpPromise: Promise<void>
}

export class SpeechPlaybackController {
  private readonly pcmPlayer: PcmStreamPlayerAdapter
  private readonly systemSpeech: SystemSpeechAdapter
  private readonly cloudTransport?: CloudTtsTransport
  private readonly maxQueuedSegments: number
  private readonly maxBufferedSec: number
  private readonly highWaterBytes: number
  private readonly lowWaterBytes: number
  private readonly maxPendingBytes: number
  private readonly createTaskId: () => string

  private snapshot: SpeechPlaybackSnapshot = {
    status: 'idle',
    mode: 'none',
    purpose: null,
    sessionId: null,
    messageId: null,
    activeTaskId: null,
    queuedCount: 0,
    bufferedBytes: 0,
    errorMessage: null,
  }

  private generation = 0
  private activeAbortController: AbortController | null = null
  private activePipeline: ActivePcmTaskPipeline | null = null
  private cloudQueue: QueuedCloudSegment[] = []
  private cloudQueueRunning = false
  private readonly listeners = new Set<(snapshot: SpeechPlaybackSnapshot) => void>()

  constructor(deps: SpeechPlayerDeps = {}) {
    this.pcmPlayer = deps.pcmPlayer ?? createWebAudioPcmStreamPlayer()
    this.systemSpeech = deps.systemSpeech ?? createDefaultSystemSpeech()
    this.cloudTransport = deps.cloudTransport
    this.maxQueuedSegments = deps.maxQueuedSegments ?? 8
    this.maxBufferedSec = deps.maxBufferedSec ?? 3
    // 默认高水位 ≈ 4 秒 24kHz 16-bit PCM（192 KiB），低水位 ≈ 1 秒（48 KiB）
    this.highWaterBytes = deps.highWaterBytes ?? SPEECH_TTS_PCM_BYTES_PER_SEC * 4
    this.lowWaterBytes = deps.lowWaterBytes ?? Math.max(2, Math.min(this.highWaterBytes / 2, SPEECH_TTS_PCM_BYTES_PER_SEC))
    this.maxPendingBytes = deps.maxPendingBytes ?? Math.max(this.highWaterBytes * 8, 4 * 1024 * 1024)
    this.createTaskId = deps.createTaskId ?? (() => `tts-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  }

  subscribe(listener: (snapshot: SpeechPlaybackSnapshot) => void): () => void {
    this.listeners.add(listener)
    listener(this.getSnapshot())
    return () => { this.listeners.delete(listener) }
  }

  getSnapshot(): SpeechPlaybackSnapshot {
    return { ...this.snapshot }
  }

  private updateSnapshot(patch: Partial<SpeechPlaybackSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch }
    const copy = { ...this.snapshot }
    for (const listener of this.listeners) {
      listener(copy)
    }
  }

  private wakePipelineWaiters(pipeline: ActivePcmTaskPipeline | null): void {
    if (!pipeline) return
    for (const resolve of [...pipeline.chunkAvailableWaiters]) {
      pipeline.chunkAvailableWaiters.delete(resolve)
      resolve()
    }
    for (const resolve of [...pipeline.backpressureWaiters]) {
      pipeline.backpressureWaiters.delete(resolve)
      resolve()
    }
  }

  /**
   * 停止当前所有朗读（系统朗读 + 云端流式 PCM 播放 + 待播队列），用于手动停止、切会话、切角色、开始录音或退出。
   */
  stop(): void {
    const prevTaskId = this.snapshot.activeTaskId
    const prevSessionId = this.snapshot.sessionId
    this.generation += 1
    this.cloudQueue = []
    this.cloudQueueRunning = false

    const pipeline = this.activePipeline
    this.activePipeline = null
    if (pipeline) {
      pipeline.pendingChunks = []
      pipeline.pendingBytes = 0
      pipeline.streamDone = true
      this.wakePipelineWaiters(pipeline)
      pipeline.pcmSession.stop()
    }

    if (this.activeAbortController) {
      this.activeAbortController.abort()
      this.activeAbortController = null
    }
    this.systemSpeech.cancel()

    if (prevTaskId && this.cloudTransport) {
      void Promise.resolve(
        this.cloudTransport.cancelRemote({
          taskId: prevTaskId,
          ...(prevSessionId ? { sessionId: prevSessionId } : {}),
          kind: 'tts',
        }),
      ).catch(() => undefined)
    }

    this.updateSnapshot({
      status: 'idle',
      mode: 'none',
      purpose: null,
      sessionId: null,
      messageId: null,
      activeTaskId: null,
      queuedCount: 0,
      bufferedBytes: 0,
      errorMessage: null,
    })
  }

  /**
   * 接收主进程推送的 24kHz PCM 流式事件；按块立即喂给播放会话。
   * 当待播缓冲超过 highWaterBytes 时返回背压 Promise，待播放消费至 lowWaterBytes 或取消时恢复；
   * 非当前活跃任务的晚到事件直接丢弃。
   */
  async handleStreamEvent(event: SpeechTtsStreamEvent): Promise<void> {
    const pipeline = this.activePipeline
    if (!pipeline || event.taskId !== pipeline.taskId || event.sessionId !== pipeline.sessionId) {
      return
    }
    const genAtEntry = this.generation

    if (event.type === 'chunk') {
      if (event.audioBytes.byteLength === 0) return
      const nextBytes = pipeline.pendingBytes + event.audioBytes.byteLength
      if (nextBytes > this.maxPendingBytes) {
        pipeline.overflowError = '语音流缓冲超过安全上限，已停止接收以防止内存堆积。'
        pipeline.streamDone = true
        this.wakePipelineWaiters(pipeline)
        if (this.cloudTransport) {
          void Promise.resolve(
            this.cloudTransport.cancelRemote({
              taskId: pipeline.taskId,
              sessionId: pipeline.sessionId,
              kind: 'tts',
            }),
          ).catch(() => undefined)
        }
        return
      }
      pipeline.receivedAnyBytes = true
      pipeline.pendingChunks.push(event.audioBytes)
      pipeline.pendingBytes = nextBytes
      this.updateSnapshot({ bufferedBytes: pipeline.pendingBytes })

      // 唤醒消费循环立即按块播放
      for (const resolve of [...pipeline.chunkAvailableWaiters]) {
        pipeline.chunkAvailableWaiters.delete(resolve)
        resolve()
      }

      // 背压控制：超过高水位时暂停上游继续灌入，直到播放消费降至低水位或任务取消
      if (pipeline.pendingBytes >= this.highWaterBytes) {
        await new Promise<void>((resolve) => {
          if (genAtEntry !== this.generation || pipeline !== this.activePipeline || pipeline.pendingBytes <= this.lowWaterBytes) {
            resolve()
            return
          }
          pipeline.backpressureWaiters.add(resolve)
        })
      }
      return
    }

    if (event.type === 'done') {
      pipeline.streamDone = true
      this.wakePipelineWaiters(pipeline)
      return
    }

    if (event.type === 'error') {
      pipeline.streamError = event.error
      pipeline.streamDone = true
      this.wakePipelineWaiters(pipeline)
      return
    }

    if (event.type === 'cancelled') {
      pipeline.streamDone = true
      this.wakePipelineWaiters(pipeline)
    }
  }

  /**
   * 使用系统朗读（默认模式）播放清洗后的文本；自动打断现有任何朗读。
   */
  async speakWithSystem(options: {
    sessionId: string
    text: string
    messageId?: string
    purpose?: SpeechTtsPurpose
  }): Promise<{ ok: boolean; error?: string }> {
    const cleaned = sanitizeTextForSpeech(options.text)
    if (!cleaned) {
      return { ok: false, error: '当前内容不包含可朗读的正文。' }
    }
    this.stop()
    if (!this.systemSpeech.isSupported()) {
      const msg = '当前系统不支持本地语音朗读。'
      this.updateSnapshot({ status: 'error', mode: 'system', errorMessage: msg })
      return { ok: false, error: msg }
    }

    const gen = this.generation
    const controller = new AbortController()
    this.activeAbortController = controller
    this.updateSnapshot({
      status: 'playing',
      mode: 'system',
      purpose: options.purpose ?? 'manual',
      sessionId: options.sessionId,
      messageId: options.messageId ?? null,
      activeTaskId: null,
      queuedCount: 0,
      bufferedBytes: 0,
      errorMessage: null,
    })

    try {
      await this.systemSpeech.speak(cleaned, controller.signal)
      if (gen === this.generation && !controller.signal.aborted) {
        this.activeAbortController = null
        this.updateSnapshot({ status: 'idle', mode: 'none', purpose: null, messageId: null })
      }
      return { ok: true }
    } catch (error) {
      if (gen === this.generation && !controller.signal.aborted) {
        const msg = error instanceof Error ? error.message : '系统朗读失败。'
        this.activeAbortController = null
        this.updateSnapshot({ status: 'error', mode: 'system', errorMessage: msg })
        return { ok: false, error: msg }
      }
      return { ok: false, error: '朗读已取消。' }
    }
  }

  /**
   * 使用 DeepSeek 云端 24kHz PCM 流式朗读播放单段文本（手动朗读或试听）；自动打断现有任何朗读。
   */
  async speakWithDeepSeek(options: {
    sessionId: string
    text: string
    purpose: 'manual' | 'audition'
    messageId?: string
    voiceId?: DeepSeekSpeechVoiceId
    roleId?: string
    connectionId?: string
  }): Promise<{ ok: boolean; error?: string }> {
    const cleaned = sanitizeTextForSpeech(options.text)
    if (!cleaned) {
      return { ok: false, error: '当前内容不包含可朗读的正文。' }
    }
    this.stop()
    return this.enqueueDeepSeekSegment({
      sessionId: options.sessionId,
      text: cleaned,
      purpose: options.purpose,
      messageId: options.messageId,
      voiceId: options.voiceId,
      roleId: options.roleId,
      connectionId: options.connectionId,
      resetIfDifferentTurn: false,
    })
  }

  /**
   * 自动朗读增量入队：仅同一前台会话同一条回复按序衔接播放；切换会话/回复时自动清空旧队列。
   */
  async enqueueDeepSeekSegment(options: {
    sessionId: string
    text: string
    purpose: SpeechTtsPurpose
    messageId?: string
    voiceId?: DeepSeekSpeechVoiceId
    roleId?: string
    connectionId?: string
    resetIfDifferentTurn?: boolean
  }): Promise<{ ok: boolean; error?: string }> {
    if (!this.cloudTransport) {
      const msg = '语音合成传输通道尚未初始化。'
      this.updateSnapshot({ status: 'error', mode: 'deepseek', errorMessage: msg })
      return { ok: false, error: msg }
    }
    const cleaned = sanitizeTextForSpeech(options.text)
    if (!cleaned) return { ok: true }

    if (options.resetIfDifferentTurn !== false) {
      const isDifferentTurn =
        this.snapshot.status !== 'idle'
        && (this.snapshot.sessionId !== options.sessionId
          || (options.messageId && this.snapshot.messageId && this.snapshot.messageId !== options.messageId)
          || this.snapshot.purpose !== options.purpose)
      if (isDifferentTurn) {
        this.stop()
      }
    }

    if (this.cloudQueue.length >= this.maxQueuedSegments) {
      return { ok: false, error: '朗读缓冲队列已满，已跳过多余片段以避免堆积。' }
    }

    const segment: QueuedCloudSegment = {
      taskId: this.createTaskId(),
      sessionId: options.sessionId,
      messageId: options.messageId ?? null,
      text: cleaned,
      voiceId: options.voiceId,
      roleId: options.roleId,
      purpose: options.purpose,
      connectionId: options.connectionId,
    }
    this.cloudQueue.push(segment)
    this.updateSnapshot({ queuedCount: this.cloudQueue.length })

    if (!this.cloudQueueRunning) {
      return this.drainCloudQueue()
    }
    return { ok: true }
  }

  private createTaskPipeline(
    item: QueuedCloudSegment,
    gen: number,
    controller: AbortController,
  ): ActivePcmTaskPipeline {
    const pcmSession = this.pcmPlayer.createSession({
      sampleRate: SPEECH_TTS_PCM_SAMPLE_RATE,
      channels: 1,
      maxBufferedSec: this.maxBufferedSec,
      signal: controller.signal,
    })

    const pipeline: ActivePcmTaskPipeline = {
      taskId: item.taskId,
      sessionId: item.sessionId,
      pcmSession,
      pendingChunks: [],
      pendingBytes: 0,
      receivedAnyBytes: false,
      streamDone: false,
      streamError: null,
      overflowError: null,
      pumpError: null,
      chunkAvailableWaiters: new Set(),
      backpressureWaiters: new Set(),
      pumpPromise: Promise.resolve(),
    }

    // 消费循环在 startTts 尚未返回时并发执行，异常必须收口至 pipeline.pumpError，禁止产生悬空 Promise rejection。
    pipeline.pumpPromise = (async () => {
      try {
        while (true) {
          if (gen !== this.generation || controller.signal.aborted) return
          if (pipeline.overflowError) {
            pipeline.pumpError = pipeline.overflowError
            pcmSession.stop()
            this.wakePipelineWaiters(pipeline)
            return
          }
          const nextChunk = pipeline.pendingChunks.shift()
          if (nextChunk) {
            pipeline.pendingBytes = Math.max(0, pipeline.pendingBytes - nextChunk.byteLength)
            if (this.snapshot.status !== 'playing' && gen === this.generation) {
              this.updateSnapshot({ status: 'playing', bufferedBytes: pipeline.pendingBytes })
            } else if (gen === this.generation) {
              this.updateSnapshot({ bufferedBytes: pipeline.pendingBytes })
            }
            if (pipeline.pendingBytes <= this.lowWaterBytes) {
              for (const resolve of [...pipeline.backpressureWaiters]) {
                pipeline.backpressureWaiters.delete(resolve)
                resolve()
              }
            }
            await pcmSession.pushPcmBytes(nextChunk)
            continue
          }
          if (pipeline.streamDone) break
          await new Promise<void>((resolve) => {
            pipeline.chunkAvailableWaiters.add(resolve)
          })
        }

        if (gen !== this.generation || controller.signal.aborted) return
        if (pipeline.overflowError) {
          pipeline.pumpError = pipeline.overflowError
          pcmSession.stop()
          return
        }
        if (pipeline.streamError) {
          pcmSession.stop()
          return
        }
        await pcmSession.finish()
      } catch (error) {
        pcmSession.stop()
        if (gen === this.generation && !controller.signal.aborted) {
          pipeline.pumpError = error instanceof Error ? error.message : '流式 PCM 播放失败。'
          if (this.cloudTransport) {
            void Promise.resolve(
              this.cloudTransport.cancelRemote({
                taskId: pipeline.taskId,
                sessionId: pipeline.sessionId,
                kind: 'tts',
              }),
            ).catch(() => undefined)
          }
        }
        this.wakePipelineWaiters(pipeline)
      }
    })()

    return pipeline
  }

  private async drainCloudQueue(): Promise<{ ok: boolean; error?: string }> {
    if (this.cloudQueueRunning || !this.cloudTransport) return { ok: true }
    this.cloudQueueRunning = true
    const gen = this.generation

    try {
      while (this.cloudQueue.length > 0) {
        if (gen !== this.generation) return { ok: false, error: '朗读已取消。' }
        const item = this.cloudQueue.shift()!
        const controller = new AbortController()
        this.activeAbortController = controller

        const pipeline = this.createTaskPipeline(item, gen, controller)
        this.activePipeline = pipeline

        this.updateSnapshot({
          status: 'loading',
          mode: 'deepseek',
          purpose: item.purpose,
          sessionId: item.sessionId,
          messageId: item.messageId,
          activeTaskId: item.taskId,
          queuedCount: this.cloudQueue.length,
          bufferedBytes: 0,
          errorMessage: null,
        })

        let ttsResult: SpeechTtsResult
        try {
          ttsResult = await this.cloudTransport.startTts({
            taskId: item.taskId,
            sessionId: item.sessionId,
            text: item.text,
            voiceId: item.voiceId,
            roleId: item.roleId,
            purpose: item.purpose,
            connectionId: item.connectionId,
          })
        } catch (error) {
          pipeline.streamDone = true
          this.wakePipelineWaiters(pipeline)
          pipeline.pcmSession.stop()
          await pipeline.pumpPromise.catch(() => undefined)
          if (gen !== this.generation || controller.signal.aborted) {
            return { ok: false, error: '朗读已取消。' }
          }
          this.activePipeline = null
          this.activeAbortController = null
          this.cloudQueue = []
          const errMsg = error instanceof Error ? error.message : '语音合成请求失败。'
          this.updateSnapshot({
            status: 'error',
            mode: 'deepseek',
            activeTaskId: null,
            queuedCount: 0,
            bufferedBytes: 0,
            errorMessage: errMsg,
          })
          return { ok: false, error: errMsg }
        }

        if (gen !== this.generation || controller.signal.aborted) {
          pipeline.streamDone = true
          this.wakePipelineWaiters(pipeline)
          pipeline.pcmSession.stop()
          await pipeline.pumpPromise.catch(() => undefined)
          return { ok: false, error: '朗读已取消。' }
        }

        if (!ttsResult.ok) {
          pipeline.streamError = ttsResult.error
          pipeline.streamDone = true
          this.wakePipelineWaiters(pipeline)
          pipeline.pcmSession.stop()
          await pipeline.pumpPromise.catch(() => undefined)
          if (gen !== this.generation) return { ok: false, error: '朗读已取消。' }
          // 中途失败立即清空剩余队列，避免重复播报或持续计费
          this.cloudQueue = []
          this.activePipeline = null
          this.activeAbortController = null
          this.updateSnapshot({
            status: 'error',
            mode: 'deepseek',
            activeTaskId: null,
            queuedCount: 0,
            bufferedBytes: 0,
            errorMessage: ttsResult.error,
          })
          return { ok: false, error: ttsResult.error }
        }

        // 确保即使 transport 未单独发 done 事件，流消费也能在 startTts 完成后自然收尾
        pipeline.streamDone = true
        this.wakePipelineWaiters(pipeline)
        await pipeline.pumpPromise

        if (gen !== this.generation || controller.signal.aborted) {
          return { ok: false, error: '朗读已取消。' }
        }

        if (pipeline.pumpError) {
          pipeline.pcmSession.stop()
          this.cloudQueue = []
          this.activePipeline = null
          this.activeAbortController = null
          const errMsg = pipeline.pumpError
          this.updateSnapshot({
            status: 'error',
            mode: 'deepseek',
            activeTaskId: null,
            queuedCount: 0,
            bufferedBytes: 0,
            errorMessage: errMsg,
          })
          return { ok: false, error: errMsg }
        }

        if (!pipeline.receivedAnyBytes) {
          this.cloudQueue = []
          this.activePipeline = null
          this.activeAbortController = null
          const errMsg = '未收到可播放的 24kHz PCM 语音流数据，已停止后续片段。'
          this.updateSnapshot({
            status: 'error',
            mode: 'deepseek',
            activeTaskId: null,
            queuedCount: 0,
            bufferedBytes: 0,
            errorMessage: errMsg,
          })
          return { ok: false, error: errMsg }
        }

        this.activePipeline = null
      }

      if (gen === this.generation) {
        this.activeAbortController = null
        this.activePipeline = null
        this.updateSnapshot({
          status: 'idle',
          mode: 'none',
          purpose: null,
          activeTaskId: null,
          queuedCount: 0,
          bufferedBytes: 0,
          errorMessage: null,
        })
      }
      return { ok: true }
    } finally {
      this.cloudQueueRunning = false
    }
  }
}
