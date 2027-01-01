/**
 * 设置九区 Playground 隔离预览宿主：复用共享 SettingsWorkbench，只注入内存数据与无副作用回调。
 *
 * 背景：正式 SettingsPanel 承载真实 IPC、自动保存、权限写入与外部链接；此前候选页重复组装了
 *       SettingsLayout 和九个分区，导致图标、快捷键、托盘、联网搜索、存储清理与健康卡片等正式控件漏缺。
 * 设计意图：移除所有重复布局和分区拼装，直接渲染共享 SettingsWorkbench，通过框外 PlaygroundCandidateControls
 *           提供九区适用状态切换（成功、空、加载、错误及边缘场景），并保留角色架与记忆详情入口。
 * 关键约束：严禁访问 window.electronAPI、localStorage、window.open、真实剪贴板、真实文件、联网或付费服务；
 *           所有修改仅存在于当前内存会话，退出后不影响正式环境。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Download, Plus, Upload } from 'lucide-react'
import { JSON_SCHEMA, load } from 'js-yaml'
import codeReview from '../../../electron/skills-builtin/code-review/SKILL.md?raw'
import contentCreator from '../../../electron/skills-builtin/content-creator/SKILL.md?raw'
import linAvatar from '../../assets/playground/contact-lin-avatar.png'
import yaoAvatar from '../../assets/playground/contact-yao-avatar.png'
import {
  APP_HEALTH_GITHUB_DISCLOSURE,
  APP_HEALTH_GITHUB_REPO,
  APP_HEALTH_LIMITS,
  appHealthSummarySchema,
  buildPerformanceGitHubIssueUrl,
  formatPerformanceFeedbackMarkdown,
  type AppHealthSummary,
} from '../../shared/app-health'
import { CONNECTION_PRESETS, providerSource } from '../../shared/model-connection-form'
import { DEFAULT_CHAT_DISPLAY_PREFERENCES, type ChatDisplayPreferences } from '../../shared/chat-display'
import { type ThinkingEffort } from '../../shared/model-thinking'
import { resolveRoutedConfigs } from '../../shared/model-routing'
import { PLAYGROUND_PERSONAS, type PlaygroundPersona } from '../../shared/playground-journey-fixtures'
import { DEFAULT_WAKE_SHORTCUT, type CustomShortcutMap } from '../../shared/shortcuts'
import type {
  AppIconStatus,
  ModelConnectionProfile,
  ModelRouteProfile,
  SkillInfo,
  StorageCleanupCategory,
  StorageCleanupResult,
  StorageOverview,
  WebSearchProvider,
} from '../../shared/types'
import { CharacterShelfContent } from '../companion/CharacterShelfContent'
import { ActionButton } from '../foundation/ActionButton'
import { SelectField } from '../foundation/SelectField'
import { HealthFeedbackPreviewModal, type HealthFeedbackNotice } from '../health/HealthFeedbackPreviewModal'
import { MemoryPanel } from '../MemoryPanel'
import { type AboutUpdateState } from '../settings/AboutSettingsContent'
import { type CompanionExpertise } from '../settings/CompanionSettingsContent'
import { type SettingsPageId } from '../settings/SettingsLayout'
import { SettingsWorkbench, type SettingsWorkbenchMcpServer } from '../settings/SettingsWorkbench'
import { SkillsPanel } from '../SkillsPanel'
import { useToast } from '../Toast'
import { THEME_STUDIES, getThemeStudyStyle, type ThemeStudyId } from './foundation-themes'
import { McpConnectionPreview } from './McpConnectionPreview'
import { PlaygroundCandidateControls } from './WorldCandidateControls'
import {
  DEFAULT_DEEPSEEK_SPEECH_VOICE,
  DEFAULT_SPEECH_INPUT_MODE,
  listOfficialDeepSeekSpeechConnections,
  type DeepSeekSpeechVoiceId,
  type SpeechInputMode,
  type SpeechTtsMode,
} from '../../shared/speech'
import { SpeechConsentDialog, type SpeechConsentDialogKind } from '../speech/SpeechConsentDialog'

export type SettingsCandidateSection = SettingsPageId

export interface SettingsExperienceCandidateProps {
  persona?: PlaygroundPersona
  onPersonaChange?: (personaId: string) => void
  companionDetail?: ReactNode
  memoryDetail?: ReactNode
  initialSection?: SettingsCandidateSection
  initialRoleShelfOpen?: boolean
  onOpenRoleShelf?: () => void
  onCloseRoleShelf?: () => void
  onClose?: () => void
  testId?: string
}

const PREVIEW_AVATARS: Record<string, { src: string; themeColor: string }> = {
  lin: { src: linAvatar, themeColor: '#D97706' },
  yao: { src: yaoAvatar, themeColor: '#0D9488' },
}

/**
 * 仅导入明确选定的两个静态内置 Skill 样本，用 YAML 读出元信息用于隔离列表/详情验收。
 * 不扫描本机目录，不写入生产启用状态。
 */
const BUILTIN_SKILL_SAMPLES = [codeReview, contentCreator].map((raw) => {
  const header = /^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw)
  const parsed: unknown = header ? load(header[1], { schema: JSON_SCHEMA }) : null
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('内置 Skill 样张缺少有效元信息')
  }
  const data = parsed as Record<string, unknown>
  const field = (key: string) => typeof data[key] === 'string' ? data[key].trim() : ''
  if (!field('name') || !field('description')) throw new Error('内置 Skill 样张缺少名称或描述')
  return {
    name: field('name'),
    description: field('description'),
    when_to_use: field('when_to_use'),
    author: field('author') || '未声明',
    version: field('version') || '未声明',
    raw,
  }
})

const FETCHED_MODEL_FIXTURES = ['gpt-4o', 'gpt-4o-mini', 'o3-mini', 'deepseek-chat']

function buildModelFixtures(state: 'empty' | 'one' | 'two'): { connections: ModelConnectionProfile[]; routes: ModelRouteProfile[] } {
  if (state === 'empty') return { connections: [], routes: [] }
  const openai = CONNECTION_PRESETS.find((item) => item.providerId === 'openai') ?? CONNECTION_PRESETS[0]
  const openrouter = CONNECTION_PRESETS.find((item) => item.providerId === 'openrouter') ?? CONNECTION_PRESETS[1]
  const anthropic = CONNECTION_PRESETS.find((item) => item.providerId === 'anthropic') ?? CONNECTION_PRESETS[2]
  const first: ModelConnectionProfile = {
    id: `connection-${openai.providerId}-0`,
    name: `${openai.label} 主账号`,
    source: providerSource(openai),
    presetId: openai.providerId,
    provider: 'auto',
    baseUrl: openai.baseUrl,
    apiKey: '',
    hasApiKey: true,
    model: 'gpt-4o',
    models: [
      { id: 'gpt-4o', enabled: true },
      { id: 'gpt-4o-mini', enabled: true },
      { id: 'image-model-id', enabled: true },
    ],
    enabled: true,
  }
  if (state === 'one') {
    return {
      connections: [first],
      routes: [
        { purpose: 'primary', connectionId: first.id, model: 'gpt-4o', enabled: true },
        { purpose: 'primary', connectionId: first.id, model: 'gpt-4o-mini', enabled: true },
        { purpose: 'auxiliary', connectionId: first.id, model: 'gpt-4o-mini', enabled: true },
        { purpose: 'image', connectionId: first.id, model: 'image-model-id', enabled: true },
      ],
    }
  }
  const second: ModelConnectionProfile = {
    id: `connection-${openrouter.providerId}-1`,
    name: '国际流动',
    source: 'relay',
    presetId: openrouter.providerId,
    provider: 'auto',
    baseUrl: openrouter.baseUrl,
    apiKey: '',
    hasApiKey: true,
    model: 'deepseek-chat',
    models: [
      { id: 'deepseek-chat', enabled: true },
      { id: 'deepseek-reasoner', enabled: true },
    ],
    enabled: true,
  }
  const third: ModelConnectionProfile = {
    id: `connection-${anthropic.providerId}-2`,
    name: '研究助手',
    source: providerSource(anthropic),
    presetId: anthropic.providerId,
    provider: 'auto',
    baseUrl: anthropic.baseUrl,
    apiKey: '',
    hasApiKey: true,
    model: 'claude-sonnet-4',
    models: [
      { id: 'claude-sonnet-4', enabled: true },
      { id: 'claude-haiku-3.5', enabled: true },
    ],
    enabled: true,
  }
  return {
    connections: [first, second, third],
    routes: [
      { purpose: 'primary', connectionId: first.id, model: 'gpt-4o', enabled: true },
      { purpose: 'primary', connectionId: second.id, model: 'deepseek-chat', enabled: true },
      { purpose: 'primary', connectionId: third.id, model: 'claude-sonnet-4', enabled: true },
      { purpose: 'auxiliary', connectionId: second.id, model: 'deepseek-reasoner', enabled: true },
      { purpose: 'auxiliary', connectionId: third.id, model: 'claude-haiku-3.5', enabled: true },
      { purpose: 'image', connectionId: first.id, model: 'image-model-id', enabled: true },
    ],
  }
}

const MCP_SCENES = [
  ['empty', '未添加'], ['one', '1 个 MCP'], ['two', '2 个 MCP'],
  ['connecting', '连接中'], ['confirm', '待确认'],
  ['tool-one', '1 个工具'], ['tool-two', '2 个工具'], ['tool-three', '3 个工具'],
  ['no-tools', '无工具'], ['disabled', '已停用'], ['error', '连接失败'], ['auth', '待登录'],
  ['read-error', '读取失败'],
  ['add-remote', '添加连接'], ['add-local', '本地填写'], ['add-invalid', '校验失败'], ['add-connecting', '添加连接中'], ['add-ready', '获取工具成功'],
] as const
type McpScene = typeof MCP_SCENES[number][0]
type McpPreviewStatus = 'connected' | 'connecting' | 'confirm' | 'disabled' | 'error' | 'auth'
interface McpPreviewServer {
  id: string
  name: string
  transport: string
  address: string
  status: McpPreviewStatus
  tools: Array<{ id: string; name: string; allowed: boolean }>
}

function createMcpScene(scene: McpScene): McpPreviewServer[] {
  if (scene === 'empty' || scene === 'read-error') return []
  const count = scene === 'no-tools' ? 0 : scene === 'tool-one' ? 1 : scene === 'tool-two' ? 2 : 3
  const status: McpPreviewStatus = scene === 'connecting' || scene === 'confirm' || scene === 'disabled' || scene === 'error' || scene === 'auth' ? scene : 'connected'
  const files: McpPreviewServer = {
    id: 'files',
    name: '文件服务',
    transport: '本地 · stdio',
    address: 'npx @modelcontextprotocol/server-filesystem',
    status,
    tools: [
      { id: 'read_file', name: '读取文件', allowed: true },
      { id: 'list_directory', name: '列出目录', allowed: true },
      { id: 'search_files', name: '搜索文件', allowed: true },
    ].slice(0, count),
  }
  const docs: McpPreviewServer = {
    id: 'docs',
    name: '文档服务',
    transport: '远程 · Streamable HTTP',
    address: 'https://docs.example.com/mcp',
    status,
    tools: [{ id: 'search_docs', name: '搜索文档', allowed: true }],
  }
  return scene === 'two' ? [files, docs] : scene === 'auth' ? [docs] : [files]
}

function createInitialStorageOverview(empty = false): StorageOverview {
  if (empty) {
    return {
      databaseBytes: 3_580_000,
      cleanableBytes: 0,
      updatedAt: Date.now(),
      categories: [
        { id: 'llm_debug_logs', label: 'LLM 调用诊断日志', description: '调试工作台保存的模型请求元数据、工具摘要与错误记录，不影响正式对话历史。', count: 0, estimatedBytes: 0 },
        { id: 'diagnostic_history', label: '历史调用链快照', description: '跨重启保存的运行 Span 与生活推进元数据，不影响当前记忆与日程。', count: 0, estimatedBytes: 0 },
        { id: 'asset_usage', label: '资产调用关联索引', description: '提示词、工具与技能的历史命中关联记录，清理后不影响实际资产定义。', count: 0, estimatedBytes: 0 },
      ],
    }
  }
  return {
    databaseBytes: 4_820_000,
    cleanableBytes: 1_240_000,
    updatedAt: Date.now(),
    categories: [
      { id: 'llm_debug_logs', label: 'LLM 调用诊断日志', description: '调试工作台保存的模型请求元数据、工具摘要与错误记录，不影响正式对话历史。', count: 142, estimatedBytes: 860_000 },
      { id: 'diagnostic_history', label: '历史调用链快照', description: '跨重启保存的运行 Span 与生活推进元数据，不影响当前记忆与日程。', count: 380, estimatedBytes: 290_000 },
      { id: 'asset_usage', label: '资产调用关联索引', description: '提示词、工具与技能的历史命中关联记录，清理后不影响实际资产定义。', count: 96, estimatedBytes: 90_000 },
    ],
  }
}

function buildPreviewHealthSummary(mode: 'normal' | 'severe' | 'disabled' | 'cleared'): AppHealthSummary {
  const baseBuffer = {
    usedBytes: mode === 'disabled' || mode === 'cleared' ? 0 : 48_120,
    maxBytes: APP_HEALTH_LIMITS.maxRingBufferBytes,
    sampleCount: mode === 'disabled' || mode === 'cleared' ? 0 : mode === 'severe' ? 184 : 42,
    evictedCount: 0,
    sampleIntervalMs: APP_HEALTH_LIMITS.defaultProcessSampleIntervalMs,
  } as const

  if (mode === 'severe') {
    return appHealthSummarySchema.parse({
      schemaVersion: 1,
      scope: 'last_incident',
      monitoringStatus: 'active',
      severity: 'severe',
      relativeWindowSec: 120,
      appVersion: '0.1.12',
      osPlatform: 'darwin',
      osMajorVersion: '15',
      processArch: 'arm64',
      translationStatus: 'native',
      gpuCompositing: 'enabled',
      startupStage: 'ready',
      uncoveredStartupWindowMs: 420,
      processMetrics: [
        { category: 'browser', sampleCount: 30, cpuPercentP50: 14.2, cpuPercentP95: 58.0, cpuPercentMax: 81.2, memoryMiBP50: 210, memoryMiBP95: 245, memoryMiBMax: 256 },
        { category: 'renderer', sampleCount: 30, cpuPercentP50: 24.5, cpuPercentP95: 92.0, cpuPercentMax: 112.0, memoryMiBP50: 412, memoryMiBP95: 530, memoryMiBMax: 552 },
      ],
      mainEventLoop: { lagP50Ms: 36.4, lagP95Ms: 420.0, lagMaxMs: 1_260.0, blockingEventCount: 3 },
      rendererMetrics: {
        capabilityAvailable: true,
        longTaskCount: 11,
        longTaskP95Ms: 1_420,
        longTaskMaxMs: 2_380,
        inputDelayP50Ms: 120,
        inputDelayP95Ms: 1_540,
        inputDelayMaxMs: 2_640,
        paintDelayP95Ms: 410,
        blockingIncidentCount: 4,
        coldStartFirstClickMs: 2_640,
      },
      ipcMetrics: [{ category: 'session_io', count: 18, durationP50Ms: 42, durationP95Ms: 480, durationMaxMs: 1_120, slowCount: 4 }],
      historyProjection: {
        state: 'ready', windowSec: 120, llmRequestCount: 2, llmErrorCount: 0, llmDurationP50Ms: 1_450, llmDurationP95Ms: 1_920,
        toolCallCount: 2, toolErrorCount: 0, toolDurationP95Ms: 180, compressCount: 0,
      },
      memoryTrend: { status: 'suspected_growth', comparableIdleWindows: 6, firstMedianMiB: 420, latestMedianMiB: 548, deltaMiB: 128, deltaPercent: 30.48 },
      diagnosis: {
        observedFacts: [
          { code: 'renderer_input_blocking_observed', count: 4, durationMs: 2_640 },
          { code: 'main_loop_blocking_observed', count: 3, durationMs: 1_260 },
        ],
        possibleCauses: [{ code: 'renderer_main_thread_busy', relation: 'correlated', confidence: 'medium' }],
        missingEvidence: ['early_startup_gap'],
        suggestions: ['share_sanitized_github_report'],
      },
      bufferStats: baseBuffer,
    })
  }

  return appHealthSummarySchema.parse({
    schemaVersion: 1,
    scope: 'last_5m',
    monitoringStatus: mode === 'disabled' ? 'disabled' : mode === 'cleared' ? 'insufficient_data' : 'active',
    severity: mode === 'disabled' || mode === 'cleared' ? 'insufficient_data' : 'normal',
    relativeWindowSec: 300,
    appVersion: '0.1.12',
    osPlatform: 'darwin',
    osMajorVersion: '15',
    processArch: 'arm64',
    translationStatus: 'native',
    gpuCompositing: 'enabled',
    startupStage: 'ready',
    uncoveredStartupWindowMs: 420,
    processMetrics: [
      { category: 'browser', sampleCount: 30, cpuPercentP50: 1.8, cpuPercentP95: 4.6, cpuPercentMax: 6.2, memoryMiBP50: 142, memoryMiBP95: 151, memoryMiBMax: 154 },
    ],
    mainEventLoop: { lagP50Ms: 4.2, lagP95Ms: 14.5, lagMaxMs: 28.4, blockingEventCount: 0 },
    rendererMetrics: {
      capabilityAvailable: true,
      longTaskCount: 0,
      longTaskP95Ms: null,
      longTaskMaxMs: null,
      inputDelayP50Ms: 8.5,
      inputDelayP95Ms: 19.2,
      inputDelayMaxMs: 31.0,
      paintDelayP95Ms: 16.4,
      blockingIncidentCount: 0,
      coldStartFirstClickMs: 84,
    },
    ipcMetrics: [{ category: 'session_io', count: 14, durationP50Ms: 5.1, durationP95Ms: 18.4, durationMaxMs: 26.2, slowCount: 0 }],
    historyProjection: {
      state: 'ready', windowSec: 300, llmRequestCount: 3, llmErrorCount: 0, llmDurationP50Ms: 1_240, llmDurationP95Ms: 2_180,
      toolCallCount: 4, toolErrorCount: 0, toolDurationP95Ms: 92, compressCount: 0,
    },
    memoryTrend: { status: 'stable', comparableIdleWindows: 6, firstMedianMiB: 356, latestMedianMiB: 364, deltaMiB: 8, deltaPercent: 2.25 },
    diagnosis: {
      observedFacts: [{ code: 'no_recent_blocking' }],
      possibleCauses: [{ code: 'insufficient_evidence_to_locate', relation: 'suspected', confidence: 'low' }],
      missingEvidence: ['early_startup_gap'],
      suggestions: ['wait_and_collect_more_samples'],
    },
    bufferStats: baseBuffer,
  })
}

const PREVIEW_UNIVERSES = [
  { id: 'preview-daily', title: '日常手记世界' },
  { id: 'preview-harbor', title: '港湾漫游世界' },
] as const

export function SettingsExperienceCandidate({
  persona,
  onPersonaChange,
  companionDetail,
  memoryDetail,
  initialSection,
  initialRoleShelfOpen = false,
  onOpenRoleShelf,
  onCloseRoleShelf,
  onClose,
  testId = 'settings-candidate',
}: SettingsExperienceCandidateProps) {
  const { toast } = useToast()
  const activePersona = persona ?? PLAYGROUND_PERSONAS[0]
  const activeVisual = PREVIEW_AVATARS[activePersona.id] ?? PREVIEW_AVATARS.lin

  const [activeSection, setActiveSection] = useState<SettingsCandidateSection>(initialSection ?? 'appearance')
  const [roleShelfOpen, setRoleShelfOpen] = useState(initialRoleShelfOpen || Boolean(companionDetail))
  const [previewUniverseId, setPreviewUniverseId] = useState<string>(PREVIEW_UNIVERSES[0].id)

  // 外观与界面内存状态（完全隔离，不写 localStorage / DOM / 系统）
  const [activeTheme, setActiveTheme] = useState<ThemeStudyId>(THEME_STUDIES[0].id)
  const [fontScale, setFontScale] = useState('md')
  const [chatBackdropEnabled, setChatBackdropEnabled] = useState(true)
  const [chatBackdropOpacity, setChatBackdropOpacity] = useState(12)
  const [customAppIcon, setCustomAppIcon] = useState(false)
  const [appIconTooltip, setAppIconTooltip] = useState('')
  const [sendShortcut, setSendShortcut] = useState<'enter' | 'ctrl-enter'>('enter')
  const [globalWakeShortcut, setGlobalWakeShortcut] = useState(DEFAULT_WAKE_SHORTCUT)
  const [customShortcuts, setCustomShortcuts] = useState<CustomShortcutMap>({})
  const [closeToTray, setCloseToTray] = useState(true)
  const [autoStartOnLogin, setAutoStartOnLogin] = useState(false)
  const [chatDisplay, setChatDisplay] = useState<ChatDisplayPreferences>(() => ({ ...DEFAULT_CHAT_DISPLAY_PREFERENCES }))

  // 伙伴与相处内存状态
  const [expertise, setExpertise] = useState<CompanionExpertise>('auto')
  const [momentTipsMuted, setMomentTipsMuted] = useState(false)
  const [proactiveGreeting, setProactiveGreeting] = useState(false)
  const [quietStart, setQuietStart] = useState('22')
  const [quietEnd, setQuietEnd] = useState('8')
  const [maxPerDay, setMaxPerDay] = useState('3')
  const [cadence, setCadence] = useState<'manual' | 'low' | 'regular'>('regular')
  const [visibility, setVisibility] = useState<'ai' | 'three_days' | 'private'>('ai')
  const [postingMaxPerDay, setPostingMaxPerDay] = useState('1')
  const [cooldownMinutes, setCooldownMinutes] = useState('720')
  const [postingQuietStart, setPostingQuietStart] = useState('23')
  const [postingQuietEnd, setPostingQuietEnd] = useState('8')
  const [imageMaxPerDay, setImageMaxPerDay] = useState('1')
  const [imagePolicy, setImagePolicy] = useState<'never' | 'existing' | 'generated'>('never')
  const [interactionPolicy, setInteractionPolicy] = useState<'never' | 'occasional' | 'regular'>('occasional')
  const [companionSaveFailed, setCompanionSaveFailed] = useState(false)

  // 模型与联网搜索内存状态（默认展示多连接样张，与原 Playground 基线一致）
  const [modelState, setModelState] = useState<'empty' | 'one' | 'two'>('two')
  const initialModels = useMemo(() => buildModelFixtures('two'), [])
  const [modelConnectionsRaw, setModelConnectionsRaw] = useState(() => JSON.stringify(initialModels.connections))
  const [modelRoutesRaw, setModelRoutesRaw] = useState(() => JSON.stringify(initialModels.routes))
  const [modelRevision, setModelRevision] = useState(0)
  const [modelResetSeq, setModelResetSeq] = useState(0)
  const [modelSaveFailed, setModelSaveFailed] = useState(false)
  const fetchTimersRef = useRef(new Set<number>())
  const [modelParams, setModelParams] = useState({
    sessionTokenBudget: '0',
    dailyTokenBudget: '0',
    llmTemperature: '0.7',
    llmTopP: '1',
    llmMaxTokens: '',
  })
  const [thinkingEffortEnabled, setThinkingEffortEnabled] = useState(false)
  const [thinkingEffort, setThinkingEffort] = useState<ThinkingEffort>('medium')
  const [generationParamsEnabled, setGenerationParamsEnabled] = useState(false)
  const [webSearchProvider, setWebSearchProvider] = useState<WebSearchProvider>('deepseek')
  const [webSearchHasApiKey, setWebSearchHasApiKey] = useState(false)

  // 语音设置纯内存状态（与正式设置默认态完全同源，零真实 IPC/音频副作用）
  const [speechConnectionId, setSpeechConnectionId] = useState('')
  const [speechInputEnabled, setSpeechInputEnabled] = useState(false)
  const [speechInputMode, setSpeechInputMode] = useState<SpeechInputMode>(DEFAULT_SPEECH_INPUT_MODE)
  const [speechWholeConsent, setSpeechWholeConsent] = useState(false)
  const [speechSegmentedConsent, setSpeechSegmentedConsent] = useState(false)
  const [speechTtsMode, setSpeechTtsMode] = useState<SpeechTtsMode>('system')
  const [speechTtsConsent, setSpeechTtsConsent] = useState(false)
  const [speechAutoReadEnabled, setSpeechAutoReadEnabled] = useState(false)
  const [speechAutoReadConsent, setSpeechAutoReadConsent] = useState(false)
  const [speechDefaultVoice, setSpeechDefaultVoice] = useState<DeepSeekSpeechVoiceId>(DEFAULT_DEEPSEEK_SPEECH_VOICE)
  const [speechRoleId, setSpeechRoleId] = useState<string>(() => persona?.id ?? PLAYGROUND_PERSONAS[0].id)
  const [speechRoleVoices, setSpeechRoleVoices] = useState<Record<string, DeepSeekSpeechVoiceId>>({})
  const [speechAuditioning, setSpeechAuditioning] = useState(false)
  const [speechConsentDialog, setSpeechConsentDialog] = useState<SpeechConsentDialogKind>(null)
  const [speechDraftEnableMode, setSpeechDraftEnableMode] = useState<SpeechInputMode>(DEFAULT_SPEECH_INPUT_MODE)
  const [speechPendingTtsIntent, setSpeechPendingTtsIntent] = useState<'audition' | 'tts-deepseek' | null>(null)

  // Skills 内存状态
  const [skillsState, setSkillsState] = useState<'单个' | '多个' | '详情' | '空态' | '加载中' | '读取失败'>('单个')
  const [skillsEnabled, setSkillsEnabled] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(BUILTIN_SKILL_SAMPLES.map((sample, index) => [sample.name, index === 0])),
  )
  const [selectedSkillName, setSelectedSkillName] = useState<string | null>(null)
  const [skillsRefreshVisible, setSkillsRefreshVisible] = useState(true)
  const [skillsRefreshBusy, setSkillsRefreshBusy] = useState(false)

  // MCP 内存状态
  const [mcpScene, setMcpScene] = useState<McpScene>('empty')
  const [mcpServers, setMcpServers] = useState<McpPreviewServer[]>([])
  const [mcpFormScene, setMcpFormScene] = useState<McpScene | null>(null)
  const mcpSerial = useRef(0)

  // 权限与自动化内存状态
  const [permissionScene, setPermissionScene] = useState<'default' | 'rules' | 'full-access'>('rules')
  const [permissionMode, setPermissionMode] = useState('auto')
  const [permissionRules, setPermissionRules] = useState(() =>
    JSON.stringify([{ id: 'preview-publish', type: 'command', action: 'deny', pattern: 'npm publish', enabled: true }]),
  )

  // 数据与隐私内存状态
  const [dataScene, setDataScene] = useState<'ready' | 'loading' | 'empty' | 'error'>('ready')
  const [storageOverview, setStorageOverview] = useState<StorageOverview | null>(() => createInitialStorageOverview(false))

  // 关于与健康诊断内存状态
  const [aboutScene, setAboutScene] = useState<'normal' | 'update' | 'severe' | 'error'>('normal')
  const [developerMode, setDeveloperMode] = useState(false)
  const [aboutUpdateState, setAboutUpdateState] = useState<AboutUpdateState>({ phase: 'idle' })
  const [healthMonitoring, setHealthMonitoring] = useState(true)
  const [healthProactiveTips, setHealthProactiveTips] = useState(true)
  const [healthCleared, setHealthCleared] = useState(false)
  const [healthModalOpen, setHealthModalOpen] = useState(false)
  const [healthModalNotice, setHealthModalNotice] = useState<HealthFeedbackNotice | null>(null)

  useEffect(() => {
    // 只有外部 initialSection 变化才重定位分区，不打断预览内部交互。
    if (initialSection) setActiveSection(initialSection)
  }, [initialSection])

  useEffect(() => {
    setRoleShelfOpen(initialRoleShelfOpen || Boolean(companionDetail))
  }, [initialRoleShelfOpen, companionDetail])

  const themeStyle = useMemo(
    () => getThemeStudyStyle(THEME_STUDIES.find((theme) => theme.id === activeTheme) ?? THEME_STUDIES[0]),
    [activeTheme],
  )

  const appIconStatus: AppIconStatus = useMemo(() => ({
    isCustom: customAppIcon,
    sourceLabel: customAppIcon ? '自定义图标（隔离预览）' : `${activePersona.name} · 当前伙伴头像`,
    dataUrl: customAppIcon ? yaoAvatar : activeVisual.src,
    tooltip: appIconTooltip || 'OpenMigo',
  }), [activePersona.name, activeVisual.src, appIconTooltip, customAppIcon])

  const clearPendingFetchTimers = useCallback(() => {
    for (const timer of fetchTimersRef.current) window.clearTimeout(timer)
    fetchTimersRef.current.clear()
  }, [])

  useEffect(() => clearPendingFetchTimers, [clearPendingFetchTimers])

  const switchModelState = (next: 'empty' | 'one' | 'two') => {
    clearPendingFetchTimers()
    setModelState(next)
    setModelSaveFailed(false)
    const fixtures = buildModelFixtures(next)
    setModelConnectionsRaw(JSON.stringify(fixtures.connections))
    setModelRoutesRaw(JSON.stringify(fixtures.routes))
    setModelRevision((rev) => rev + 1)
    setModelResetSeq((seq) => seq + 1)
  }

  const primaryTarget = resolveRoutedConfigs(modelConnectionsRaw, modelRoutesRaw, 'primary')[0]

  // Skills 预览派生数据
  const skillsPreviewData = useMemo(() => {
    const allSkills: SkillInfo[] = BUILTIN_SKILL_SAMPLES.map((sample) => ({
      name: sample.name,
      description: sample.description,
      when_to_use: sample.when_to_use,
      author: sample.author,
      version: sample.version,
      source: 'builtin',
      enabled: Boolean(skillsEnabled[sample.name]),
    }))
    const contents = Object.fromEntries(BUILTIN_SKILL_SAMPLES.map((sample) => [sample.name, sample.raw]))
    const list = skillsState === '空态' || skillsState === '加载中' || skillsState === '读取失败'
      ? []
      : skillsState === '单个'
        ? allSkills.slice(0, 1)
        : allSkills
    return {
      skills: list,
      contents,
      loading: skillsState === '加载中' || skillsRefreshBusy,
      error: skillsState === '读取失败' ? '未能读取 Skills，请重试（隔离预览）。' : '',
      selectedName: skillsState === '详情' ? (selectedSkillName ?? allSkills[0].name) : selectedSkillName,
      onSelectChange: (name: string | null) => {
        setSelectedSkillName(name)
        if (name === null && skillsState === '详情') setSkillsState('多个')
      },
      onRefresh: () => {
        setSkillsRefreshBusy(true)
        if (skillsState === '读取失败' || skillsState === '加载中') setSkillsState('多个')
        window.setTimeout(() => setSkillsRefreshBusy(false), 180)
        toast('已模拟刷新 Skills 列表（仅内存预览）', 'info')
      },
      onToggle: (name: string, enabled: boolean) => {
        setSkillsEnabled((current) => ({ ...current, [name]: enabled }))
      },
    }
  }, [selectedSkillName, skillsEnabled, skillsRefreshBusy, skillsState, toast])

  // MCP 场景切换
  const chooseMcpScene = (next: McpScene) => {
    setMcpScene(next)
    setMcpFormScene(next.startsWith('add-') ? next : null)
    setMcpServers(next.startsWith('add-') ? [] : createMcpScene(next))
  }
  const updateMcpServer = (id: string, patch: Partial<McpPreviewServer>) => {
    setMcpServers((current) => current.map((server) => (server.id === id ? { ...server, ...patch } : server)))
  }

  const mcpCards: SettingsWorkbenchMcpServer[] = mcpServers.map((server) => ({
    id: server.id,
    name: server.name,
    transport: server.transport,
    address: server.address,
    status: server.status,
    enabled: server.status !== 'disabled',
    tools: server.tools,
    onEnabledChange: (checked) => updateMcpServer(server.id, { status: checked ? 'connected' : 'disabled' }),
    onRemove: () => {
      setMcpServers((current) => current.filter((item) => item.id !== server.id))
      toast(`已模拟删除「${server.name}」（仅内存预览）`, 'info')
    },
    onToolChange: (toolId, allowed) => updateMcpServer(server.id, {
      tools: server.tools.map((tool) => (tool.id === toolId ? { ...tool, allowed } : tool)),
    }),
    onRetry: () => updateMcpServer(server.id, { status: 'connecting' }),
    onCancel: () => (server.status === 'confirm' ? chooseMcpScene('empty') : updateMcpServer(server.id, { status: 'disabled' })),
    onConfirm: () => updateMcpServer(server.id, { status: 'connected' }),
  }))

  // 关于页健康摘要
  const previewHealthSummary = useMemo(() => {
    if (aboutScene === 'error') return null
    if (!healthMonitoring) return buildPreviewHealthSummary('disabled')
    if (healthCleared) return buildPreviewHealthSummary('cleared')
    return buildPreviewHealthSummary(aboutScene === 'severe' ? 'severe' : 'normal')
  }, [aboutScene, healthCleared, healthMonitoring])

  const previewHealthMarkdown = useMemo(
    () => (previewHealthSummary ? formatPerformanceFeedbackMarkdown(previewHealthSummary) : ''),
    [previewHealthSummary],
  )
  const previewHealthIssueUrl = useMemo(
    () => buildPerformanceGitHubIssueUrl(previewHealthMarkdown),
    [previewHealthMarkdown],
  )

  const selectAboutScene = (next: 'normal' | 'update' | 'severe' | 'error') => {
    setAboutScene(next)
    setHealthCleared(false)
    setHealthModalNotice(null)
    if (next === 'update') setAboutUpdateState({ phase: 'available', version: '0.2.0' })
    else setAboutUpdateState({ phase: 'idle' })
  }

  const handleCloseRoleShelf = useCallback(() => {
    setRoleShelfOpen(false)
    onCloseRoleShelf?.()
  }, [onCloseRoleShelf])

  const isolatedRoleShelf = companionDetail ? (
    <div className="h-full min-h-0 overflow-y-auto scrollbar-hover" data-testid="settings-candidate-role-shelf">
      {companionDetail}
    </div>
  ) : (
    <div className="h-full min-h-0 overflow-y-auto scrollbar-hover" data-testid="settings-candidate-role-shelf">
      <div data-testid="settings-role-shelf-fixture">
        <CharacterShelfContent
        characters={PLAYGROUND_PERSONAS.map((option) => ({
          id: option.id,
          name: option.name,
          description: `${option.blurb} · ${option.detail}`,
          avatarDataUrl: PREVIEW_AVATARS[option.id]?.src,
          themeColor: PREVIEW_AVATARS[option.id]?.themeColor,
        }))}
        activeId={activePersona.id}
        optionTestIdPrefix="settings-persona-option"
        toolbar={(
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-lg)] border px-4 py-2.5" style={{ borderColor: 'var(--border-subtle)', background: 'var(--card-bg)' }}>
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>当前世界观</span>
              <SelectField
                className="w-full text-[12.5px] sm:w-52"
                aria-label="当前世界观"
                value={previewUniverseId}
                onChange={(event) => {
                  setPreviewUniverseId(event.target.value)
                  toast('已模拟切换世界观（仅内存预览）', 'info')
                }}
              >
                {PREVIEW_UNIVERSES.map((item) => (
                  <option key={item.id} value={item.id}>{item.title}</option>
                ))}
              </SelectField>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <ActionButton size="sm" variant="solid" tone="accent" onClick={() => toast('预览模式不发起真实人物共创对话', 'info')} data-testid="settings-candidate-role-pack-create-btn">
                <Plus size={12} aria-hidden="true" />
                创造我的伙伴
              </ActionButton>
              <ActionButton size="sm" onClick={() => toast('已模拟导出角色包（预览不读写本机文件）', 'info')} data-testid="settings-candidate-role-pack-export-btn">
                <Download size={12} aria-hidden="true" />
                导出当前角色包
              </ActionButton>
              <ActionButton size="sm" tone="accent" onClick={() => toast('已模拟导入角色包（预览不读写本机文件）', 'info')} data-testid="settings-candidate-role-pack-import-btn">
                <Upload size={12} aria-hidden="true" />
                导入角色包 (.zip)
              </ActionButton>
            </div>
          </div>
        )}
        onSelect={(id) => {
          onPersonaChange?.(id)
          const target = PLAYGROUND_PERSONAS.find((item) => item.id === id)
          if (target) toast(`已模拟切换主角为「${target.name}」（仅内存预览）`, 'success')
        }}
        onRefresh={() => toast('已模拟刷新角色架（仅内存预览）', 'info')}
        onClose={handleCloseRoleShelf}
        />
      </div>
    </div>
  )

  // 框外状态控制器（经 Portal 渲染到 settings-candidate-controls，不混入九区正文 DOM）
  const sectionControls = (() => {
    switch (activeSection) {
      case 'appearance':
        return (
          <PlaygroundCandidateControls>
            <div className="flex flex-wrap items-center justify-between gap-2" data-testid="settings-candidate-appearance-states">
              <span className="text-[10px] font-medium" style={{ color: 'var(--text-muted)' }}>外观状态样张</span>
              <div className="flex flex-wrap gap-1" data-playground-switcher role="tablist" aria-label="外观状态样张">
                <button type="button" role="tab" aria-selected={!customAppIcon} data-selected={!customAppIcon ? 'true' : undefined} onClick={() => setCustomAppIcon(false)} className="settings-option px-2.5 py-1 text-[10px]">跟随伙伴图标</button>
                <button type="button" role="tab" aria-selected={customAppIcon} data-selected={customAppIcon ? 'true' : undefined} onClick={() => setCustomAppIcon(true)} className="settings-option px-2.5 py-1 text-[10px]">自定义图标</button>
              </div>
            </div>
          </PlaygroundCandidateControls>
        )
      case 'companion':
        return (
          <PlaygroundCandidateControls>
            <div className="flex flex-wrap items-center justify-between gap-2" data-testid="settings-candidate-companion-states">
              <span className="text-[10px] font-medium" style={{ color: 'var(--text-muted)' }}>伙伴状态样张</span>
              <div className="flex flex-wrap gap-1" data-playground-switcher role="tablist" aria-label="伙伴状态样张">
                <button type="button" role="tab" aria-selected={!companionSaveFailed && !roleShelfOpen} data-selected={!companionSaveFailed && !roleShelfOpen ? 'true' : undefined} onClick={() => { setCompanionSaveFailed(false); handleCloseRoleShelf() }} className="settings-option px-2.5 py-1 text-[10px]">默认</button>
                <button type="button" role="tab" aria-selected={companionSaveFailed && !roleShelfOpen} data-selected={companionSaveFailed && !roleShelfOpen ? 'true' : undefined} onClick={() => { setCompanionSaveFailed(true); handleCloseRoleShelf() }} className="settings-option px-2.5 py-1 text-[10px]">保存失败</button>
                <button type="button" role="tab" aria-selected={roleShelfOpen} data-selected={roleShelfOpen ? 'true' : undefined} onClick={() => { setRoleShelfOpen(true); onOpenRoleShelf?.() }} className="settings-option px-2.5 py-1 text-[10px]">角色架</button>
              </div>
            </div>
          </PlaygroundCandidateControls>
        )
      case 'model':
        return (
          <PlaygroundCandidateControls>
            <div className="flex flex-wrap items-center justify-between gap-2" data-testid="settings-candidate-model-state-tabs">
              <span className="text-[10px] font-medium" style={{ color: 'var(--text-muted)' }}>模型状态样张</span>
              <div className="flex flex-wrap gap-1" data-playground-switcher role="tablist" aria-label="模型状态样张">
                {(['empty', 'one', 'two'] as const).map((state) => (
                  <button
                    key={state}
                    type="button"
                    role="tab"
                    aria-selected={modelState === state && !modelSaveFailed}
                    onClick={() => switchModelState(state)}
                    className="settings-option px-2.5 py-1 text-[10px]"
                    data-testid={`settings-candidate-model-state-${state}`}
                    data-selected={modelState === state && !modelSaveFailed ? 'true' : undefined}
                  >
                    {state === 'empty' ? '空态' : state === 'one' ? '单连接' : '多连接'}
                  </button>
                ))}
                <button
                  type="button"
                  role="tab"
                  aria-selected={modelSaveFailed}
                  onClick={() => setModelSaveFailed((v) => !v)}
                  className="settings-option px-2.5 py-1 text-[10px]"
                  data-testid="settings-candidate-model-state-failed"
                  data-selected={modelSaveFailed ? 'true' : undefined}
                >
                  参数保存失败
                </button>
              </div>
            </div>
          </PlaygroundCandidateControls>
        )
      case 'skills':
        return (
          <PlaygroundCandidateControls>
            <div className="flex flex-wrap items-center justify-between gap-2" data-testid="settings-candidate-skills-states">
              <span className="text-[10px] font-medium" style={{ color: 'var(--text-muted)' }}>Skills 样张状态</span>
              <div className="flex flex-wrap gap-1" data-playground-switcher role="tablist" aria-label="Skills 样张状态">
                {(['单个', '多个', '详情', '空态', '加载中', '读取失败'] as const).map((state) => (
                  <button
                    key={state}
                    type="button"
                    role="tab"
                    aria-selected={skillsState === state}
                    onClick={() => {
                      setSkillsState(state)
                      setSelectedSkillName(state === '详情' ? BUILTIN_SKILL_SAMPLES[0].name : null)
                    }}
                    className="settings-option px-2.5 py-1 text-[10px]"
                    data-selected={skillsState === state ? 'true' : undefined}
                  >
                    {state}
                  </button>
                ))}
              </div>
            </div>
          </PlaygroundCandidateControls>
        )
      case 'mcp':
        return (
          <PlaygroundCandidateControls>
            <div className="flex flex-wrap gap-1" data-playground-switcher role="tablist" aria-label="MCP 样张场景">
              {MCP_SCENES.map(([id, label]) => (
                <button
                  key={id}
                  id={`mcp-scene-${id}`}
                  type="button"
                  role="tab"
                  aria-selected={mcpScene === id}
                  onClick={() => chooseMcpScene(id)}
                  className="settings-option px-2.5 py-1.5 text-[11px]"
                  data-selected={mcpScene === id ? 'true' : undefined}
                >
                  {label}
                </button>
              ))}
            </div>
          </PlaygroundCandidateControls>
        )
      case 'permissions':
        return (
          <PlaygroundCandidateControls>
            <div className="flex flex-wrap items-center justify-between gap-2" data-testid="settings-candidate-permissions-states">
              <span className="text-[10px] font-medium" style={{ color: 'var(--text-muted)' }}>权限状态样张</span>
              <div className="flex flex-wrap gap-1" data-playground-switcher role="tablist" aria-label="权限状态样张">
                {([
                  ['default', '默认空规则'],
                  ['rules', '含自定义规则'],
                  ['full-access', '完全访问警告'],
                ] as const).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={permissionScene === id}
                    data-selected={permissionScene === id ? 'true' : undefined}
                    onClick={() => {
                      setPermissionScene(id)
                      if (id === 'default') {
                        setPermissionMode('auto')
                        setPermissionRules('[]')
                      } else if (id === 'rules') {
                        setPermissionMode('auto')
                        setPermissionRules(JSON.stringify([{ id: 'preview-publish', type: 'command', action: 'deny', pattern: 'npm publish', enabled: true }]))
                      } else {
                        setPermissionMode('full-access')
                      }
                    }}
                    className="settings-option px-2.5 py-1 text-[10px]"
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </PlaygroundCandidateControls>
        )
      case 'data':
        return (
          <PlaygroundCandidateControls>
            <div className="flex flex-wrap items-center justify-between gap-2" data-testid="settings-candidate-data-states">
              <span className="text-[10px] font-medium" style={{ color: 'var(--text-muted)' }}>数据状态样张</span>
              <div className="flex flex-wrap gap-1" data-playground-switcher role="tablist" aria-label="数据状态样张">
                {([
                  ['ready', '正常'],
                  ['loading', '统计加载中'],
                  ['empty', '无缓存可清'],
                  ['error', '备份失败'],
                ] as const).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={dataScene === id}
                    data-selected={dataScene === id ? 'true' : undefined}
                    onClick={() => {
                      setDataScene(id)
                      if (id === 'loading') setStorageOverview(null)
                      else if (id === 'empty') setStorageOverview(createInitialStorageOverview(true))
                      else setStorageOverview(createInitialStorageOverview(false))
                    }}
                    className="settings-option px-2.5 py-1 text-[10px]"
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </PlaygroundCandidateControls>
        )
      case 'about':
        return (
          <PlaygroundCandidateControls>
            <div className="flex flex-wrap items-center justify-between gap-2" data-testid="settings-candidate-about-states">
              <span className="text-[10px] font-medium" style={{ color: 'var(--text-muted)' }}>关于状态样张</span>
              <div className="flex flex-wrap gap-1" data-playground-switcher role="tablist" aria-label="关于状态样张">
                {([
                  ['normal', '运行平稳'],
                  ['update', '发现新版本'],
                  ['severe', '近期严重卡顿'],
                  ['error', '性能读取失败'],
                ] as const).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={aboutScene === id}
                    data-selected={aboutScene === id ? 'true' : undefined}
                    onClick={() => selectAboutScene(id)}
                    className="settings-option px-2.5 py-1 text-[10px]"
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </PlaygroundCandidateControls>
        )
      case 'memory':
        return null
    }
  })()

  return (
    <>
      {sectionControls}
      <SettingsWorkbench
        activeSection={activeSection}
        onSelectSection={(next) => {
          handleCloseRoleShelf()
          setActiveSection(next)
        }}
        onClose={onClose}
        prefix="settings-candidate"
        testIdPrefix="settings-candidate-"
        rootTestId={testId}
        rootAriaLabel="设置候选版"
        rootClassName="flex min-h-[620px] w-full min-w-0 overflow-hidden rounded-[var(--radius-lg)] border"
        rootStyle={{ ...themeStyle, borderColor: 'var(--border-subtle)', background: 'var(--bg-primary)' }}
        playgroundTheme={activeTheme}
        roleShelfOpen={roleShelfOpen}
        roleShelfContent={isolatedRoleShelf}
        onOpenRoleShelf={() => {
          setRoleShelfOpen(true)
          onOpenRoleShelf?.()
        }}
        appearance={{
          theme: activeTheme,
          fontScale,
          onThemeChange: (next) => setActiveTheme(next),
          onFontScaleChange: setFontScale,
          chatBackdropEnabled,
          onChatBackdropEnabledChange: setChatBackdropEnabled,
          chatBackdropOpacity,
          onChatBackdropOpacityChange: setChatBackdropOpacity,
          appIcon: appIconStatus,
          appIconBusy: false,
          appIconTooltip,
          onAppIconTooltipChange: setAppIconTooltip,
          onPickAppIcon: () => {
            setCustomAppIcon(true)
            toast('已模拟更换应用图标（仅内存预览，不打开本机文件）', 'success')
          },
          onResetAppIcon: () => {
            setCustomAppIcon(false)
            setAppIconTooltip('')
            toast('已模拟恢复默认图标（仅内存预览）', 'info')
          },
          sendShortcut,
          onSendShortcutChange: setSendShortcut,
          globalWakeShortcut,
          onGlobalWakeShortcutChange: setGlobalWakeShortcut,
          customShortcuts,
          onCustomShortcutsChange: setCustomShortcuts,
          closeToTray,
          onCloseToTrayChange: setCloseToTray,
          autoStartOnLogin,
          onAutoStartOnLoginChange: setAutoStartOnLogin,
          chatDisplay,
          onChatDisplayChange: setChatDisplay,
        }}
        companion={{
          activeCompanion: {
            name: activePersona.name,
            description: activePersona.blurb,
            avatarDataUrl: activeVisual.src,
            themeColor: activeVisual.themeColor,
          },
          expertise,
          onExpertiseChange: setExpertise,
          momentTipsMuted,
          onMomentTipsMutedChange: setMomentTipsMuted,
          proactiveGreeting,
          onProactiveGreetingChange: setProactiveGreeting,
          quietStart,
          quietEnd,
          maxPerDay,
          onQuietStartChange: setQuietStart,
          onQuietEndChange: setQuietEnd,
          onMaxPerDayChange: setMaxPerDay,
          cadence,
          visibility,
          onCadenceChange: setCadence,
          onVisibilityChange: setVisibility,
          showPostingPolicy: true,
          postingMaxPerDay,
          cooldownMinutes,
          postingQuietStart,
          postingQuietEnd,
          imageMaxPerDay,
          imagePolicy,
          interactionPolicy,
          onPostingMaxPerDayChange: setPostingMaxPerDay,
          onCooldownMinutesChange: setCooldownMinutes,
          onPostingQuietStartChange: setPostingQuietStart,
          onPostingQuietEndChange: setPostingQuietEnd,
          onImageMaxPerDayChange: setImageMaxPerDay,
          onImagePolicyChange: setImagePolicy,
          onInteractionPolicyChange: setInteractionPolicy,
          saveFailed: companionSaveFailed,
          onRetrySave: () => {
            setCompanionSaveFailed(false)
            toast('已模拟重试保存成功（仅内存预览）', 'success')
          },
        }}
        model={{
          preview: true,
          resetKey: `${modelState}-${modelResetSeq}`,
          routing: {
            connectionsRaw: modelConnectionsRaw,
            routesRaw: modelRoutesRaw,
            onQuickStartComplete: () => {
              setModelState('one')
              toast('已模拟快速开始并配置模型路由（仅内存预览）', 'success')
            },
            onExploreWorld: () => toast('预览模式不离开设置样张', 'info'),
            onQuickStartWebSearch: async ({ provider, apiKey }) => {
              setWebSearchProvider(provider)
              if (apiKey.trim()) setWebSearchHasApiKey(true)
            },
            onTestConnection: async (connection, draftApiKey) => {
              const hasCred = Boolean(draftApiKey?.trim() || connection.hasApiKey)
              if (!connection.baseUrl.trim() || !hasCred) {
                return { ok: false, error: '连接测试失败（隔离预览）：请检查接口地址和凭据。' }
              }
              return { ok: true, model: connection.model || 'gpt-4o', ms: 42 }
            },
            // 背景：Playground 需复现「获取中禁用按钮」及切换样张时取消在途请求的边界行为。
            // 设计意图：使用可清理的隔离延时夹具模拟网络往返，不发真实请求，卸载或切换样张立即取消定时器。
            // 关键约束：无真实凭据时返回包含「获取失败」的隔离提示，与正式卡片默认失败语义一致。
            onFetchModels: (connection, draftApiKey) => new Promise((resolve) => {
              const timer = window.setTimeout(() => {
                fetchTimersRef.current.delete(timer)
                const hasCred = Boolean(draftApiKey?.trim() || connection.hasApiKey)
                if (!connection.baseUrl.trim() || !hasCred) {
                  resolve({ ok: false, error: '获取失败（隔离预览）：请检查接口地址和凭据。', reason: 'auth', retryable: true })
                  return
                }
                resolve({ ok: true, models: FETCHED_MODEL_FIXTURES })
              }, 320)
              fetchTimersRef.current.add(timer)
            }),
            onSave: async (connections, routes) => {
              try {
                const parsed = JSON.parse(connections)
                setModelConnectionsRaw(JSON.stringify(Array.isArray(parsed) ? parsed.map((item) => {
                  if (!item || typeof item !== 'object') return item
                  const connection = item as Record<string, unknown>
                  return {
                    ...connection,
                    apiKey: '',
                    hasApiKey: Boolean(typeof connection.apiKey === 'string' && connection.apiKey.trim()) || connection.hasApiKey === true,
                  }
                }) : []))
              } catch {
                setModelConnectionsRaw('[]')
              }
              setModelRoutesRaw(routes)
              setModelRevision((rev) => rev + 1)
            },
          },
          speech: (() => {
            const parsedConnections = (() => {
              try {
                const parsed: unknown = JSON.parse(modelConnectionsRaw || '[]')
                return Array.isArray(parsed) ? (parsed as ModelConnectionProfile[]) : []
              } catch {
                return []
              }
            })()
            const officialConnections = listOfficialDeepSeekSpeechConnections(parsedConnections)
              .map((item) => ({ id: item.id, label: item.name || 'DeepSeek 官方' }))
            const hasOfficialConnection = officialConnections.length > 0
            const resolvedConnectionId = speechConnectionId && officialConnections.some((c) => c.id === speechConnectionId)
              ? speechConnectionId
              : (officialConnections[0]?.id ?? '')
            const activeModeConsented = speechInputMode === 'segmented' ? speechSegmentedConsent : speechWholeConsent
            const effectiveInputEnabled = hasOfficialConnection && speechInputEnabled && activeModeConsented
            const effectiveTtsMode: SpeechTtsMode =
              speechTtsMode === 'deepseek' && (!hasOfficialConnection || !speechTtsConsent) ? 'system' : speechTtsMode
            const showCloudVoiceSettings = hasOfficialConnection && effectiveTtsMode === 'deepseek'
            const effectiveAutoReadEnabled = showCloudVoiceSettings && speechAutoReadConsent && speechAutoReadEnabled
            const hasAnyCloudConsent = speechWholeConsent || speechSegmentedConsent || speechTtsConsent || speechAutoReadConsent

            return {
              officialConnections,
              companions: PLAYGROUND_PERSONAS.map((item) => ({ id: item.id, name: item.name })),
              effectiveInputEnabled,
              inputMode: speechInputMode,
              effectiveTtsMode,
              showCloudVoiceSettings,
              defaultVoice: speechDefaultVoice,
              effectiveAutoReadEnabled,
              isAuditioning: speechAuditioning,
              speechConnectionId: resolvedConnectionId,
              activeRoleId: speechRoleId,
              roleVoices: speechRoleVoices,
              hasAnyCloudConsent,
              onGuideOfficialConnection: () => {
                toast('请在上方添加 DeepSeek 官方连接（仅内存预览）', 'info')
              },
              onToggleInput: (next: boolean) => {
                if (!hasOfficialConnection) return
                if (!next) {
                  setSpeechInputEnabled(false)
                  return
                }
                if (activeModeConsented) {
                  setSpeechInputEnabled(true)
                  return
                }
                setSpeechDraftEnableMode(DEFAULT_SPEECH_INPUT_MODE)
                setSpeechConsentDialog('input-enable')
              },
              onChangeInputMode: (nextMode: SpeechInputMode) => {
                if (nextMode === speechInputMode) return
                if (nextMode === 'segmented' && !speechSegmentedConsent) {
                  setSpeechConsentDialog('input-switch-segmented')
                  return
                }
                if (nextMode === 'whole' && !speechWholeConsent) {
                  setSpeechConsentDialog('input-switch-whole')
                  return
                }
                setSpeechInputMode(nextMode)
              },
              onChangeTtsMode: (mode: SpeechTtsMode) => {
                setSpeechAuditioning(false)
                if (mode === 'deepseek') {
                  if (!hasOfficialConnection) return
                  if (!speechTtsConsent) {
                    setSpeechPendingTtsIntent('tts-deepseek')
                    setSpeechConsentDialog('tts')
                    return
                  }
                }
                setSpeechTtsMode(mode)
                if (mode !== 'deepseek') setSpeechAutoReadEnabled(false)
              },
              onChangeDefaultVoice: (voice: DeepSeekSpeechVoiceId) => {
                setSpeechAuditioning(false)
                setSpeechDefaultVoice(voice)
              },
              onAudition: () => {
                if (!hasOfficialConnection) return
                if (speechAuditioning) {
                  setSpeechAuditioning(false)
                  return
                }
                if (!speechTtsConsent) {
                  setSpeechPendingTtsIntent('audition')
                  setSpeechConsentDialog('tts')
                  return
                }
                setSpeechAuditioning(true)
              },
              onToggleAutoRead: (next: boolean) => {
                if (!next) {
                  setSpeechAutoReadEnabled(false)
                  return
                }
                if (!showCloudVoiceSettings) return
                if (!speechAutoReadConsent) {
                  setSpeechConsentDialog('auto-read')
                  return
                }
                setSpeechAutoReadEnabled(true)
              },
              onChangeConnection: (connId: string) => {
                setSpeechAuditioning(false)
                setSpeechConnectionId(connId)
              },
              onChangeRole: (roleId: string) => {
                setSpeechAuditioning(false)
                setSpeechRoleId(roleId)
              },
              onChangeRoleVoice: (voice: 'default' | DeepSeekSpeechVoiceId) => {
                setSpeechRoleVoices((prev) => {
                  const next = { ...prev }
                  if (voice === 'default') delete next[speechRoleId]
                  else next[speechRoleId] = voice
                  return next
                })
              },
              onRevokeCloudConsents: () => {
                setSpeechAuditioning(false)
                setSpeechInputEnabled(false)
                setSpeechWholeConsent(false)
                setSpeechSegmentedConsent(false)
                setSpeechTtsMode('system')
                setSpeechTtsConsent(false)
                setSpeechAutoReadEnabled(false)
                setSpeechAutoReadConsent(false)
                toast('已模拟撤销云端语音授权（仅内存预览）', 'info')
              },
            }
          })(),
          speechModal: (
            <SpeechConsentDialog
              kind={speechConsentDialog}
              draftEnableMode={speechDraftEnableMode}
              onChangeDraftEnableMode={setSpeechDraftEnableMode}
              ttsIntent={speechPendingTtsIntent}
              panelStyle={themeStyle}
              testId="settings-candidate-speech-consent-modal"
              onClose={() => {
                setSpeechConsentDialog(null)
                setSpeechPendingTtsIntent(null)
              }}
              onConfirm={() => {
                if (speechConsentDialog === 'input-enable') {
                  if (speechDraftEnableMode === 'segmented') setSpeechSegmentedConsent(true)
                  else setSpeechWholeConsent(true)
                  setSpeechInputMode(speechDraftEnableMode)
                  setSpeechInputEnabled(true)
                } else if (speechConsentDialog === 'input-switch-segmented') {
                  setSpeechSegmentedConsent(true)
                  setSpeechInputMode('segmented')
                } else if (speechConsentDialog === 'input-switch-whole') {
                  setSpeechWholeConsent(true)
                  setSpeechInputMode('whole')
                } else if (speechConsentDialog === 'tts') {
                  setSpeechTtsConsent(true)
                  if (speechPendingTtsIntent === 'audition') setSpeechAuditioning(true)
                  else setSpeechTtsMode('deepseek')
                } else if (speechConsentDialog === 'auto-read') {
                  setSpeechAutoReadConsent(true)
                  setSpeechAutoReadEnabled(true)
                }
                setSpeechConsentDialog(null)
                setSpeechPendingTtsIntent(null)
              }}
            />
          ),
          advanced: {
            values: modelParams,
            onChange: (key, value) => setModelParams((current) => ({ ...current, [key]: value })),
            dailyTokenUsed: 128400,
            primaryModelMeta: primaryTarget
              ? { baseUrl: primaryTarget.baseUrl, model: primaryTarget.model, provider: primaryTarget.provider }
              : null,
            thinkingEffortEnabled,
            onThinkingEffortEnabledChange: setThinkingEffortEnabled,
            thinkingEffort,
            onThinkingEffortChange: setThinkingEffort,
            generationParamsEnabled,
            onGenerationParamsEnabledChange: setGenerationParamsEnabled,
            saveFailed: modelSaveFailed,
            onRetrySave: () => {
              setModelSaveFailed(false)
              toast('已模拟重试保存模型参数（仅内存预览）', 'success')
            },
            testIdentity: JSON.stringify([modelConnectionsRaw, modelRoutesRaw, modelRevision]),
            testTarget: primaryTarget ? `${primaryTarget.name} · ${primaryTarget.model}` : undefined,
            onTest: async () => (
              primaryTarget
                ? { ok: true, model: `${primaryTarget.model}（样张）`, ms: 38 }
                : { ok: false, error: '请先为主对话安排可用模型。' }
            ),
          },
          webSearch: {
            provider: webSearchProvider,
            hasApiKey: webSearchHasApiKey,
            onProviderChange: setWebSearchProvider,
            onSaveApiKey: async () => {
              setWebSearchHasApiKey(true)
              toast('已模拟保存联网搜索 Key（仅内存预览）', 'success')
            },
            onClearApiKey: async () => {
              setWebSearchHasApiKey(false)
              toast('已模拟清除联网搜索 Key（仅内存预览）', 'info')
            },
            onTest: async (draftKey) => {
              if (webSearchProvider !== 'tavily' && webSearchProvider !== 'deepseek' && !webSearchHasApiKey && !draftKey?.trim()) {
                return { ok: false, error: '当前服务商未配置模拟 Key（仅内存预览）' }
              }
              return { ok: true, provider: webSearchProvider, keyless: !webSearchHasApiKey && !draftKey?.trim(), resultCount: 5, ms: 64 }
            },
          },
        }}
        memoryContent={memoryDetail ?? (
          <MemoryPanel
            embedded
            onClose={() => setActiveSection('companion')}
            previewMemories={[]}
            previewCompact
            previewManagement
            previewEditable
            previewHideFooter
          />
        )}
        skills={{
          content: (
            <SkillsPanel
              visible
              showHeader={false}
              hideRefreshButton
              previewData={skillsPreviewData}
              testIdPrefix="settings-candidate-"
              onRefreshStateChange={(state) => setSkillsRefreshVisible(state.visible)}
            />
          ),
          refreshVisible: skillsRefreshVisible,
          refreshBusy: skillsRefreshBusy,
          onRefresh: () => skillsPreviewData.onRefresh?.(),
        }}
        mcp={{
          adding: Boolean(mcpFormScene),
          busy: false,
          onStartAdd: () => setMcpFormScene('add-remote'),
          readError: mcpScene === 'read-error' ? '连接状态或工具清单读取失败，请刷新重试（隔离预览）。' : '',
          onRetryRead: () => chooseMcpScene('one'),
          addFormContent: mcpFormScene ? (
            <McpConnectionPreview
              key={mcpFormScene}
              scene={mcpFormScene}
              onCancel={() => {
                setMcpFormScene(null)
                if (mcpScene.startsWith('add-')) setMcpScene('empty')
              }}
              onSave={(server) => {
                setMcpServers((current) => [...current, { ...server, id: `added-${++mcpSerial.current}` }])
                setMcpFormScene(null)
                if (mcpScene.startsWith('add-')) setMcpScene('one')
              }}
            />
          ) : null,
          servers: mcpCards,
        }}
        permissions={{
          mode: permissionMode,
          onModeChange: (value) => setPermissionMode(value),
          rules: permissionRules,
          onRulesChange: (value) => setPermissionRules(value),
        }}
        data={{
          onOpenDataDir: () => toast('预览模式不打开本机数据目录', 'info'),
          storageOverview,
          storageLoading: dataScene === 'loading',
          onRefreshStorage: () => {
            setDataScene('ready')
            setStorageOverview(createInitialStorageOverview(false))
            toast('已模拟刷新存储统计（仅内存预览）', 'info')
          },
          onClearStorage: async (categories: StorageCleanupCategory[]): Promise<StorageCleanupResult | null> => {
            const removed = new Set(categories)
            let deletedRows = 0
            let freedBytes = 0
            setStorageOverview((prev) => {
              if (!prev) return prev
              const nextCategories = prev.categories.map((item) => {
                if (!removed.has(item.id)) return item
                deletedRows += item.count
                freedBytes += item.estimatedBytes
                return { ...item, count: 0, estimatedBytes: 0 }
              })
              const cleanableBytes = nextCategories.reduce((sum, item) => sum + item.estimatedBytes, 0)
              return {
                ...prev,
                cleanableBytes,
                databaseBytes: Math.max(0, prev.databaseBytes - freedBytes),
                categories: nextCategories,
                updatedAt: Date.now(),
              }
            })
            return { ok: true, clearedCategories: categories, deletedRows, freedBytes, databaseBytesAfter: 0 }
          },
          onAction: async (action) => (
            dataScene === 'error'
              ? { error: true, message: `模拟${action === 'export' ? '导出' : '导入'}失败：请检查磁盘空间后重试（仅内存预览）。` }
              : { message: `已模拟${action === 'export' ? '导出' : '导入'}（仅样张反馈，不读写本机文件）` }
          ),
        }}
        about={{
          appIconDataUrl: appIconStatus.dataUrl,
          developerMode,
          onDeveloperModeChange: setDeveloperMode,
          onOpenDataDir: () => toast('预览模式不打开本机数据目录', 'info'),
          appVersion: '0.1.12',
          isPackaged: false,
          dataDir: '示例路径/OpenMigo（隔离预览）',
          updateState: aboutUpdateState,
          onCheckUpdate: () => {
            setAboutUpdateState(aboutScene === 'update' ? { phase: 'available', version: '0.2.0' } : { phase: 'up-to-date' })
          },
          onDownloadUpdate: () => setAboutUpdateState({ phase: 'downloaded', version: '0.2.0' }),
          onInstallUpdate: () => toast('预览模式不重启应用安装更新', 'info'),
          onCopyDiagnostics: () => toast('已模拟生成脱敏诊断信息（预览不读写剪贴板）', 'info'),
          onReportIssue: () => toast('预览模式不打开外部 GitHub 链接', 'info'),
          health: {
            monitoringEnabled: healthMonitoring,
            proactiveTipsEnabled: healthProactiveTips,
            saving: false,
            onMonitoringEnabledChange: (enabled) => {
              setHealthMonitoring(enabled)
              if (!enabled) setHealthCleared(true)
            },
            onProactiveTipsEnabledChange: setHealthProactiveTips,
            summary: previewHealthSummary,
            summaryLoading: false,
            summaryError: aboutScene === 'error' ? '本地性能状态读取失败，请重试（隔离预览）。' : null,
            onRefreshSummary: () => selectAboutScene('normal'),
            onClearSamples: () => {
              setHealthCleared(true)
              toast('已模拟清除本地性能记录（仅内存预览）', 'info')
            },
            onOpenPerformanceFeedback: () => {
              setHealthModalNotice(null)
              setHealthModalOpen(true)
            },
            onOpenHealthDebug: () => toast('预览模式不跳转到生产 Debug 面板', 'info'),
          },
          modalContent: previewHealthSummary ? (
            <HealthFeedbackPreviewModal
              open={healthModalOpen}
              onClose={() => {
                setHealthModalOpen(false)
                setHealthModalNotice(null)
              }}
              title="脱敏性能报告预览（隔离样张）"
              targetRepo={APP_HEALTH_GITHUB_REPO}
              disclosure={APP_HEALTH_GITHUB_DISCLOSURE}
              summary={previewHealthSummary}
              markdown={previewHealthMarkdown}
              expired={false}
              urlTooLong={previewHealthIssueUrl.urlTooLong}
              notice={healthModalNotice}
              onCopy={() => setHealthModalNotice({ tone: 'success', text: '已模拟复制脱敏报告（预览不读写剪贴板）。' })}
              onOpenDraft={() => setHealthModalNotice({ tone: 'success', text: '隔离预览已校验草稿地址（未打开外链，未提交）。' })}
              panelStyle={themeStyle}
            />
          ) : null,
        }}
      />
    </>
  )
}
