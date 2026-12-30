/**
 * DeepSeek 语音输入与伙伴朗读 Playground 隔离候选样张。
 *
 * 背景：施工合同 docs/requirements/deepseek-speech.md 步骤 1 要求在回流正式 UI 前，
 *       先于 Playground 隔离验证设置、输入、试听、播放及异常四态（含明暗主题、宽窄视口与键盘操作）。
 * 设计意图：全部状态与语音流均在当前组件内存模拟，复用共享纯函数（insertTranscriptIntoDraft、
 *           createSpeechSentenceSegmenter、DEEPSEEK_SPEECH_VOICES）和 Foundation 原语，
 *           让交互边界、计费知情确认、互斥打断与异常恢复完全可测可见。
 * 关键约束：
 * - 严禁访问 window.electronAPI、localStorage、navigator.mediaDevices、window.speechSynthesis、fetch 或 window.open；
 * - 保留系统朗读为默认、语音输入与自动朗读默认关闭、未指定伙伴音色默认海星；
 * - 不修改正式 Chat、Settings 或 Companion 组件。
 */

import { type ChangeEvent, type CSSProperties, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  Check,
  Mic,
  MicOff,
  Paperclip,
  Play,
  RotateCcw,
  ShieldCheck,
  Square,
  Volume2,
  VolumeX,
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
import { ActionButton } from '../foundation/ActionButton'
import { Badge } from '../foundation/Badge'
import { EmptyState } from '../foundation/EmptyState'
import { ErrorState } from '../foundation/ErrorState'
import { IconButton } from '../foundation/IconButton'
import { InlineNotice } from '../foundation/InlineNotice'
import { ModalShell } from '../foundation/ModalShell'
import { SegmentedControl } from '../foundation/SegmentedControl'
import { SelectField } from '../foundation/SelectField'
import { SurfaceCard } from '../foundation/SurfaceCard'
import { TextField } from '../foundation/TextField'
import { SettingGroup, SettingRow, SettingsPageHeader, SettingSwitch } from '../settings/SettingsFields'

export type SpeechCandidateScene = 'ready' | 'empty' | 'loading' | 'error'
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

const ERROR_SCENARIO_OPTIONS: readonly { id: SpeechErrorScenario; label: string }[] = [
  { id: 'mic-denied', label: '系统拒权' },
  { id: 'mic-missing', label: '无麦克风' },
  { id: 'mic-disconnected', label: '中途断开' },
  { id: 'audio-over-limit', label: '超 120s / 8 MiB' },
  { id: 'rate-limited', label: '429 限流' },
  { id: 'non-official-blocked', label: '非官方拦截' },
]

const ERROR_SCENARIO_COPY: Record<SpeechErrorScenario, { title: string; description: string; actionLabel: string }> = {
  'mic-denied': {
    title: '系统已拒绝麦克风权限',
    description: '请在系统「隐私与安全性 → 麦克风」中允许 OpenMigo 访问麦克风后重试；未授权前不会发起录音或上传。',
    actionLabel: '重新检测权限',
  },
  'mic-missing': {
    title: '未检测到可用麦克风设备',
    description: '请连接麦克风或检查默认音频输入设备后再开始语音输入。',
    actionLabel: '重新检测设备',
  },
  'mic-disconnected': {
    title: '麦克风设备中途断开',
    description: '录音轨道已释放且未提交半截音频；重新接好设备后可重新录制。',
    actionLabel: '回到可录制态',
  },
  'audio-over-limit': {
    title: '录音超出 120 秒或 8 MiB 上限',
    description: '双端已拦截超限单声道 16 位 PCM WAV，未向 DeepSeek 发送付费转写请求。',
    actionLabel: '重新录制',
  },
  'rate-limited': {
    title: 'DeepSeek 语音服务触发限流（429）',
    description: '系统未执行自动重试以避免重复计费，请稍后手动重播或重新提交转写。',
    actionLabel: '稍后手动重试',
  },
  'non-official-blocked': {
    title: '已拦截非官方或中转连接',
    description: '语音仅允许直连 https://api.deepseek.com，已拒绝代理商端点与跨域重定向，未泄露 API Key。',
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

const SAMPLE_STREAM_RAW = [
  '<think>先整理重点，不要把代码块和思考念出来。</think>',
  '下午的风很轻，我先把今天的语音方案拆成了三段。',
  '```ts\nconst url = "https://api.deepseek.com/v1/tools/tts"\n```',
  '第一段确认官方连接独立复用，切换聊天模型时不会影响语音输入和朗读。',
  '第二段保证录音转写只插入草稿，不会覆盖你已经写好的内容和附件。',
].join('\n')

export interface DeepSeekSpeechCandidateProps {
  panelStyle?: CSSProperties
  initialScene?: SpeechCandidateScene
}

export function DeepSeekSpeechCandidate({
  panelStyle,
  initialScene = 'ready',
}: DeepSeekSpeechCandidateProps) {
  const [scene, setScene] = useState<SpeechCandidateScene>(initialScene)
  const [widthMode, setWidthMode] = useState<'wide' | 'narrow'>('wide')
  const [errorScenario, setErrorScenario] = useState<SpeechErrorScenario>('mic-denied')

  // 独立设置状态（默认保留系统朗读，输入与自动朗读默认关闭，默认音色海星）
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
  const [roleVoices, setRoleVoices] = useState<Record<string, DeepSeekSpeechVoiceId>>({
    hang: 'tide',
  })

  // 知情确认弹窗状态
  const [consentDialog, setConsentDialog] = useState<ConsentDialogKind>(null)
  const [pendingActionAfterConsent, setPendingActionAfterConsent] = useState<'audition' | 'tts-deepseek' | null>(null)

  // 录音与草稿隔离状态
  const [sessionName, setSessionName] = useState<'会话 A' | '会话 B'>('会话 A')
  const [draftText, setDraftText] = useState<string>('帮我看一下今天要交的方案，')
  const [attachments] = useState<readonly string[]>(['语音验收清单.md'])
  const [recorderState, setRecorderState] = useState<RecorderPreviewState>('idle')
  const [recordedSeconds, setRecordedSeconds] = useState<number>(0)

  // 播放与互斥状态
  const [playbackChannel, setPlaybackChannel] = useState<PlaybackChannel>('none')
  const [activeSegmentIndex, setActiveSegmentIndex] = useState<number>(0)
  const [statusNotice, setStatusNotice] = useState<string>('')

  // 知情确认弹窗打开时在捕获阶段拦截 Escape，防止事件继续冒泡触发宿主全局“退出 Playground/返回聊天”快捷键。
  useEffect(() => {
    if (consentDialog === null) return
    const handleCaptureKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
      setConsentDialog(null)
      setPendingActionAfterConsent(null)
    }
    window.addEventListener('keydown', handleCaptureKeyDown, { capture: true })
    return () => window.removeEventListener('keydown', handleCaptureKeyDown, { capture: true })
  }, [consentDialog])

  const hasOfficialConnection = scene !== 'empty'
  const effectiveVoice = useMemo(
    () => resolveCompanionSpeechVoice(activeRoleId, JSON.stringify(roleVoices), defaultVoice),
    [activeRoleId, roleVoices, defaultVoice],
  )
  const effectiveVoiceLabel = DEEPSEEK_SPEECH_VOICES.find((v) => v.id === effectiveVoice)?.labelZh ?? '海星'

  const streamSegments = useMemo(() => {
    const seg = createSpeechSentenceSegmenter({ minChars: 10, maxSegmentChars: 160 })
    const emitted = seg.push(SAMPLE_STREAM_RAW)
    const rest = seg.flush()
    return [...emitted, ...rest]
  }, [])

  const stopAllPlayback = (reason?: string) => {
    if (playbackChannel !== 'none') {
      setPlaybackChannel('none')
      setActiveSegmentIndex(0)
      if (reason) setStatusNotice(reason)
    }
  }

  const handleSelectScene = (nextScene: SpeechCandidateScene) => {
    setScene(nextScene)
    setConsentDialog(null)
    setPendingActionAfterConsent(null)
    if (nextScene === 'loading') {
      setInputEnabled(true)
      setInputConsent(true)
      setTtsMode('deepseek')
      setTtsConsent(true)
      setRecorderState('limit-confirm')
      setRecordedSeconds(120)
      setPlaybackChannel('auto')
      setActiveSegmentIndex(1)
      setStatusNotice('已模拟到时限停录待确认 + 流式自动朗读第 2 段。')
    } else if (nextScene === 'empty') {
      stopAllPlayback()
      setRecorderState('idle')
      setRecordedSeconds(0)
      setStatusNotice('')
    } else if (nextScene === 'error') {
      stopAllPlayback()
      setRecorderState('idle')
      setStatusNotice('')
    } else {
      setRecorderState('idle')
      setRecordedSeconds(0)
      setPlaybackChannel('none')
      setStatusNotice('')
    }
  }

  const handleToggleInput = (next: boolean) => {
    if (!hasOfficialConnection) return
    if (!next) {
      setInputEnabled(false)
      setRecorderState('idle')
      setStatusNotice('已关闭语音输入，后续不会发起云端转写请求。')
      return
    }
    if (!inputConsent) {
      setConsentDialog('input')
      return
    }
    setInputEnabled(true)
    setStatusNotice('已开启语音输入（点击录音，再点击结束并转写）。')
  }

  const handleChangeTtsMode = (next: string) => {
    const mode = next as SpeechTtsMode
    stopAllPlayback()
    if (mode === 'deepseek') {
      if (!hasOfficialConnection) return
      if (!ttsConsent) {
        setPendingActionAfterConsent('tts-deepseek')
        setConsentDialog('tts')
        return
      }
    }
    setTtsMode(mode)
    if (mode !== 'deepseek' && autoReadEnabled) {
      setAutoReadEnabled(false)
    }
    setStatusNotice(
      mode === 'system'
        ? '已切回系统朗读（默认，不产生云端费用）。'
        : mode === 'deepseek'
          ? '已切换到 DeepSeek 云端朗读。'
          : '已关闭伙伴朗读。',
    )
  }

  const handleToggleAutoRead = (next: boolean) => {
    if (!next) {
      setAutoReadEnabled(false)
      if (playbackChannel === 'auto') stopAllPlayback('已关闭自动朗读并停止当前队列。')
      return
    }
    if (!hasOfficialConnection || ttsMode !== 'deepseek') return
    if (!autoReadConsent) {
      setConsentDialog('auto-read')
      return
    }
    setAutoReadEnabled(true)
    setStatusNotice('已开启自动朗读：仅前台当前会话的新伙伴回复会边生成边播。')
  }

  const handleAudition = () => {
    if (!hasOfficialConnection) return
    if (playbackChannel === 'audition') {
      stopAllPlayback('已停止音色试听。')
      return
    }
    if (!ttsConsent) {
      setPendingActionAfterConsent('audition')
      setConsentDialog('tts')
      return
    }
    setRecorderState('idle')
    setPlaybackChannel('audition')
    setStatusNotice(`正在隔离试听「${effectiveVoiceLabel}」音色（已自动打断其他朗读）。`)
  }

  const handleConfirmConsent = () => {
    if (consentDialog === 'input') {
      setInputConsent(true)
      setInputEnabled(true)
      setStatusNotice('已确认语音输入上传与按时长计费说明，语音输入已开启。')
    } else if (consentDialog === 'tts') {
      setTtsConsent(true)
      if (pendingActionAfterConsent === 'audition') {
        setPlaybackChannel('audition')
        setStatusNotice(`已确认云端朗读计费说明，正在隔离试听「${effectiveVoiceLabel}」。`)
      } else {
        setTtsMode('deepseek')
        setStatusNotice('已确认云端朗读按字符计费说明，已切换到 DeepSeek 朗读。')
      }
    } else if (consentDialog === 'auto-read') {
      setAutoReadConsent(true)
      setAutoReadEnabled(true)
      setStatusNotice('已确认自动朗读持续计费说明，后续新回复将按稳定语句分段播报。')
    }
    setConsentDialog(null)
    setPendingActionAfterConsent(null)
  }

  const handleRevokeCloudConsents = () => {
    setInputConsent(false)
    setInputEnabled(false)
    setTtsConsent(false)
    setAutoReadConsent(false)
    setAutoReadEnabled(false)
    setTtsMode('system')
    setRecorderState('idle')
    stopAllPlayback()
    setStatusNotice('已撤销全部云端语音授权，已回退系统朗读，不再发起任何云端请求。')
  }

  const handleStartRecording = () => {
    if (!hasOfficialConnection) return
    if (!inputEnabled) {
      handleToggleInput(true)
      return
    }
    // 录播互斥：开始录音立刻停止正在进行的朗读
    stopAllPlayback()
    setRecorderState('recording')
    setRecordedSeconds(14)
    setStatusNotice('录音中（隔离模拟，未调用真实麦克风）。可继续编辑草稿，随时取消。')
  }

  const handleStopAndTranscribe = () => {
    setRecorderState('transcribing')
    const sampleTranscript = '顺便核对一下 DeepSeek 语音连接和草稿保留。'
    const inserted = insertTranscriptIntoDraft(draftText, sampleTranscript)
    setDraftText(inserted.nextDraft)
    setRecorderState('idle')
    setRecordedSeconds(0)
    setStatusNotice('转写已插入原草稿末尾，保留了原有文字与附件，请自行确认发送。')
  }

  const handleSimulateLimit = () => {
    stopAllPlayback()
    setRecorderState('limit-confirm')
    setRecordedSeconds(120)
    setStatusNotice('已达 120 秒上限并自动停止录音（单声道 16 位 PCM WAV · 3.66 MiB），等待确认上传。')
  }

  const handleCancelRecording = () => {
    setRecorderState('idle')
    setRecordedSeconds(0)
    setStatusNotice('已取消录音并丢弃内存音频，未发起上传。')
  }

  const handleSwitchSession = (nextSession: '会话 A' | '会话 B') => {
    if (nextSession === sessionName) return
    setSessionName(nextSession)
    setRecorderState('idle')
    stopAllPlayback(`已切换至${nextSession}，已清理上一会话的朗读与录音任务防止串音。`)
  }

  const handleManualRead = () => {
    if (playbackChannel === 'manual') {
      stopAllPlayback('已停止手动朗读。')
      return
    }
    setRecorderState('idle')
    setPlaybackChannel('manual')
    setActiveSegmentIndex(0)
    setStatusNotice(
      ttsMode === 'deepseek'
        ? `正在使用 DeepSeek（${effectiveVoiceLabel}）手动朗读该条伙伴回复。`
        : '正在使用系统朗读（默认）播报该条伙伴回复。',
    )
  }

  const handleAutoStreamRead = () => {
    if (playbackChannel === 'auto') {
      stopAllPlayback('已停止流式自动朗读队列。')
      return
    }
    setRecorderState('idle')
    setPlaybackChannel('auto')
    setActiveSegmentIndex((prev) => (prev + 1) % Math.max(1, streamSegments.length))
    setStatusNotice(`流式自动朗读中：已跳过思考与代码块，正在播报第 ${((activeSegmentIndex + 1) % Math.max(1, streamSegments.length)) + 1}/${streamSegments.length} 段。`)
  }

  const activeError = ERROR_SCENARIO_COPY[errorScenario]

  return (
    <div
      className="mx-auto w-full min-w-0 space-y-5 transition-[max-width]"
      style={{ maxWidth: widthMode === 'narrow' ? 440 : 760 }}
      data-testid="deepseek-speech-candidate"
      data-speech-scene={scene}
      data-speech-width={widthMode}
    >
      {/* 顶部四态与宽度样张切换器（仅 Playground 控制器） */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 border-b pb-3"
        style={{ borderColor: 'var(--border-subtle)' }}
        data-testid="speech-candidate-controls"
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>四态样张</span>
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
          {([
            ['wide', '宽屏 760px'],
            ['narrow', '窄屏 440px'],
          ] as const).map(([id, label]) => (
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

      <SettingsPageHeader
        title="语音输入与伙伴朗读"
        eyebrow="设置 → 模型 → 语音（隔离样张）"
        badge="仅内存演示"
        description="独立复用 DeepSeek 官方连接，切换聊天模型不改变语音绑定；系统朗读保持默认，云端能力需显式授权。"
      />

      {statusNotice && (
        <InlineNotice tone="info" testId="speech-status-notice">
          {statusNotice}
        </InlineNotice>
      )}

      {/* 异常态独立面板 */}
      {scene === 'error' && (
        <div className="space-y-3" data-testid="speech-error-panel">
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
                  onClick={() => setErrorScenario(item.id)}
                  className="px-2 py-1 text-[11px]"
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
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
                  setStatusNotice(`已从「${activeError.title}」恢复至正常可用态。`)
                }}
              >
                <RotateCcw size={13} className="mr-1.5 inline" />
                {activeError.actionLabel}
              </ActionButton>
            )}
          />
        </div>
      )}

      {/* 空态：无官方 DeepSeek 连接时的配置引导 */}
      {scene === 'empty' && (
        <EmptyState
          testId="speech-empty-official-connection"
          icon={<MicOff size={18} strokeWidth={1.7} />}
          title="尚未配置 DeepSeek 官方连接"
          description="语音输入与云端朗读仅复用 https://api.deepseek.com 官方连接，不会猜配中转代理 Key。请先前往「设置 → 模型」添加 DeepSeek 官方连接；当前仍可免费使用系统朗读。"
          action={(
            <ActionButton
              size="sm"
              variant="solid"
              tone="accent"
              data-testid="speech-empty-guide-btn"
              onClick={() => {
                setScene('ready')
                setStatusNotice('已模拟配置 DeepSeek 官方连接并回到语音设置。')
              }}
            >
              模拟添加官方连接
            </ActionButton>
          )}
        />
      )}

      {/* 1. 设置 → 模型 → 语音（隔离预览） */}
      <SettingGroup
        title="连接与默认策略"
        action={hasOfficialConnection && (inputConsent || ttsConsent || autoReadConsent) ? (
          <ActionButton
            size="sm"
            variant="plain"
            data-testid="speech-revoke-consents"
            onClick={handleRevokeCloudConsents}
          >
            撤销云端授权
          </ActionButton>
        ) : undefined}
      >
        <SurfaceCard className="space-y-4" data-testid="speech-settings-card">
          <SettingRow
            label="当前聊天模型（对照验证）"
            description="切换主对话模型不会改变下方绑定的 DeepSeek 官方语音连接。"
          >
            <SelectField
              aria-label="当前聊天模型"
              data-testid="speech-chat-model-select"
              value={chatModel}
              onChange={(event) => {
                setChatModel(event.target.value)
                setStatusNotice(`聊天模型已切换为 ${event.target.value}，语音连接仍保持绑定 DeepSeek 官方。`)
              }}
              className="w-full sm:w-56"
            >
              {CHAT_MODEL_OPTIONS.map((item) => (
                <option key={item.id} value={item.id}>{item.label}</option>
              ))}
            </SelectField>
          </SettingRow>

          <SettingRow
            label="DeepSeek 官方语音连接"
            description="只保存连接 ID，主进程直连 api.deepseek.com，不向界面返回密钥。"
          >
            <div className="w-full sm:w-56">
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

          <SettingSwitch
            label="语音输入（云端转写）"
            description="默认关闭；按录音时长单独计费，首次开启前需确认上传与计费说明。"
            scope={hasOfficialConnection && inputConsent ? '已授权' : '未授权'}
            checked={hasOfficialConnection && inputEnabled}
            disabled={!hasOfficialConnection}
            testId="speech-input-switch"
            onChange={handleToggleInput}
          />

          <SettingRow
            label="伙伴朗读方式"
            description="保留系统朗读为默认；DeepSeek 云端按字符单独计费。"
          >
            <SegmentedControl
              ariaLabel="伙伴朗读方式"
              value={ttsMode}
              onChange={handleChangeTtsMode}
              items={[
                { id: 'system', label: '系统朗读' },
                { id: 'deepseek', label: 'DeepSeek 云端', disabled: !hasOfficialConnection },
                { id: 'off', label: '关闭' },
              ]}
            />
          </SettingRow>

          <SettingRow
            label="默认音色与伙伴覆盖"
            description={`当前伙伴（${SAMPLE_COMPANIONS.find((c) => c.id === activeRoleId)?.name ?? '小林'}）实际生效音色：${effectiveVoiceLabel}。未单独指定时默认使用海星。`}
            stacked
          >
            <div className="flex flex-wrap items-center gap-2">
              <div className="w-28 shrink-0">
                <SelectField
                  aria-label="预览伙伴"
                  data-testid="speech-role-select"
                  value={activeRoleId}
                  onChange={(event) => {
                    setActiveRoleId(event.target.value)
                    stopAllPlayback('切换伙伴后已自动停止原朗读任务。')
                  }}
                >
                  {SAMPLE_COMPANIONS.map((item) => (
                    <option key={item.id} value={item.id}>{item.name}</option>
                  ))}
                </SelectField>
              </div>
              <div className="w-40 shrink-0">
                <SelectField
                  aria-label="当前伙伴音色"
                  data-testid="speech-voice-select"
                  value={roleVoices[activeRoleId] ?? ''}
                  onChange={(event) => {
                    const val = event.target.value
                    setRoleVoices((prev) => {
                      const next = { ...prev }
                      if (!val) delete next[activeRoleId]
                      else next[activeRoleId] = val as DeepSeekSpeechVoiceId
                      return next
                    })
                  }}
                >
                  <option value="">跟随默认（{DEEPSEEK_SPEECH_VOICES.find((v) => v.id === defaultVoice)?.labelZh}）</option>
                  {DEEPSEEK_SPEECH_VOICES.map((voice) => (
                    <option key={voice.id} value={voice.id}>{voice.labelZh}</option>
                  ))}
                </SelectField>
              </div>
              <ActionButton
                size="md"
                variant={playbackChannel === 'audition' ? 'solid' : 'default'}
                tone={playbackChannel === 'audition' ? 'accent' : 'neutral'}
                disabled={!hasOfficialConnection}
                data-testid="speech-audition-btn"
                onClick={handleAudition}
              >
                {playbackChannel === 'audition' ? (
                  <>
                    <Square size={12} className="mr-1 inline" />停止试听
                  </>
                ) : (
                  <>
                    <Play size={12} className="mr-1 inline" />试听音色
                  </>
                )}
              </ActionButton>
            </div>
          </SettingRow>

          <SettingRow label="全局默认音色">
            <SegmentedControl
              ariaLabel="全局默认音色"
              value={defaultVoice}
              onChange={(id) => setDefaultVoice(id as DeepSeekSpeechVoiceId)}
              items={DEEPSEEK_SPEECH_VOICES.map((voice) => ({ id: voice.id, label: voice.labelZh }))}
            />
          </SettingRow>

          <SettingSwitch
            label="新伙伴回复自动朗读"
            description="默认关闭；开启后当前前台会话每条新回复都会按稳定语句增量朗读并持续产生费用。"
            scope={hasOfficialConnection && autoReadConsent ? '已授权' : '需单独确认'}
            checked={hasOfficialConnection && ttsMode === 'deepseek' && autoReadEnabled}
            disabled={!hasOfficialConnection || ttsMode !== 'deepseek'}
            testId="speech-autoread-switch"
            onChange={handleToggleAutoRead}
          />
        </SurfaceCard>
      </SettingGroup>

      {/* 2. 语音输入与草稿保留样张 */}
      <SettingGroup title="语音输入与草稿插入">
        <SurfaceCard className="space-y-3" data-testid="speech-input-card">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="neutral">{sessionName}</Badge>
              {attachments.map((file) => (
                <Badge key={file} tone="neutral">
                  <Paperclip size={11} className="mr-1 inline" />
                  {file}
                </Badge>
              ))}
            </div>
            <div className="flex items-center gap-1.5">
              <ActionButton
                size="sm"
                variant={sessionName === '会话 A' ? 'default' : 'plain'}
                data-testid="speech-session-a"
                onClick={() => handleSwitchSession('会话 A')}
              >
                会话 A
              </ActionButton>
              <ActionButton
                size="sm"
                variant={sessionName === '会话 B' ? 'default' : 'plain'}
                data-testid="speech-session-b"
                onClick={() => handleSwitchSession('会话 B')}
              >
                会话 B
              </ActionButton>
            </div>
          </div>

          <TextField
            multiline
            appearance="outlined"
            rows={3}
            aria-label="对话草稿输入"
            data-testid="speech-draft-textarea"
            value={draftText}
            onChange={(event: ChangeEvent<HTMLTextAreaElement>) => setDraftText(event.target.value)}
            placeholder="输入或录制语音转写结果..."
            className="w-full rounded-[var(--radius-input)] px-3 py-2 text-[13px] leading-relaxed"
          />

          {recorderState === 'limit-confirm' && (
            <InlineNotice
              tone="warning"
              testId="speech-limit-confirm-notice"
              action={(
                <div className="flex flex-wrap items-center gap-1.5">
                  <ActionButton
                    size="sm"
                    variant="solid"
                    tone="accent"
                    data-testid="speech-confirm-upload-btn"
                    onClick={handleStopAndTranscribe}
                  >
                    确认上传转写
                  </ActionButton>
                  <ActionButton
                    size="sm"
                    variant="plain"
                    data-testid="speech-discard-limit-btn"
                    onClick={handleCancelRecording}
                  >
                    丢弃录音
                  </ActionButton>
                </div>
              )}
            >
              已达 120 秒录音上限并自动停录（单声道 16 位 PCM WAV · 3.66 MiB），确认后提交转写。
            </InlineNotice>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {recorderState === 'idle' && (
                <ActionButton
                  size="sm"
                  variant="solid"
                  tone="accent"
                  disabled={!hasOfficialConnection}
                  data-testid="speech-record-start-btn"
                  onClick={handleStartRecording}
                >
                  <Mic size={13} className="mr-1.5 inline" />
                  开始录音
                </ActionButton>
              )}
              {recorderState === 'recording' && (
                <>
                  <ActionButton
                    size="sm"
                    variant="solid"
                    tone="accent"
                    data-testid="speech-record-stop-btn"
                    onClick={handleStopAndTranscribe}
                  >
                    <Check size={13} className="mr-1.5 inline" />
                    结束并转写（{recordedSeconds}s / 120s）
                  </ActionButton>
                  <ActionButton
                    size="sm"
                    variant="default"
                    data-testid="speech-record-limit-sim-btn"
                    onClick={handleSimulateLimit}
                  >
                    模拟到 120s 上限
                  </ActionButton>
                  <ActionButton
                    size="sm"
                    variant="plain"
                    data-testid="speech-record-cancel-btn"
                    onClick={handleCancelRecording}
                  >
                    取消
                  </ActionButton>
                </>
              )}
              {recorderState === 'transcribing' && (
                <Badge tone="accent">转写中…</Badge>
              )}
            </div>
            <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
              整段 16kHz 单声道 WAV · 上限 120s / 8 MiB
            </span>
          </div>
        </SurfaceCard>
      </SettingGroup>

      {/* 3. 消息朗读与流式分段互斥样张 */}
      <SettingGroup title="消息朗读与流式分段互斥">
        <SurfaceCard className="space-y-3" data-testid="speech-playback-card">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
                  {SAMPLE_COMPANIONS.find((c) => c.id === activeRoleId)?.name ?? '小林'}
                </span>
                <Badge tone={playbackChannel === 'none' ? 'neutral' : 'accent'}>
                  {playbackChannel === 'none'
                    ? '未朗读'
                    : playbackChannel === 'manual'
                      ? '手动朗读中'
                      : playbackChannel === 'audition'
                        ? '试听中'
                        : `流式自动朗读 ${activeSegmentIndex + 1}/${streamSegments.length}`}
                </Badge>
              </div>
              <p className="text-[13px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                {streamSegments.join(' ')}
              </p>
              <p className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                已自动排除：思考过程、工具结果与代码块，仅按稳定语句分段播报（共 {streamSegments.length} 段）。
              </p>
            </div>
            <IconButton
              label={playbackChannel === 'manual' ? '停止朗读' : '朗读该条回复'}
              title={playbackChannel === 'manual' ? '停止朗读' : '朗读'}
              data-testid="speech-message-speaker-btn"
              onClick={handleManualRead}
              disabled={ttsMode === 'off'}
            >
              {ttsMode === 'off' ? (
                <VolumeX size={16} strokeWidth={1.7} />
              ) : playbackChannel === 'manual' ? (
                <Square size={15} strokeWidth={1.7} />
              ) : (
                <Volume2 size={16} strokeWidth={1.7} />
              )}
            </IconButton>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <ActionButton
              size="sm"
              variant={playbackChannel === 'auto' ? 'solid' : 'default'}
              tone={playbackChannel === 'auto' ? 'accent' : 'neutral'}
              disabled={!hasOfficialConnection || ttsMode !== 'deepseek' || !autoReadEnabled}
              data-testid="speech-auto-stream-btn"
              onClick={handleAutoStreamRead}
            >
              {playbackChannel === 'auto' ? '停止流式朗读' : '模拟新回复流式朗读'}
            </ActionButton>
            <ActionButton
              size="sm"
              variant="plain"
              disabled={playbackChannel === 'none'}
              data-testid="speech-stop-all-btn"
              onClick={() => stopAllPlayback('已停止当前朗读并清空待播队列。')}
            >
              全部停止
            </ActionButton>
          </div>
        </SurfaceCard>
      </SettingGroup>

      <div className="flex items-center gap-2 text-[11.5px]" style={{ color: 'var(--text-muted)' }} data-testid="speech-isolation-footer">
        <ShieldCheck size={14} strokeWidth={1.7} aria-hidden="true" />
        <span>隔离样张：零设置写盘、零真实麦克风调用、零云端付费请求。</span>
      </div>

      {/* 首次云端能力与自动朗读知情确认弹窗（复用 Foundation ModalShell，禁点遮罩误关；Esc 由捕获阶段独占消费） */}
      <ModalShell
        open={consentDialog !== null}
        onClose={() => {
          setConsentDialog(null)
          setPendingActionAfterConsent(null)
        }}
        ariaLabel="云端语音授权与计费确认"
        closeOnBackdrop={false}
        closeOnEscape={false}
        testId="speech-consent-modal"
        panelClassName="max-w-[440px] p-5"
        panelStyle={panelStyle}
      >
        <div className="space-y-4">
          <div className="flex items-start gap-3">
            <span
              className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
              style={{
                background: 'color-mix(in srgb, var(--warning) 14%, transparent)',
                color: 'var(--warning)',
              }}
              aria-hidden="true"
            >
              <AlertTriangle size={16} strokeWidth={1.8} />
            </span>
            <div className="min-w-0 flex-1 space-y-1.5">
              <h3 className="text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                {consentDialog === 'input'
                  ? '开启 DeepSeek 云端语音输入？'
                  : consentDialog === 'tts'
                    ? '启用 DeepSeek 云端朗读与试听？'
                    : '开启新回复自动朗读？'}
              </h3>
              <p className="text-[12.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                {consentDialog === 'input'
                  ? '录音结束后会将整段单声道 WAV 音频上传至 DeepSeek 官方接口（api.deepseek.com）转写，按录音时长单独计费。录音过程中可随时取消，已上传内容无法本地撤回。'
                  : consentDialog === 'tts'
                    ? '朗读与试听会将可读正文发送至 DeepSeek 官方接口合成语音，按字符单独计费。可随时停止播放或切回免费系统朗读。'
                    : '开启后，当前前台会话每条新产生的可见伙伴回复都会按语句增量请求 DeepSeek 语音合成，可能持续产生字符费用。关闭开关或撤销授权后立即停止。'}
              </p>
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <ActionButton
              size="sm"
              variant="plain"
              data-testid="speech-consent-cancel"
              onClick={() => {
                setConsentDialog(null)
                setPendingActionAfterConsent(null)
              }}
            >
              暂不开启
            </ActionButton>
            <ActionButton
              size="sm"
              variant="solid"
              tone="accent"
              data-testid="speech-consent-confirm"
              onClick={handleConfirmConsent}
            >
              已知晓并确认
            </ActionButton>
          </div>
        </div>
      </ModalShell>
    </div>
  )
}
