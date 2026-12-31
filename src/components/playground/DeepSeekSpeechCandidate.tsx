/**
 * DeepSeek 语音输入与伙伴朗读 Playground P0 隔离候选。
 *
 * 背景：按 speech-ui-review (Turn 130) 审查结论重做 P0 体验样张：精简设置与云端展开层级、
 *       将模拟控制器移出产品画布、把录音（含波形/时长/取消/确认/转写中）自然融入聊天输入框、
 *       修复状态互斥与转写死代码并保证布局零跳动。
 * 设计意图：
 * - 上方为独立「模拟控制栏」（四态、宽度、异常类型、处理中子态、聊天模型/会话对照），与下方纯净产品样张分离；
 * - 产品样张分两块：①「设置 → 模型 → 语音」主卡（语音输入开关 + 伙伴朗读方式；仅云端模式展开默认音色/试听/自动朗读；
 *   连接、伙伴覆盖与撤销授权收纳进 Foundation Disclosure「高级」）；②「对话体验」预览（ChatMessageFrame + 融入录音条的聊天输入卡）；
 * - 复用 Foundation ConfirmDialog 与所有基础原语，所有状态驻留组件内存，零真实 IPC/存储/麦克风/朗读/网络副作用。
 * 关键约束：
 * - 严禁访问 window.electronAPI、localStorage、navigator.mediaDevices、window.speechSynthesis、fetch 或 window.open；
 * - 本轮仅改候选不触碰生产 ModalShell.tsx，故暂在候选侧保留捕获阶段 Escape 拦截（步骤 2 回流时统一收口至 ModalShell）；
 * - 保留系统朗读默认、语音输入与自动朗读默认关闭、默认音色海星（stella）。
 */

import { type ChangeEvent, type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowUp,
  Check,
  Loader2,
  Mic,
  MicOff,
  Play,
  Plus,
  RotateCcw,
  Square,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react'
import {
  createSpeechSentenceSegmenter,
  DEEPSEEK_SPEECH_VOICES,
  DEFAULT_DEEPSEEK_SPEECH_VOICE,
  insertTranscriptIntoDraft,
  resolveCompanionSpeechVoice,
  type DeepSeekSpeechVoiceId,
  type SpeechTtsMode,
} from '../../shared/speech'
import { ChatAttachmentTray, type ChatFileAttachmentView } from '../chat/ChatAttachments'
import { ChatMessageFrame } from '../chat/ChatMessageFrame'
import { ActionButton } from '../foundation/ActionButton'
import { Badge } from '../foundation/Badge'
import { Disclosure } from '../foundation/Disclosure'
import { EmptyState } from '../foundation/EmptyState'
import { ErrorState } from '../foundation/ErrorState'
import { IconButton } from '../foundation/IconButton'
import { ConfirmDialog } from '../foundation/ModalShell'
import { SegmentedControl } from '../foundation/SegmentedControl'
import { SelectField } from '../foundation/SelectField'
import { SurfaceCard } from '../foundation/SurfaceCard'
import { TextField } from '../foundation/TextField'
import { SettingGroup, SettingRow, SettingsPageHeader, SettingSwitch } from '../settings/SettingsFields'

export type SpeechCandidateScene = 'ready' | 'empty' | 'loading' | 'error'
export type SpeechLoadingSubScene = 'transcribing' | 'limit-confirm' | 'auto-streaming'
export type SpeechErrorScenario =
  | 'mic-denied'
  | 'mic-missing'
  | 'mic-disconnected'
  | 'audio-over-limit'
  | 'rate-limited'
  | 'non-official-blocked'

type ConsentDialogKind = 'input' | 'tts' | 'auto-read' | null
type PlaybackChannel = 'none' | 'manual' | 'audition' | 'auto'
type RecorderPreviewState = 'idle' | 'recording' | 'limit-confirm' | 'transcribing'

const SCENE_OPTIONS: readonly { id: SpeechCandidateScene; label: string }[] = [
  { id: 'ready', label: '正常可用' },
  { id: 'empty', label: '无官方连接' },
  { id: 'loading', label: '处理中' },
  { id: 'error', label: '异常恢复' },
]

const LOADING_SUB_OPTIONS: readonly { id: SpeechLoadingSubScene; label: string }[] = [
  { id: 'transcribing', label: '转写中' },
  { id: 'limit-confirm', label: '到达上限' },
  { id: 'auto-streaming', label: '流式朗读' },
]

const ERROR_SCENARIO_OPTIONS: readonly { id: SpeechErrorScenario; label: string }[] = [
  { id: 'mic-denied', label: '系统拒权' },
  { id: 'mic-missing', label: '无麦克风' },
  { id: 'mic-disconnected', label: '中途断开' },
  { id: 'audio-over-limit', label: '超长超限' },
  { id: 'rate-limited', label: '服务繁忙' },
  { id: 'non-official-blocked', label: '非官方拦截' },
]

const ERROR_SCENARIO_COPY: Record<SpeechErrorScenario, { title: string; description: string; actionLabel: string }> = {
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
    description: '已停止录音并丢弃未完成片段，未上传计费。重新连接后可再次录制。',
    actionLabel: '重新录制',
  },
  'audio-over-limit': {
    title: '录音超出长度或大小上限',
    description: '单段录音最长 2 分钟、最大 8 MB，已拦截本次上传且未产生费用。',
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

const OFFICIAL_CONNECTIONS = [
  { id: 'conn-ds-official', label: 'DeepSeek 官方主账号' },
  { id: 'conn-ds-backup', label: 'DeepSeek 官方备用' },
] as const

const CHAT_MODEL_OPTIONS = [
  { id: 'gpt-4o', label: 'OpenAI · gpt-4o' },
  { id: 'claude-sonnet-4', label: 'Anthropic · claude-sonnet-4' },
  { id: 'deepseek-chat', label: 'DeepSeek · deepseek-chat' },
] as const

const SAMPLE_COMPANIONS = [
  { id: 'lin', name: '小林' },
  { id: 'hang', name: '小航' },
  { id: 'he', name: '阿禾' },
] as const

const INITIAL_DRAFT = '帮我看一下今天要交的方案，'
const INITIAL_ATTACHMENTS: readonly ChatFileAttachmentView[] = [
  { id: 'att-speech-1', name: '语音验收清单.md', sizeBytes: 2_840 },
]
const WAVEFORM_BARS = [36, 72, 100, 58, 86, 44, 68] as const

const SAMPLE_STREAM_RAW = [
  '<think>先整理重点，不要把代码块和思考念出来。</think>',
  '下午的风很轻，我先把今天的语音方案拆成了三段。',
  '```ts\nconst endpoint = "tts"\n```',
  '第一段确认官方连接独立复用，切换聊天模型时不会影响语音输入和朗读。',
  '第二段保证录音转写只插入草稿，不会覆盖你已经写好的内容和附件。',
].join('\n')

function formatDuration(sec: number): string {
  const clamped = Math.max(0, Math.floor(sec))
  const mm = String(Math.floor(clamped / 60)).padStart(2, '0')
  const ss = String(clamped % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

export interface DeepSeekSpeechCandidateProps {
  /** 保留与 SurfaceBaselinePanel 宿主一致的实验主题样式契约；待步骤 2 扩展 ConfirmDialog 支持 panelStyle 后透传至弹窗 Portal。 */
  panelStyle?: CSSProperties
  initialScene?: SpeechCandidateScene
}

export function DeepSeekSpeechCandidate({
  initialScene = 'ready',
}: DeepSeekSpeechCandidateProps) {
  const [scene, setScene] = useState<SpeechCandidateScene>(initialScene)
  const [loadingSub, setLoadingSub] = useState<SpeechLoadingSubScene>('transcribing')
  const [widthMode, setWidthMode] = useState<'wide' | 'narrow'>('wide')
  const [errorScenario, setErrorScenario] = useState<SpeechErrorScenario>('mic-denied')

  // 设置状态：默认系统朗读、语音输入关闭、自动朗读关闭、海星默认音色
  const [chatModel, setChatModel] = useState<string>('gpt-4o')
  const [speechConnectionId, setSpeechConnectionId] = useState<string>('conn-ds-official')
  const [inputEnabled, setInputEnabled] = useState<boolean>(false)
  const [inputConsent, setInputConsent] = useState<boolean>(false)
  const [ttsMode, setTtsMode] = useState<SpeechTtsMode>('system')
  const [ttsConsent, setTtsConsent] = useState<boolean>(false)
  const [autoReadEnabled, setAutoReadEnabled] = useState<boolean>(false)
  const [autoReadConsent, setAutoReadConsent] = useState<boolean>(false)
  const [defaultVoice, setDefaultVoice] = useState<DeepSeekSpeechVoiceId>(DEFAULT_DEEPSEEK_SPEECH_VOICE)
  const [activeRoleId, setActiveRoleId] = useState<string>('lin')
  const [roleVoices, setRoleVoices] = useState<Record<string, DeepSeekSpeechVoiceId>>({ hang: 'tide' })

  // 授权确认弹窗
  const [consentDialog, setConsentDialog] = useState<ConsentDialogKind>(null)
  const [pendingConsentAction, setPendingConsentAction] = useState<'audition' | 'tts-deepseek' | null>(null)

  // 对话草稿与录音状态（使用 ref 保证异步转写回填时读取最新用户编辑）
  const [sessionName, setSessionName] = useState<'会话 A' | '会话 B'>('会话 A')
  const [draftText, setDraftText] = useState<string>(INITIAL_DRAFT)
  const draftTextRef = useRef(draftText)
  useEffect(() => {
    draftTextRef.current = draftText
  }, [draftText])
  const [attachments, setAttachments] = useState<readonly ChatFileAttachmentView[]>(INITIAL_ATTACHMENTS)
  const [recorderState, setRecorderState] = useState<RecorderPreviewState>('idle')
  const [recordedSeconds, setRecordedSeconds] = useState<number>(0)
  const transcribeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // 播放互斥状态
  const [playbackChannel, setPlaybackChannel] = useState<PlaybackChannel>('none')
  const [activeSegmentIndex, setActiveSegmentIndex] = useState<number>(0)
  const [feedbackText, setFeedbackText] = useState<string>('')

  const clearTranscribeTimer = useCallback(() => {
    if (transcribeTimerRef.current !== null) {
      clearTimeout(transcribeTimerRef.current)
      transcribeTimerRef.current = null
    }
  }, [])

  const stopRecorder = useCallback(() => {
    clearTranscribeTimer()
    setRecorderState('idle')
    setRecordedSeconds(0)
  }, [clearTranscribeTimer])

  useEffect(() => clearTranscribeTimer, [clearTranscribeTimer])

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

  // 无官方连接或非官方拦截时，云端能力强制降级为未激活状态，杜绝误显示 DeepSeek 朗读
  const effectiveTtsMode: SpeechTtsMode =
    ttsMode === 'deepseek' && (!hasOfficialConnection || !ttsConsent) ? 'system' : ttsMode
  const showCloudVoiceSettings = hasOfficialConnection && effectiveTtsMode === 'deepseek'
  const effectiveInputEnabled = hasOfficialConnection && inputConsent && inputEnabled
  const effectiveAutoReadEnabled = showCloudVoiceSettings && autoReadConsent && autoReadEnabled
  const hasAnyCloudConsent = inputConsent || ttsConsent || autoReadConsent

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
    clearTranscribeTimer()
    setConsentDialog(null)
    setPendingConsentAction(null)
    setInputEnabled(false)
    setInputConsent(false)
    setTtsMode('system')
    setTtsConsent(false)
    setAutoReadEnabled(false)
    setAutoReadConsent(false)
    setDefaultVoice(DEFAULT_DEEPSEEK_SPEECH_VOICE)
    setRecorderState('idle')
    setRecordedSeconds(0)
    setPlaybackChannel('none')
    setActiveSegmentIndex(0)
    setFeedbackText(notice)
  }, [clearTranscribeTimer])

  const applyLoadingSubScene = useCallback((sub: SpeechLoadingSubScene) => {
    clearTranscribeTimer()
    setLoadingSub(sub)
    setConsentDialog(null)
    setPendingConsentAction(null)
    setInputConsent(true)
    setInputEnabled(true)
    setTtsConsent(true)
    setTtsMode('deepseek')
    if (sub === 'auto-streaming') {
      // 严守录播互斥：流式朗读中时录音保持待机，自动朗读开关同步就绪且停止按钮可点
      setAutoReadConsent(true)
      setAutoReadEnabled(true)
      setRecorderState('idle')
      setRecordedSeconds(0)
      setPlaybackChannel('auto')
      setActiveSegmentIndex(0)
      setFeedbackText(`正在流式朗读第 1/${streamSegments.length} 段，可随时停止。`)
    } else if (sub === 'limit-confirm') {
      setPlaybackChannel('none')
      setActiveSegmentIndex(0)
      setRecorderState('limit-confirm')
      setRecordedSeconds(120)
      setFeedbackText('已达 2 分钟录音上限，等待确认上传或放弃。')
    } else {
      setPlaybackChannel('none')
      setActiveSegmentIndex(0)
      setRecorderState('transcribing')
      setRecordedSeconds(18)
      setFeedbackText('正在将录音转为文字，可随时取消转写。')
    }
  }, [clearTranscribeTimer, streamSegments.length])

  const handleSelectScene = (nextScene: SpeechCandidateScene) => {
    setScene(nextScene)
    if (nextScene === 'loading') {
      applyLoadingSubScene(loadingSub)
    } else if (nextScene === 'empty') {
      clearTranscribeTimer()
      setConsentDialog(null)
      setPendingConsentAction(null)
      setPlaybackChannel('none')
      setActiveSegmentIndex(0)
      setRecorderState('idle')
      setRecordedSeconds(0)
      setFeedbackText('未检测到 DeepSeek 官方连接，云端语音已暂停，系统朗读仍可用。')
    } else if (nextScene === 'error') {
      clearTranscribeTimer()
      setConsentDialog(null)
      setPendingConsentAction(null)
      setPlaybackChannel('none')
      setActiveSegmentIndex(0)
      setRecorderState('idle')
      setRecordedSeconds(0)
      setFeedbackText('')
    } else {
      resetToDefaultReady('')
    }
  }

  const handleToggleInput = (next: boolean) => {
    if (!hasOfficialConnection) return
    if (!next) {
      clearTranscribeTimer()
      setInputEnabled(false)
      setRecorderState('idle')
      setRecordedSeconds(0)
      setFeedbackText('已关闭语音输入。')
      return
    }
    if (!inputConsent) {
      setConsentDialog('input')
      return
    }
    setInputEnabled(true)
    setFeedbackText('已开启语音输入。')
  }

  const handleChangeTtsMode = (next: string) => {
    const mode = next as SpeechTtsMode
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
    stopRecorder()
    setPlaybackChannel('audition')
    setActiveSegmentIndex(0)
    setFeedbackText(`正在试听「${effectiveVoiceLabel}」音色。`)
  }

  const handleConfirmConsent = () => {
    if (consentDialog === 'input') {
      setInputConsent(true)
      setInputEnabled(true)
      setFeedbackText('已开启语音输入。')
    } else if (consentDialog === 'tts') {
      setTtsConsent(true)
      if (pendingConsentAction === 'audition') {
        stopRecorder()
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
    resetToDefaultReady('已撤销云端语音授权，已切回系统朗读。')
  }

  const handleStartRecording = () => {
    if (!effectiveInputEnabled || isMicBlockedByError) return
    clearTranscribeTimer()
    stopAllPlayback()
    setRecorderState('recording')
    setRecordedSeconds(14)
    setFeedbackText('录音中，可继续编辑草稿或随时取消。')
  }

  const handleStopAndTranscribe = () => {
    if (recorderState !== 'recording' && recorderState !== 'limit-confirm') return
    clearTranscribeTimer()
    stopAllPlayback()
    setRecorderState('transcribing')
    setFeedbackText('正在转写录音，可随时取消。')
    transcribeTimerRef.current = setTimeout(() => {
      transcribeTimerRef.current = null
      const sampleTranscript = '顺便核对一下 DeepSeek 语音连接和草稿保留。'
      const inserted = insertTranscriptIntoDraft(draftTextRef.current, sampleTranscript)
      setDraftText(inserted.nextDraft)
      setRecorderState('idle')
      setRecordedSeconds(0)
      setFeedbackText('转写已插入草稿，保留了原有内容与附件。')
    }, 500)
  }

  const handleCancelRecordingOrTranscribe = () => {
    const wasTranscribing = recorderState === 'transcribing'
    clearTranscribeTimer()
    setRecorderState('idle')
    setRecordedSeconds(0)
    setFeedbackText(wasTranscribing ? '已取消转写并丢弃返回结果，原草稿未改动。' : '已取消录音并丢弃音频。')
  }

  const handleSimulateLimit = () => {
    if (!effectiveInputEnabled || isMicBlockedByError) return
    clearTranscribeTimer()
    stopAllPlayback()
    setRecorderState('limit-confirm')
    setRecordedSeconds(120)
    setFeedbackText('已达 2 分钟录音上限，等待确认上传或放弃。')
  }

  const handleSwitchSession = (nextSession: '会话 A' | '会话 B') => {
    if (nextSession === sessionName) return
    clearTranscribeTimer()
    setSessionName(nextSession)
    setRecorderState('idle')
    setRecordedSeconds(0)
    setPlaybackChannel('none')
    setActiveSegmentIndex(0)
    setFeedbackText(`已切至${nextSession}，已清理原会话的录音与朗读。`)
  }

  const handleManualRead = () => {
    if (effectiveTtsMode === 'off') return
    if (playbackChannel === 'manual') {
      stopAllPlayback('已停止朗读。')
      return
    }
    stopRecorder()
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
    stopRecorder()
    setPlaybackChannel('auto')
    setActiveSegmentIndex(0)
    setFeedbackText(`正在流式朗读第 1/${streamSegments.length} 段。`)
  }

  const handleAdvanceStreamSegment = () => {
    if (playbackChannel !== 'auto') return
    const nextIdx = (activeSegmentIndex + 1) % streamSegments.length
    setActiveSegmentIndex(nextIdx)
    setFeedbackText(`正在流式朗读第 ${nextIdx + 1}/${streamSegments.length} 段。`)
  }

  const activeError = ERROR_SCENARIO_COPY[errorScenario]
  const consentMeta = consentDialog === 'input'
    ? {
        title: '开启云端语音输入',
        description: '录音结束后会将整段音频上传至 DeepSeek 官方转写，按录音时长单独计费。录音中可随时取消，已上传内容无法撤回。',
        confirmLabel: '开启语音输入',
        cancelLabel: '暂不开启',
      }
    : consentDialog === 'tts'
      ? {
          title: '启用 DeepSeek 云端朗读',
          description: '朗读与试听会将可读正文发送至 DeepSeek 官方合成语音，按字符单独计费。可随时停止或切回免费系统朗读。',
          confirmLabel: pendingConsentAction === 'audition' ? '确认并试听' : '启用云端朗读',
          cancelLabel: '暂不启用',
        }
      : {
          title: '开启新回复自动朗读',
          description: '开启后，当前前台会话每条新伙伴回复都将自动请求云端合成并持续产生费用。可随时关闭开关或撤销授权。',
          confirmLabel: '开启自动朗读',
          cancelLabel: '暂不开启',
        }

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
    >
      {/* 模拟控制栏（严格位于产品样张之外，承载所有实验场景与对照触发） */}
      <section
        aria-label="语音模拟控制栏"
        data-testid="speech-simulator-bar"
        className="space-y-2.5 rounded-[var(--radius-card)] border border-dashed px-3.5 py-3"
        style={{
          borderColor: 'var(--border-color)',
          background: 'color-mix(in srgb, var(--bg-secondary) 72%, transparent)',
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>状态</span>
            <div data-playground-switcher role="tablist" aria-label="语音候选四态">
              {SCENE_OPTIONS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={scene === item.id}
                  data-selected={scene === item.id ? 'true' : undefined}
                  data-testid={`speech-scene-${item.id}`}
                  onClick={() => handleSelectScene(item.id)}
                  className="px-2.5 py-1 text-[11px]"
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
          <div data-playground-switcher role="group" aria-label="语音样张宽度">
            {([['wide', '宽屏'], ['narrow', '窄屏']] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={widthMode === id}
                data-selected={widthMode === id ? 'true' : undefined}
                data-testid={`speech-width-${id}`}
                onClick={() => setWidthMode(id)}
                className="px-2 py-1 text-[11px]"
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {scene === 'loading' && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>处理子态</span>
            <div data-playground-switcher role="tablist" aria-label="处理中子态">
              {LOADING_SUB_OPTIONS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={loadingSub === item.id}
                  data-selected={loadingSub === item.id ? 'true' : undefined}
                  data-testid={`speech-loading-${item.id}`}
                  onClick={() => applyLoadingSubScene(item.id)}
                  className="px-2 py-1 text-[11px]"
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {scene === 'error' && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>异常类型</span>
            <div data-playground-switcher role="tablist" aria-label="语音异常类型">
              {ERROR_SCENARIO_OPTIONS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={errorScenario === item.id}
                  data-selected={errorScenario === item.id ? 'true' : undefined}
                  data-testid={`speech-error-${item.id}`}
                  onClick={() => {
                    setErrorScenario(item.id)
                    stopRecorder()
                    setPlaybackChannel('none')
                  }}
                  className="px-2 py-1 text-[11px]"
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* 对话上下文与边缘事件模拟控件 */}
        <div
          className="flex flex-wrap items-center gap-2 border-t pt-2.5"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="w-44 shrink-0">
            <SelectField
              aria-label="模拟切换聊天模型"
              data-testid="speech-chat-model-select"
              value={chatModel}
              onChange={(event) => {
                setChatModel(event.target.value)
                setFeedbackText(`聊天模型已切至 ${event.target.value}，语音连接保持不变。`)
              }}
            >
              {CHAT_MODEL_OPTIONS.map((item) => (
                <option key={item.id} value={item.id}>{item.label}</option>
              ))}
            </SelectField>
          </div>
          <SegmentedControl
            ariaLabel="模拟当前会话"
            value={sessionName}
            onChange={(id) => handleSwitchSession(id as '会话 A' | '会话 B')}
            items={[
              { id: '会话 A', label: '会话 A' },
              { id: '会话 B', label: '会话 B' },
            ]}
          />
          <ActionButton
            size="sm"
            variant="default"
            disabled={!effectiveInputEnabled || isMicBlockedByError}
            data-testid="speech-sim-limit-btn"
            onClick={handleSimulateLimit}
          >
            模拟到 2 分钟上限
          </ActionButton>
          <ActionButton
            size="sm"
            variant={playbackChannel === 'auto' ? 'solid' : 'default'}
            tone={playbackChannel === 'auto' ? 'accent' : 'neutral'}
            disabled={playbackChannel !== 'auto' && !effectiveAutoReadEnabled}
            data-testid="speech-auto-stream-btn"
            onClick={handleToggleAutoStream}
          >
            {playbackChannel === 'auto' ? '停止流式朗读' : '模拟新回复朗读'}
          </ActionButton>
          <ActionButton
            size="sm"
            variant="plain"
            disabled={playbackChannel !== 'auto'}
            data-testid="speech-sim-next-segment-btn"
            onClick={handleAdvanceStreamSegment}
          >
            下一段
          </ActionButton>
          <ActionButton
            size="sm"
            variant="plain"
            disabled={playbackChannel === 'none'}
            data-testid="speech-stop-all-btn"
            onClick={() => stopAllPlayback('已停止当前朗读。')}
          >
            全部停止
          </ActionButton>
        </div>
      </section>

      {/* 产品样张区：纯粹产品视觉，无模拟控件 */}
      <div className="space-y-5" data-testid="speech-product-stage">
        <SettingsPageHeader
          title="语音"
          description="语音输入与伙伴朗读复用 DeepSeek 官方连接，切换聊天模型不受影响。"
          spacing="layout"
        />

        {/* 固定高度反馈行：始终占位，杜绝状态提示动态挂载导致页面上下跳动，空态不渲染隐藏文案避免读屏误报 */}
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

        {/* 1. 精简后的设置 → 模型 → 语音卡片 */}
        <SettingGroup title="设置预览 · 模型 → 语音">
          <SurfaceCard className="space-y-4" data-testid="speech-settings-card">
            <SettingSwitch
              label="语音输入"
              description="录音转写按时长计费，结果仅插入草稿，由你确认发送。"
              checked={effectiveInputEnabled}
              disabled={!hasOfficialConnection}
              testId="speech-input-switch"
              onChange={handleToggleInput}
            />

            <div className="border-t pt-4" style={{ borderColor: 'var(--border-subtle)' }}>
              <SettingRow label="伙伴朗读" description="系统朗读免费；DeepSeek 云端按字符计费。">
                <SegmentedControl
                  ariaLabel="伙伴朗读方式"
                  value={effectiveTtsMode}
                  onChange={handleChangeTtsMode}
                  items={[
                    { id: 'system', label: '系统' },
                    { id: 'deepseek', label: 'DeepSeek', disabled: !hasOfficialConnection },
                    { id: 'off', label: '关闭' },
                  ]}
                />
              </SettingRow>
            </div>

            {/* 云端音色与自动朗读仅在 DeepSeek 模式下展开 */}
            {showCloudVoiceSettings && (
              <div
                className="space-y-4 border-t pt-4"
                style={{ borderColor: 'var(--border-subtle)' }}
                data-testid="speech-cloud-options"
              >
                <SettingRow label="默认音色">
                  <div className="flex flex-wrap items-center gap-2">
                    <SegmentedControl
                      ariaLabel="全局默认音色"
                      value={defaultVoice}
                      onChange={(id) => setDefaultVoice(id as DeepSeekSpeechVoiceId)}
                      items={DEEPSEEK_SPEECH_VOICES.map((voice) => ({ id: voice.id, label: voice.labelZh }))}
                    />
                    <ActionButton
                      size="sm"
                      variant={playbackChannel === 'audition' ? 'solid' : 'default'}
                      tone={playbackChannel === 'audition' ? 'accent' : 'neutral'}
                      data-testid="speech-audition-btn"
                      onClick={handleAudition}
                    >
                      {playbackChannel === 'audition' ? (
                        <>
                          <Square size={12} aria-hidden="true" />
                          <span>停止试听</span>
                        </>
                      ) : (
                        <>
                          <Play size={12} aria-hidden="true" />
                          <span>试听</span>
                        </>
                      )}
                    </ActionButton>
                  </div>
                </SettingRow>

                <SettingSwitch
                  label="新回复自动朗读"
                  description="开启后前台会话新回复将持续产生云端费用。"
                  checked={effectiveAutoReadEnabled}
                  testId="speech-autoread-switch"
                  onChange={handleToggleAutoRead}
                />
              </div>
            )}

            {/* 高级折叠区：连接选择、伙伴音色覆盖与撤销授权 */}
            <div className="border-t pt-3" style={{ borderColor: 'var(--border-subtle)' }} data-testid="speech-advanced-disclosure">
              <Disclosure summary="高级（连接、伙伴音色与授权）" contentClassName="mt-3 space-y-4">
                <SettingRow label="DeepSeek 官方连接">
                  <div className="w-full sm:w-52">
                    <SelectField
                      aria-label="DeepSeek 官方语音连接"
                      data-testid="speech-connection-select"
                      value={hasOfficialConnection ? speechConnectionId : ''}
                      disabled={!hasOfficialConnection}
                      onChange={(event) => setSpeechConnectionId(event.target.value)}
                    >
                      {hasOfficialConnection ? (
                        OFFICIAL_CONNECTIONS.map((item) => (
                          <option key={item.id} value={item.id}>{item.label}</option>
                        ))
                      ) : (
                        <option value="">无可用官方连接</option>
                      )}
                    </SelectField>
                  </div>
                </SettingRow>

                <SettingRow
                  label="伙伴音色覆盖"
                  description={`${activeCompanionName}当前使用：${effectiveVoiceLabel}`}
                  stacked
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="w-28 shrink-0">
                      <SelectField
                        aria-label="选择伙伴"
                        data-testid="speech-role-select"
                        value={activeRoleId}
                        onChange={(event) => {
                          setActiveRoleId(event.target.value)
                          stopAllPlayback('已切换伙伴并停止当前朗读。')
                        }}
                      >
                        {SAMPLE_COMPANIONS.map((item) => (
                          <option key={item.id} value={item.id}>{item.name}</option>
                        ))}
                      </SelectField>
                    </div>
                    <SegmentedControl
                      ariaLabel="当前伙伴音色"
                      value={roleVoices[activeRoleId] ?? 'default'}
                      onChange={(val) => {
                        setRoleVoices((prev) => {
                          const next = { ...prev }
                          if (val === 'default') delete next[activeRoleId]
                          else next[activeRoleId] = val as DeepSeekSpeechVoiceId
                          return next
                        })
                      }}
                      items={[
                        { id: 'default', label: '跟随默认' },
                        ...DEEPSEEK_SPEECH_VOICES.map((voice) => ({ id: voice.id, label: voice.labelZh })),
                      ]}
                    />
                  </div>
                </SettingRow>

                <SettingRow label="云端语音授权" description="撤销后将关闭云端输入与朗读，立即切回免费系统朗读。">
                  <ActionButton
                    size="sm"
                    variant="default"
                    tone="danger"
                    disabled={!hasAnyCloudConsent}
                    data-testid="speech-revoke-consents"
                    onClick={handleRevokeCloudConsents}
                  >
                    撤销云端授权
                  </ActionButton>
                </SettingRow>
              </Disclosure>
            </div>
          </SurfaceCard>
        </SettingGroup>

        {/* 2. 对话体验预览：消息朗读 + 融入录音条的聊天输入卡 */}
        <SettingGroup title="对话体验预览">
          <SurfaceCard className="space-y-4" data-testid="speech-chat-preview-card">
            <div data-testid="speech-playback-card">
              <ChatMessageFrame
                role="assistant"
                name={activeCompanionName}
                previewTimeLabel={sessionName}
                statusSlot={<Badge tone={playbackChannel === 'none' ? 'neutral' : 'accent'}>{playbackBadgeText}</Badge>}
                actions={(
                  <div className="mt-1.5 flex items-center gap-1.5">
                    <IconButton
                      label={playbackChannel === 'manual' ? '停止朗读' : '朗读该条回复'}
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

            {/* 聊天输入卡（对齐正式 ChatComposer 形态，底栏原位承载录音波形/时长/取消/确认与转写中） */}
            <div
              data-testid="speech-input-card"
              className="chat-composer-card rounded-[var(--radius-xl)] border px-3.5 py-2.5"
            >
              <ChatAttachmentTray
                testId="speech-attachment-tray"
                images={[]}
                files={attachments}
                onRemoveFile={(idx) => setAttachments((list) => list.filter((_, i) => i !== idx))}
              />
              <TextField
                multiline
                rows={2}
                appearance="embedded"
                aria-label="消息草稿"
                data-testid="speech-draft-textarea"
                value={draftText}
                onChange={(event: ChangeEvent<HTMLTextAreaElement>) => setDraftText(event.target.value)}
                placeholder={`和${activeCompanionName}说说…`}
                className="chat-composer-input-no-ring min-h-[52px] w-full resize-none px-1 py-1 !text-[14px] leading-relaxed"
              />

              {/* 固定高度底栏操作槽：idle / recording / limit-confirm / transcribing 原位替换不塌陷 */}
              <div
                className="flex min-h-9 flex-wrap items-center justify-between gap-2 pt-1.5"
                data-testid="speech-composer-bar"
              >
                {recorderState === 'idle' && (
                  <>
                    <div className="flex items-center gap-1.5">
                      <IconButton
                        label="添加附件"
                        title="添加附件"
                        size={28}
                        disabled
                        className="text-[var(--text-secondary)]"
                      >
                        <Plus size={16} aria-hidden="true" />
                      </IconButton>
                      <span className="truncate text-[12px]" style={{ color: 'var(--text-muted)' }}>
                        {chatModel}
                      </span>
                    </div>
                    <div className="ml-auto flex items-center gap-1.5">
                      <IconButton
                        label="语音输入"
                        title={
                          isMicBlockedByError
                            ? '当前麦克风或连接异常，无法录音'
                            : effectiveInputEnabled
                              ? '语音输入'
                              : '请先在上方开启语音输入'
                        }
                        size={28}
                        disabled={!effectiveInputEnabled || isMicBlockedByError}
                        data-testid="speech-record-start-btn"
                        onClick={handleStartRecording}
                        className="text-[var(--text-secondary)] hover:bg-[var(--hover-overlay)] hover:text-[var(--text-primary)]"
                      >
                        <Mic size={16} strokeWidth={1.7} aria-hidden="true" />
                      </IconButton>
                      <IconButton
                        label="发送"
                        title="发送"
                        size={28}
                        disabled={!draftText.trim()}
                        data-testid="speech-send-btn"
                        onClick={() => setFeedbackText('演示草稿未真实发送，保留当前文字供继续验收。')}
                        className="!rounded-full"
                        style={{
                          background: draftText.trim() ? 'var(--accent-emphasis)' : 'var(--bg-tertiary)',
                          color: draftText.trim() ? 'var(--bg-primary)' : 'var(--text-muted)',
                        }}
                      >
                        <ArrowUp size={16} aria-hidden="true" />
                      </IconButton>
                    </div>
                  </>
                )}

                {recorderState === 'recording' && (
                  <div className="flex w-full flex-wrap items-center justify-between gap-2" data-testid="speech-recording-bar">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span
                        className="h-2 w-2 shrink-0 rounded-full animate-pulse motion-reduce:animate-none"
                        style={{ background: 'var(--danger)' }}
                        aria-hidden="true"
                      />
                      <div className="flex h-5 items-center gap-[3px]" aria-hidden="true" data-testid="speech-waveform">
                        {WAVEFORM_BARS.map((heightPct, idx) => (
                          <span
                            key={idx}
                            className="w-[3px] rounded-full animate-pulse motion-reduce:animate-none"
                            style={{
                              height: `${Math.max(25, heightPct)}%`,
                              background: 'var(--accent-fg)',
                              animationDelay: `${idx * 90}ms`,
                            }}
                          />
                        ))}
                      </div>
                      <span className="text-[12px] font-medium tabular-nums" style={{ color: 'var(--text-primary)' }} data-testid="speech-recording-duration">
                        {formatDuration(recordedSeconds)} / 02:00
                      </span>
                    </div>
                    <div className="ml-auto flex shrink-0 items-center gap-1.5">
                      <ActionButton
                        size="sm"
                        variant="plain"
                        data-testid="speech-record-cancel-btn"
                        onClick={handleCancelRecordingOrTranscribe}
                      >
                        <X size={14} aria-hidden="true" />
                        <span>取消</span>
                      </ActionButton>
                      <ActionButton
                        size="sm"
                        variant="solid"
                        tone="accent"
                        data-testid="speech-record-stop-btn"
                        onClick={handleStopAndTranscribe}
                      >
                        <Check size={14} aria-hidden="true" />
                        <span>完成并转写</span>
                      </ActionButton>
                    </div>
                  </div>
                )}

                {recorderState === 'limit-confirm' && (
                  <div className="flex w-full flex-wrap items-center justify-between gap-2" data-testid="speech-limit-confirm-notice">
                    <span className="text-[12px] font-medium tabular-nums" style={{ color: 'var(--warning)' }}>
                      02:00 · 已达录音上限，确认上传转写？
                    </span>
                    <div className="ml-auto flex shrink-0 items-center gap-1.5">
                      <ActionButton
                        size="sm"
                        variant="plain"
                        data-testid="speech-discard-limit-btn"
                        onClick={handleCancelRecordingOrTranscribe}
                      >
                        放弃
                      </ActionButton>
                      <ActionButton
                        size="sm"
                        variant="solid"
                        tone="accent"
                        data-testid="speech-confirm-upload-btn"
                        onClick={handleStopAndTranscribe}
                      >
                        上传转写
                      </ActionButton>
                    </div>
                  </div>
                )}

                {recorderState === 'transcribing' && (
                  <div className="flex w-full flex-wrap items-center justify-between gap-2" data-testid="speech-transcribing-bar">
                    <div className="flex items-center gap-2 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                      <Loader2 size={14} className="animate-spin motion-reduce:animate-none" style={{ color: 'var(--accent-fg)' }} aria-hidden="true" />
                      <span>正在转写录音…</span>
                    </div>
                    <ActionButton
                      size="sm"
                      variant="plain"
                      data-testid="speech-transcribe-cancel-btn"
                      onClick={handleCancelRecordingOrTranscribe}
                    >
                      <X size={14} aria-hidden="true" />
                      <span>取消转写</span>
                    </ActionButton>
                  </div>
                )}
              </div>
            </div>
          </SurfaceCard>
        </SettingGroup>
      </div>

      {/* 复用 Foundation ConfirmDialog：清晰说明费用与隐私，禁点遮罩误关，动作文案明确 */}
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
      />
    </div>
  )
}
