/**
 * 渲染层纯内存语音录音基础模块（输出单声道 16 位 PCM WAV，双端校验 120 秒与 8 MiB）。
 *
 * 背景：语音输入需要点击开始录音、再次点击结束并转写、随时取消，并在到达 120 秒上限时
 *       自动停录等待用户确认上传；同时必须优雅处理系统拒权、设备缺失、中途断开以及
 *       异步授权 / getUserMedia / 采集器初始化期间发生取消或重启的竞态。
 * 设计意图：
 * - 使用单调递增 `opGeneration` 守护每次 `start()`、`cancel()` 与 `stopAndEncode()`；
 * - 在 `prepareMicCapture`、`getUserMedia`、`audioCapture.startCapture` 每个 `await` 后均校验代际，
 *   一旦过期立即停止迟到返回的 `MediaStreamTrack` 和采集句柄，绝不泄露麦克风指示灯；
 * - 旧代际的 `onPcmChunk` 与 `track.ended` 回调直接忽略，绝不污染新录音任务；
 * - 仅使用浏览器原生 MediaDevices + Web Audio API 在内存中采集并下采样为 16kHz 单声道 16 位 PCM WAV，
 *   零额外依赖、零落盘、永远传 `video: false`。
 * 关键约束：
 * - 到 120 秒时限只停录并缓存内存 WAV，等待用户显式确认后才交给上传逻辑。
 */

import {
  downsampleToMono,
  encodeMonoPcm16Wav,
  SPEECH_ASR_MAX_DURATION_SEC,
  SPEECH_ASR_TARGET_SAMPLE_RATE,
  validateMonoPcm16Wav,
  type SpeechInputMode,
  type SpeechPrepareMicCaptureInput,
} from '../shared/speech'

export type SpeechRecorderState = 'idle' | 'recording' | 'awaiting-upload-confirm' | 'error'

export type SpeechRecorderErrorCode =
  | 'CANCELLED'
  | 'PERMISSION_DENIED'
  | 'DEVICE_NOT_FOUND'
  | 'DEVICE_BUSY'
  | 'DEVICE_DISCONNECTED'
  | 'AUDIO_INVALID'
  | 'AUDIO_TOO_LARGE'
  | 'AUDIO_TOO_LONG'
  | 'UNSUPPORTED_ENV'

export interface RecordedWavPayload {
  wavBytes: Uint8Array
  durationSec: number
  totalBytes: number
  reachedLimit: boolean
}

export interface SpeechRecorderSnapshot {
  state: SpeechRecorderState
  elapsedSec: number
  maxDurationSec: number
  pendingWav: RecordedWavPayload | null
  errorCode: SpeechRecorderErrorCode | null
  errorMessage: string | null
}

export interface MediaTrackLike {
  stop: () => void
  addEventListener: (type: 'ended', listener: () => void) => void
  removeEventListener: (type: 'ended', listener: () => void) => void
}

export interface MediaStreamLike {
  getAudioTracks: () => MediaTrackLike[]
  getTracks: () => MediaTrackLike[]
}

export interface AudioCaptureHandle {
  stop: () => Promise<void> | void
}

export interface AudioCaptureAdapter {
  startCapture: (
    stream: MediaStreamLike,
    onPcmChunk: (channels: readonly Float32Array[], sampleRate: number) => void,
  ) => AudioCaptureHandle | Promise<AudioCaptureHandle>
}

export interface SpeechRecorderStartOptions {
  mode?: SpeechInputMode
  /** 分段模式设为 true 时跳过整段 PCM 累计缓冲，改由 onMonoChunk 直接送入本地 VAD 切分，避免双份 120s 内存驻留。 */
  skipWholeBuffer?: boolean
  onMonoChunk?: (mono: Float32Array, elapsedSec: number) => void
  onLimitReached?: (elapsedSec: number) => void
}

export interface SpeechRecorderDeps {
  prepareMicCapture?: (input?: SpeechPrepareMicCaptureInput) => Promise<{ armed: boolean; error?: string }>
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStreamLike>
  audioCapture?: AudioCaptureAdapter
  maxDurationSec?: number
  targetSampleRate?: number
}

function classifyGetUserMediaError(error: unknown): { code: SpeechRecorderErrorCode; message: string } {
  const name = error instanceof Error ? error.name : ''
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return {
      code: 'PERMISSION_DENIED',
      message: '麦克风权限被拒绝，请在系统设置开启麦克风权限后重试。',
    }
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return {
      code: 'DEVICE_NOT_FOUND',
      message: '未检测到可用麦克风设备，请接入设备后重试。',
    }
  }
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
    return {
      code: 'DEVICE_BUSY',
      message: '麦克风正被其他程序占用或暂时无法打开，请稍后重试。',
    }
  }
  return {
    code: 'UNSUPPORTED_ENV',
    message: '当前环境无法访问麦克风，请检查系统音频设置。',
  }
}

function stopStreamTracksSafe(stream: MediaStreamLike | null | undefined): void {
  if (!stream) return
  for (const track of stream.getTracks()) {
    try { track.stop() } catch { /* ignore */ }
  }
}

function createDefaultWebAudioCapture(): AudioCaptureAdapter {
  return {
    startCapture(stream, onPcmChunk) {
      const AudioCtx = globalThis.AudioContext
        ?? (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (!AudioCtx) {
        throw new Error('AudioContext 不可用')
      }
      const ctx = new AudioCtx()
      const source = ctx.createMediaStreamSource(stream as unknown as MediaStream)
      const processor = ctx.createScriptProcessor(4096, 1, 1)
      const silentGain = ctx.createGain()
      silentGain.gain.value = 0

      processor.onaudioprocess = (event: AudioProcessingEvent) => {
        const channel = event.inputBuffer.getChannelData(0)
        onPcmChunk([new Float32Array(channel)], ctx.sampleRate)
      }

      source.connect(processor)
      processor.connect(silentGain)
      silentGain.connect(ctx.destination)

      return {
        async stop() {
          processor.onaudioprocess = null
          try { source.disconnect() } catch { /* ignore */ }
          try { processor.disconnect() } catch { /* ignore */ }
          try { silentGain.disconnect() } catch { /* ignore */ }
          await ctx.close().catch(() => undefined)
        },
      }
    },
  }
}

function concatFloat32(chunks: readonly Float32Array[]): Float32Array {
  let total = 0
  for (const chunk of chunks) total += chunk.length
  const out = new Float32Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

export class SpeechRecorder {
  private readonly prepareMicCapture?: SpeechRecorderDeps['prepareMicCapture']
  private readonly getUserMedia: NonNullable<SpeechRecorderDeps['getUserMedia']>
  private readonly audioCapture: AudioCaptureAdapter
  private readonly maxDurationSec: number
  private readonly targetSampleRate: number

  private opGeneration = 0
  private state: SpeechRecorderState = 'idle'
  private elapsedSec = 0
  private pendingWav: RecordedWavPayload | null = null
  private errorCode: SpeechRecorderErrorCode | null = null
  private errorMessage: string | null = null

  private activeStream: MediaStreamLike | null = null
  private activeCaptureHandle: AudioCaptureHandle | null = null
  private activeTrackCleanups: Array<() => void> = []
  private pcmChunks: Float32Array[] = []
  private capturedSamples = 0
  private activeSkipWholeBuffer = false
  private activeOnMonoChunk: ((mono: Float32Array, elapsedSec: number) => void) | null = null
  private activeOnLimitReached: ((elapsedSec: number) => void) | null = null
  private readonly listeners = new Set<(snapshot: SpeechRecorderSnapshot) => void>()

  constructor(deps: SpeechRecorderDeps = {}) {
    this.prepareMicCapture = deps.prepareMicCapture
    this.getUserMedia = deps.getUserMedia ?? ((constraints) => {
      if (!globalThis.navigator?.mediaDevices?.getUserMedia) {
        return Promise.reject(new Error('MediaDevices 不可用'))
      }
      return globalThis.navigator.mediaDevices.getUserMedia(constraints) as unknown as Promise<MediaStreamLike>
    })
    this.audioCapture = deps.audioCapture ?? createDefaultWebAudioCapture()
    this.maxDurationSec = Math.min(deps.maxDurationSec ?? SPEECH_ASR_MAX_DURATION_SEC, SPEECH_ASR_MAX_DURATION_SEC)
    this.targetSampleRate = deps.targetSampleRate ?? SPEECH_ASR_TARGET_SAMPLE_RATE
  }

  subscribe(listener: (snapshot: SpeechRecorderSnapshot) => void): () => void {
    this.listeners.add(listener)
    listener(this.getSnapshot())
    return () => { this.listeners.delete(listener) }
  }

  getSnapshot(): SpeechRecorderSnapshot {
    return {
      state: this.state,
      elapsedSec: this.elapsedSec,
      maxDurationSec: this.maxDurationSec,
      pendingWav: this.pendingWav,
      errorCode: this.errorCode,
      errorMessage: this.errorMessage,
    }
  }

  private emit(): void {
    const snap = this.getSnapshot()
    for (const listener of this.listeners) {
      listener(snap)
    }
  }

  /**
   * 同步摘除当前活跃硬件引用并异步释放，保证并发重启不会误杀新任务刚绑定的轨道或句柄。
   */
  private async releaseHardware(): Promise<void> {
    const cleanups = this.activeTrackCleanups
    this.activeTrackCleanups = []
    for (const cleanup of cleanups) cleanup()

    const handle = this.activeCaptureHandle
    this.activeCaptureHandle = null

    const stream = this.activeStream
    this.activeStream = null

    if (handle) {
      await Promise.resolve(handle.stop()).catch(() => undefined)
    }
    stopStreamTracksSafe(stream)
  }

  private buildValidatedWav(
    chunks: readonly Float32Array[],
    reachedLimit: boolean,
  ):
    | { ok: true; payload: RecordedWavPayload }
    | { ok: false; code: SpeechRecorderErrorCode; message: string } {
    const mono = concatFloat32(chunks)
    const maxSamples = Math.floor(this.maxDurationSec * this.targetSampleRate)
    const trimmed = mono.length > maxSamples ? mono.subarray(0, maxSamples) : mono
    if (trimmed.length === 0) {
      return { ok: false, code: 'AUDIO_INVALID', message: '未录到有效声音，请重新录制。' }
    }
    const wavBytes = encodeMonoPcm16Wav(trimmed, this.targetSampleRate)
    const check = validateMonoPcm16Wav(wavBytes)
    if (!check.ok) {
      const code: SpeechRecorderErrorCode =
        check.code === 'FILE_TOO_LARGE'
          ? 'AUDIO_TOO_LARGE'
          : check.code === 'DURATION_TOO_LONG'
            ? 'AUDIO_TOO_LONG'
            : 'AUDIO_INVALID'
      return { ok: false, code, message: check.error }
    }
    return {
      ok: true,
      payload: {
        wavBytes,
        durationSec: check.durationSec,
        totalBytes: check.totalBytes,
        reachedLimit,
      },
    }
  }

  async start(
    options?: SpeechRecorderStartOptions,
  ): Promise<{ ok: true } | { ok: false; code: SpeechRecorderErrorCode; message: string }> {
    // 同步推进代际，立刻使任何挂起中的旧 start() 或旧回调失效
    const myGen = ++this.opGeneration
    this.pcmChunks = []
    this.capturedSamples = 0
    this.elapsedSec = 0
    this.pendingWav = null
    this.errorCode = null
    this.errorMessage = null
    this.state = 'idle'
    this.activeSkipWholeBuffer = Boolean(options?.skipWholeBuffer)
    this.activeOnMonoChunk = options?.onMonoChunk ?? null
    this.activeOnLimitReached = options?.onLimitReached ?? null
    this.emit()

    await this.releaseHardware()
    if (myGen !== this.opGeneration) {
      return { ok: false, code: 'CANCELLED', message: '录音已取消。' }
    }

    if (this.prepareMicCapture) {
      let prep: { armed: boolean; error?: string }
      try {
        prep = await this.prepareMicCapture(options?.mode ? { mode: options.mode } : undefined)
      } catch {
        if (myGen !== this.opGeneration) {
          return { ok: false, code: 'CANCELLED', message: '录音已取消。' }
        }
        this.state = 'error'
        this.errorCode = 'PERMISSION_DENIED'
        this.errorMessage = '麦克风权限校验失败，请重试。'
        this.emit()
        return { ok: false, code: 'PERMISSION_DENIED', message: this.errorMessage }
      }
      if (myGen !== this.opGeneration) {
        return { ok: false, code: 'CANCELLED', message: '录音已取消。' }
      }
      if (!prep.armed) {
        this.state = 'error'
        this.errorCode = 'PERMISSION_DENIED'
        this.errorMessage = prep.error || '未能获取麦克风授权。'
        this.emit()
        return { ok: false, code: 'PERMISSION_DENIED', message: this.errorMessage }
      }
    }

    let stream: MediaStreamLike
    try {
      stream = await this.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
        },
        video: false,
      })
    } catch (error) {
      if (myGen !== this.opGeneration) {
        return { ok: false, code: 'CANCELLED', message: '录音已取消。' }
      }
      const classified = classifyGetUserMediaError(error)
      this.state = 'error'
      this.errorCode = classified.code
      this.errorMessage = classified.message
      this.emit()
      return { ok: false, code: classified.code, message: classified.message }
    }

    // 关键竞态保护：若在等待 getUserMedia 期间发生了 cancel() 或重启，立刻关闭迟到流的所有轨道
    if (myGen !== this.opGeneration) {
      stopStreamTracksSafe(stream)
      return { ok: false, code: 'CANCELLED', message: '录音已取消。' }
    }

    const localTrackCleanups: Array<() => void> = []
    for (const track of stream.getAudioTracks()) {
      const onEnded = () => {
        if (myGen !== this.opGeneration || this.state !== 'recording') return
        void this.handleTrackDisconnected(myGen)
      }
      track.addEventListener('ended', onEnded)
      localTrackCleanups.push(() => track.removeEventListener('ended', onEnded))
    }

    const cleanupLocalTracks = () => {
      for (const cleanup of localTrackCleanups) cleanup()
      localTrackCleanups.length = 0
    }

    const maxSamples = Math.floor(this.maxDurationSec * this.targetSampleRate)

    let captureHandle: AudioCaptureHandle
    try {
      captureHandle = await Promise.resolve(
        this.audioCapture.startCapture(stream, (channels, sourceRate) => {
          if (myGen !== this.opGeneration || this.state !== 'recording') return
          const mono = downsampleToMono(channels, sourceRate, this.targetSampleRate)
          if (mono.length === 0) return
          const remaining = Math.max(0, maxSamples - this.capturedSamples)
          const clipped = mono.length > remaining ? mono.subarray(0, remaining) : mono
          if (clipped.length > 0) {
            if (!this.activeSkipWholeBuffer) {
              this.pcmChunks.push(clipped)
            }
            this.capturedSamples += clipped.length
            this.elapsedSec = Math.min(this.maxDurationSec, this.capturedSamples / this.targetSampleRate)
            this.activeOnMonoChunk?.(clipped, this.elapsedSec)
          }
          if (this.capturedSamples >= maxSamples) {
            void this.handleReachedDurationLimit(myGen)
          } else {
            this.emit()
          }
        }),
      )
    } catch {
      cleanupLocalTracks()
      stopStreamTracksSafe(stream)
      if (myGen !== this.opGeneration) {
        return { ok: false, code: 'CANCELLED', message: '录音已取消。' }
      }
      this.pcmChunks = []
      this.state = 'error'
      this.errorCode = 'UNSUPPORTED_ENV'
      this.errorMessage = '音频采集器初始化失败，请重试。'
      this.emit()
      return { ok: false, code: 'UNSUPPORTED_ENV', message: this.errorMessage }
    }

    // 关键竞态保护：若在异步 startCapture 初始化期间发生取消或重启，立刻释放刚建好的句柄与流轨道
    if (myGen !== this.opGeneration) {
      cleanupLocalTracks()
      await Promise.resolve(captureHandle.stop()).catch(() => undefined)
      stopStreamTracksSafe(stream)
      return { ok: false, code: 'CANCELLED', message: '录音已取消。' }
    }

    this.activeStream = stream
    this.activeCaptureHandle = captureHandle
    this.activeTrackCleanups = localTrackCleanups
    this.pcmChunks = []
    this.capturedSamples = 0
    this.elapsedSec = 0
    this.state = 'recording'
    this.emit()
    return { ok: true }
  }

  private async handleTrackDisconnected(expectedGen: number): Promise<void> {
    if (expectedGen !== this.opGeneration || this.state !== 'recording') return
    // 推进代际避免后续回调继续写入
    const nextGen = ++this.opGeneration
    this.activeOnMonoChunk = null
    this.activeOnLimitReached = null
    await this.releaseHardware()
    if (nextGen !== this.opGeneration) return
    this.pcmChunks = []
    this.capturedSamples = 0
    this.pendingWav = null
    this.state = 'error'
    this.errorCode = 'DEVICE_DISCONNECTED'
    this.errorMessage = '麦克风设备中途断开，已停止录音，请检查设备后重录。'
    this.emit()
  }

  private async handleReachedDurationLimit(expectedGen: number): Promise<void> {
    if (expectedGen !== this.opGeneration || this.state !== 'recording') return
    const nextGen = ++this.opGeneration
    const skipWholeBuffer = this.activeSkipWholeBuffer
    const onLimitReached = this.activeOnLimitReached
    const snapshotChunks = this.pcmChunks
    this.pcmChunks = []
    this.capturedSamples = 0
    this.activeOnMonoChunk = null
    this.activeOnLimitReached = null
    await this.releaseHardware()
    if (nextGen !== this.opGeneration) return

    if (skipWholeBuffer) {
      this.state = 'awaiting-upload-confirm'
      this.pendingWav = null
      this.elapsedSec = this.maxDurationSec
      this.errorCode = null
      this.errorMessage = null
      this.emit()
      onLimitReached?.(this.elapsedSec)
      return
    }

    const encoded = this.buildValidatedWav(snapshotChunks, true)
    if (!encoded.ok) {
      this.state = 'error'
      this.errorCode = encoded.code
      this.errorMessage = encoded.message
      this.pendingWav = null
    } else {
      this.state = 'awaiting-upload-confirm'
      this.pendingWav = encoded.payload
      this.elapsedSec = encoded.payload.durationSec
      this.errorCode = null
      this.errorMessage = null
    }
    this.emit()
    onLimitReached?.(this.elapsedSec)
  }

  /**
   * 仅停止硬件采集并返回（分段模式由上层 VAD 冲刷剩余尾段，不整段编码）。
   */
  async stopCaptureOnly(): Promise<{ ok: true } | { ok: false; code: SpeechRecorderErrorCode; message: string }> {
    if (this.state !== 'recording' && this.state !== 'awaiting-upload-confirm') {
      return { ok: false, code: 'AUDIO_INVALID', message: '当前未在录音中。' }
    }
    const nextGen = ++this.opGeneration
    this.pcmChunks = []
    this.capturedSamples = 0
    this.pendingWav = null
    this.elapsedSec = 0
    this.activeOnMonoChunk = null
    this.activeOnLimitReached = null
    await this.releaseHardware()
    if (nextGen !== this.opGeneration) {
      return { ok: false, code: 'CANCELLED', message: '录音已取消。' }
    }
    this.state = 'idle'
    this.errorCode = null
    this.errorMessage = null
    this.emit()
    return { ok: true }
  }

  /**
   * 用户主动结束录音并立即产出校验通过的内存 WAV，供上层提交 ASR。
   */
  async stopAndEncode(): Promise<
    | { ok: true; payload: RecordedWavPayload }
    | { ok: false; code: SpeechRecorderErrorCode; message: string }
  > {
    if (this.state === 'awaiting-upload-confirm' && this.pendingWav) {
      const payload = this.pendingWav
      this.pendingWav = null
      this.state = 'idle'
      this.elapsedSec = 0
      this.emit()
      return { ok: true, payload }
    }
    if (this.state !== 'recording') {
      return { ok: false, code: 'AUDIO_INVALID', message: '当前未在录音中。' }
    }
    const nextGen = ++this.opGeneration
    const snapshotChunks = this.pcmChunks
    this.pcmChunks = []
    this.capturedSamples = 0
    this.elapsedSec = 0
    this.activeOnMonoChunk = null
    this.activeOnLimitReached = null
    await this.releaseHardware()
    if (nextGen !== this.opGeneration) {
      return { ok: false, code: 'CANCELLED', message: '录音已取消。' }
    }
    const encoded = this.buildValidatedWav(snapshotChunks, false)
    if (!encoded.ok) {
      this.state = 'error'
      this.errorCode = encoded.code
      this.errorMessage = encoded.message
      this.emit()
      return encoded
    }
    this.state = 'idle'
    this.errorCode = null
    this.errorMessage = null
    this.emit()
    return { ok: true, payload: encoded.payload }
  }

  /**
   * 随时取消录音（含异步授权/getUserMedia/采集初始化阶段）或丢弃待确认缓冲 WAV，彻底释放麦克风轨道。
   */
  async cancel(): Promise<void> {
    this.opGeneration += 1
    this.pcmChunks = []
    this.capturedSamples = 0
    this.pendingWav = null
    this.elapsedSec = 0
    this.errorCode = null
    this.errorMessage = null
    this.activeOnMonoChunk = null
    this.activeOnLimitReached = null
    this.state = 'idle'
    this.emit()
    await this.releaseHardware()
  }
}
