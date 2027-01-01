/**
 * DeepSeek 语音输入与伙伴朗读 Playground 隔离故事（单源复用正式共享组件）。
 *
 * 背景：步骤 1 在本页验证了精简设置、独立双模式授权与输入框一体化听写；步骤 2 已将共享 UI
 *       回流为正式单源组件（ModelSpeechSettings、ChatComposer + ChatSpeechDictation、SpeechConsentDialog），
 *       并移除原有重复样张卡（SpeechSettingsPreviewCard / SpeechChatPreviewCard）。
 * 设计意图：
 * - 产品舞台全部直接渲染正式共享组件，仅由顶部框外 SpeechSimulatorBar 注入纯内存状态与合成语音流；
 * - 底层直连真实 SpeechRecorder + LocalVadAudioSegmenter + SpeechDictationController（纯内存仿真驱动）；
 * - 零真实 IPC、存储、麦克风、朗读或外部网络副作用。
 * 关键约束：
 * - 严禁访问 window.electronAPI、localStorage、navigator.mediaDevices、window.speechSynthesis、fetch 或 window.open。
 */

import { type ChangeEvent, type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { MicOff, RotateCcw, Square, Volume2, VolumeX } from 'lucide-react'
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
import { ChatAttachmentTray, type ChatFileAttachmentView } from '../chat/ChatAttachments'
import { ChatComposer } from '../chat/ChatComposer'
import { ChatMessageFrame } from '../chat/ChatMessageFrame'
import { ActionButton } from '../foundation/ActionButton'
import { Badge } from '../foundation/Badge'
import { EmptyState } from '../foundation/EmptyState'
import { ErrorState } from '../foundation/ErrorState'
import { IconButton } from '../foundation/IconButton'
import { SurfaceCard } from '../foundation/SurfaceCard'
import { SettingGroup, SettingsPageHeader } from '../settings/SettingsFields'
import { ChatDictationBar, ChatDictationPreview, ChatMicButton } from '../speech/ChatSpeechDictation'
import { ModelSpeechSettings } from '../speech/ModelSpeechSettings'
import { SpeechConsentDialog, type SpeechConsentDialogKind } from '../speech/SpeechConsentDialog'
import { type SpeechDictationScope, type SpeechDictationSnapshot } from '../../services/speech-dictation-controller'
import {
  createPlaygroundDictationHarness,
  ERROR_SCENARIO_COPY,
  INITIAL_ATTACHMENTS,
  INITIAL_DRAFT,
  INITIAL_SECONDARY_DRAFT,
  OFFICIAL_CONNECTIONS,
  SAMPLE_COMPANIONS,
  SAMPLE_STREAM_RAW,
  type PlaybackChannel,
  type PlaygroundDictationHarness,
  type SpeechCandidateScene,
  type SpeechErrorScenario,
  type SpeechLoadingSubScene,
} from './speech/speech-candidate-fixtures'
import { SpeechSimulatorBar } from './speech/SpeechSimulatorBar'

export type { SpeechCandidateScene, SpeechErrorScenario, SpeechLoadingSubScene }

export interface DeepSeekSpeechCandidateProps {
  /** 与 SurfaceBaselinePanel 宿主一致的实验主题样式，透传至共享 SpeechConsentDialog Portal。 */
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
  panelStyle,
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

  const [consentDialog, setConsentDialog] = useState<SpeechConsentDialogKind>(null)
  const [draftEnableMode, setDraftEnableMode] = useState<SpeechInputMode>('segmented')
  const [pendingConsentAction, setPendingConsentAction] = useState<'audition' | 'tts-deepseek' | null>(null)

  const [sessionName, setSessionName] = useState<'会话 A' | '会话 B'>('会话 A')
  const [draftBySession, setDraftBySession] = useState<Record<'会话 A' | '会话 B', string>>({
    '会话 A': INITIAL_DRAFT,
    '会话 B': INITIAL_SECONDARY_DRAFT,
  })
  const [attachments, setAttachments] = useState<readonly ChatFileAttachmentView[]>(INITIAL_ATTACHMENTS)

  const [playbackChannel, setPlaybackChannel] = useState<PlaybackChannel>('none')
  const [activeSegmentIndex, setActiveSegmentIndex] = useState<number>(0)
  // 仅承载非显性/跨区块反馈，常规控件操作不刷屏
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

  const hasOfficialConnection = scene !== 'empty' && !(scene === 'error' && errorScenario === 'non-official-blocked')
  const isMicBlockedByError =
    scene === 'error'
    && (errorScenario === 'mic-denied' || errorScenario === 'mic-missing' || errorScenario === 'mic-disconnected' || errorScenario === 'non-official-blocked')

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

  const stopAllPlayback = useCallback(() => {
    setPlaybackChannel('none')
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
    setFeedbackText('')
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
  }, [clearDemoTimer])

  const handleSelectScene = (nextScene: SpeechCandidateScene) => {
    setScene(nextScene)
    if (nextScene === 'loading') {
      applyLoadingSubScene(loadingSub)
    } else if (nextScene === 'empty' || nextScene === 'error') {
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
    setFeedbackText('')
    if (!next) {
      clearDemoTimer()
      void harnessRef.current?.controller.cancel('')
      setInputEnabled(false)
      return
    }
    if (activeModeConsented) {
      setInputEnabled(true)
      return
    }
    setDraftEnableMode(DEFAULT_SPEECH_INPUT_MODE)
    setConsentDialog('input-enable')
  }

  const handleChangeInputMode = (nextMode: SpeechInputMode) => {
    if (nextMode === inputMode) return
    setFeedbackText('')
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
  }

  const handleChangeTtsMode = (mode: SpeechTtsMode) => {
    stopAllPlayback()
    setFeedbackText('')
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
  }

  const handleToggleAutoRead = (next: boolean) => {
    setFeedbackText('')
    if (!next) {
      setAutoReadEnabled(false)
      if (playbackChannel === 'auto') stopAllPlayback()
      return
    }
    if (!showCloudVoiceSettings) return
    if (!autoReadConsent) {
      setConsentDialog('auto-read')
      return
    }
    setAutoReadEnabled(true)
  }

  const handleAudition = () => {
    if (!hasOfficialConnection) return
    setFeedbackText('')
    if (playbackChannel === 'audition') {
      stopAllPlayback()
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
  }

  const handleConfirmConsent = () => {
    setFeedbackText('')
    if (consentDialog === 'input-enable') {
      if (draftEnableMode === 'segmented') setSegmentedConsent(true)
      else setWholeConsent(true)
      setInputMode(draftEnableMode)
      activeScopeRef.current = { ...activeScopeRef.current, mode: draftEnableMode }
      setInputEnabled(true)
    } else if (consentDialog === 'input-switch-segmented') {
      clearDemoTimer()
      void harnessRef.current?.controller.handleContextChange('mode-changed')
      setSegmentedConsent(true)
      setInputMode('segmented')
      activeScopeRef.current = { ...activeScopeRef.current, mode: 'segmented' }
    } else if (consentDialog === 'input-switch-whole') {
      clearDemoTimer()
      void harnessRef.current?.controller.handleContextChange('mode-changed')
      setWholeConsent(true)
      setInputMode('whole')
      activeScopeRef.current = { ...activeScopeRef.current, mode: 'whole' }
    } else if (consentDialog === 'tts') {
      setTtsConsent(true)
      if (pendingConsentAction === 'audition') {
        void harnessRef.current?.controller.cancel('')
        setPlaybackChannel('audition')
      } else {
        setTtsMode('deepseek')
      }
    } else if (consentDialog === 'auto-read') {
      setAutoReadConsent(true)
      setAutoReadEnabled(true)
    }
    setConsentDialog(null)
    setPendingConsentAction(null)
  }

  const handleRevokeCloudConsents = () => {
    void harnessRef.current?.controller.handleContextChange('consent-revoked')
    resetToDefaultReady('已撤销云端授权，已切回免费系统朗读。')
  }

  const handleStartRecording = () => {
    if (!effectiveInputEnabled || isMicBlockedByError) return
    setFeedbackText('')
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
    const wasBusy = dictation.phase !== 'idle' || playbackChannel !== 'none'
    clearDemoTimer()
    setSessionName(nextSession)
    sessionNameRef.current = nextSession
    activeScopeRef.current = { ...activeScopeRef.current, sessionId: sessionNameToId(nextSession) }
    void harnessRef.current?.controller.handleContextChange('session-changed')
    setPlaybackChannel('none')
    setActiveSegmentIndex(0)
    setFeedbackText(wasBusy ? '已切换会话，原语音任务已停止。' : '')
  }

  const handleManualRead = () => {
    if (effectiveTtsMode === 'off') return
    setFeedbackText('')
    if (playbackChannel === 'manual') {
      stopAllPlayback()
      return
    }
    void harnessRef.current?.controller.cancel('')
    setPlaybackChannel('manual')
    setActiveSegmentIndex(0)
  }

  const handleToggleAutoStream = () => {
    setFeedbackText('')
    if (playbackChannel === 'auto') {
      stopAllPlayback()
      return
    }
    if (!effectiveAutoReadEnabled) return
    void harnessRef.current?.controller.cancel('')
    setPlaybackChannel('auto')
    setActiveSegmentIndex(0)
  }

  const activeError = ERROR_SCENARIO_COPY[errorScenario]
  const currentDraft = draftBySession[sessionName]

  // 仅在播放中按需显示状态徽章，空闲时不贴「未朗读」标签
  const playbackBadgeText = playbackChannel === 'none'
    ? null
    : playbackChannel === 'manual'
      ? (effectiveTtsMode === 'deepseek' ? `云端朗读 · ${effectiveVoiceLabel}` : '系统朗读')
      : playbackChannel === 'audition'
        ? `试听 · ${effectiveVoiceLabel}`
        : `朗读 ${activeSegmentIndex + 1}/${streamSegments.length}`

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
          setFeedbackText('')
        }}
        onChangeChatModel={(nextModel) => {
          setChatModel(nextModel)
          setFeedbackText('聊天模型已切换，语音连接保持不变。')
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
            activeScopeRef.current = {
              sessionId: sessionNameToId(sessionName),
              roleId: activeRoleId,
              connectionId: speechConnectionId,
              mode: inputMode,
            }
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
          setActiveSegmentIndex((prev) => (prev + 1) % streamSegments.length)
        }}
        onStopAllPlayback={stopAllPlayback}
      />

      <div className="space-y-5" data-testid="speech-product-stage">
        <div className="flex items-center justify-between gap-3 [&>header]:mb-0 [&>header]:shrink-0">
          <SettingsPageHeader
            title="语音"
            spacing="layout"
          />

          {/* 跨区操作只在标题旁反馈，避免空状态占行或提示出现时推移设置卡。 */}
          <div
            role="status"
            aria-live="polite"
            data-testid="speech-status-line"
            className="flex min-w-0 items-center text-[12px]"
            style={{ color: 'var(--accent-fg)' }}
          >
            {feedbackText ? <span className="truncate" title={feedbackText}>{feedbackText}</span> : null}
          </div>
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
                    setFeedbackText('')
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
            description="请前往「设置 → 模型」添加官方连接后开启云端语音；系统朗读仍可免费使用。"
            action={(
              <ActionButton
                size="sm"
                variant="solid"
                tone="accent"
                data-testid="speech-empty-guide-btn"
                onClick={() => {
                  setScene('ready')
                  setFeedbackText('')
                }}
              >
                添加官方连接
              </ActionButton>
            )}
          />
        )}

        {/* 单源复用正式 ModelSpeechSettings */}
        <ModelSpeechSettings
          showGroupHeader={false}
          showEmptyNotice={false}
          officialConnections={hasOfficialConnection ? OFFICIAL_CONNECTIONS : []}
          companions={SAMPLE_COMPANIONS}
          effectiveInputEnabled={effectiveInputEnabled}
          inputMode={inputMode}
          effectiveTtsMode={effectiveTtsMode}
          showCloudVoiceSettings={showCloudVoiceSettings}
          defaultVoice={defaultVoice}
          effectiveAutoReadEnabled={effectiveAutoReadEnabled}
          isAuditioning={playbackChannel === 'audition'}
          speechConnectionId={speechConnectionId}
          activeRoleId={activeRoleId}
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
            stopAllPlayback()
          }}
          onChangeRole={(nextRole) => {
            setActiveRoleId(nextRole)
            activeScopeRef.current = { ...activeScopeRef.current, roleId: nextRole }
            void harnessRef.current?.controller.handleContextChange('role-changed')
            stopAllPlayback()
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

        {/* 单源复用正式 ChatMessageFrame + ChatComposer + ChatDictationPreview/Bar/Mic */}
        <SettingGroup title="对话">
          <SurfaceCard className="space-y-4" data-testid="speech-chat-preview-card">
            <div data-testid="speech-playback-card">
              <ChatMessageFrame
                role="assistant"
                name={activeCompanionName}
                previewTimeLabel="刚刚"
                statusSlot={playbackBadgeText ? <Badge tone="accent">{playbackBadgeText}</Badge> : undefined}
                actions={(
                  <div className="mt-1.5 flex items-center gap-1.5">
                    <IconButton
                      label={playbackChannel === 'manual' ? '停止朗读' : '朗读回复'}
                      title={playbackChannel === 'manual' ? '停止朗读' : '朗读'}
                      data-testid="speech-message-speaker-btn"
                      disabled={effectiveTtsMode === 'off'}
                      onClick={handleManualRead}
                    >
                      {effectiveTtsMode === 'off' ? (
                        <VolumeX size={16} strokeWidth={1.7} />
                      ) : playbackChannel === 'manual' ? (
                        <Square size={14} strokeWidth={1.7} />
                      ) : (
                        <Volume2 size={16} strokeWidth={1.7} />
                      )}
                    </IconButton>
                  </div>
                )}
              >
                <p className="text-[14px] leading-relaxed" style={{ color: 'var(--text-primary)' }}>
                  {streamSegments.join(' ')}
                </p>
              </ChatMessageFrame>
            </div>

            <ChatComposer
              cardTestId="speech-input-card"
              toolbarTestId="speech-composer-bar"
              sendTestId="speech-send-btn"
              inputFocusRing="card"
              attachDisabled
              approvalControl={null}
              modelLabel={chatModel}
              sendDisabled={!currentDraft.trim()}
              prefix={(
                <ChatAttachmentTray
                  testId="speech-attachment-tray"
                  images={[]}
                  files={attachments}
                  onRemoveFile={(idx) => setAttachments((list) => list.filter((_, i) => i !== idx))}
                />
              )}
              dictationPreview={<ChatDictationPreview dictation={dictation} />}
              micControl={(
                <ChatMicButton
                  disabled={!effectiveInputEnabled || isMicBlockedByError}
                  onClick={handleStartRecording}
                />
              )}
              activeToolbarOverride={dictation.phase !== 'idle' ? (
                <ChatDictationBar
                  dictation={dictation}
                  onFinishRecording={() => { void harnessRef.current?.controller.finish() }}
                  onCancelDictation={() => { void harnessRef.current?.controller.cancel('') }}
                  onConfirmTailUpload={() => { void harnessRef.current?.controller.confirmTailUpload() }}
                  onDiscardTailAndInsert={() => { void harnessRef.current?.controller.discardTailAndInsertRecognized() }}
                  onInsertPartial={() => { harnessRef.current?.controller.insertPartialAndReset() }}
                />
              ) : undefined}
              inputProps={{
                rows: 2,
                'aria-label': '消息草稿',
                'data-testid': 'speech-draft-textarea',
                value: currentDraft,
                placeholder: `和${activeCompanionName}说说…`,
                onChange: (event: ChangeEvent<HTMLTextAreaElement>) => {
                  const next = event.target.value
                  setDraftBySession((prev) => {
                    const updated = { ...prev, [sessionName]: next }
                    draftBySessionRef.current = updated
                    return updated
                  })
                },
              }}
              onAttach={() => {}}
              onImageGenerate={() => {}}
              onSend={() => setFeedbackText('已保留当前草稿。')}
            />
          </SurfaceCard>
        </SettingGroup>
      </div>

      {/* 单源复用正式 SpeechConsentDialog */}
      <SpeechConsentDialog
        kind={consentDialog}
        draftEnableMode={draftEnableMode}
        onChangeDraftEnableMode={setDraftEnableMode}
        ttsIntent={pendingConsentAction}
        panelStyle={panelStyle}
        onClose={() => {
          setConsentDialog(null)
          setPendingConsentAction(null)
        }}
        onConfirm={handleConfirmConsent}
      />
    </div>
  )
}
