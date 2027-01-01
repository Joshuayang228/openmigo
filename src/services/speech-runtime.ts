/**
 * 正式渲染层语音运行时协调器（统一播放单例、前台流式自动朗读与设置变更通知）。
 *
 * 背景：步骤 2 将语音正式接入「设置 → 模型 → 语音」与正式 Chat。设置页试听与聊天页手动/自动朗读
 *       必须共用同一个 SpeechPlaybackController 以保证严格互斥；流式自动朗读必须仅针对当前前台活跃回合
 *       的新增可见正文分段播放，绝不朗读思考块、工具过程、代码块、历史消息或后台会话。
 * 设计意图：
 * - `ForegroundSpeechAutoReader` 为纯依赖注入类，可在单元测试中零浏览器副作用完整验证边界与停播竞态；
 * - `getFormalSpeechPlaybackController` 惰性绑定 `window.electronAPI.speech`（仅在正式宿主调用时挂载），
 *   避免在 Playground 或纯单测环境误触 IPC；
 * - `notifyFormalSpeechConfigChanged` 在纯内存广播语音设置/授权变更，使聊天页立即同步状态并中止失效任务。
 * 关键约束：
 * - 不直接 import React 页面组件（App.tsx / SettingsPanel.tsx）；
 * - 不读写 localStorage，不打印或缓存 API Key、音频或转写正文。
 */

import {
  createSpeechSentenceSegmenter,
  resolveCompanionSpeechVoice,
  type DeepSeekSpeechVoiceId,
  type SpeechConfigStatus,
  type SpeechSentenceSegmenter,
} from '../shared/speech'
import { SpeechPlaybackController, type SpeechPlaybackSnapshot } from './speech-player'

export const SPEECH_AUDITION_SAMPLE_TEXT = '你好，这是当前默认音色的试听示例。'

export interface AutoReadTurnContext {
  sessionId: string
  roleId: string
  messageId?: string
}

export interface AutoReadEligibilityConfig {
  eligible: boolean
  connectionId?: string
  voiceId?: DeepSeekSpeechVoiceId
}

export interface ForegroundSpeechAutoReaderDeps {
  playback: Pick<SpeechPlaybackController, 'enqueueDeepSeekSegment' | 'stop' | 'getSnapshot'>
  resolveConfig: (ctx: AutoReadTurnContext) => AutoReadEligibilityConfig
  onError?: (message: string) => void
  segmenterOptions?: {
    minChars?: number
    maxSegmentChars?: number
    maxTotalWeightedChars?: number
  }
}

/**
 * 前台流式回复自动朗读协调器。
 *
 * 严格约束：
 * - 仅在 `beginTurn` 显式启动的新回复回合中接收可见正文增量；历史回放不调用此协调器；
 * - 任何切换会话、切角色、切视图、手动停止生成、开始录音、手动朗读或设置/授权变更都应调用 `stop()`，
 *   立即递增代际、重置分段器并仅在当前正在自动朗读时停播；
 * - 任一片段失败后立刻停止本轮自动朗读，绝不静默重试。
 */
export class ForegroundSpeechAutoReader {
  private readonly playback: ForegroundSpeechAutoReaderDeps['playback']
  private readonly resolveConfig: ForegroundSpeechAutoReaderDeps['resolveConfig']
  private readonly onError?: (message: string) => void
  private readonly segmenter: SpeechSentenceSegmenter

  private turnGeneration = 0
  private activeTurn: AutoReadTurnContext | null = null
  private failedInTurn = false

  constructor(deps: ForegroundSpeechAutoReaderDeps) {
    this.playback = deps.playback
    this.resolveConfig = deps.resolveConfig
    this.onError = deps.onError
    this.segmenter = createSpeechSentenceSegmenter(deps.segmenterOptions)
  }

  beginTurn(ctx: AutoReadTurnContext): boolean {
    this.stop()
    const config = this.resolveConfig(ctx)
    if (!config.eligible) {
      return false
    }
    this.turnGeneration += 1
    this.activeTurn = { ...ctx }
    this.failedInTurn = false
    this.segmenter.reset()
    return true
  }

  pushTextDelta(sessionId: string, delta: string): void {
    if (!this.activeTurn || this.activeTurn.sessionId !== sessionId || this.failedInTurn || !delta) {
      return
    }
    const config = this.resolveConfig(this.activeTurn)
    if (!config.eligible) {
      this.stop()
      return
    }
    const readySegments = this.segmenter.push(delta)
    if (readySegments.length === 0) return
    this.enqueueSegments(readySegments, this.activeTurn, config, this.turnGeneration)
  }

  finishTurn(sessionId: string, abortedOrFailed: boolean): void {
    if (!this.activeTurn || this.activeTurn.sessionId !== sessionId) return
    const turn = this.activeTurn
    const gen = this.turnGeneration
    this.activeTurn = null
    if (abortedOrFailed || this.failedInTurn) {
      this.segmenter.reset()
      if (this.playback.getSnapshot().purpose === 'auto') {
        this.playback.stop()
      }
      return
    }
    const config = this.resolveConfig(turn)
    const remaining = config.eligible ? this.segmenter.flush() : []
    this.segmenter.reset()
    if (remaining.length > 0 && config.eligible) {
      this.enqueueSegments(remaining, turn, config, gen)
    }
  }

  stop(): void {
    this.turnGeneration += 1
    this.activeTurn = null
    this.failedInTurn = false
    this.segmenter.reset()
    if (this.playback.getSnapshot().purpose === 'auto') {
      this.playback.stop()
    }
  }

  isActiveForSession(sessionId: string): boolean {
    return this.activeTurn?.sessionId === sessionId && !this.failedInTurn
  }

  private enqueueSegments(
    segments: readonly string[],
    turn: AutoReadTurnContext,
    config: AutoReadEligibilityConfig,
    gen: number,
  ): void {
    for (const segmentText of segments) {
      if (gen !== this.turnGeneration || this.failedInTurn) return
      void this.playback.enqueueDeepSeekSegment({
        sessionId: turn.sessionId,
        messageId: turn.messageId,
        text: segmentText,
        purpose: 'auto',
        roleId: turn.roleId,
        voiceId: config.voiceId,
        connectionId: config.connectionId,
      }).then((res) => {
        if (gen !== this.turnGeneration) return
        if (!res.ok) {
          this.failedInTurn = true
          this.activeTurn = null
          this.segmenter.reset()
          if (res.error) this.onError?.(res.error)
        }
      })
    }
  }
}

export function resolveAutoReadEligibility(
  status: SpeechConfigStatus | null,
  roleId: string,
): AutoReadEligibilityConfig {
  if (!status || !status.ready || !status.connectionId) {
    return { eligible: false }
  }
  if (
    status.ttsMode !== 'deepseek'
    || !status.ttsCloudConsent
    || !status.autoReadEnabled
    || !status.autoReadConsent
  ) {
    return { eligible: false }
  }
  const voiceId = resolveCompanionSpeechVoice(
    roleId,
    JSON.stringify(status.voiceByRole ?? {}),
    status.defaultVoice,
  )
  return {
    eligible: true,
    connectionId: status.connectionId,
    voiceId,
  }
}

// ── 正式渲染层全局共享播放控制器（设置页试听与聊天页手动/自动朗读互斥） ──

let sharedFormalPlayback: SpeechPlaybackController | null = null
let sharedTtsUnsubscribe: (() => void) | null = null

export function getFormalSpeechPlaybackController(): SpeechPlaybackController {
  if (sharedFormalPlayback) return sharedFormalPlayback

  const controller = new SpeechPlaybackController({
    cloudTransport: {
      startTts: async (req) => {
        const api = typeof window !== 'undefined' ? window.electronAPI?.speech : undefined
        if (!api?.tts) {
          return {
            ok: false,
            taskId: req.taskId,
            sessionId: req.sessionId,
            code: 'UNCONFIGURED',
            error: '语音合成服务当前不可用。',
          }
        }
        return api.tts(req)
      },
      cancelRemote: (input) => {
        const api = typeof window !== 'undefined' ? window.electronAPI?.speech : undefined
        return api?.cancel?.(input)
      },
    },
  })

  if (typeof window !== 'undefined' && window.electronAPI?.speech?.onTtsEvent) {
    sharedTtsUnsubscribe = window.electronAPI.speech.onTtsEvent((event) => {
      void controller.handleStreamEvent(event)
    })
  }

  sharedFormalPlayback = controller
  return controller
}

export function disposeFormalSpeechPlaybackController(): void {
  if (sharedTtsUnsubscribe) {
    sharedTtsUnsubscribe()
    sharedTtsUnsubscribe = null
  }
  if (sharedFormalPlayback) {
    sharedFormalPlayback.stop()
    sharedFormalPlayback = null
  }
}

export function isPlaybackActiveForMessage(
  snapshot: SpeechPlaybackSnapshot,
  messageId: string,
): boolean {
  return (
    (snapshot.status === 'loading' || snapshot.status === 'playing')
    && snapshot.messageId === messageId
  )
}

export function isAuditionActive(snapshot: SpeechPlaybackSnapshot): boolean {
  return (
    (snapshot.status === 'loading' || snapshot.status === 'playing')
    && snapshot.purpose === 'audition'
  )
}

// ── 纯内存语音配置变更广播（设置页保存/撤权后即时通知聊天页刷新） ──

const speechConfigListeners = new Set<() => void>()

export function subscribeFormalSpeechConfigChange(listener: () => void): () => void {
  speechConfigListeners.add(listener)
  return () => { speechConfigListeners.delete(listener) }
}

export function notifyFormalSpeechConfigChanged(): void {
  for (const listener of [...speechConfigListeners]) {
    try { listener() } catch { /* ignore */ }
  }
}
