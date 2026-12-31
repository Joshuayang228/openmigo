/**
 * DeepSeek 语音输入与伙伴朗读 Playground P0 隔离候选（含智能分段增补）。
 *
 * 背景：按施工合同 docs/requirements/deepseek-speech.md 的智能分段增补更新 P0 隔离样张：
 *       在精简设置、隔离模拟控制栏与聊天输入框一体化录音的基础上，支持「边说边转」与「结束后转写」
 *       双模式独立授权（已有整段授权不可代替分段授权）、输入框内独立听写预览、边说边显与部分失败恢复。
 * 设计意图：
 * - 底层直接驱动真实 SpeechRecorder + LocalVadAudioSegmenter + SpeechDictationController（经纯内存仿真适配器）；
 * - 拆分为 SpeechSimulatorBar / SpeechSettingsPreviewCard / SpeechChatPreviewCard，单文件简洁清晰；
 * - 复用 Foundation ConfirmDialog 与全部基础原语，所有状态驻留组件内存，零真实 IPC/存储/麦克风/朗读/网络副作用。
 * 关键约束：
 * - 严禁访问 window.electronAPI、localStorage、navigator.mediaDevices、window.speechSynthesis、fetch 或 window.open；
 * - 本轮仅改候选不触碰生产 ModalShell.tsx，故暂在候选侧保留捕获阶段 Escape 拦截（步骤 2 回流时统一收口至 ModalShell）；
 * - 保留系统朗读默认、语音输入与自动朗读默认关闭、默认音色海星（stella）、首次启用优先提供「边说边转」。
 */

import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, MicOff, RotateCcw } from 'lucide-react'
import {
  createSpeechSentenceSegmenter,
  DEEPSEEK_SPEECH_VOICES,
  DEFAULT_DEEPSEEK_SPEECH_VOICE,
  DEFAULT_SPEECH_INPUT_MODE,
  resolveCompanionSpeechVoice,
  type DeepSeekSpeechVoiceId,
  type SpeechInputMode,
  type SpeechTtsMode,
} from '../../shared/speech'
import { type ChatFileAttachmentView } from '../chat/ChatAttachments'
import { ActionButton } from '../foundation/ActionButton'
import { EmptyState } from '../foundation/EmptyState'
import { ErrorState } from '../foundation/ErrorState'
import { ConfirmDialog } from '../foundation/ModalShell'
import { SegmentedControl } from '../foundation/SegmentedControl'
import { SettingsPageHeader } from '../settings/SettingsFields'
import { type SpeechDictationScope, type SpeechDictationSnapshot } from '../../services/speech-dictation-controller'
import {
  createPlaygroundDictationHarness,
  ERROR_SCENARIO_COPY,
  INITIAL_ATTACHMENTS,
  INITIAL_DRAFT,
  SAMPLE_COMPANIONS,
  SAMPLE_STREAM_RAW,
  type ConsentDialogKind,
  type PlaybackChannel,
  type PlaygroundDictationHarness,
  type SpeechCandidateScene,
  type SpeechErrorScenario,
  type SpeechLoadingSubScene,
} from './speech/speech-candidate-fixtures'
import { SpeechChatPreviewCard } from './speech/SpeechChatPreviewCard'
import { SpeechSettingsPreviewCard } from './speech/SpeechSettingsPreviewCard'
import { SpeechSimulatorBar } from './speech/SpeechSimulatorBar'

export type { SpeechCandidateScene, SpeechErrorScenario, SpeechLoadingSubScene }

export interface DeepSeekSpeechCandidateProps {
  /** 保留与 SurfaceBaselinePanel 宿主一致的实验主题样式契约；待步骤 2 扩展 ConfirmDialog 支持 panelStyle 后透传至弹窗 Portal。 */
  panelStyle?: CSSProperties
  initialScene?: SpeechCandidateScene
}

function sessionNameToId(name: '会话 A' | '会话 B'): string {
  return name === '会话 A' ? 'sess-a' : 'sess-b'
}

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

export function DeepSeekSpeechCandidate({
  initialScene = 'ready',
}: DeepSeekSpeechCandidateProps) {
  const [scene, setScene] = useState<SpeechCandidateScene>(initialScene)
  const [loadingSub, setLoadingSub] = useState<SpeechLoadingSubScene>('segmented-live')
  const [widthMode, setWidthMode] = useState<'wide' | 'narrow'>('wide')
  const [errorScenario, setErrorScenario] = useState<SpeechErrorScenario>('mic-denied')

  // 设置状态：默认系统朗读、语音输入关闭（首次启用默认优先边说边转）、自动朗读关闭、海星默认音色
  const [chatModel, setChatModel] = useState<string>('gpt-4o')
  const [speechConnectionId, setSpeechConnectionId] = useState<string>('conn-ds-official')
  const [inputEnabled, setInputEnabled] = useState<boolean>(false)
  const [inputMode, setInputMode] = useState<SpeechInputMode>(DEFAULT_SPEECH_INPUT_MODE)
  const [wholeConsent, setWholeConsent] = useState<boolean>(false)
  const [segmentedConsent, setSegmentedConsent] = useState<boolean>(false)
  const [ttsMode, setTtsMode] = useState<SpeechTtsMode>('system')
  const [ttsConsent, setTtsConsent] = useState<boolean>(false)
  const [autoReadEnabled, setAutoReadEnabled] = useState<boolean>(false)
  const [autoReadConsent, setAutoReadConsent] = useState<boolean>(false)
  const [defaultVoice, setDefaultVoice] = useState<DeepSeekSpeechVoiceId>(DEFAULT_DEEPSEEK_SPEECH_VOICE)
  const [activeRoleId, setActiveRoleId] = useState<string>('lin')
  const [roleVoices, setRoleVoices] = useState<Record<string, DeepSeekSpeechVoiceId>>({ hang: 'tide' })

  // 授权确认弹窗（首次启用默认选中边说边转，可选结束后转写；两种模式授权严格独立）
  const [consentDialog, setConsentDialog] = useState<ConsentDialogKind>(null)
  const [draftEnableMode, setDraftEnableMode] = useState<SpeechInputMode>('segmented')
  const [pendingConsentAction, setPendingConsentAction] = useState<'audition' | 'tts-deepseek' | null>(null)

  // 分会话独立维护草稿，直观验证切换会话绝不跨会话插入
  const [sessionName, setSessionName] = useState<'会话 A' | '会话 B'>('会话 A')
  const [draftBySession, setDraftBySession] = useState<Record<'会话 A' | '会话 B', string>>({
    '会话 A': INITIAL_DRAFT,
    '会话 B': '会话 B 原有草稿：',
  })
  const [attachments, setAttachments] = useState<readonly ChatFileAttachmentView[]>(INITIAL_ATTACHMENTS)

  // 播放互斥状态
  const [playbackChannel, setPlaybackChannel] = useState<PlaybackChannel>('none')
  const [activeSegmentIndex, setActiveSegmentIndex] = useState<number>(0)
  const [feedbackText, setFeedbackText] = useState<string>('')

  const activeScopeRef = useRef<SpeechDictationScope>({
    sessionId: sessionNameToId(sessionName),
    roleId: activeRoleId,
    connectionId: speechConnectionId,
    mode: inputMode,
  })
  const draftBySessionRef = useRef(draftBySession)
  const sessionNameRef = useRef(sessionName)
  const demoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    activeScopeRef.current = {
      sessionId: sessionNameToId(sessionName),
      roleId: activeRoleId,
      connectionId: speechConnectionId,
      mode: inputMode,
    }
    sessionNameRef.current = sessionName
  }, [sessionName, activeRoleId, speechConnectionId, inputMode])

  useEffect(() => {
    draftBySessionRef.current = draftBySession
  }, [draftBySession])

  const clearDemoTimer = useCallback(() => {
    if (demoTimerRef.current !== null) {
      clearTimeout(demoTimerRef.current)
      demoTimerRef.current = null
    }
  }, [])

  // 纯内存仿真 Harness：在 effect 中建立与释放（StrictMode 安全），底层直连真实录音器、本地 VAD 与听写控制器
  const harnessRef = useRef<PlaygroundDictationHarness | null>(null)
  const [dictation, setDictation] = useState<SpeechDictationSnapshot>(IDLE_DICTATION_SNAPSHOT)

  useEffect(() => {
    const harness = createPlaygroundDictationHarness({
      getActiveContext: () => activeScopeRef.current,
      getCurrentDraft: () => draftBySessionRef.current[sessionNameRef.current] ?? '',
      applyMergedDraft: (targetSessionId, nextDraft) => {
        const targetName: '会话 A' | '会话 B' = targetSessionId === 'sess-b' ? '会话 B' : '会话 A'
        setDraftBySession((prev) => {
          const updated = { ...prev, [targetName]: nextDraft }
          draftBySessionRef.current = updated
          return updated
        })
      },
    })
    harnessRef.current = harness
    const unsub = harness.controller.subscribe((snap) => {
      setDictation(snap)
      if (snap.noticeMessage) {
        setFeedbackText(snap.noticeMessage)
      }
    })
    return () => {
      clearDemoTimer()
      unsub()
      harness.dispose()
      if (harnessRef.current === harness) {
        harnessRef.current = null
      }
    }
  }, [clearDemoTimer])

  // 捕获阶段拦截 Escape 仅关闭授权确认框，避免冒泡触发宿主退出 Playground（步骤 2 统一收口至 ModalShell）
  useEffect(() => {
    if (consentDialog === null) return
    const handleCaptureKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
      setConsentDialog(null)
      setPendingConsentAction(null)
    }
    window.addEventListener('keydown', handleCaptureKeyDown, { capture: true })
    return () => window.removeEventListener('keydown', handleCaptureKeyDown, { capture: true })
  }, [consentDialog])

  const hasOfficialConnection = scene !== 'empty' && !(scene === 'error' && errorScenario === 'non-official-blocked')
  const isMicBlockedByError =
    scene === 'error'
    && (errorScenario === 'mic-denied' || errorScenario === 'mic-missing' || errorScenario === 'mic-disconnected' || errorScenario === 'non-official-blocked')

  // 无官方连接或非官方拦截时，云端能力强制降级，杜绝误显示 DeepSeek 朗读或未授权输入
  const effectiveTtsMode: SpeechTtsMode =
    ttsMode === 'deepseek' && (!hasOfficialConnection || !ttsConsent) ? 'system' : ttsMode
  const showCloudVoiceSettings = hasOfficialConnection && effectiveTtsMode === 'deepseek'
  const activeModeConsented = inputMode === 'segmented' ? segmentedConsent : wholeConsent
  const effectiveInputEnabled = hasOfficialConnection && inputEnabled && activeModeConsented
  const effectiveAutoReadEnabled = showCloudVoiceSettings && autoReadConsent && autoReadEnabled
  const hasAnyCloudConsent = wholeConsent || segmentedConsent || ttsConsent || autoReadConsent

  const activeCompanionName = SAMPLE_COMPANIONS.find((c) => c.id === activeRoleId)?.name ?? '小林'
  const effectiveVoice = useMemo(
    () => resolveCompanionSpeechVoice(activeRoleId, JSON.stringify(roleVoices), defaultVoice),
    [activeRoleId, roleVoices, defaultVoice],
  )
  const effectiveVoiceLabel = DEEPSEEK_SPEECH_VOICES.find((v) => v.id === effectiveVoice)?.labelZh ?? '海星'

  const streamSegments = useMemo(() => {
    const seg = createSpeechSentenceSegmenter({ minChars: 10, maxSegmentChars: 160 })
    return [...seg.push(SAMPLE_STREAM_RAW), ...seg.flush()]
  }, [])

  const stopAllPlayback = useCallback((reason?: string) => {
    setPlaybackChannel((prev) => {
      if (prev !== 'none' && reason) setFeedbackText(reason)
      return 'none'
    })
    setActiveSegmentIndex(0)
  }, [])

  const resetToDefaultReady = useCallback((notice = '') => {
    clearDemoTimer()
    void harnessRef.current?.controller.cancel('')
    setConsentDialog(null)
    setPendingConsentAction(null)
    setInputEnabled(false)
    setInputMode(DEFAULT_SPEECH_INPUT_MODE)
    setWholeConsent(false)
    setSegmentedConsent(false)
    setTtsMode('system')
    setTtsConsent(false)
    setAutoReadEnabled(false)
    setAutoReadConsent(false)
    setDefaultVoice(DEFAULT_DEEPSEEK_SPEECH_VOICE)
    setPlaybackChannel('none')
    setActiveSegmentIndex(0)
    setFeedbackText(notice)
  }, [clearDemoTimer])

  const applyLoadingSubScene = useCallback((sub: SpeechLoadingSubScene) => {
    clearDemoTimer()
    const harness = harnessRef.current
    if (!harness) return
    setLoadingSub(sub)
    setConsentDialog(null)
    setPendingConsentAction(null)
    setInputEnabled(true)
    setWholeConsent(true)
    setSegmentedConsent(true)
    setTtsConsent(true)
    setTtsMode('deepseek')

    if (sub === 'auto-streaming') {
      void harness.controller.cancel('')
      setAutoReadConsent(true)
      setAutoReadEnabled(true)
      setPlaybackChannel('auto')
      setActiveSegmentIndex(0)
      setFeedbackText(`正在流式朗读第 1/${streamSegments.length} 段，可随时停止。`)
      return
    }

    setPlaybackChannel('none')
    setActiveSegmentIndex(0)
    const targetMode: SpeechInputMode = sub === 'whole-transcribing' ? 'whole' : 'segmented'
    setInputMode(targetMode)
    activeScopeRef.current = { ...activeScopeRef.current, mode: targetMode }

    void harness.controller.start().then((res) => {
      if (!res.ok) return
      if (sub === 'segmented-live') {
        harness.pushSpokenSentence()
      } else if (sub === 'partial-failed') {
        harness.pushSpokenSentence()
        demoTimerRef.current = setTimeout(() => {
          demoTimerRef.current = null
          harness.triggerPartialFailureOnNextSegment()
        }, 180)
      } else if (sub === 'tail-confirm') {
        harness.pushSpokenSentence()
        demoTimerRef.current = setTimeout(() => {
          demoTimerRef.current = null
          harness.triggerDurationLimit('segmented')
        }, 180)
      } else if (sub === 'whole-transcribing') {
        harness.pushWholeSpeechSample()
        harness.setHoldNextWholeTranscribe(true)
        void harness.controller.finish()
      }
    })
  }, [clearDemoTimer, streamSegments.length])

  const handleSelectScene = (nextScene: SpeechCandidateScene) => {
    setScene(nextScene)
    if (nextScene === 'loading') {
      applyLoadingSubScene(loadingSub)
    } else if (nextScene === 'empty') {
      clearDemoTimer()
      void harnessRef.current?.controller.cancel('')
      setConsentDialog(null)
      setPendingConsentAction(null)
      setPlaybackChannel('none')
      setActiveSegmentIndex(0)
      setFeedbackText('未检测到 DeepSeek 官方连接，云端语音已暂停，系统朗读仍可用。')
    } else if (nextScene === 'error') {
      clearDemoTimer()
      void harnessRef.current?.controller.cancel('')
      setConsentDialog(null)
      setPendingConsentAction(null)
      setPlaybackChannel('none')
      setActiveSegmentIndex(0)
      setFeedbackText('')
    } else {
      resetToDefaultReady('')
    }
  }

  const handleToggleInput = (next: boolean) => {
    if (!hasOfficialConnection) return
    if (!next) {
      clearDemoTimer()
      void harnessRef.current?.controller.cancel('已关闭语音输入。')
      setInputEnabled(false)
      setFeedbackText('已关闭语音输入。')
      return
    }
    if (activeModeConsented) {
      setInputEnabled(true)
      setFeedbackText(`已开启语音输入（${inputMode === 'segmented' ? '边说边转' : '结束后转写'}）。`)
      return
    }
    setDraftEnableMode(DEFAULT_SPEECH_INPUT_MODE)
    setConsentDialog('input-enable')
  }

  const handleChangeInputMode = (nextMode: SpeechInputMode) => {
    if (nextMode === inputMode) return
    if (nextMode === 'segmented' && !segmentedConsent) {
      setConsentDialog('input-switch-segmented')
      return
    }
    if (nextMode === 'whole' && !wholeConsent) {
      setConsentDialog('input-switch-whole')
      return
    }
    clearDemoTimer()
    void harnessRef.current?.controller.handleContextChange('mode-changed')
    setInputMode(nextMode)
    activeScopeRef.current = { ...activeScopeRef.current, mode: nextMode }
    setFeedbackText(nextMode === 'segmented' ? '已切换为「边说边转」。' : '已切换为「结束后转写」。')
  }

  const handleChangeTtsMode = (mode: SpeechTtsMode) => {
    stopAllPlayback()
    if (mode === 'deepseek') {
      if (!hasOfficialConnection) return
      if (!ttsConsent) {
        setPendingConsentAction('tts-deepseek')
        setConsentDialog('tts')
        return
      }
    }
    setTtsMode(mode)
    if (mode !== 'deepseek') setAutoReadEnabled(false)
    setFeedbackText(
      mode === 'system' ? '已切回系统朗读。' : mode === 'deepseek' ? '已切换到 DeepSeek 云端朗读。' : '已关闭伙伴朗读。',
    )
  }

  const handleToggleAutoRead = (next: boolean) => {
    if (!next) {
      setAutoReadEnabled(false)
      if (playbackChannel === 'auto') stopAllPlayback('已关闭自动朗读并停止播报。')
      else setFeedbackText('已关闭自动朗读。')
      return
    }
    if (!showCloudVoiceSettings) return
    if (!autoReadConsent) {
      setConsentDialog('auto-read')
      return
    }
    setAutoReadEnabled(true)
    setFeedbackText('已开启新回复自动朗读。')
  }

  const handleAudition = () => {
    if (!hasOfficialConnection) return
    if (playbackChannel === 'audition') {
      stopAllPlayback('已停止试听。')
      return
    }
    if (!ttsConsent) {
      setPendingConsentAction('audition')
      setConsentDialog('tts')
      return
    }
    void harnessRef.current?.controller.cancel('')
    setPlaybackChannel('audition')
    setActiveSegmentIndex(0)
    setFeedbackText(`正在试听「${effectiveVoiceLabel}」音色。`)
  }

  const handleConfirmConsent = () => {
    if (consentDialog === 'input-enable') {
      if (draftEnableMode === 'segmented') {
        setSegmentedConsent(true)
      } else {
        setWholeConsent(true)
      }
      setInputMode(draftEnableMode)
      activeScopeRef.current = { ...activeScopeRef.current, mode: draftEnableMode }
      setInputEnabled(true)
      setFeedbackText(draftEnableMode === 'segmented' ? '已开启「边说边转」语音输入。' : '已开启「结束后转写」语音输入。')
    } else if (consentDialog === 'input-switch-segmented') {
      clearDemoTimer()
      void harnessRef.current?.controller.handleContextChange('mode-changed')
      setSegmentedConsent(true)
      setInputMode('segmented')
      activeScopeRef.current = { ...activeScopeRef.current, mode: 'segmented' }
      setFeedbackText('已确认分段上传授权并切至「边说边转」。')
    } else if (consentDialog === 'input-switch-whole') {
      clearDemoTimer()
      void harnessRef.current?.controller.handleContextChange('mode-changed')
      setWholeConsent(true)
      setInputMode('whole')
      activeScopeRef.current = { ...activeScopeRef.current, mode: 'whole' }
      setFeedbackText('已确认整段转写授权并切至「结束后转写」。')
    } else if (consentDialog === 'tts') {
      setTtsConsent(true)
      if (pendingConsentAction === 'audition') {
        void harnessRef.current?.controller.cancel('')
        setPlaybackChannel('audition')
        setFeedbackText(`正在试听「${effectiveVoiceLabel}」音色。`)
      } else {
        setTtsMode('deepseek')
        setFeedbackText('已启用 DeepSeek 云端朗读。')
      }
    } else if (consentDialog === 'auto-read') {
      setAutoReadConsent(true)
      setAutoReadEnabled(true)
      setFeedbackText('已开启新回复自动朗读。')
    }
    setConsentDialog(null)
    setPendingConsentAction(null)
  }

  const handleRevokeCloudConsents = () => {
    void harnessRef.current?.controller.handleContextChange('consent-revoked')
    resetToDefaultReady('已撤销云端语音授权，已切回系统朗读。')
  }

  const handleStartRecording = () => {
    if (!effectiveInputEnabled || isMicBlockedByError) return
    stopAllPlayback()
    activeScopeRef.current = {
      sessionId: sessionNameToId(sessionName),
      roleId: activeRoleId,
      connectionId: speechConnectionId,
      mode: inputMode,
    }
    void harnessRef.current?.controller.start().then((res) => {
      if (res.ok && inputMode === 'whole') {
        harnessRef.current?.pushWholeSpeechSample()
      }
    })
  }

  const handleSwitchSession = (nextSession: '会话 A' | '会话 B') => {
    if (nextSession === sessionName) return
    clearDemoTimer()
    setSessionName(nextSession)
    sessionNameRef.current = nextSession
    activeScopeRef.current = { ...activeScopeRef.current, sessionId: sessionNameToId(nextSession) }
    void harnessRef.current?.controller.handleContextChange('session-changed')
    setPlaybackChannel('none')
    setActiveSegmentIndex(0)
    setFeedbackText(`已切至${nextSession}，已停止原会话听写与朗读。`)
  }

  const handleManualRead = () => {
    if (effectiveTtsMode === 'off') return
    if (playbackChannel === 'manual') {
      stopAllPlayback('已停止朗读。')
      return
    }
    void harnessRef.current?.controller.cancel('')
    setPlaybackChannel('manual')
    setActiveSegmentIndex(0)
    setFeedbackText(
      effectiveTtsMode === 'deepseek'
        ? `正在使用 DeepSeek（${effectiveVoiceLabel}）朗读该条回复。`
        : '正在使用系统朗读播报该条回复。',
    )
  }

  const handleToggleAutoStream = () => {
    if (playbackChannel === 'auto') {
      stopAllPlayback('已停止流式自动朗读。')
      return
    }
    if (!effectiveAutoReadEnabled) return
    void harnessRef.current?.controller.cancel('')
    setPlaybackChannel('auto')
    setActiveSegmentIndex(0)
    setFeedbackText(`正在流式朗读第 1/${streamSegments.length} 段。`)
  }

  const activeError = ERROR_SCENARIO_COPY[errorScenario]
  const consentMeta = (() => {
    if (consentDialog === 'input-enable') {
      return draftEnableMode === 'segmented'
        ? {
            title: '开启语音输入（边说边转）',
            description: '说话停顿后会将音频分段上传至 DeepSeek 官方转写并逐句预览，按每段时长单独计费。录音中可随时取消，已上传的片段无法撤回。',
            confirmLabel: '开启边说边转',
            cancelLabel: '暂不开启',
          }
        : {
            title: '开启语音输入（结束后转写）',
            description: '录音结束后才会将整段音频上传至 DeepSeek 官方转写，按录音时长单独计费；到 2 分钟上限先等你确认。录音中可随时取消，已上传内容无法撤回。',
            confirmLabel: '开启结束后转写',
            cancelLabel: '暂不开启',
          }
    }
    if (consentDialog === 'input-switch-segmented') {
      return {
        title: '确认开启「边说边转」分段上传',
        description: '已有整段授权不能代替分段授权。开启后录音期间会在自然停顿处分段上传至 DeepSeek 官方并按段计费，取消无法撤回已上传片段。',
        confirmLabel: '确认并切到边说边转',
        cancelLabel: '保持结束后转写',
      }
    }
    if (consentDialog === 'input-switch-whole') {
      return {
        title: '确认切换为「结束后转写」',
        description: '录音结束后整段提交至 DeepSeek 官方转写并按录音时长计费，到 2 分钟上限先等待你确认。',
        confirmLabel: '确认并切到结束后转写',
        cancelLabel: '保持边说边转',
      }
    }
    if (consentDialog === 'tts') {
      return {
        title: '启用 DeepSeek 云端朗读',
        description: '朗读与试听会将可读正文发送至 DeepSeek 官方合成语音，按字符单独计费。可随时停止或切回免费系统朗读。',
        confirmLabel: pendingConsentAction === 'audition' ? '确认并试听' : '启用云端朗读',
        cancelLabel: '暂不启用',
      }
    }
    return {
      title: '开启新回复自动朗读',
      description: '开启后，当前前台会话每条新伙伴回复都将自动请求云端合成并持续产生费用。可随时关闭开关或撤销授权。',
      confirmLabel: '开启自动朗读',
      cancelLabel: '暂不开启',
    }
  })()

  const playbackBadgeText = playbackChannel === 'none'
    ? '未朗读'
    : playbackChannel === 'manual'
      ? (effectiveTtsMode === 'deepseek' ? `云端朗读 · ${effectiveVoiceLabel}` : '系统朗读中')
      : playbackChannel === 'audition'
        ? `试听中 · ${effectiveVoiceLabel}`
        : `流式朗读 ${activeSegmentIndex + 1}/${streamSegments.length}`

  return (
    <div
      className="mx-auto w-full min-w-0 space-y-5"
      style={{
        maxWidth: widthMode === 'narrow' ? 440 : 'var(--layout-width, 48rem)',
        transition: 'max-width var(--motion-normal) var(--motion-ease)',
      }}
      data-testid="deepseek-speech-candidate"
      data-speech-scene={scene}
      data-speech-width={widthMode}
      data-speech-input-mode={inputMode}
    >
      <SpeechSimulatorBar
        scene={scene}
        loadingSub={loadingSub}
        widthMode={widthMode}
        errorScenario={errorScenario}
        chatModel={chatModel}
        sessionName={sessionName}
        inputMode={inputMode}
        isRecording={dictation.phase === 'recording'}
        canSimulateLimit={effectiveInputEnabled && !isMicBlockedByError}
        canToggleAutoStream={effectiveAutoReadEnabled}
        playbackChannel={playbackChannel}
        onSelectScene={handleSelectScene}
        onSelectLoadingSub={applyLoadingSubScene}
        onSelectWidth={setWidthMode}
        onSelectErrorScenario={(nextErr) => {
          setErrorScenario(nextErr)
          void harnessRef.current?.controller.cancel('')
          setPlaybackChannel('none')
        }}
        onChangeChatModel={(nextModel) => {
          setChatModel(nextModel)
          setFeedbackText(`聊天模型已切至 ${nextModel}，语音连接保持不变。`)
        }}
        onSwitchSession={handleSwitchSession}
        onSimulateUtterance={() => harnessRef.current?.pushSpokenSentence()}
        onSimulatePartialFail={() => harnessRef.current?.triggerPartialFailureOnNextSegment()}
        onSimulateLimit={() => {
          const harness = harnessRef.current
          if (!harness || !effectiveInputEnabled || isMicBlockedByError) return
          if (dictation.phase === 'recording') {
            harness.triggerDurationLimit(inputMode)
          } else {
            stopAllPlayback()
            void harness.controller.start().then((res) => {
              if (!res.ok) return
              if (inputMode === 'segmented') {
                harness.pushSpokenSentence()
                demoTimerRef.current = setTimeout(() => {
                  demoTimerRef.current = null
                  harness.triggerDurationLimit('segmented')
                }, 160)
              } else {
                harness.triggerDurationLimit('whole')
              }
            })
          }
        }}
        onToggleAutoStream={handleToggleAutoStream}
        onAdvanceStreamSegment={() => {
          if (playbackChannel !== 'auto') return
          const nextIdx = (activeSegmentIndex + 1) % streamSegments.length
          setActiveSegmentIndex(nextIdx)
          setFeedbackText(`正在流式朗读第 ${nextIdx + 1}/${streamSegments.length} 段。`)
        }}
        onStopAllPlayback={() => stopAllPlayback('已停止当前朗读。')}
      />

      {/* 产品样张区：纯粹产品视觉，无模拟控件 */}
      <div className="space-y-5" data-testid="speech-product-stage">
        <SettingsPageHeader
          title="语音"
          description="语音输入与伙伴朗读复用 DeepSeek 官方连接，切换聊天模型不受影响。"
          spacing="layout"
        />

        {/* 固定高度反馈行：始终占位防跳动，空态不渲染隐藏文案避免读屏误报 */}
        <div
          role="status"
          aria-live="polite"
          data-testid="speech-status-line"
          className="flex min-h-6 items-center text-[12px]"
          style={{ color: 'var(--accent-fg)' }}
        >
          {feedbackText ? <span className="truncate">{feedbackText}</span> : null}
        </div>

        {scene === 'error' && (
          <div data-testid="speech-error-panel">
            <ErrorState
              title={activeError.title}
              description={activeError.description}
              action={(
                <ActionButton
                  size="sm"
                  variant="solid"
                  tone="accent"
                  data-testid="speech-error-recover"
                  onClick={() => {
                    setScene('ready')
                    setFeedbackText(`已恢复：${activeError.title}。`)
                  }}
                >
                  <RotateCcw size={14} aria-hidden="true" />
                  <span>{activeError.actionLabel}</span>
                </ActionButton>
              )}
            />
          </div>
        )}

        {scene === 'empty' && (
          <EmptyState
            testId="speech-empty-official-connection"
            icon={<MicOff size={20} strokeWidth={1.7} />}
            title="未配置 DeepSeek 官方连接"
            description="语音输入与云端朗读仅复用 DeepSeek 官方连接。请前往「设置 → 模型」添加后开启；当前仍可免费使用系统朗读。"
            action={(
              <ActionButton
                size="sm"
                variant="solid"
                tone="accent"
                data-testid="speech-empty-guide-btn"
                onClick={() => {
                  setScene('ready')
                  setFeedbackText('已添加 DeepSeek 官方连接。')
                }}
              >
                前往添加官方连接
              </ActionButton>
            )}
          />
        )}

        <SpeechSettingsPreviewCard
          hasOfficialConnection={hasOfficialConnection}
          effectiveInputEnabled={effectiveInputEnabled}
          inputMode={inputMode}
          effectiveTtsMode={effectiveTtsMode}
          showCloudVoiceSettings={showCloudVoiceSettings}
          defaultVoice={defaultVoice}
          effectiveAutoReadEnabled={effectiveAutoReadEnabled}
          playbackChannel={playbackChannel}
          speechConnectionId={speechConnectionId}
          activeRoleId={activeRoleId}
          activeCompanionName={activeCompanionName}
          effectiveVoiceLabel={effectiveVoiceLabel}
          roleVoices={roleVoices}
          hasAnyCloudConsent={hasAnyCloudConsent}
          onToggleInput={handleToggleInput}
          onChangeInputMode={handleChangeInputMode}
          onChangeTtsMode={handleChangeTtsMode}
          onChangeDefaultVoice={setDefaultVoice}
          onAudition={handleAudition}
          onToggleAutoRead={handleToggleAutoRead}
          onChangeConnection={(nextConn) => {
            setSpeechConnectionId(nextConn)
            activeScopeRef.current = { ...activeScopeRef.current, connectionId: nextConn }
            void harnessRef.current?.controller.handleContextChange('connection-changed')
            stopAllPlayback('语音连接已切换，已清理原任务。')
          }}
          onChangeRole={(nextRole) => {
            setActiveRoleId(nextRole)
            activeScopeRef.current = { ...activeScopeRef.current, roleId: nextRole }
            void harnessRef.current?.controller.handleContextChange('role-changed')
            stopAllPlayback('已切换伙伴并停止当前朗读。')
          }}
          onChangeRoleVoice={(val) => {
            setRoleVoices((prev) => {
              const next = { ...prev }
              if (val === 'default') delete next[activeRoleId]
              else next[activeRoleId] = val
              return next
            })
          }}
          onRevokeCloudConsents={handleRevokeCloudConsents}
        />

        <SpeechChatPreviewCard
          activeCompanionName={activeCompanionName}
          sessionName={sessionName}
          chatModel={chatModel}
          streamText={streamSegments.join(' ')}
          effectiveTtsMode={effectiveTtsMode}
          playbackChannel={playbackChannel}
          playbackBadgeText={playbackBadgeText}
          effectiveInputEnabled={effectiveInputEnabled}
          inputMode={inputMode}
          isMicBlockedByError={isMicBlockedByError}
          draftText={draftBySession[sessionName]}
          attachments={attachments}
          dictation={dictation}
          onManualRead={handleManualRead}
          onChangeDraft={(next) => {
            setDraftBySession((prev) => {
              const updated = { ...prev, [sessionName]: next }
              draftBySessionRef.current = updated
              return updated
            })
          }}
          onRemoveAttachment={(idx) => setAttachments((list) => list.filter((_, i) => i !== idx))}
          onStartRecording={handleStartRecording}
          onFinishRecording={() => { void harnessRef.current?.controller.finish() }}
          onCancelDictation={() => { void harnessRef.current?.controller.cancel() }}
          onConfirmTailUpload={() => { void harnessRef.current?.controller.confirmTailUpload() }}
          onDiscardTailAndInsert={() => { void harnessRef.current?.controller.discardTailAndInsertRecognized() }}
          onInsertPartial={() => { harnessRef.current?.controller.insertPartialAndReset() }}
          onSendDemoDraft={() => setFeedbackText('演示草稿未真实发送，保留当前文字供继续验收。')}
        />
      </div>

      {/* 复用 Foundation ConfirmDialog：首次启用优先提供「边说边转」，可选「结束后转写」，两种模式独立授权 */}
      <ConfirmDialog
        open={consentDialog !== null}
        onClose={() => {
          setConsentDialog(null)
          setPendingConsentAction(null)
        }}
        onConfirm={handleConfirmConsent}
        title={consentMeta.title}
        description={consentMeta.description}
        icon={<AlertTriangle size={16} strokeWidth={1.7} />}
        tone="warning"
        confirmLabel={consentMeta.confirmLabel}
        cancelLabel={consentMeta.cancelLabel}
        closeOnBackdrop={false}
        closeOnEscape={false}
        testId="speech-consent-modal"
      >
        {consentDialog === 'input-enable' && (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1" data-testid="speech-consent-mode-picker">
            <span className="text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>转写方式</span>
            <SegmentedControl
              ariaLabel="首次启用转写方式"
              value={draftEnableMode}
              onChange={(id) => setDraftEnableMode(id as SpeechInputMode)}
              items={[
                { id: 'segmented', label: '边说边转（推荐）' },
                { id: 'whole', label: '结束后转写' },
              ]}
            />
          </div>
        )}
      </ConfirmDialog>
    </div>
  )
}
