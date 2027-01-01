/**
 * 正式聊天页语音输入与朗读编排 Hook（useFormalChatSpeech）。
 *
 * 背景：App.tsx 已有 2,600+ 行，不能把录音器、分段听写控制器、播放控制器、前台自动朗读与
 *       多维生命周期清理全部内联在 App.tsx 中；同时必须保证聊天页与设置页共享同一套播放互斥态与配置状态。
 * 设计意图：
 * - 统一托管 `SpeechRecorder` + `SpeechDictationController`、`getFormalSpeechPlaybackController()`
 *   与 `ForegroundSpeechAutoReader`；
 * - 严格按会话切换、角色切换、视图切换、模型/语音配置变更、撤销授权、停止生成与卸载清理在途任务；
 * - 保证听写合并前二次校验 targetSessionId 与当前会话一致，保留手动编辑与附件，绝不跨会话插入。
 * 关键约束：
 * - 仅在正式渲染宿主使用（通过 `window.electronAPI?.speech` 与主进程通信），Playground 绝不导入本文件；
 * - 语音连接独立于主聊天模型，切换主聊天模型不改语音连接。
 */

import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react'
import {
  DEEPSEEK_SPEECH_VOICES,
  DEFAULT_SPEECH_INPUT_MODE,
  resolveCompanionSpeechVoice,
  type SpeechConfigStatus,
  type SpeechTtsMode,
} from '../../shared/speech'
import {
  SpeechDictationController,
  type SpeechDictationScope,
  type SpeechDictationSnapshot,
} from '../../services/speech-dictation-controller'
import { SpeechRecorder } from '../../services/speech-recorder'
import { type SpeechPlaybackSnapshot } from '../../services/speech-player'
import {
  disposeFormalSpeechPlaybackController,
  ForegroundSpeechAutoReader,
  getFormalSpeechPlaybackController,
  isAuditionActive,
  isPlaybackActiveForMessage,
  resolveAutoReadEligibility,
  subscribeFormalSpeechConfigChange,
} from '../../services/speech-runtime'

const IDLE_DICTATION_SNAPSHOT: SpeechDictationSnapshot = {
  phase: 'idle',
  mode: DEFAULT_SPEECH_INPUT_MODE,
  recordingId: null,
  scope: null,
  elapsedSec: 0,
  maxDurationSec: 120,
  previewText: '',
  bufferedOutOfOrderCount: 0,
  segments: [],
  inFlightCount: 0,
  queuedCount: 0,
  unfinishedSegmentCount: 0,
  hasPendingTail: false,
  pendingTailDurationSec: 0,
  reachedDurationLimit: false,
  errorCode: null,
  errorMessage: null,
  noticeMessage: null,
}

export interface UseFormalChatSpeechOptions {
  activeSessionId: string | null
  activeRoleId: string
  activeView: string
  input: string
  setInput: Dispatch<SetStateAction<string>>
  inputRef: RefObject<HTMLTextAreaElement | null>
  toast: (message: string, variant?: 'info' | 'success' | 'warning' | 'error') => void
}

function normalizeSpeechSessionId(sessionId: string | null): string {
  return sessionId || '__draft__'
}

export function useFormalChatSpeech({
  activeSessionId,
  activeRoleId,
  activeView,
  input,
  setInput,
  inputRef,
  toast,
}: UseFormalChatSpeechOptions) {
  const [speechStatus, setSpeechStatus] = useState<SpeechConfigStatus | null>(null)
  const [dictation, setDictation] = useState<SpeechDictationSnapshot>(IDLE_DICTATION_SNAPSHOT)
  const [playbackSnapshot, setPlaybackSnapshot] = useState<SpeechPlaybackSnapshot>(() => ({
    status: 'idle',
    mode: 'none',
    purpose: null,
    sessionId: null,
    messageId: null,
    activeTaskId: null,
    queuedCount: 0,
    bufferedBytes: 0,
    errorMessage: null,
  }))

  const activeSessionRef = useRef<string | null>(activeSessionId)
  const activeRoleRef = useRef<string>(activeRoleId)
  const activeViewRef = useRef<string>(activeView)
  const inputValueRef = useRef<string>(input)
  const speechStatusRef = useRef<SpeechConfigStatus | null>(speechStatus)
  const toastRef = useRef(toast)
  const dictationControllerRef = useRef<SpeechDictationController | null>(null)
  const autoReaderRef = useRef<ForegroundSpeechAutoReader | null>(null)

  activeSessionRef.current = activeSessionId
  activeRoleRef.current = activeRoleId
  activeViewRef.current = activeView
  inputValueRef.current = input
  speechStatusRef.current = speechStatus
  toastRef.current = toast

  const getCurrentScope = useCallback((): SpeechDictationScope => {
    const status = speechStatusRef.current
    return {
      sessionId: normalizeSpeechSessionId(activeSessionRef.current),
      roleId: activeRoleRef.current || 'default',
      connectionId: status?.connectionId ?? '',
      mode: status?.inputMode ?? DEFAULT_SPEECH_INPUT_MODE,
    }
  }, [])

  const refreshSpeechStatus = useCallback(async () => {
    if (!window.electronAPI?.speech?.getStatus) return
    try {
      const next = await window.electronAPI.speech.getStatus()
      const prev = speechStatusRef.current
      speechStatusRef.current = next
      setSpeechStatus(next)

      if (prev) {
        const connectionChanged = prev.connectionId !== next.connectionId
        const modeChanged = prev.inputMode !== next.inputMode
        const consentRevoked =
          (prev.inputEnabled && !next.inputEnabled)
          || (prev.inputCloudConsent && !next.inputCloudConsent)
          || (prev.inputSegmentedConsent && !next.inputSegmentedConsent)
          || (prev.ttsCloudConsent && !next.ttsCloudConsent)
          || (prev.autoReadConsent && !next.autoReadConsent)
          || (prev.autoReadEnabled && !next.autoReadEnabled)
          || (prev.ttsMode !== next.ttsMode)

        if (consentRevoked) {
          void dictationControllerRef.current?.handleContextChange('consent-revoked')
          autoReaderRef.current?.stop()
          const playback = getFormalSpeechPlaybackController()
          if (!isAuditionActive(playback.getSnapshot())) {
            playback.stop()
          }
        } else if (connectionChanged) {
          void dictationControllerRef.current?.handleContextChange('connection-changed')
          autoReaderRef.current?.stop()
        } else if (modeChanged) {
          void dictationControllerRef.current?.handleContextChange('mode-changed')
        }
      }
    } catch {
      // 保持已有状态，不阻断聊天交互
    }
  }, [])

  // 初始化统一播放控制器、听写控制器与前台自动朗读协调器
  useEffect(() => {
    if (!window.electronAPI?.speech) return

    const playback = getFormalSpeechPlaybackController()
    const unsubPlayback = playback.subscribe((snap) => {
      setPlaybackSnapshot(snap)
    })

    const recorder = new SpeechRecorder({
      prepareMicCapture: (req) => window.electronAPI.speech.prepareMicCapture(req),
    })

    const dictationController = new SpeechDictationController({
      recorder,
      transcribe: (req) => window.electronAPI.speech.asr(req),
      cancelAsr: (cancelInput) => window.electronAPI.speech.cancel(cancelInput),
      getActiveContext: getCurrentScope,
      getCurrentDraft: () => inputValueRef.current,
      applyMergedDraft: (targetSessionId, nextDraft, caret) => {
        if (normalizeSpeechSessionId(activeSessionRef.current) !== targetSessionId) {
          return
        }
        inputValueRef.current = nextDraft
        setInput(nextDraft)
        requestAnimationFrame(() => {
          const el = inputRef.current
          if (!el) return
          el.focus()
          el.setSelectionRange(caret, caret)
        })
      },
    })
    dictationControllerRef.current = dictationController
    const unsubDictation = dictationController.subscribe((snap) => {
      setDictation(snap)
    })

    const autoReader = new ForegroundSpeechAutoReader({
      playback,
      resolveConfig: (ctx) => {
        if (activeViewRef.current !== 'chat') return { eligible: false }
        return resolveAutoReadEligibility(speechStatusRef.current, ctx.roleId)
      },
      onError: (msg) => {
        if (msg && msg !== '朗读已取消。') {
          toastRef.current(msg, 'warning')
        }
      },
    })
    autoReaderRef.current = autoReader

    void refreshSpeechStatus()
    const unsubConfig = subscribeFormalSpeechConfigChange(() => {
      void refreshSpeechStatus()
    })

    const handleBeforeUnload = () => {
      autoReader.stop()
      dictationController.dispose()
      disposeFormalSpeechPlaybackController()
    }
    window.addEventListener('beforeunload', handleBeforeUnload)

    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload)
      unsubConfig()
      unsubDictation()
      unsubPlayback()
      autoReader.stop()
      dictationController.dispose()
      if (dictationControllerRef.current === dictationController) {
        dictationControllerRef.current = null
      }
      if (autoReaderRef.current === autoReader) {
        autoReaderRef.current = null
      }
      if (!isAuditionActive(playback.getSnapshot())) {
        playback.stop()
      }
    }
  }, [getCurrentScope, inputRef, refreshSpeechStatus, setInput])

  // 切会话时立即停播并清理听写（绝不跨会话插入）；
  // 新建首轮对话由 null 落地为刚创建的 sessionId 时，不误杀已属于该新会话的前台自动朗读。
  const prevSessionRef = useRef<string | null>(activeSessionId)
  useEffect(() => {
    const prev = prevSessionRef.current
    if (prev === activeSessionId) return
    prevSessionRef.current = activeSessionId
    void dictationControllerRef.current?.handleContextChange('session-changed')
    const isSameNewTurn =
      prev === null
      && activeSessionId !== null
      && Boolean(autoReaderRef.current?.isActiveForSession(activeSessionId))
    if (isSameNewTurn) return
    autoReaderRef.current?.stop()
    if (window.electronAPI?.speech) {
      const playback = getFormalSpeechPlaybackController()
      if (!isAuditionActive(playback.getSnapshot())) {
        playback.stop()
      }
    }
  }, [activeSessionId])

  // 切伙伴时立即停播并清理听写
  const prevRoleRef = useRef<string>(activeRoleId)
  useEffect(() => {
    if (prevRoleRef.current === activeRoleId) return
    prevRoleRef.current = activeRoleId
    autoReaderRef.current?.stop()
    void dictationControllerRef.current?.handleContextChange('role-changed')
    if (window.electronAPI?.speech) {
      const playback = getFormalSpeechPlaybackController()
      if (!isAuditionActive(playback.getSnapshot())) {
        playback.stop()
      }
    }
  }, [activeRoleId])

  // 离开聊天视图时中止非试听语音任务；返回聊天视图时同步最新语音状态
  const prevViewRef = useRef<string>(activeView)
  useEffect(() => {
    if (prevViewRef.current === activeView) return
    prevViewRef.current = activeView
    if (activeView === 'chat') {
      void refreshSpeechStatus()
      return
    }
    autoReaderRef.current?.stop()
    void dictationControllerRef.current?.handleContextChange('session-changed')
    if (window.electronAPI?.speech) {
      const playback = getFormalSpeechPlaybackController()
      if (!isAuditionActive(playback.getSnapshot())) {
        playback.stop()
      }
    }
  }, [activeView, refreshSpeechStatus])

  const effectiveTtsMode: SpeechTtsMode = (() => {
    if (!speechStatus) return 'system'
    if (speechStatus.ttsMode === 'deepseek' && (!speechStatus.ready || !speechStatus.ttsCloudConsent)) {
      return 'system'
    }
    return speechStatus.ttsMode
  })()

  const effectiveInputEnabled = Boolean(
    speechStatus
    && speechStatus.ready
    && speechStatus.inputEnabled
    && (speechStatus.inputMode === 'segmented'
      ? speechStatus.inputSegmentedConsent
      : speechStatus.inputCloudConsent),
  )

  const startRecording = useCallback(() => {
    const controller = dictationControllerRef.current
    if (!controller || !effectiveInputEnabled) return

    // 录播严格互斥：开始录音立刻停止任何朗读与自动朗读
    autoReaderRef.current?.stop()
    if (window.electronAPI?.speech) {
      getFormalSpeechPlaybackController().stop()
    }

    const el = inputRef.current
    const selection = el
      ? { start: el.selectionStart ?? inputValueRef.current.length, end: el.selectionEnd ?? inputValueRef.current.length }
      : undefined
    void controller.start({ selection }).then((res) => {
      if (!res.ok && res.error) {
        toastRef.current(res.error, 'warning')
      }
    })
  }, [effectiveInputEnabled, inputRef])

  const finishRecording = useCallback(() => {
    void dictationControllerRef.current?.finish()
  }, [])

  const cancelDictation = useCallback(() => {
    void dictationControllerRef.current?.cancel('')
  }, [])

  const confirmTailUpload = useCallback(() => {
    void dictationControllerRef.current?.confirmTailUpload()
  }, [])

  const discardTailAndInsert = useCallback(() => {
    void dictationControllerRef.current?.discardTailAndInsertRecognized()
  }, [])

  const insertPartial = useCallback(() => {
    dictationControllerRef.current?.insertPartialAndReset()
  }, [])

  const toggleSpeakMessage = useCallback((messageId: string, text: string, roleId?: string) => {
    if (effectiveTtsMode === 'off') return
    if (!window.electronAPI?.speech) {
      // 极少数未注入 speech IPC 的预览/旧测试桩兜底使用本地系统朗读
      if (effectiveTtsMode === 'system' && typeof window !== 'undefined' && window.speechSynthesis) {
        window.speechSynthesis.cancel()
        const utterance = new SpeechSynthesisUtterance(text)
        utterance.lang = 'zh-CN'
        utterance.rate = 1.05
        window.speechSynthesis.speak(utterance)
      }
      return
    }

    const playback = getFormalSpeechPlaybackController()
    if (isPlaybackActiveForMessage(playback.getSnapshot(), messageId)) {
      playback.stop()
      return
    }

    // 录播与多渠道严格互斥：手动朗读前停止自动朗读与进行中的听写
    autoReaderRef.current?.stop()
    void dictationControllerRef.current?.cancel('')

    const sessionId = normalizeSpeechSessionId(activeSessionRef.current)
    if (effectiveTtsMode === 'deepseek' && speechStatusRef.current?.ready) {
      const status = speechStatusRef.current
      const targetRole = roleId || activeRoleRef.current
      const voiceId = resolveCompanionSpeechVoice(
        targetRole,
        JSON.stringify(status.voiceByRole ?? {}),
        status.defaultVoice,
      )
      void playback.speakWithDeepSeek({
        sessionId,
        messageId,
        text,
        purpose: 'manual',
        roleId: targetRole,
        voiceId,
        connectionId: status.connectionId || undefined,
      }).then((res) => {
        if (!res.ok && res.error && res.error !== '朗读已取消。') {
          toastRef.current(res.error, 'warning')
        }
      })
      return
    }

    void playback.speakWithSystem({
      sessionId,
      messageId,
      text,
      purpose: 'manual',
    }).then((res) => {
      if (!res.ok && res.error && res.error !== '朗读已取消。') {
        toastRef.current(res.error, 'warning')
      }
    })
  }, [effectiveTtsMode])

  const stopPlayback = useCallback(() => {
    autoReaderRef.current?.stop()
    if (window.electronAPI?.speech) {
      getFormalSpeechPlaybackController().stop()
    }
  }, [])

  const onTurnStart = useCallback((sessionId: string) => {
    if (activeViewRef.current !== 'chat') return
    if (dictationControllerRef.current?.getSnapshot().phase !== 'idle') return
    autoReaderRef.current?.beginTurn({
      sessionId,
      roleId: activeRoleRef.current || 'default',
    })
  }, [])

  const onVisibleTextDelta = useCallback((sessionId: string, delta: string) => {
    if (activeViewRef.current !== 'chat') return
    autoReaderRef.current?.pushTextDelta(sessionId, delta)
  }, [])

  const onTurnEnd = useCallback((sessionId: string, abortedOrFailed: boolean) => {
    autoReaderRef.current?.finishTurn(sessionId, abortedOrFailed)
  }, [])

  const stopAllForAbort = useCallback(() => {
    autoReaderRef.current?.stop()
  }, [])

  const handleSessionReset = useCallback(() => {
    autoReaderRef.current?.stop()
    void dictationControllerRef.current?.handleContextChange('session-changed')
    if (window.electronAPI?.speech) {
      const playback = getFormalSpeechPlaybackController()
      if (!isAuditionActive(playback.getSnapshot())) {
        playback.stop()
      }
    }
  }, [])

  const isMessageSpeaking = useCallback(
    (messageId: string) => isPlaybackActiveForMessage(playbackSnapshot, messageId),
    [playbackSnapshot],
  )

  const isAutoReadingSession =
    (playbackSnapshot.status === 'loading' || playbackSnapshot.status === 'playing')
    && playbackSnapshot.purpose === 'auto'
    && playbackSnapshot.sessionId === activeSessionId

  const activeVoiceLabel = (roleId?: string): string => {
    const status = speechStatus
    const voiceId = resolveCompanionSpeechVoice(
      roleId || activeRoleId,
      JSON.stringify(status?.voiceByRole ?? {}),
      status?.defaultVoice,
    )
    return DEEPSEEK_SPEECH_VOICES.find((v) => v.id === voiceId)?.labelZh ?? '海星'
  }

  return {
    speechStatus,
    effectiveInputEnabled,
    effectiveTtsMode,
    dictation,
    dictationBarProps: {
      dictation,
      onFinishRecording: finishRecording,
      onCancelDictation: cancelDictation,
      onConfirmTailUpload: confirmTailUpload,
      onDiscardTailAndInsert: discardTailAndInsert,
      onInsertPartial: insertPartial,
    },
    playbackSnapshot,
    isAutoReadingSession,
    isMessageSpeaking,
    activeVoiceLabel,
    refreshSpeechStatus,
    startRecording,
    finishRecording,
    cancelDictation,
    confirmTailUpload,
    discardTailAndInsert,
    insertPartial,
    toggleSpeakMessage,
    stopPlayback,
    onTurnStart,
    onVisibleTextDelta,
    onTurnEnd,
    stopAllForAbort,
    handleSessionReset,
  }
}
