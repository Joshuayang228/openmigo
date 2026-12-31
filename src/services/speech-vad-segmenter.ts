/**
 * 本地内存语音活动检测（VAD）与无重叠音频智能分段器。
 *
 * 背景：DeepSeek ASR 仅接受完整音频文件，用户在长语音输入时希望边说边看到前面几句以便及时纠错。
 *       本模块运行在现有 SpeechRecorder 的纯内存 16kHz 单声道音频流上，仅在录音期间工作，零外发、零落盘。
 * 设计意图：
 * - 初始参数：自然停顿约 600ms 收段；连续说话约 8s 时在末尾低能量窗口（6.5s..8.0s）寻找最小能量切点；
 * - 保留起音前 pre-roll（200ms）与尾音 post-roll（200ms），避免截断句首辅音和句尾；
 * - 跳过纯静音与极短杂音（< 160ms），不产生无效上传与计费；
 * - 严格保证相邻片段采样区间不重叠（next.startSample >= prev.endSample），完成或到时限时只冲刷尚未提交的剩余语音。
 * 关键约束：
 * - 仅处理调用方在活跃录音期间送入的内存样本，不持有任何硬件或网络引用；
 * - 所有参数均为可调初始值，后续可按实测对照继续校准。
 */

import {
  encodeMonoPcm16Wav,
  SPEECH_ASR_TARGET_SAMPLE_RATE,
  SPEECH_VAD_ENERGY_THRESHOLD,
  SPEECH_VAD_FRAME_MS,
  SPEECH_VAD_MAX_SEGMENT_MS,
  SPEECH_VAD_MIN_FINAL_SPEECH_MS,
  SPEECH_VAD_MIN_SPEECH_MS,
  SPEECH_VAD_PAUSE_MS,
  SPEECH_VAD_POST_ROLL_MS,
  SPEECH_VAD_PRE_ROLL_MS,
  SPEECH_VAD_SOFT_CUT_SEARCH_START_MS,
  validateMonoPcm16Wav,
} from '../shared/speech'

export interface LocalVadSegmenterOptions {
  sampleRate?: number
  frameMs?: number
  energyThreshold?: number
  pauseMs?: number
  maxSegmentMs?: number
  softCutSearchStartMs?: number
  preRollMs?: number
  postRollMs?: number
  minSpeechMs?: number
  minFinalSpeechMs?: number
}

export interface VadAudioSegment {
  segmentIndex: number
  wavBytes: Uint8Array
  durationSec: number
  totalBytes: number
  /** 在本次录音流中的起止采样点（严格单调不重叠：next.startSample >= prev.endSample） */
  startSample: number
  endSample: number
  isFinal: boolean
  reason: 'pause' | 'long-low-energy' | 'flush'
}

interface BufferedFrame {
  samples: Float32Array
  rms: number
  voiced: boolean
  startSample: number
  endSample: number
}

function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0
  let sumSq = 0
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i] ?? 0
    sumSq += v * v
  }
  return Math.sqrt(sumSq / samples.length)
}

function concatFrames(frames: readonly BufferedFrame[]): Float32Array {
  let total = 0
  for (const frame of frames) total += frame.samples.length
  const out = new Float32Array(total)
  let offset = 0
  for (const frame of frames) {
    out.set(frame.samples, offset)
    offset += frame.samples.length
  }
  return out
}

export class LocalVadAudioSegmenter {
  private readonly sampleRate: number
  private readonly frameSamples: number
  private readonly energyThreshold: number
  private readonly pauseFrames: number
  private readonly maxSegmentFrames: number
  private readonly softCutStartFrame: number
  private readonly preRollFrames: number
  private readonly postRollFrames: number
  private readonly minSpeechFrames: number
  private readonly minFinalSpeechFrames: number

  private pendingCarry = new Float32Array(0)
  private totalConsumedSamples = 0
  private nextSegmentIndex = 0
  private lastEmittedEndSample = 0

  private inSpeech = false
  private preRoll: BufferedFrame[] = []
  private segmentFrames: BufferedFrame[] = []
  private voicedFrameCount = 0
  private trailingSilenceFrames = 0

  constructor(options: LocalVadSegmenterOptions = {}) {
    this.sampleRate = options.sampleRate ?? SPEECH_ASR_TARGET_SAMPLE_RATE
    const frameMs = Math.max(10, options.frameMs ?? SPEECH_VAD_FRAME_MS)
    this.frameSamples = Math.max(1, Math.round((this.sampleRate * frameMs) / 1000))
    this.energyThreshold = options.energyThreshold ?? SPEECH_VAD_ENERGY_THRESHOLD
    this.pauseFrames = Math.max(1, Math.round((options.pauseMs ?? SPEECH_VAD_PAUSE_MS) / frameMs))
    this.maxSegmentFrames = Math.max(
      this.pauseFrames + 2,
      Math.round((options.maxSegmentMs ?? SPEECH_VAD_MAX_SEGMENT_MS) / frameMs),
    )
    const softCutStartMs = Math.min(
      options.softCutSearchStartMs ?? SPEECH_VAD_SOFT_CUT_SEARCH_START_MS,
      (options.maxSegmentMs ?? SPEECH_VAD_MAX_SEGMENT_MS) - frameMs * 2,
    )
    this.softCutStartFrame = Math.max(1, Math.round(softCutStartMs / frameMs))
    this.preRollFrames = Math.max(0, Math.round((options.preRollMs ?? SPEECH_VAD_PRE_ROLL_MS) / frameMs))
    this.postRollFrames = Math.max(0, Math.round((options.postRollMs ?? SPEECH_VAD_POST_ROLL_MS) / frameMs))
    this.minSpeechFrames = Math.max(1, Math.round((options.minSpeechMs ?? SPEECH_VAD_MIN_SPEECH_MS) / frameMs))
    this.minFinalSpeechFrames = Math.max(
      1,
      Math.round((options.minFinalSpeechMs ?? SPEECH_VAD_MIN_FINAL_SPEECH_MS) / frameMs),
    )
  }

  getEmittedCount(): number {
    return this.nextSegmentIndex
  }

  getTotalConsumedSamples(): number {
    return this.totalConsumedSamples
  }

  reset(): void {
    this.pendingCarry = new Float32Array(0)
    this.totalConsumedSamples = 0
    this.nextSegmentIndex = 0
    this.lastEmittedEndSample = 0
    this.inSpeech = false
    this.preRoll = []
    this.segmentFrames = []
    this.voicedFrameCount = 0
    this.trailingSilenceFrames = 0
  }

  private trimTrailingSilence(frames: BufferedFrame[]): BufferedFrame[] {
    let lastVoicedIdx = -1
    for (let i = frames.length - 1; i >= 0; i -= 1) {
      if (frames[i].voiced) {
        lastVoicedIdx = i
        break
      }
    }
    if (lastVoicedIdx < 0) return []
    const keepEnd = Math.min(frames.length, lastVoicedIdx + 1 + this.postRollFrames)
    return frames.slice(0, keepEnd)
  }

  private buildSegment(
    frames: BufferedFrame[],
    reason: VadAudioSegment['reason'],
    isFinal: boolean,
  ): VadAudioSegment | null {
    // 严格保证无重叠：过滤任何起点早于上一已发片段终点的帧
    const nonOverlapping = frames.filter((frame) => frame.startSample >= this.lastEmittedEndSample)
    if (nonOverlapping.length === 0) return null

    const pcm = concatFrames(nonOverlapping)
    if (pcm.length === 0) return null

    const wavBytes = encodeMonoPcm16Wav(pcm, this.sampleRate)
    const check = validateMonoPcm16Wav(wavBytes)
    if (!check.ok) return null

    const startSample = nonOverlapping[0].startSample
    const endSample = nonOverlapping[nonOverlapping.length - 1].endSample
    this.lastEmittedEndSample = endSample

    const segment: VadAudioSegment = {
      segmentIndex: this.nextSegmentIndex,
      wavBytes,
      durationSec: check.durationSec,
      totalBytes: check.totalBytes,
      startSample,
      endSample,
      isFinal,
      reason,
    }
    this.nextSegmentIndex += 1
    return segment
  }

  private recountActiveBuffer(): void {
    let voiced = 0
    let trailingSilence = 0
    for (let i = 0; i < this.segmentFrames.length; i += 1) {
      if (this.segmentFrames[i].voiced) {
        voiced += 1
        trailingSilence = 0
      } else {
        trailingSilence += 1
      }
    }
    this.voicedFrameCount = voiced
    this.trailingSilenceFrames = trailingSilence
  }

  private processFrame(frame: BufferedFrame, emitted: VadAudioSegment[]): void {
    if (!this.inSpeech) {
      if (frame.voiced) {
        this.inSpeech = true
        // 携带停顿前的 pre-roll 帧以保留句首起音，同时立即清空 preRoll 防止跨段重叠
        this.segmentFrames = [...this.preRoll, frame]
        this.preRoll = []
        this.voicedFrameCount = 1
        this.trailingSilenceFrames = 0
      } else if (this.preRollFrames > 0) {
        this.preRoll.push(frame)
        if (this.preRoll.length > this.preRollFrames) {
          this.preRoll.shift()
        }
      }
      return
    }

    this.segmentFrames.push(frame)
    if (frame.voiced) {
      this.voicedFrameCount += 1
      this.trailingSilenceFrames = 0
    } else {
      this.trailingSilenceFrames += 1
    }

    // 条件 1：自然停顿约 600ms，收段并截去多余尾部静音（保留 post-roll 尾音）
    if (this.trailingSilenceFrames >= this.pauseFrames) {
      const kept = this.voicedFrameCount >= this.minSpeechFrames
        ? this.trimTrailingSilence(this.segmentFrames)
        : []
      this.inSpeech = false
      this.segmentFrames = []
      this.preRoll = []
      this.voicedFrameCount = 0
      this.trailingSilenceFrames = 0

      if (kept.length > 0) {
        const seg = this.buildSegment(kept, 'pause', false)
        if (seg) emitted.push(seg)
      }
      return
    }

    // 条件 2：连续约 8 秒未停顿，在末尾低能量窗口（6.5s..8.0s）寻找最小 RMS 切点，保留剩余帧无缝衔接下一段
    if (this.segmentFrames.length >= this.maxSegmentFrames) {
      const searchStart = Math.min(this.softCutStartFrame, this.segmentFrames.length - 1)
      let minIdx = searchStart
      let minRms = this.segmentFrames[searchStart].rms
      for (let i = searchStart + 1; i < this.segmentFrames.length; i += 1) {
        if (this.segmentFrames[i].rms <= minRms) {
          minRms = this.segmentFrames[i].rms
          minIdx = i
        }
      }

      const cutFrames = this.segmentFrames.slice(0, minIdx + 1)
      const remainderFrames = this.segmentFrames.slice(minIdx + 1)

      const seg = this.buildSegment(cutFrames, 'long-low-energy', false)
      if (seg) emitted.push(seg)

      if (remainderFrames.length > 0) {
        this.segmentFrames = remainderFrames
        this.recountActiveBuffer()
        this.inSpeech = true
      } else {
        this.segmentFrames = []
        this.voicedFrameCount = 0
        this.trailingSilenceFrames = 0
        this.preRoll = []
        this.inSpeech = false
      }
    }
  }

  /**
   * 向本地 VAD 推入一段 16kHz 单声道 Float32 音频，返回本次触发切分的独立 WAV 片段数组（可能为空）。
   */
  push(monoSamples: Float32Array): VadAudioSegment[] {
    if (!monoSamples || monoSamples.length === 0) return []
    const emitted: VadAudioSegment[] = []

    let combined: Float32Array
    if (this.pendingCarry.length > 0) {
      combined = new Float32Array(this.pendingCarry.length + monoSamples.length)
      combined.set(this.pendingCarry, 0)
      combined.set(monoSamples, this.pendingCarry.length)
    } else {
      combined = monoSamples
    }

    let offset = 0
    while (offset + this.frameSamples <= combined.length) {
      const slice = combined.slice(offset, offset + this.frameSamples)
      const startSample = this.totalConsumedSamples
      const endSample = startSample + slice.length
      this.totalConsumedSamples = endSample

      const rms = computeRms(slice)
      this.processFrame(
        {
          samples: slice,
          rms,
          voiced: rms > this.energyThreshold,
          startSample,
          endSample,
        },
        emitted,
      )
      offset += this.frameSamples
    }

    this.pendingCarry = offset < combined.length ? combined.slice(offset) : new Float32Array(0)
    return emitted
  }

  /**
   * 录音完成或到时限时冲刷剩余尚未提交的尾段语音；若仅剩静音则返回 null。
   */
  flushRemaining(): VadAudioSegment | null {
    if (this.pendingCarry.length > 0 && this.inSpeech) {
      const tailSlice = this.pendingCarry
      const startSample = this.totalConsumedSamples
      const endSample = startSample + tailSlice.length
      this.totalConsumedSamples = endSample
      const rms = computeRms(tailSlice)
      this.segmentFrames.push({
        samples: tailSlice,
        rms,
        voiced: rms > this.energyThreshold,
        startSample,
        endSample,
      })
      if (rms > this.energyThreshold) {
        this.voicedFrameCount += 1
        this.trailingSilenceFrames = 0
      }
    }
    this.pendingCarry = new Float32Array(0)

    const shouldEmit = this.inSpeech && this.voicedFrameCount >= this.minFinalSpeechFrames
    const kept = shouldEmit ? this.trimTrailingSilence(this.segmentFrames) : []

    this.inSpeech = false
    this.preRoll = []
    this.segmentFrames = []
    this.voicedFrameCount = 0
    this.trailingSilenceFrames = 0

    if (kept.length === 0) return null
    return this.buildSegment(kept, 'flush', true)
  }
}
