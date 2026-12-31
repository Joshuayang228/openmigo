/**
 * DeepSeek 语音 Playground P0 候选的纯内存夹具与仿真驱动。
 *
 * 背景：Playground 必须在零麦克风硬件、零网络请求、零 electronAPI、零 localStorage 的前提下，
 *       通过真实的 SpeechRecorder + LocalVadAudioSegmenter + SpeechDictationController 链路
 *       演示「边说边转」智能分段与「结束后转写」整段两种模式。
 * 设计意图：提供确定性合成 PCM 音频帧发生器（仅内存 Float32Array）与可控内存转写传输层，
 *           使候选页与 E2E 覆盖停顿切段、长句、乱序/延迟响应、部分失败、2 分钟尾段确认、取消与切会话清理。
 * 关键约束：严禁访问 navigator.mediaDevices、window.speechSynthesis、fetch、window.electronAPI 或 localStorage。
 */

import {
  SPEECH_ASR_TARGET_SAMPLE_RATE,
  type SpeechAsrRequest,
  type SpeechAsrResult,
  type SpeechCancelInput,
  type SpeechInputMode,
} from '../../../shared/speech'
import { type ChatFileAttachmentView } from '../../chat/ChatAttachments'
import {
  SpeechDictationController,
  type SpeechDictationScope,
} from '../../../services/speech-dictation-controller'
import {
  SpeechRecorder,
  type MediaTrackLike,
} from '../../../services/speech-recorder'

export type SpeechCandidateScene = 'ready' | 'empty' | 'loading' | 'error'
export type SpeechLoadingSubScene =
  | 'segmented-live'
  | 'partial-failed'
  | 'tail-confirm'
  | 'whole-transcribing'
  | 'auto-streaming'
export type SpeechErrorScenario =
  | 'mic-denied'
  | 'mic-missing'
  | 'mic-disconnected'
  | 'audio-over-limit'
  | 'rate-limited'
  | 'non-official-blocked'

export type ConsentDialogKind =
  | 'input-enable'
  | 'input-switch-segmented'
  | 'input-switch-whole'
  | 'tts'
  | 'auto-read'
  | null

export type PlaybackChannel = 'none' | 'manual' | 'audition' | 'auto'

export const SCENE_OPTIONS: readonly { id: SpeechCandidateScene; label: string }[] = [
  { id: 'ready', label: '正常可用' },
  { id: 'empty', label: '无官方连接' },
  { id: 'loading', label: '处理中' },
  { id: 'error', label: '异常恢复' },
]

export const LOADING_SUB_OPTIONS: readonly { id: SpeechLoadingSubScene; label: string }[] = [
  { id: 'segmented-live', label: '边说边转中' },
  { id: 'partial-failed', label: '部分失败恢复' },
  { id: 'tail-confirm', label: '尾段待确认' },
  { id: 'whole-transcribing', label: '整段转写中' },
  { id: 'auto-streaming', label: '流式朗读' },
]

export const ERROR_SCENARIO_OPTIONS: readonly { id: SpeechErrorScenario; label: string }[] = [
  { id: 'mic-denied', label: '系统拒权' },
  { id: 'mic-missing', label: '无麦克风' },
  { id: 'mic-disconnected', label: '中途断开' },
  { id: 'audio-over-limit', label: '超长超限' },
  { id: 'rate-limited', label: '服务繁忙' },
  { id: 'non-official-blocked', label: '非官方拦截' },
]

export const ERROR_SCENARIO_COPY: Record<SpeechErrorScenario, { title: string; description: string; actionLabel: string }> = {
  'mic-denied': {
    title: '未获得麦克风权限',
    description: '请在系统隐私设置中允许 OpenMigo 使用麦克风后重试，未授权前不会录音或上传。',
    actionLabel: '重新检测权限',
  },
  'mic-missing': {
    title: '未检测到麦克风',
    description: '请连接麦克风或检查默认音频输入设备后再试。',
    actionLabel: '重新检测设备',
  },
  'mic-disconnected': {
    title: '麦克风已断开',
    description: '已停止录音并保留此前已完成识别的片段，未完成部分不会继续上传计费。',
    actionLabel: '重新录制',
  },
  'audio-over-limit': {
    title: '录音超出长度或大小上限',
    description: '单次录音累计最长 2 分钟、最大 8 MB，已拦截继续上传且未产生额外费用。',
    actionLabel: '重新录制',
  },
  'rate-limited': {
    title: '语音服务当前较忙',
    description: '请求过于频繁，为避免重复计费未自动重试，请稍后手动重试。',
    actionLabel: '稍后重试',
  },
  'non-official-blocked': {
    title: '不支持非官方语音连接',
    description: '为保护账号密钥，语音仅支持 DeepSeek 官方连接，已拦截第三方或中转地址。',
    actionLabel: '切回官方连接',
  },
}

export const OFFICIAL_CONNECTIONS = [
  { id: 'conn-ds-official', label: 'DeepSeek 官方主账号' },
  { id: 'conn-ds-backup', label: 'DeepSeek 官方备用' },
] as const

export const CHAT_MODEL_OPTIONS = [
  { id: 'gpt-4o', label: 'OpenAI · gpt-4o' },
  { id: 'claude-sonnet-4', label: 'Anthropic · claude-sonnet-4' },
  { id: 'deepseek-chat', label: 'DeepSeek · deepseek-chat' },
] as const

export const SAMPLE_COMPANIONS = [
  { id: 'lin', name: '小林' },
  { id: 'hang', name: '小航' },
  { id: 'he', name: '阿禾' },
] as const

export const INITIAL_DRAFT = '帮我看一下今天要交的方案，'
export const INITIAL_ATTACHMENTS: readonly ChatFileAttachmentView[] = [
  { id: 'att-speech-1', name: '语音验收清单.md', sizeBytes: 2_840 },
]
export const WAVEFORM_BARS = [36, 72, 100, 58, 86, 44, 68] as const

export const SAMPLE_STREAM_RAW = [
  '<think>先整理重点，不要把代码块和思考念出来。</think>',
  '下午的风很轻，我先把今天的语音方案拆成了三段。',
  '```ts\nconst endpoint = "tts"\n```',
  '第一段确认官方连接独立复用，切换聊天模型时不会影响语音输入和朗读。',
  '第二段保证录音转写只插入草稿，不会覆盖你已经写好的内容和附件。',
].join('\n')

const SAMPLE_SEGMENT_TRANSCRIPTS = [
  '先把今天要核对的语音分段方案讲清楚，',
  '停顿后前面几句就会直接出现在听写预览里，',
  '最后收尾再一次性合并到当前草稿。',
  '补充核对一下草稿保留和附件完整性。',
] as const

const SAMPLE_WHOLE_TRANSCRIPT = '顺便核对一下 DeepSeek 语音连接和草稿保留。'

export function formatDuration(sec: number): string {
  const clamped = Math.max(0, Math.floor(sec))
  const mm = String(Math.floor(clamped / 60)).padStart(2, '0')
  const ss = String(clamped % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

function makeSyntheticTone(durationMs: number, amplitude = 0.28): Float32Array {
  const count = Math.round((SPEECH_ASR_TARGET_SAMPLE_RATE * durationMs) / 1000)
  const samples = new Float32Array(count)
  for (let i = 0; i < count; i += 1) {
    samples[i] = Math.sin((2 * Math.PI * 440 * i) / SPEECH_ASR_TARGET_SAMPLE_RATE) * amplitude
  }
  return samples
}

function makeSilence(durationMs: number): Float32Array {
  return new Float32Array(Math.round((SPEECH_ASR_TARGET_SAMPLE_RATE * durationMs) / 1000))
}

export interface PlaygroundDictationHarness {
  controller: SpeechDictationController
  /** 推送一段带自然停顿（650ms）的合成语音，触发真实 VAD 收段与逐句预览 */
  pushSpokenSentence: () => void
  /** 配置下一次分段请求返回限流失败并推送一句，用于演练部分失败保留已识别内容 */
  triggerPartialFailureOnNextSegment: () => void
  /** 模拟到达 2 分钟录音上限（分段模式留存未上传尾段，整段模式留存整段待确认） */
  triggerDurationLimit: (mode: SpeechInputMode) => void
  /** 推送极短可语音采样用于整段模式有声录音 */
  pushWholeSpeechSample: () => void
  /** 仅用于「处理中 → 整段转写中」静态样张：挂起下一次整段响应直到用户点击取消转写或切场景 */
  setHoldNextWholeTranscribe: (hold: boolean) => void
  /** 清理所有模拟定时器并释放控制器 */
  dispose: () => void
}

/**
 * 构造纯内存 Playground 听写仿真器：底层直接复用真实 SpeechRecorder + LocalVadAudioSegmenter + SpeechDictationController。
 */
export function createPlaygroundDictationHarness(options: {
  getActiveContext: () => SpeechDictationScope
  getCurrentDraft: () => string
  applyMergedDraft: (targetSessionId: string, nextDraft: string, caret: number) => void
}): PlaygroundDictationHarness {
  let emitPcm: ((channels: readonly Float32Array[], sampleRate: number) => void) | null = null
  let nextFailRateLimit = false
  let holdNextWholeTranscribe = false
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>()
  const activePendingRequests = new Map<string, { recordingId?: string; cancel: () => void }>()

  const createStubTrack = (): MediaTrackLike => ({
    stop: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })

  const recorder = new SpeechRecorder({
    maxDurationSec: 120,
    prepareMicCapture: async () => ({ armed: true }),
    getUserMedia: async () => {
      const track = createStubTrack()
      return {
        getAudioTracks: () => [track],
        getTracks: () => [track],
      }
    },
    audioCapture: {
      startCapture(_stream, onChunk) {
        emitPcm = onChunk
        return {
          stop: () => {
            if (emitPcm === onChunk) emitPcm = null
          },
        }
      },
    },
  })

  const transcribe = (req: SpeechAsrRequest): Promise<SpeechAsrResult> => {
    return new Promise((resolve) => {
      const isWhole = req.mode === 'whole'
      const delayMs = isWhole ? 480 : 120
      const failNow = !isWhole && nextFailRateLimit
      if (failNow) nextFailRateLimit = false
      const holdNow = isWhole && holdNextWholeTranscribe
      if (holdNow) holdNextWholeTranscribe = false

      const finishCancelled = () => {
        activePendingRequests.delete(req.taskId)
        resolve({
          ok: false,
          taskId: req.taskId,
          sessionId: req.sessionId,
          mode: req.mode,
          roleId: req.roleId,
          recordingId: req.recordingId,
          segmentIndex: req.segmentIndex,
          code: 'CANCELLED',
          error: '语音转写已取消。',
        })
      }

      if (holdNow) {
        activePendingRequests.set(req.taskId, {
          recordingId: req.recordingId,
          cancel: finishCancelled,
        })
        return
      }

      const timer = setTimeout(() => {
        pendingTimers.delete(timer)
        activePendingRequests.delete(req.taskId)
        if (failNow) {
          resolve({
            ok: false,
            taskId: req.taskId,
            sessionId: req.sessionId,
            mode: req.mode,
            roleId: req.roleId,
            recordingId: req.recordingId,
            segmentIndex: req.segmentIndex,
            code: 'RATE_LIMITED',
            error: '语音服务当前较忙，未自动重试。',
            retryable: true,
          })
          return
        }
        const segIdx = req.segmentIndex ?? 0
        const text = isWhole
          ? SAMPLE_WHOLE_TRANSCRIPT
          : req.isFinalSegment
            ? '补充尾段确认后一起并入草稿。'
            : SAMPLE_SEGMENT_TRANSCRIPTS[segIdx % SAMPLE_SEGMENT_TRANSCRIPTS.length]
        resolve({
          ok: true,
          taskId: req.taskId,
          sessionId: req.sessionId,
          mode: req.mode,
          roleId: req.roleId,
          recordingId: req.recordingId,
          segmentIndex: req.segmentIndex,
          text,
          durationSec: 1.2,
          ms: delayMs,
        })
      }, delayMs)

      pendingTimers.add(timer)
      activePendingRequests.set(req.taskId, {
        recordingId: req.recordingId,
        cancel: () => {
          clearTimeout(timer)
          pendingTimers.delete(timer)
          finishCancelled()
        },
      })
    })
  }

  const cancelAsr = async (input?: SpeechCancelInput) => {
    const cancelledTaskIds: string[] = []
    for (const [taskId, entry] of [...activePendingRequests.entries()]) {
      if (input?.taskId && input.taskId !== taskId) continue
      if (input?.recordingId && entry.recordingId !== input.recordingId) continue
      entry.cancel()
      cancelledTaskIds.push(taskId)
    }
    return { ok: true as const, cancelledTaskIds }
  }

  const controller = new SpeechDictationController({
    recorder,
    transcribe,
    cancelAsr,
    getActiveContext: options.getActiveContext,
    getCurrentDraft: options.getCurrentDraft,
    applyMergedDraft: options.applyMergedDraft,
  })

  return {
    controller,
    pushSpokenSentence() {
      if (!emitPcm) return
      // 推送 600ms 语音 + 660ms 自然停顿，触发真实 VAD 600ms 切段
      emitPcm([makeSyntheticTone(600)], SPEECH_ASR_TARGET_SAMPLE_RATE)
      emitPcm([makeSilence(660)], SPEECH_ASR_TARGET_SAMPLE_RATE)
    },
    triggerPartialFailureOnNextSegment() {
      if (!emitPcm) return
      nextFailRateLimit = true
      emitPcm([makeSyntheticTone(500)], SPEECH_ASR_TARGET_SAMPLE_RATE)
      emitPcm([makeSilence(660)], SPEECH_ASR_TARGET_SAMPLE_RATE)
    },
    triggerDurationLimit(mode: SpeechInputMode) {
      if (!emitPcm) return
      const remainingSec = Math.max(0.5, 120 - recorder.getSnapshot().elapsedSec)
      if (mode === 'segmented') {
        // 先补齐静音至距 120s 还剩 0.5s，最后 0.5s 留作未停顿尾段触发 120s 尾段确认
        const silenceMs = Math.max(0, Math.floor((remainingSec - 0.5) * 1000))
        if (silenceMs > 0) {
          emitPcm([makeSilence(silenceMs)], SPEECH_ASR_TARGET_SAMPLE_RATE)
        }
        emitPcm([makeSyntheticTone(600)], SPEECH_ASR_TARGET_SAMPLE_RATE)
      } else {
        // 整段模式直接补齐至 120s 上限触发整段待确认
        const toneMs = Math.min(800, Math.floor(remainingSec * 1000))
        const silenceMs = Math.max(0, Math.ceil((remainingSec + 0.1) * 1000) - toneMs)
        if (toneMs > 0) emitPcm([makeSyntheticTone(toneMs)], SPEECH_ASR_TARGET_SAMPLE_RATE)
        if (silenceMs > 0) emitPcm([makeSilence(silenceMs)], SPEECH_ASR_TARGET_SAMPLE_RATE)
      }
    },
    pushWholeSpeechSample() {
      if (!emitPcm) return
      emitPcm([makeSyntheticTone(800)], SPEECH_ASR_TARGET_SAMPLE_RATE)
    },
    setHoldNextWholeTranscribe(hold: boolean) {
      holdNextWholeTranscribe = hold
    },
    dispose() {
      for (const timer of pendingTimers) clearTimeout(timer)
      pendingTimers.clear()
      activePendingRequests.clear()
      controller.dispose()
    },
  }
}
