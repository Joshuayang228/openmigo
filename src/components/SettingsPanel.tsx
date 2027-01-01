import { invalidateRequests } from '../shared/request-generation'
import { useState, useEffect, useCallback, useRef, useImperativeHandle, type Ref } from 'react'
import { useToast } from './Toast'
import { MemoryPanel } from './MemoryPanel'
import { SkillsPanel } from './SkillsPanel'
import { CharacterShelfPanel } from './CharacterShelfPanel'
import { ActionButton } from './foundation/ActionButton'
import { type SettingsPageId } from './settings/SettingsLayout'
import { SettingsWorkbench, type SettingsWorkbenchMcpServer } from './settings/SettingsWorkbench'
import { type ActiveCompanionSummary, type CompanionExpertise } from './settings/CompanionSettingsContent'
import { type AboutUpdateState } from './settings/AboutSettingsContent'
import { RealHealthFeedbackPreviewModal } from './health/RealHealthFeedbackPreviewModal'
import { dispatchAppHealthMonitoringChanged } from './health/AppHealthReminderHost'
import { appHealthCollector, syncAppHealthCollectorWithMain } from '../services/app-health-collector'
import type { AppHealthSummary } from '../shared/app-health'
import { buildDiagnosticReport, buildGitHubIssueUrl } from '../shared/diagnostic-report'
import {
  OPENMIGO_OFFICIAL_RELEASES_URL,
  resolveOfficialReleaseTargetUrl,
  type ManualDownloadTarget,
} from '../shared/mac-architecture'
import { formatUpdaterDownloadError, resolveUpdaterManualTarget } from './AppUpdateModalHost'
import type { MacArchActionFeedback } from './updater/MacArchStartupBanner'
import { type DataSettingsAction } from './settings/DataSettingsContent'
import { type ThemeTransitionOrigin } from './settings/AppearanceSettingsContent'
import { DEFAULT_CHAT_DISPLAY_PREFERENCES_JSON, parseChatDisplayPreferences } from '../shared/chat-display'
import { modelParameterError } from '../shared/model-parameters'
import { normalizeThinkingEffort, type ThinkingEffort } from '../shared/model-thinking'
import { resolveRoutedConfigs } from '../shared/model-routing'
import { backupFailureMessage } from '../shared/backup-errors'
import { type McpServiceState } from './settings/McpServiceCard'
import type {
  AppIconStatus,
  McpServerStatus,
  SettingsRuntimeSummary,
  StorageCleanupCategory,
  StorageCleanupResult,
  StorageOverview,
  WebSearchProvider,
} from '../shared/types'
import { McpConnectionForm } from './settings/McpConnectionForm'
import { parseCustomShortcuts, setActiveAppShortcuts } from '../shared/shortcuts'
import {
  DEFAULT_DEEPSEEK_SPEECH_VOICE,
  DEFAULT_SPEECH_INPUT_MODE,
  isValidDeepSeekSpeechVoice,
  isValidSpeechInputMode,
  isValidSpeechTtsMode,
  listOfficialDeepSeekSpeechConnections,
  parseSpeechVoiceOverrides,
  type DeepSeekSpeechVoiceId,
  type SpeechConfigStatus,
  type SpeechInputMode,
  type SpeechTtsMode,
} from '../shared/speech'
import { SpeechConsentDialog, type SpeechConsentDialogKind } from './speech/SpeechConsentDialog'
import {
  getFormalSpeechPlaybackController,
  isAuditionActive,
  notifyFormalSpeechConfigChanged,
  SPEECH_AUDITION_SAMPLE_TEXT,
} from '../services/speech-runtime'

interface SettingsForm {
  llmTemperature: string
  llmTopP: string
  llmMaxTokens: string
  llmGenerationParamsEnabled: string
  llmThinkingEffortEnabled: string
  llmThinkingEffort: string
  chatDisplayPreferences: string
  activeRoleId: string
  executionMode: string
  /** auto | novice | intermediate | expert — 能力解释粒度（M30-G3） */
  userExpertiseLevel: string
  /** 新 Moment 应用内轻提示静音（M31-G1） */
  companionMomentTipsMuted: string
  /** 勿扰开始小时（M31-G2） */
  companionMomentTipsQuietStart: string
  /** 勿扰结束小时（M31-G2） */
  companionMomentTipsQuietEnd: string
  /** 每日最多轻提示（M31-G2）；0=不限 */
  companionMomentTipsMaxPerDay: string
  companionMomentCadence: string
  companionMomentVisibility: string
  companionChatBackdropEnabled: string
  companionChatBackdropOpacity: string
  companionMomentMaxPerDay: string
  companionMomentCooldownMinutes: string
  companionMomentPostingQuietStart: string
  companionMomentPostingQuietEnd: string
  companionMomentImagePolicy: string
  companionMomentImageMaxPerDay: string
  companionMomentInteractionPolicy: string
  /** 定时主动问候（M31-G3）；默认关 */
  companionProactiveGreetingEnabled: string
  sessionTokenBudget: string
  dailyTokenBudget: string
  /** PermissionRule[] JSON — 自定义命令/工具规则 */
  permissionRules: string
  developerMode: string
  appIconTooltip: string
  closeToTray: string
  autoStartOnLogin: string
  sendShortcut: string
  globalWakeShortcut: string
  customShortcuts: string
  appHealthMonitoringEnabled: string
  appHealthProactiveTipsEnabled: string
}

type McpServerEntry = import('../shared/types').McpServerConfig

interface McpToolEntry { serverId: string; serverName: string; name: string; description: string; allowed: boolean }

const DEFAULTS: SettingsForm = {
  llmTemperature: '0.7',
  llmTopP: '1',
  llmMaxTokens: '',
  llmGenerationParamsEnabled: 'false',
  llmThinkingEffortEnabled: 'false',
  llmThinkingEffort: 'medium',
  chatDisplayPreferences: DEFAULT_CHAT_DISPLAY_PREFERENCES_JSON,
  activeRoleId: 'luffy',
  executionMode: 'auto',
  userExpertiseLevel: 'auto',
  companionMomentTipsMuted: 'false',
  companionMomentTipsQuietStart: '22',
  companionMomentTipsQuietEnd: '8',
  companionMomentTipsMaxPerDay: '3',
  companionMomentCadence: 'regular',
  companionMomentVisibility: 'ai',
  companionChatBackdropEnabled: 'true',
  companionChatBackdropOpacity: '12',
  companionMomentMaxPerDay: '1',
  companionMomentCooldownMinutes: '720',
  companionMomentPostingQuietStart: '23',
  companionMomentPostingQuietEnd: '8',
  companionMomentImagePolicy: 'never',
  companionMomentImageMaxPerDay: '1',
  companionMomentInteractionPolicy: 'occasional',
  companionProactiveGreetingEnabled: 'false',
  sessionTokenBudget: '0',
  dailyTokenBudget: '0',
  permissionRules: '[]',
  developerMode: 'false',
  appIconTooltip: '',
  closeToTray: 'true',
  autoStartOnLogin: 'false',
  sendShortcut: 'enter',
  globalWakeShortcut: 'CommandOrControl+Shift+A',
  customShortcuts: '{}',
  appHealthMonitoringEnabled: 'true',
  appHealthProactiveTipsEnabled: 'true',
}

interface RoleInfo {
  id: string
  name: string
  description: string
}

export type SettingsSection = SettingsPageId

const PAGE_SECTIONS: Record<SettingsPageId, SettingsSection> = {
  appearance: 'appearance', companion: 'companion', model: 'model', memory: 'memory',
  data: 'data', permissions: 'permissions', skills: 'skills', mcp: 'mcp', about: 'about',
}

interface SettingsPanelProps {
  initialEntry?: 'default' | 'role-shelf' | 'model'
  onClose: () => void
  onQuickStartComplete?: () => void
  onExploreWorld?: () => void
  onCreateCharacter?: () => void
  onOpenHealthDebug?: () => void
  saveBeforeLeaveRef?: Ref<() => Promise<boolean>>
  currentTheme?: string
  onThemeChange?: (themeId: string, origin?: ThemeTransitionOrigin) => void
}

/**
 * 正式设置宿主：只承载真实 IPC 读写、自动保存队列、离页防丢闸门与真实服务回调；
 * 九区布局、页头动作与分区组装由共享 SettingsWorkbench 统一呈现。
 */
export function SettingsPanel({
  initialEntry = 'default',
  onClose,
  onQuickStartComplete,
  onExploreWorld,
  onCreateCharacter,
  onOpenHealthDebug,
  saveBeforeLeaveRef,
  currentTheme,
  onThemeChange,
}: SettingsPanelProps) {
  const { toast } = useToast()
  const [activeSection, setActiveSection] = useState<SettingsSection>(
    initialEntry === 'role-shelf'
      ? 'companion'
      : initialEntry === 'model'
        ? 'model'
        : 'appearance',
  )
  const [roleShelfOpen, setRoleShelfOpen] = useState(initialEntry === 'role-shelf')
  const activeSectionRef = useRef(activeSection)
  activeSectionRef.current = activeSection
  const [fontScale, setFontScale] = useState(() => localStorage.getItem('uiFontScale') || 'md')
  const [form, setForm] = useState<SettingsForm>(DEFAULTS)
  const [saveFailed, setSaveFailed] = useState(false)

  const [dataBusy, setDataBusy] = useState<DataSettingsAction | null>(null)
  const dataBusyRef = useRef(false)
  const [storageOverview, setStorageOverview] = useState<StorageOverview | null>(null)
  const [storageLoading, setStorageLoading] = useState(false)
  const storageGenerationRef = useRef(0)
  const [protagonists, setProtagonists] = useState<RoleInfo[]>([])
  const [activeCompanion, setActiveCompanion] = useState<(ActiveCompanionSummary & { id?: string }) | null>(null)
  const [mcpServers, setMcpServers] = useState<McpServerEntry[]>([])
  const [mcpStatuses, setMcpStatuses] = useState<McpServerStatus[]>([])
  const [mcpTools, setMcpTools] = useState<McpToolEntry[] | null>(null)
  const [mcpBusy, setMcpBusy] = useState(false)
  const mcpBusyRef = useRef(false)
  const mcpNavigationPendingRef = useRef(false)
  const mcpFormBeforeLeaveRef = useRef<(() => boolean) | null>(null)
  const mcpLoginRef = useRef<string | null>(null)
  useEffect(() => () => {
    const id = mcpLoginRef.current
    if (id) void window.electronAPI?.mcp.cancelLogin(id).catch(() => toast('登录取消状态未确认，主进程将在超时后清理。', 'warning'))
  }, [activeSection, toast])
  const [mcpReadError, setMcpReadError] = useState('')
  const mcpReadGeneration = useRef(0)
  const [modelConnections, setModelConnections] = useState('[]')
  const [modelConfigurationRevision, setModelConfigurationRevision] = useState(0)
  const [modelRoutes, setModelRoutes] = useState('[]')
  const [webSearchProvider, setWebSearchProvider] = useState<WebSearchProvider>('tavily')
  const [webSearchHasApiKey, setWebSearchHasApiKey] = useState(false)
  const [speechStatus, setSpeechStatus] = useState<SpeechConfigStatus | null>(null)
  const [speechSelectedRoleId, setSpeechSelectedRoleId] = useState<string>('')
  const [speechConsentDialog, setSpeechConsentDialog] = useState<SpeechConsentDialogKind>(null)
  const [speechDraftEnableMode, setSpeechDraftEnableMode] = useState<SpeechInputMode>(DEFAULT_SPEECH_INPUT_MODE)
  const [speechPendingTtsIntent, setSpeechPendingTtsIntent] = useState<'audition' | 'tts-deepseek' | null>(null)
  const [speechAuditioning, setSpeechAuditioning] = useState(false)
  const modelBeforeLeaveRef = useRef<(() => boolean) | null>(null)
  const [mcpAdding, setMcpAdding] = useState(false)
  const [appIcon, setAppIcon] = useState<AppIconStatus | null>(null)
  const [appIconBusy, setAppIconBusy] = useState(false)
  const [runtimeSummary, setRuntimeSummary] = useState<SettingsRuntimeSummary | null>(null)
  const [aboutUpdateState, setAboutUpdateState] = useState<AboutUpdateState>({ phase: 'idle' })
  const [updateManualBusy, setUpdateManualBusy] = useState(false)
  const [updateManualFeedback, setUpdateManualFeedback] = useState<MacArchActionFeedback | null>(null)
  const [macArchManualStepsOpen, setMacArchManualStepsOpen] = useState(false)
  const [macArchBusy, setMacArchBusy] = useState(false)
  const [macArchFeedback, setMacArchFeedback] = useState<MacArchActionFeedback | null>(null)
  const [healthSummary, setHealthSummary] = useState<AppHealthSummary | null>(null)
  const [healthSummaryLoading, setHealthSummaryLoading] = useState(false)
  const [healthSummaryError, setHealthSummaryError] = useState<string | null>(null)
  const [healthSaving, setHealthSaving] = useState(false)
  const [healthPreviewOpen, setHealthPreviewOpen] = useState(false)
  const skillsRefreshRef = useRef<(() => void) | null>(null)
  const [skillsRefreshState, setSkillsRefreshState] = useState({ busy: false, visible: true })

  // 背景：全表保存会把未编辑的旧配置覆盖回去。只排队真实修改，串行落盘；失败项保留供重试。
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [loadAttempt, setLoadAttempt] = useState(0)
  const pendingSettingsRef = useRef(new Map<keyof SettingsForm, string>())
  const savingRef = useRef<Promise<boolean> | null>(null)
  const permissionSavesRef = useRef(0)

  useEffect(() => {
    if (!window.electronAPI) return
    // 普通设置防抖和在途保存不经过模型草稿门控；留页等待原队列完成，不能在卸载中赌异步写盘。
    // 只检查实时队列与保存锁，失败项保留重试；清空后必须放行。
    const preventPendingLoss = (event: BeforeUnloadEvent) => {
      if (!pendingSettingsRef.current.size && !savingRef.current && !permissionSavesRef.current && !mcpNavigationPendingRef.current && mcpFormBeforeLeaveRef.current?.() !== false) return
      event.preventDefault()
      event.returnValue = ''
      toast('设置尚未保存完成，请稍后再离开；保存失败时请重试。', 'warning')
    }
    window.addEventListener('beforeunload', preventPendingLoss)
    return () => window.removeEventListener('beforeunload', preventPendingLoss)
  }, [toast])

  const applyMcpStatuses = useCallback((statuses: McpServerStatus[]) => {
    setMcpStatuses(statuses)
  }, [])

  const refreshSpeechStatus = useCallback(async () => {
    if (!window.electronAPI?.speech?.getStatus) return
    try {
      const status = await window.electronAPI.speech.getStatus()
      setSpeechStatus(status)
    } catch {
      // 保留上次已知状态，不阻塞其它设置项
    }
  }, [])

  useEffect(() => {
    if (!window.electronAPI?.speech) return
    const playback = getFormalSpeechPlaybackController()
    const unsubscribe = playback.subscribe((snap) => {
      setSpeechAuditioning(isAuditionActive(snap))
    })
    return () => {
      unsubscribe()
      if (isAuditionActive(playback.getSnapshot())) {
        playback.stop()
      }
    }
  }, [])

  useEffect(() => {
    if (activeSection !== 'model') {
      const playback = window.electronAPI?.speech ? getFormalSpeechPlaybackController() : null
      if (playback && isAuditionActive(playback.getSnapshot())) {
        playback.stop()
      }
    }
  }, [activeSection])

  const refreshMcpStatus = useCallback(async () => {
    if (!window.electronAPI?.mcp?.status) return
    const generation = ++mcpReadGeneration.current
    try {
      const statuses = await window.electronAPI.mcp.status()
      if (generation !== mcpReadGeneration.current) return
      const tools = window.electronAPI.mcp.listTools ? await window.electronAPI.mcp.listTools() : []
      if (generation !== mcpReadGeneration.current) return
      applyMcpStatuses(statuses)
      setMcpTools(tools)
      setMcpReadError('')
    } catch {
      if (generation !== mcpReadGeneration.current) return
      setMcpTools(null)
      setMcpReadError('连接状态或工具清单读取失败，请刷新重试。')
    }
  }, [applyMcpStatuses])

  /**
   * 背景：MCP 列表整体保存，连续操作可能用旧快照覆盖另一次修改。
   * 设计意图：串行化当前设置页的变更，失败留在原页面，刷新重试不伪装成功。
   * 关键约束：先同步占用再 await，固定控件不卸载；不代替主进程确认和权限检查。
   */
  const runMcpAction = async (action: () => Promise<void>, protectNavigation = true) => {
    // 向导保存后刷新前，管理操作仍持有旧整表快照；串行化两个入口以免覆盖新连接。
    // 锁住整个向导周期而非只锁请求瞬间，保存刷新成功或取消后才恢复已有服务操作。
    if (mcpAdding || mcpBusyRef.current || !window.electronAPI) return
    mcpBusyRef.current = true
    // 普通管理请求必须保留结果接收页；OAuth 登录仍沿用离页取消，不由此锁改变其生命周期。
    mcpNavigationPendingRef.current = protectNavigation
    setMcpBusy(true)
    try { await action() }
    catch { toast('MCP 操作未完成，请重试', 'error') }
    finally { mcpNavigationPendingRef.current = false; mcpBusyRef.current = false; setMcpBusy(false) }
  }

  useEffect(() => {
    document.documentElement.dataset.fontScale = fontScale
    localStorage.setItem('uiFontScale', fontScale)
  }, [fontScale])

  useEffect(() => {
    if (!window.electronAPI) return
    // 首次读取和重试完成前不挂载编辑器，避免默认值覆盖真实设置；
    // 旧请求返回时必须忽略，不能把另一轮的草稿重置掉。
    let active = true
    window.electronAPI.settings.get().then((s) => {
      if (!active) return
      const shortcut = s.sendShortcut === 'ctrl-enter' ? 'ctrl-enter' : 'enter'
      localStorage.setItem('chatSendShortcut', shortcut)
      setForm({
        llmTemperature: s.llmTemperature || DEFAULTS.llmTemperature,
        llmTopP: s.llmTopP || DEFAULTS.llmTopP,
        llmMaxTokens: s.llmMaxTokens ?? DEFAULTS.llmMaxTokens,
        llmGenerationParamsEnabled: s.llmGenerationParamsEnabled === 'true' ? 'true' : 'false',
        llmThinkingEffortEnabled: s.llmThinkingEffortEnabled === 'true' ? 'true' : 'false',
        llmThinkingEffort: normalizeThinkingEffort(s.llmThinkingEffort) ?? DEFAULTS.llmThinkingEffort,
        chatDisplayPreferences: JSON.stringify(parseChatDisplayPreferences(s.chatDisplayPreferences)),
        activeRoleId: s.activeRoleId || DEFAULTS.activeRoleId,
        executionMode: s.executionMode || DEFAULTS.executionMode,
        userExpertiseLevel: s.userExpertiseLevel || DEFAULTS.userExpertiseLevel,
        companionMomentTipsMuted: s.companionMomentTipsMuted || DEFAULTS.companionMomentTipsMuted,
        companionMomentTipsQuietStart:
          s.companionMomentTipsQuietStart || DEFAULTS.companionMomentTipsQuietStart,
        companionMomentTipsQuietEnd:
          s.companionMomentTipsQuietEnd || DEFAULTS.companionMomentTipsQuietEnd,
        companionMomentTipsMaxPerDay:
          s.companionMomentTipsMaxPerDay || DEFAULTS.companionMomentTipsMaxPerDay,
        companionMomentCadence: s.companionMomentCadence || DEFAULTS.companionMomentCadence,
        companionMomentVisibility: s.companionMomentVisibility || DEFAULTS.companionMomentVisibility,
        companionChatBackdropEnabled: s.companionChatBackdropEnabled || DEFAULTS.companionChatBackdropEnabled,
        companionChatBackdropOpacity: s.companionChatBackdropOpacity || DEFAULTS.companionChatBackdropOpacity,
        companionMomentMaxPerDay: s.companionMomentMaxPerDay || DEFAULTS.companionMomentMaxPerDay,
        companionMomentCooldownMinutes: s.companionMomentCooldownMinutes || DEFAULTS.companionMomentCooldownMinutes,
        companionMomentPostingQuietStart: s.companionMomentPostingQuietStart || DEFAULTS.companionMomentPostingQuietStart,
        companionMomentPostingQuietEnd: s.companionMomentPostingQuietEnd || DEFAULTS.companionMomentPostingQuietEnd,
        companionMomentImagePolicy: s.companionMomentImagePolicy || DEFAULTS.companionMomentImagePolicy,
        companionMomentImageMaxPerDay: s.companionMomentImageMaxPerDay || DEFAULTS.companionMomentImageMaxPerDay,
        companionMomentInteractionPolicy: s.companionMomentInteractionPolicy || DEFAULTS.companionMomentInteractionPolicy,
        companionProactiveGreetingEnabled:
          s.companionProactiveGreetingEnabled || DEFAULTS.companionProactiveGreetingEnabled,
        sessionTokenBudget: s.sessionTokenBudget || '0',
        dailyTokenBudget: s.dailyTokenBudget || '0',
        permissionRules: s.permissionRules || DEFAULTS.permissionRules,
        developerMode: s.developerMode || DEFAULTS.developerMode,
        appIconTooltip: s.appIconTooltip ?? DEFAULTS.appIconTooltip,
        closeToTray: s.closeToTray || DEFAULTS.closeToTray,
        autoStartOnLogin: s.autoStartOnLogin || DEFAULTS.autoStartOnLogin,
        sendShortcut: shortcut,
        globalWakeShortcut: s.globalWakeShortcut || DEFAULTS.globalWakeShortcut,
        customShortcuts: s.customShortcuts || DEFAULTS.customShortcuts,
        appHealthMonitoringEnabled: s.appHealthMonitoringEnabled || DEFAULTS.appHealthMonitoringEnabled,
        appHealthProactiveTipsEnabled: s.appHealthProactiveTipsEnabled || DEFAULTS.appHealthProactiveTipsEnabled,
      })
      setActiveAppShortcuts(parseCustomShortcuts(s.customShortcuts))
      setModelConnections(s.modelConnections || '[]')
      setModelRoutes(s.modelRoutes || '[]')
      setWebSearchProvider((s.webSearchProvider as WebSearchProvider) || 'tavily')
      setWebSearchHasApiKey(s.webSearchApiKeyConfigured === 'true')
      setSpeechSelectedRoleId((prev) => prev || s.activeRoleId || DEFAULTS.activeRoleId)
      void refreshSpeechStatus()
      setLoadState('ready')
      try {
        const servers = JSON.parse(s.mcpServers || '[]')
        setMcpServers(servers)
      } catch { /* ignore */ }
    }).catch(() => {
      if (active) setLoadState('failed')
    })
    return () => { active = false }
  }, [loadAttempt, refreshSpeechStatus])

  useEffect(() => {
    if (!window.electronAPI) return
    window.electronAPI.settings.getAppIconStatus?.().then(setAppIcon).catch(() => {})
    window.electronAPI.settings.getRuntimeSummary?.().then(setRuntimeSummary).catch(() => {})
    window.electronAPI.companion.listProtagonists().then(setProtagonists).catch(() => {})
    window.electronAPI.companion.getActive?.().then((role) => {
      if (role) {
        setActiveCompanion(role)
        setSpeechSelectedRoleId((prev) => prev || role.id || '')
      }
    }).catch(() => {})
    void refreshMcpStatus()
    const unsubscribe = window.electronAPI.mcp.onStatusChanged?.((snapshot) => {
      // 背景：断开推送会与旧查询交错；新事件使旧读取失效而不等待旧请求，工具清单也必须属于同一代快照。
      const generation = ++mcpReadGeneration.current
      applyMcpStatuses(snapshot)
      setMcpTools(null)
      if (window.electronAPI.mcp.listTools) {
        void window.electronAPI.mcp.listTools().then((tools) => {
          if (generation !== mcpReadGeneration.current) return
          setMcpTools(tools)
          setMcpReadError('')
        }).catch(() => {
          if (generation !== mcpReadGeneration.current) return
          setMcpTools(null)
          setMcpReadError('连接状态或工具清单读取失败，请刷新重试。')
        })
      }
    })
    return () => { invalidateRequests(mcpReadGeneration); unsubscribe?.() }
  }, [refreshMcpStatus, applyMcpStatuses])

  const persistSettings = useCallback((): Promise<boolean> => {
    if (savingRef.current) return savingRef.current
    if (!pendingSettingsRef.current.size) return Promise.resolve(true)
    if (!window.electronAPI || loadState !== 'ready') return Promise.resolve(false)
    const flush = async () => {
      try {
        while (pendingSettingsRef.current.size) {
          const [key, value] = pendingSettingsRef.current.entries().next().value!
          const parameterError = modelParameterError(key, value)
          if (parameterError) {
            setSaveFailed(true)
            if (activeSectionRef.current !== 'model') toast(parameterError, 'error')
            return false
          }
          await window.electronAPI.settings.set(key, value)
          // 保存过程中同字段的新值不能被旧请求清掉；下一圈继续提交它。
          if (pendingSettingsRef.current.get(key) === value) {
            pendingSettingsRef.current.delete(key)
          }
        }
        setSaveFailed(false)
        return true
      } catch {
        setSaveFailed(true)
        // 伙伴和模型页已有行内重试入口；重复 Toast 会遮挡草稿，其他页仍需失败通知。
        if (activeSectionRef.current !== 'companion' && activeSectionRef.current !== 'model') toast('设置自动保存失败，修改仍保留，请重试', 'error')
        return false
      }
    }
    savingRef.current = flush().finally(() => { savingRef.current = null })
    return savingRef.current
  }, [toast, loadState])

  // 背景：子页草稿不属于自动保存字段；意图：所有导航先检查再清空保存队列；约束：防抖仍只调用 persistSettings，不能自动提交连接草稿。
  const prepareToLeave = useCallback(async () => {
    if (mcpNavigationPendingRef.current || mcpFormBeforeLeaveRef.current?.() === false) {
      toast('MCP 操作正在完成，请稍后再离开。', 'warning')
      return false
    }
    if (permissionSavesRef.current) {
      toast('权限设置正在保存，请稍后再离开。', 'warning')
      return false
    }
    if (modelBeforeLeaveRef.current && !modelBeforeLeaveRef.current()) return false
    if (!(await persistSettings())) return false
    if (permissionSavesRef.current || mcpNavigationPendingRef.current || mcpFormBeforeLeaveRef.current?.() === false) return false
    return modelBeforeLeaveRef.current?.() ?? true
  }, [persistSettings, toast])
  useImperativeHandle(saveBeforeLeaveRef, () => prepareToLeave, [prepareToLeave])

  const initialLoadDone = useRef(false)
  const autoSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (!initialLoadDone.current) {
      initialLoadDone.current = true
      return
    }
    if (autoSaveTimer.current) clearTimeout(autoSaveTimer.current)
    autoSaveTimer.current = setTimeout(() => {
      void persistSettings()
    }, 800)
    return () => { if (autoSaveTimer.current) clearTimeout(autoSaveTimer.current) }
  }, [form, persistSettings])

  const persistSettingsRef = useRef(persistSettings)
  // 直接刷新 latest ref，确保用户刚编辑就返回 / 按 Esc 时不会调用上一帧的保存闭包。
  persistSettingsRef.current = persistSettings

  useEffect(() => () => {
    if (autoSaveTimer.current) clearTimeout(autoSaveTimer.current)
    // 返回、Esc 或跳转其它全页视图时，刷新尚未到防抖时间的最后一次修改。
    void persistSettingsRef.current()
  }, [])

  const update = (key: keyof SettingsForm, value: string) => {
    if (key === 'activeRoleId') return
    if (window.electronAPI) pendingSettingsRef.current.set(key, value)
    setForm((f) => ({ ...f, [key]: value }))
  }

  const savePermissionSetting = async (key: 'executionMode' | 'permissionRules', value: string) => {
    if (!window.electronAPI) throw new Error('设置服务不可用')
    // 权限请求不进入自动保存队列；独立计数保护离页，避免一个请求完成后释放另一个在途请求。
    // 仅记录等待状态，不重放权限写入；失败由原表单保留草稿并提示重试，finally 必须释放计数。
    permissionSavesRef.current++
    try {
      await window.electronAPI.settings.set(key, value)
      setForm(current => ({ ...current, [key]: value }))
    } finally { permissionSavesRef.current-- }
  }

  const saveMcpList = useCallback(async (servers: McpServerEntry[]) => {
    // 先让主进程校验/确认并持久化，成功后再更新本地列表；取消确认不能留下“假保存”状态。
    if (window.electronAPI) {
      await window.electronAPI.settings.set('mcpServers', JSON.stringify(servers))
    }
    setMcpServers(servers)
  }, [])

  const handleRemoveMcp = useCallback(async (id: string) => {
    let saved = false
    try {
      const updated = mcpServers.filter(s => s.id !== id)
      await saveMcpList(updated)
      saved = true
      await window.electronAPI?.mcp.disconnect(id)
      await refreshMcpStatus()
    } catch {
      toast(saved ? '配置已删除，但未能确认服务断开，请重启应用检查' : 'MCP 配置未删除，请重试', 'warning')
    }
  }, [mcpServers, saveMcpList, refreshMcpStatus, toast])

  const handleToggleMcp = useCallback(async (id: string) => {
    const server = mcpServers.find(s => s.id === id)
    if (!server) return
    let saved = false
    try {
      if (server.enabled) {
        const updated = mcpServers.map(s => s.id === id ? { ...s, enabled: false } : s)
        // 保存可能失败或被取消；先保留原连接，成功后才执行禁用，避免界面与实际连接相反。
        await saveMcpList(updated)
        saved = true
        await window.electronAPI?.mcp.disconnect(id)
      } else {
        const updated = mcpServers.map(s => s.id === id ? { ...s, enabled: true } : s)
        await saveMcpList(updated)
        saved = true
        if (server.oauth) mcpLoginRef.current = server.id
        const result = await window.electronAPI?.mcp.connect({ ...server, enabled: true })
        if (mcpLoginRef.current === server.id) mcpLoginRef.current = null
        if (result && !result.success) toast(`MCP 连接失败: ${result.error}`, 'error')
      }
      await refreshMcpStatus()
    } catch {
      toast(saved ? '配置已保存，但未能确认连接状态，请重启应用检查' : 'MCP 状态未改变，请重试', 'warning')
    } finally { if (mcpLoginRef.current === id) mcpLoginRef.current = null }
  }, [mcpServers, saveMcpList, refreshMcpStatus, toast])

  const handlePickAppIcon = async () => {
    if (!window.electronAPI?.settings?.pickAppIcon || appIconBusy) return
    setAppIconBusy(true)
    try {
      const result = await window.electronAPI.settings.pickAppIcon()
      if (result.status) setAppIcon(result.status)
      if (result.cancelled) return
      if (result.ok) toast(result.summary || '已更新应用图标', 'success')
      else toast(result.error || '更换图标失败，请重试', 'error')
    } catch {
      toast('更换图标失败，请重试', 'error')
    } finally {
      setAppIconBusy(false)
    }
  }

  const handleResetAppIcon = async () => {
    if (!window.electronAPI?.settings?.resetAppIcon || appIconBusy) return
    setAppIconBusy(true)
    try {
      const result = await window.electronAPI.settings.resetAppIcon()
      if (result.status) setAppIcon(result.status)
      if (result.ok) {
        setForm((prev) => ({ ...prev, appIconTooltip: '' }))
        toast(result.summary || '已恢复为跟随当前伙伴头像', 'success')
      } else {
        toast(result.error || '恢复默认图标失败，请重试', 'error')
      }
    } catch {
      toast('恢复默认图标失败，请重试', 'error')
    } finally {
      setAppIconBusy(false)
    }
  }

  const handleOpenDataDir = async () => {
    if (!window.electronAPI?.settings?.openDataDir) {
      toast('请在桌面应用中打开本机数据目录', 'warning')
      return
    }
    try {
      const result = await window.electronAPI.settings.openDataDir()
      if (!result.ok) toast(result.error || '无法打开本机数据目录', 'error')
    } catch {
      toast('无法打开本机数据目录', 'error')
    }
  }

  const refreshStorageOverview = useCallback(async () => {
    if (!window.electronAPI?.data?.getStorageOverview) return
    const generation = ++storageGenerationRef.current
    setStorageLoading(true)
    try {
      const overview = await window.electronAPI.data.getStorageOverview()
      if (generation === storageGenerationRef.current) setStorageOverview(overview)
    } catch {
      if (generation === storageGenerationRef.current) toast('存储占用统计读取失败', 'warning')
    } finally {
      if (generation === storageGenerationRef.current) setStorageLoading(false)
    }
  }, [toast])

  useEffect(() => {
    if (activeSection === 'data') {
      void refreshStorageOverview()
    }
  }, [activeSection, refreshStorageOverview])

  const handleClearStorage = async (categories: StorageCleanupCategory[]): Promise<StorageCleanupResult | null> => {
    if (!window.electronAPI?.data?.clearStorageCache) {
      return { ok: false, clearedCategories: [], deletedRows: 0, freedBytes: 0, databaseBytesAfter: 0, error: '请在桌面应用中清理存储缓存。' }
    }
    const result = await window.electronAPI.data.clearStorageCache(categories)
    if (result.ok) await refreshStorageOverview()
    return result
  }

  useEffect(() => {
    if (!window.electronAPI?.updater) return
    const offAvail = window.electronAPI.updater.onAvailable?.((info) => {
      setUpdateManualFeedback(null)
      if (info.manualDownloadOnly) {
        setAboutUpdateState({
          phase: 'manual-only',
          version: info.version,
          message: info.guardMessage || '当前无法确认自动更新包与本机架构一致，已停止自动下载，请前往官方 Release 手动下载。',
          targetArch: info.targetArch ?? null,
          manualDownloadUrl: info.manualDownloadUrl,
        })
      } else {
        setAboutUpdateState({ phase: 'available', version: info.version })
      }
    })
    const offProgress = window.electronAPI.updater.onProgress?.((info) => {
      setAboutUpdateState((prev) => ({
        phase: 'downloading',
        version: prev.phase === 'available' || prev.phase === 'downloading' ? prev.version : '',
        percent: Math.round(info.percent),
      }))
    })
    const offDone = window.electronAPI.updater.onDownloaded?.((info) => {
      setAboutUpdateState({ phase: 'downloaded', version: info.version })
    })
    return () => { offAvail?.(); offProgress?.(); offDone?.() }
  }, [])

  const handleOpenManualRelease = useCallback(async (
    target: ManualDownloadTarget,
    version?: string,
    slot: 'update' | 'macArch' = 'macArch',
  ) => {
    const resolvedVersion = version ?? (runtimeSummary?.appVersion && runtimeSummary.appVersion !== 'unknown' ? runtimeSummary.appVersion : undefined)
    const fallbackUrl = resolveOfficialReleaseTargetUrl(target, resolvedVersion) || OPENMIGO_OFFICIAL_RELEASES_URL
    const setTargetFeedback = slot === 'update' ? setUpdateManualFeedback : setMacArchFeedback
    const setTargetBusy = slot === 'update' ? setUpdateManualBusy : setMacArchBusy
    const openManual = window.electronAPI?.updater?.openManualDownload
    if (!openManual) {
      setTargetFeedback({
        tone: 'danger',
        text: '当前环境无法直接打开官方下载地址，请复制下方固定官方链接手动下载。',
        url: fallbackUrl,
      })
      return
    }
    setTargetBusy(true)
    setTargetFeedback(null)
    try {
      const result = await openManual({ target, version: resolvedVersion })
      if (result.ok) {
        setTargetFeedback({
          tone: 'success',
          text: '已在系统浏览器打开 OpenMigo 官方下载页面。',
          url: result.url ?? fallbackUrl,
        })
      } else {
        setTargetFeedback({
          tone: 'danger',
          text: result.message || '无法拉起系统浏览器打开官方下载地址，可复制下方官方链接手动下载。',
          url: result.url ?? fallbackUrl,
        })
      }
    } catch {
      setTargetFeedback({
        tone: 'danger',
        text: '无法拉起系统浏览器打开官方下载地址，可复制下方官方链接手动下载。',
        url: fallbackUrl,
      })
    } finally {
      setTargetBusy(false)
    }
  }, [runtimeSummary?.appVersion])

  const handleCheckUpdate = async () => {
    setUpdateManualFeedback(null)
    if (!window.electronAPI?.updater) {
      setAboutUpdateState({ phase: 'error', message: '请在桌面应用中使用检查更新。' })
      return
    }
    if (!runtimeSummary?.isPackaged) {
      setAboutUpdateState({ phase: 'error', message: '当前为开发运行版本，打包发布版支持自动更新。' })
      return
    }
    setAboutUpdateState({ phase: 'checking' })
    try {
      const res = await window.electronAPI.updater.check()
      if (res && typeof res === 'object' && 'error' in res && res.error) {
        setAboutUpdateState({ phase: 'error', message: typeof res.error === 'string' ? res.error : '检查更新失败，请检查网络后重试。' })
      } else if (res && typeof res === 'object' && res.available && 'version' in res && res.version && res.version !== runtimeSummary.appVersion) {
        if (res.manualDownloadOnly) {
          setAboutUpdateState({
            phase: 'manual-only',
            version: String(res.version),
            message: res.guardMessage || '当前无法确认自动更新包与本机架构一致，已停止自动下载，请前往官方 Release 手动下载。',
            targetArch: res.targetArch ?? null,
            manualDownloadUrl: res.manualDownloadUrl,
          })
        } else {
          setAboutUpdateState({ phase: 'available', version: String(res.version) })
        }
      } else {
        setAboutUpdateState({ phase: 'up-to-date' })
      }
    } catch {
      setAboutUpdateState({ phase: 'error', message: '检查更新失败，请稍后重试。' })
    }
  }

  const handleDownloadUpdate = async () => {
    if (!window.electronAPI?.updater) return
    setUpdateManualFeedback(null)
    const version = aboutUpdateState.phase === 'available' ? aboutUpdateState.version : ''
    setAboutUpdateState({ phase: 'downloading', version, percent: 0 })
    try {
      await window.electronAPI.updater.download()
    } catch (err) {
      const message = formatUpdaterDownloadError(err, '下载更新失败，请稍后重试。')
      const arch = runtimeSummary?.runtimeArch
      if (arch?.osPlatform === 'darwin') {
        setAboutUpdateState({
          phase: 'error',
          message,
          version: version || undefined,
          manualFallbackTarget: resolveUpdaterManualTarget(arch.expectedUpdateArch),
          manualFallbackUrl: resolveOfficialReleaseTargetUrl(resolveUpdaterManualTarget(arch.expectedUpdateArch), version || arch.appVersion),
        })
      } else {
        setAboutUpdateState({ phase: 'error', message })
      }
    }
  }

  const refreshHealthSummary = useCallback(async () => {
    if (!window.electronAPI?.health?.getSummary) return
    setHealthSummaryLoading(true)
    try {
      const next = await window.electronAPI.health.getSummary('last_5m')
      setHealthSummary(next)
      setHealthSummaryError(null)
    } catch {
      setHealthSummaryError('本地性能状态读取失败，请重试。')
    } finally {
      setHealthSummaryLoading(false)
    }
  }, [])

  useEffect(() => {
    if (activeSection !== 'about' || loadState !== 'ready') return
    void refreshHealthSummary()
  }, [activeSection, loadState, refreshHealthSummary])

  const handleToggleHealthSetting = useCallback(async (
    key: 'appHealthMonitoringEnabled' | 'appHealthProactiveTipsEnabled',
    enabled: boolean,
  ) => {
    if (!window.electronAPI?.settings) return
    const nextValue = enabled ? 'true' : 'false'
    setHealthSaving(true)
    try {
      await window.electronAPI.settings.set(key, nextValue)
      setForm((current) => ({ ...current, [key]: nextValue }))
      if (key === 'appHealthMonitoringEnabled') {
        if (enabled) {
          await syncAppHealthCollectorWithMain()
          dispatchAppHealthMonitoringChanged(true)
        } else {
          appHealthCollector.stop()
          setHealthPreviewOpen(false)
          dispatchAppHealthMonitoringChanged(false)
        }
        await refreshHealthSummary()
      }
    } catch {
      toast('性能监测设置保存失败，请重试', 'error')
    } finally {
      setHealthSaving(false)
    }
  }, [refreshHealthSummary, toast])

  const handleClearHealthSamples = useCallback(async () => {
    if (!window.electronAPI?.health?.clearSamples) return
    setHealthSaving(true)
    try {
      await window.electronAPI.health.clearSamples()
      await refreshHealthSummary()
    } catch {
      toast('清空性能样本失败，请重试', 'error')
    } finally {
      setHealthSaving(false)
    }
  }, [refreshHealthSummary, toast])

  const matchedRole = protagonists.find((item) => item.id === form.activeRoleId)
  const resolvedActiveCompanion: ActiveCompanionSummary | null = activeCompanion?.id === form.activeRoleId
    ? activeCompanion
    : matchedRole
      ? { name: matchedRole.name, description: matchedRole.description }
      : activeCompanion

  // Provider 预设仍由 PROVIDER_PRESET_GROUPS 作为 Playground 与生产资产的唯一事实源；正式页不再复制旧预设卡片。
  const primaryTestTarget = resolveRoutedConfigs(modelConnections, modelRoutes, 'primary')[0]

  const mcpServerCards: SettingsWorkbenchMcpServer[] = mcpServers.map((server) => {
    const current = mcpStatuses.find((item) => item.id === server.id)
    const status: McpServiceState = !server.enabled
      ? 'disabled'
      : current?.status === 'connected' || current?.status === 'connecting' || current?.status === 'error' || current?.status === 'auth'
        ? current.status
        : server.oauth ? 'auth' : 'disconnected'
    const error = current?.status === 'error'
      ? (current.error || (current.reconnecting ? '服务意外断开，正在尝试重新连接。' : '连接失败，请检查服务后重试。'))
      : undefined
    return {
      id: server.id,
      name: server.name,
      enabled: server.enabled,
      transport: server.transport === 'streamable-http' ? '远程 · Streamable HTTP' : server.transport === 'sse' ? '远程 · SSE' : '本地 · stdio',
      status,
      error,
      tools: mcpTools?.filter((tool) => tool.serverId === server.id).map((tool) => ({ id: tool.name, ...tool })) ?? null,
      busy: mcpBusy || mcpAdding,
      onEnabledChange: () => void runMcpAction(() => handleToggleMcp(server.id), !server.oauth),
      onRemove: () => void runMcpAction(() => handleRemoveMcp(server.id)),
      onCancel: server.oauth ? () => { void window.electronAPI.mcp.cancelLogin(server.id).catch(() => toast('取消状态未确认，请重试。', 'warning')) } : undefined,
      onRetry: () => void runMcpAction(async () => {
        setMcpStatuses((items) => [...items.filter((item) => item.id !== server.id), { id: server.id, name: server.name, status: 'connecting', toolCount: 0 }])
        try {
          if (server.oauth) mcpLoginRef.current = server.id
          const result = await window.electronAPI.mcp.connect(server)
          if (!result.success) toast(result.error || '连接失败，请重试', 'error')
        } finally { if (mcpLoginRef.current === server.id) mcpLoginRef.current = null; await refreshMcpStatus() }
      }, !server.oauth),
      onToolChange: (name, allowed) => void runMcpAction(async () => {
        const result = await window.electronAPI.mcp.setToolAllowed(server.id, name, allowed)
        if (!result.success) { toast(result.error || '工具许可未更新', 'error'); return }
        const allowedTools = (mcpTools ?? []).filter((tool) => tool.serverId === server.id && (tool.name === name ? allowed : tool.allowed)).map((tool) => tool.name)
        setMcpServers((items) => items.map((item) => item.id === server.id ? { ...item, allowedTools } : item))
        await refreshMcpStatus()
      }),
    }
  })

  const blockingContent = window.electronAPI && loadState !== 'ready' ? (
    <div className="flex items-center gap-3 p-6 text-sm" role={loadState === 'failed' ? 'alert' : 'status'}>
      {loadState === 'failed' ? (
        <>
          设置读取失败，请重试。
          <ActionButton onClick={() => { setLoadState('loading'); setLoadAttempt(n => n + 1) }}>重新读取设置</ActionButton>
        </>
      ) : '正在读取设置…'}
    </div>
  ) : undefined

  return (
    <SettingsWorkbench
      activeSection={activeSection}
      onSelectSection={(id) => {
        if (id === activeSection) return
        void prepareToLeave().then((allowed) => {
          if (allowed) {
            setRoleShelfOpen(false)
            setActiveSection(PAGE_SECTIONS[id])
          }
        })
      }}
      onClose={() => { void prepareToLeave().then((saved) => { if (saved) onClose() }) }}
      blockingContent={blockingContent}
      roleShelfOpen={roleShelfOpen}
      onOpenRoleShelf={() => setRoleShelfOpen(true)}
      roleShelfContent={(
        <CharacterShelfPanel
          onClose={() => setRoleShelfOpen(false)}
          onCreateCharacter={onCreateCharacter}
          onSwitched={(role) => {
            setForm((current) => ({ ...current, activeRoleId: role.id }))
            setActiveCompanion(role)
            window.electronAPI?.companion?.getActive?.().then((active) => { if (active) setActiveCompanion(active) }).catch(() => {})
            window.electronAPI?.settings?.getAppIconStatus?.().then(setAppIcon).catch(() => {})
          }}
        />
      )}
      appearance={{
        theme: currentTheme,
        fontScale,
        onThemeChange,
        onFontScaleChange: setFontScale,
        chatBackdropEnabled: form.companionChatBackdropEnabled !== 'false',
        onChatBackdropEnabledChange: (value) => update('companionChatBackdropEnabled', value ? 'true' : 'false'),
        chatBackdropOpacity: Math.min(35, Math.max(0, form.companionChatBackdropOpacity !== '' && Number.isFinite(Number(form.companionChatBackdropOpacity)) ? Number(form.companionChatBackdropOpacity) : 12)),
        onChatBackdropOpacityChange: (value) => update('companionChatBackdropOpacity', String(Math.min(35, Math.max(0, Math.round(value))))),
        appIcon,
        appIconBusy,
        appIconTooltip: form.appIconTooltip,
        onAppIconTooltipChange: (value) => update('appIconTooltip', value),
        onPickAppIcon: () => { void handlePickAppIcon() },
        onResetAppIcon: () => { void handleResetAppIcon() },
        sendShortcut: form.sendShortcut === 'ctrl-enter' ? 'ctrl-enter' : 'enter',
        onSendShortcutChange: (value) => {
          localStorage.setItem('chatSendShortcut', value)
          update('sendShortcut', value)
        },
        globalWakeShortcut: form.globalWakeShortcut,
        onGlobalWakeShortcutChange: (value) => update('globalWakeShortcut', value),
        customShortcuts: parseCustomShortcuts(form.customShortcuts),
        onCustomShortcutsChange: (next) => {
          setActiveAppShortcuts(next)
          update('customShortcuts', JSON.stringify(next))
        },
        closeToTray: form.closeToTray !== 'false',
        onCloseToTrayChange: (value) => update('closeToTray', value ? 'true' : 'false'),
        autoStartOnLogin: form.autoStartOnLogin === 'true',
        onAutoStartOnLoginChange: (value) => update('autoStartOnLogin', value ? 'true' : 'false'),
        chatDisplay: parseChatDisplayPreferences(form.chatDisplayPreferences),
        onChatDisplayChange: (next) => update('chatDisplayPreferences', JSON.stringify(next)),
      }}
      companion={{
        activeCompanion: resolvedActiveCompanion,
        expertise: form.userExpertiseLevel as CompanionExpertise,
        onExpertiseChange: (value) => update('userExpertiseLevel', value),
        momentTipsMuted: form.companionMomentTipsMuted === 'true',
        onMomentTipsMutedChange: (value) => update('companionMomentTipsMuted', value ? 'true' : 'false'),
        proactiveGreeting: form.companionProactiveGreetingEnabled === 'true',
        onProactiveGreetingChange: (value) => update('companionProactiveGreetingEnabled', value ? 'true' : 'false'),
        quietStart: form.companionMomentTipsQuietStart,
        quietEnd: form.companionMomentTipsQuietEnd,
        maxPerDay: form.companionMomentTipsMaxPerDay,
        onQuietStartChange: (value) => update('companionMomentTipsQuietStart', value),
        onQuietEndChange: (value) => update('companionMomentTipsQuietEnd', value),
        onMaxPerDayChange: (value) => update('companionMomentTipsMaxPerDay', value),
        cadence: form.companionMomentCadence as 'manual' | 'low' | 'regular',
        visibility: form.companionMomentVisibility as 'ai' | 'three_days' | 'private',
        onCadenceChange: (value) => update('companionMomentCadence', value),
        onVisibilityChange: (value) => update('companionMomentVisibility', value),
        showPostingPolicy: true,
        postingMaxPerDay: form.companionMomentMaxPerDay,
        cooldownMinutes: form.companionMomentCooldownMinutes,
        postingQuietStart: form.companionMomentPostingQuietStart,
        postingQuietEnd: form.companionMomentPostingQuietEnd,
        imageMaxPerDay: form.companionMomentImageMaxPerDay,
        imagePolicy: form.companionMomentImagePolicy as 'never' | 'existing' | 'generated',
        interactionPolicy: form.companionMomentInteractionPolicy as 'never' | 'occasional' | 'regular',
        onPostingMaxPerDayChange: (value) => update('companionMomentMaxPerDay', value),
        onCooldownMinutesChange: (value) => update('companionMomentCooldownMinutes', value),
        onPostingQuietStartChange: (value) => update('companionMomentPostingQuietStart', value),
        onPostingQuietEndChange: (value) => update('companionMomentPostingQuietEnd', value),
        onImageMaxPerDayChange: (value) => update('companionMomentImageMaxPerDay', value),
        onImagePolicyChange: (value) => update('companionMomentImagePolicy', value),
        onInteractionPolicyChange: (value) => update('companionMomentInteractionPolicy', value),
        saveFailed,
        onRetrySave: () => { void persistSettings() },
      }}
      model={{
        routing: {
          beforeLeaveRef: modelBeforeLeaveRef,
          connectionsRaw: modelConnections,
          routesRaw: modelRoutes,
          onQuickStartComplete: (intent) => {
            if (intent === 'create-character' && onCreateCharacter) onCreateCharacter()
            else onQuickStartComplete?.()
          },
          onExploreWorld,
          onQuickStartWebSearch: async ({ provider, apiKey }) => {
            if (!window.electronAPI) return
            await window.electronAPI.settings.set('webSearchProvider', provider)
            setWebSearchProvider(provider)
            if (apiKey.trim()) {
              await window.electronAPI.settings.set('webSearchApiKey', apiKey.trim())
              setWebSearchHasApiKey(true)
            }
          },
          onTestConnection: async (connection, draftApiKey) => {
            if (!window.electronAPI) return { ok: false, error: '当前仅可在正式设置中测试' }
            const apiKey = draftApiKey?.trim()
            return window.electronAPI.settings.testConnection({
              baseUrl: connection.baseUrl,
              model: connection.model,
              provider: connection.provider,
              ...(apiKey ? { apiKey } : { useStoredApiKey: true, connectionId: connection.id }),
            })
          },
          onFetchModels: async (connection, draftApiKey) => {
            if (!window.electronAPI) return { ok: false, error: '当前仅可在正式设置中获取模型', reason: 'network', retryable: false }
            const apiKey = draftApiKey?.trim()
            return window.electronAPI.settings.fetchModels({
              baseUrl: connection.baseUrl,
              provider: connection.provider,
              ...(apiKey ? { apiKey } : { useStoredApiKey: true, connectionId: connection.id }),
            })
          },
          onSave: async (connections, routes) => {
            if (!window.electronAPI) return
            await window.electronAPI.settings.saveModelConfiguration({ connections, routes })
            try {
              const parsed = JSON.parse(connections)
              setModelConnections(JSON.stringify(Array.isArray(parsed) ? parsed.map((item) => {
                if (!item || typeof item !== 'object') return item
                const connection = item as Record<string, unknown>
                return { ...connection, apiKey: '', hasApiKey: Boolean(typeof connection.apiKey === 'string' && connection.apiKey.trim()) || connection.hasApiKey === true }
              }) : []))
            } catch {
              setModelConnections('[]')
            }
            setModelRoutes(routes)
            // 若本次首次绑定生图路由触发了主进程自动开启朋友圈配图策略，同步回表单状态以免跨 Tab 展示旧值。
            const refreshed = await window.electronAPI.settings.get().catch(() => null)
            if (refreshed?.companionMomentImagePolicy) {
              setForm(prev => prev.companionMomentImagePolicy === refreshed.companionMomentImagePolicy
                ? prev
                : { ...prev, companionMomentImagePolicy: refreshed.companionMomentImagePolicy })
            }
            // 相同端点换 Key 后脱敏快照可能不变；成功写入仍让旧测试失效，不用密钥原文作比较。
            setModelConfigurationRevision(revision => revision + 1)
            await refreshSpeechStatus()
            notifyFormalSpeechConfigChanged()
          },
        },
        speech: (() => {
          const parsedConnections = (() => {
            try {
              const parsed: unknown = JSON.parse(modelConnections || '[]')
              return Array.isArray(parsed) ? parsed : []
            } catch {
              return []
            }
          })()
          const officialConnections = speechStatus?.officialConnections
            ? speechStatus.officialConnections.map((item) => ({ id: item.id, label: item.name || 'DeepSeek 官方' }))
            : listOfficialDeepSeekSpeechConnections(parsedConnections).map((item) => ({ id: item.id, label: item.name || 'DeepSeek 官方' }))
          const hasOfficialConnection = officialConnections.length > 0
          const speechConnectionId = speechStatus?.connectionId && officialConnections.some((c) => c.id === speechStatus.connectionId)
            ? speechStatus.connectionId
            : (officialConnections[0]?.id ?? '')
          const inputMode: SpeechInputMode = speechStatus && isValidSpeechInputMode(speechStatus.inputMode)
            ? speechStatus.inputMode
            : DEFAULT_SPEECH_INPUT_MODE
          const wholeConsent = Boolean(speechStatus?.inputCloudConsent)
          const segmentedConsent = Boolean(speechStatus?.inputSegmentedConsent)
          const activeModeConsented = inputMode === 'segmented' ? segmentedConsent : wholeConsent
          const effectiveInputEnabled = hasOfficialConnection && Boolean(speechStatus?.inputEnabled) && activeModeConsented
          const rawTtsMode: SpeechTtsMode = speechStatus && isValidSpeechTtsMode(speechStatus.ttsMode)
            ? speechStatus.ttsMode
            : 'system'
          const ttsConsent = Boolean(speechStatus?.ttsCloudConsent)
          const effectiveTtsMode: SpeechTtsMode =
            rawTtsMode === 'deepseek' && (!hasOfficialConnection || !ttsConsent) ? 'system' : rawTtsMode
          const showCloudVoiceSettings = hasOfficialConnection && effectiveTtsMode === 'deepseek'
          const defaultVoice: DeepSeekSpeechVoiceId = speechStatus && isValidDeepSeekSpeechVoice(speechStatus.defaultVoice)
            ? speechStatus.defaultVoice
            : DEFAULT_DEEPSEEK_SPEECH_VOICE
          const autoReadConsent = Boolean(speechStatus?.autoReadConsent)
          const effectiveAutoReadEnabled = showCloudVoiceSettings && autoReadConsent && Boolean(speechStatus?.autoReadEnabled)
          const roleVoices = speechStatus?.voiceByRole ?? parseSpeechVoiceOverrides('{}')
          const hasAnyCloudConsent = wholeConsent || segmentedConsent || ttsConsent || autoReadConsent
          const companions = protagonists.length > 0
            ? protagonists.map((item) => ({ id: item.id, name: item.name }))
            : activeCompanion?.id
              ? [{ id: activeCompanion.id, name: activeCompanion.name }]
              : []
          const effectiveRoleId = speechSelectedRoleId || activeCompanion?.id || companions[0]?.id || form.activeRoleId

          const persistSpeechEntries = async (entries: ReadonlyArray<readonly [string, string]>) => {
            if (!window.electronAPI) return false
            try {
              for (const [key, value] of entries) {
                await window.electronAPI.settings.set(key, value)
              }
              await refreshSpeechStatus()
              notifyFormalSpeechConfigChanged()
              return true
            } catch {
              toast('语音设置保存失败，请重试', 'error')
              return false
            }
          }

          const stopAuditionNow = () => {
            if (!window.electronAPI?.speech) return
            const playback = getFormalSpeechPlaybackController()
            if (isAuditionActive(playback.getSnapshot())) {
              playback.stop()
            }
          }

          const runAudition = (voiceId: DeepSeekSpeechVoiceId, connId: string) => {
            if (!window.electronAPI?.speech) return
            const playback = getFormalSpeechPlaybackController()
            void playback.speakWithDeepSeek({
              sessionId: 'settings-audition',
              text: SPEECH_AUDITION_SAMPLE_TEXT,
              purpose: 'audition',
              voiceId,
              connectionId: connId || undefined,
            }).then((res) => {
              if (!res.ok && res.error && res.error !== '朗读已取消。') {
                toast(res.error, 'warning')
              }
            })
          }

          return {
            officialConnections,
            companions,
            effectiveInputEnabled,
            inputMode,
            effectiveTtsMode,
            showCloudVoiceSettings,
            defaultVoice,
            effectiveAutoReadEnabled,
            isAuditioning: speechAuditioning,
            speechConnectionId,
            activeRoleId: effectiveRoleId,
            roleVoices,
            hasAnyCloudConsent,
            onGuideOfficialConnection: () => {
              const container = document.querySelector('[data-testid="settings-content"]')
              if (container instanceof HTMLElement) {
                container.scrollTo({ top: 0, behavior: 'smooth' })
              }
            },
            onToggleInput: (next: boolean) => {
              if (!hasOfficialConnection) return
              if (!next) {
                void window.electronAPI?.speech?.cancel?.({ kind: 'asr' })
                void persistSpeechEntries([['speechInputEnabled', 'false']])
                return
              }
              if (activeModeConsented) {
                void persistSpeechEntries([
                  ['speechConnectionId', speechConnectionId],
                  ['speechInputEnabled', 'true'],
                ])
                return
              }
              setSpeechDraftEnableMode(DEFAULT_SPEECH_INPUT_MODE)
              setSpeechConsentDialog('input-enable')
            },
            onChangeInputMode: (nextMode: SpeechInputMode) => {
              if (nextMode === inputMode) return
              if (nextMode === 'segmented' && !segmentedConsent) {
                setSpeechConsentDialog('input-switch-segmented')
                return
              }
              if (nextMode === 'whole' && !wholeConsent) {
                setSpeechConsentDialog('input-switch-whole')
                return
              }
              void window.electronAPI?.speech?.cancel?.({ kind: 'asr' })
              void persistSpeechEntries([['speechInputMode', nextMode]])
            },
            onChangeTtsMode: (mode: SpeechTtsMode) => {
              stopAuditionNow()
              if (mode === 'deepseek') {
                if (!hasOfficialConnection) return
                if (!ttsConsent) {
                  setSpeechPendingTtsIntent('tts-deepseek')
                  setSpeechConsentDialog('tts')
                  return
                }
                void persistSpeechEntries([
                  ['speechConnectionId', speechConnectionId],
                  ['speechTtsMode', 'deepseek'],
                ])
                return
              }
              void persistSpeechEntries([
                ['speechTtsMode', mode],
                ['speechAutoReadEnabled', 'false'],
              ])
            },
            onChangeDefaultVoice: (voice: DeepSeekSpeechVoiceId) => {
              stopAuditionNow()
              void persistSpeechEntries([['speechDefaultVoice', voice]])
            },
            onAudition: () => {
              if (!hasOfficialConnection) return
              if (speechAuditioning) {
                stopAuditionNow()
                return
              }
              if (!ttsConsent) {
                setSpeechPendingTtsIntent('audition')
                setSpeechConsentDialog('tts')
                return
              }
              runAudition(defaultVoice, speechConnectionId)
            },
            onToggleAutoRead: (next: boolean) => {
              if (!next) {
                void persistSpeechEntries([['speechAutoReadEnabled', 'false']])
                return
              }
              if (!showCloudVoiceSettings) return
              if (!autoReadConsent) {
                setSpeechConsentDialog('auto-read')
                return
              }
              void persistSpeechEntries([['speechAutoReadEnabled', 'true']])
            },
            onChangeConnection: (connId: string) => {
              stopAuditionNow()
              void window.electronAPI?.speech?.cancel?.({ kind: 'all' })
              void persistSpeechEntries([['speechConnectionId', connId]])
            },
            onChangeRole: (roleId: string) => {
              stopAuditionNow()
              setSpeechSelectedRoleId(roleId)
            },
            onChangeRoleVoice: (voice: 'default' | DeepSeekSpeechVoiceId) => {
              if (!effectiveRoleId) return
              const nextOverrides = { ...roleVoices }
              if (voice === 'default') delete nextOverrides[effectiveRoleId]
              else nextOverrides[effectiveRoleId] = voice
              void persistSpeechEntries([['speechVoiceByRole', JSON.stringify(nextOverrides)]])
            },
            onRevokeCloudConsents: () => {
              stopAuditionNow()
              if (window.electronAPI?.speech) {
                getFormalSpeechPlaybackController().stop()
                void window.electronAPI.speech.cancel({ kind: 'all' })
              }
              void persistSpeechEntries([
                ['speechInputEnabled', 'false'],
                ['speechInputCloudConsent', 'false'],
                ['speechInputSegmentedConsent', 'false'],
                ['speechTtsMode', 'system'],
                ['speechTtsCloudConsent', 'false'],
                ['speechAutoReadEnabled', 'false'],
                ['speechAutoReadConsent', 'false'],
              ]).then((ok) => {
                if (ok) toast('已撤销云端语音授权，并切回免费系统朗读', 'info')
              })
            },
          }
        })(),
        speechModal: (
          <SpeechConsentDialog
            kind={speechConsentDialog}
            draftEnableMode={speechDraftEnableMode}
            onChangeDraftEnableMode={setSpeechDraftEnableMode}
            ttsIntent={speechPendingTtsIntent}
            onClose={() => {
              setSpeechConsentDialog(null)
              setSpeechPendingTtsIntent(null)
            }}
            onConfirm={() => {
              const dialog = speechConsentDialog
              const intent = speechPendingTtsIntent
              const modeChoice = speechDraftEnableMode
              setSpeechConsentDialog(null)
              setSpeechPendingTtsIntent(null)
              if (!window.electronAPI || !dialog) return

              const connId = speechStatus?.connectionId || speechStatus?.officialConnections?.[0]?.id || ''
              const persistAndRefresh = async (entries: ReadonlyArray<readonly [string, string]>) => {
                try {
                  for (const [k, v] of entries) {
                    await window.electronAPI.settings.set(k, v)
                  }
                  await refreshSpeechStatus()
                  notifyFormalSpeechConfigChanged()
                  return true
                } catch {
                  toast('语音授权保存失败，请重试', 'error')
                  return false
                }
              }

              if (dialog === 'input-enable') {
                const consentKey = modeChoice === 'segmented'
                  ? 'speechInputSegmentedConsent'
                  : 'speechInputCloudConsent'
                void persistAndRefresh([
                  ...(connId ? [['speechConnectionId', connId] as const] : []),
                  [consentKey, 'true'],
                  ['speechInputMode', modeChoice],
                  ['speechInputEnabled', 'true'],
                ])
              } else if (dialog === 'input-switch-segmented') {
                void window.electronAPI.speech?.cancel?.({ kind: 'asr' })
                void persistAndRefresh([
                  ['speechInputSegmentedConsent', 'true'],
                  ['speechInputMode', 'segmented'],
                ])
              } else if (dialog === 'input-switch-whole') {
                void window.electronAPI.speech?.cancel?.({ kind: 'asr' })
                void persistAndRefresh([
                  ['speechInputCloudConsent', 'true'],
                  ['speechInputMode', 'whole'],
                ])
              } else if (dialog === 'tts') {
                const entries: Array<readonly [string, string]> = [
                  ...(connId ? [['speechConnectionId', connId] as const] : []),
                  ['speechTtsCloudConsent', 'true'],
                  ...(intent === 'audition' ? [] : [['speechTtsMode', 'deepseek'] as const]),
                ]
                void persistAndRefresh(entries).then((ok) => {
                  if (ok && intent === 'audition') {
                    const playback = getFormalSpeechPlaybackController()
                    const voice = speechStatus?.defaultVoice ?? DEFAULT_DEEPSEEK_SPEECH_VOICE
                    void playback.speakWithDeepSeek({
                      sessionId: 'settings-audition',
                      text: SPEECH_AUDITION_SAMPLE_TEXT,
                      purpose: 'audition',
                      voiceId: voice,
                      connectionId: connId || undefined,
                    }).then((res) => {
                      if (!res.ok && res.error && res.error !== '朗读已取消。') {
                        toast(res.error, 'warning')
                      }
                    })
                  }
                })
              } else if (dialog === 'auto-read') {
                void persistAndRefresh([
                  ['speechAutoReadConsent', 'true'],
                  ['speechAutoReadEnabled', 'true'],
                ])
              }
            }}
          />
        ),
        advanced: {
          values: form,
          onChange: update,
          dailyTokenUsed: runtimeSummary?.dailyUsed,
          primaryModelMeta: primaryTestTarget
            ? { baseUrl: primaryTestTarget.baseUrl, model: primaryTestTarget.model, provider: primaryTestTarget.provider }
            : null,
          thinkingEffortEnabled: form.llmThinkingEffortEnabled === 'true',
          onThinkingEffortEnabledChange: (enabled) => update('llmThinkingEffortEnabled', enabled ? 'true' : 'false'),
          thinkingEffort: (normalizeThinkingEffort(form.llmThinkingEffort) ?? 'medium') as ThinkingEffort,
          onThinkingEffortChange: (effort) => update('llmThinkingEffort', effort),
          generationParamsEnabled: form.llmGenerationParamsEnabled === 'true',
          onGenerationParamsEnabledChange: (enabled) => {
            if (!enabled) {
              for (const key of ['llmTemperature', 'llmTopP', 'llmMaxTokens'] as const) {
                const queued = pendingSettingsRef.current.get(key)
                if (queued !== undefined && modelParameterError(key, queued)) {
                  pendingSettingsRef.current.delete(key)
                }
              }
            }
            update('llmGenerationParamsEnabled', enabled ? 'true' : 'false')
          },
          saveFailed,
          onRetrySave: () => persistSettings(),
          testIdentity: JSON.stringify([modelConnections, modelRoutes, modelConfigurationRevision]),
          testTarget: primaryTestTarget ? `${primaryTestTarget.name} · ${primaryTestTarget.model}` : undefined,
          onTest: async () => {
            if (!window.electronAPI || !primaryTestTarget) return { ok: false, error: '请先为主对话安排可用模型。' }
            return window.electronAPI.settings.testConnection({
              connectionId: primaryTestTarget.id,
              useStoredApiKey: true,
              baseUrl: primaryTestTarget.baseUrl,
              model: primaryTestTarget.model,
              provider: primaryTestTarget.provider,
            })
          },
        },
        webSearch: {
          provider: webSearchProvider,
          hasApiKey: webSearchHasApiKey,
          onProviderChange: (nextProvider) => {
            setWebSearchProvider(nextProvider)
            if (window.electronAPI) {
              void window.electronAPI.settings.set('webSearchProvider', nextProvider).catch(() => {
                toast('联网搜索服务商保存失败，请重试', 'error')
              })
            }
          },
          onSaveApiKey: async (apiKey) => {
            if (!window.electronAPI) return
            await window.electronAPI.settings.set('webSearchApiKey', apiKey)
            setWebSearchHasApiKey(true)
            toast('联网搜索 API Key 已加密保存', 'success')
          },
          onClearApiKey: async () => {
            if (!window.electronAPI) return
            await window.electronAPI.settings.set('webSearchApiKey', '')
            setWebSearchHasApiKey(false)
            toast('已清除联网搜索 API Key', 'info')
          },
          onTest: async (draftApiKey) => {
            if (!window.electronAPI) return { ok: false, error: '当前仅可在正式设置中测试' }
            return window.electronAPI.settings.testWebSearch({
              provider: webSearchProvider,
              ...(draftApiKey ? { apiKey: draftApiKey, useStoredApiKey: false } : { useStoredApiKey: true }),
            })
          },
        },
      }}
      memoryContent={<MemoryPanel embedded onClose={() => setActiveSection('companion')} />}
      skills={{
        content: (
          <SkillsPanel
            visible
            showHeader={false}
            hideRefreshButton
            refreshRef={skillsRefreshRef}
            onRefreshStateChange={setSkillsRefreshState}
          />
        ),
        refreshVisible: skillsRefreshState.visible,
        refreshBusy: skillsRefreshState.busy,
        onRefresh: () => skillsRefreshRef.current?.(),
      }}
      mcp={{
        adding: mcpAdding,
        busy: mcpBusy,
        onStartAdd: () => { if (!mcpBusyRef.current) setMcpAdding(true) },
        readError: mcpReadError,
        onRetryRead: () => void runMcpAction(refreshMcpStatus),
        addFormContent: window.electronAPI?.mcp ? (
          <McpConnectionForm
            beforeLeaveRef={mcpFormBeforeLeaveRef}
            actions={window.electronAPI.mcp}
            onCancel={() => setMcpAdding(false)}
            onSaved={async (result) => {
              const settings = await window.electronAPI.settings.get()
              let servers: unknown = []
              try { servers = JSON.parse(settings.mcpServers || '[]') } catch { throw new Error('MCP 配置读取失败') }
              if (!Array.isArray(servers)) throw new Error('MCP 配置读取失败')
              setMcpServers(servers)
              await refreshMcpStatus()
              if (!result.ok) toast(result.error, 'warning')
              setMcpAdding(false)
            }}
          />
        ) : null,
        servers: mcpServerCards,
      }}
      permissions={{
        mode: form.executionMode,
        onModeChange: (value) => savePermissionSetting('executionMode', value),
        rules: form.permissionRules,
        onRulesChange: (value) => savePermissionSetting('permissionRules', value),
      }}
      data={{
        activeAction: dataBusy,
        onOpenDataDir: () => { void handleOpenDataDir() },
        storageOverview,
        storageLoading,
        onRefreshStorage: () => { void refreshStorageOverview() },
        onClearStorage: handleClearStorage,
        onAction: async (action) => {
          if (!window.electronAPI) return { error: true, message: '请在桌面应用中管理备份。' }
          if (dataBusyRef.current) return null
          dataBusyRef.current = true
          setDataBusy(action)
          try {
            const result = await window.electronAPI.data[action]()
            if (!result.success && result.error === 'busy') return { error: true, message: '另一个备份操作正在进行，请完成后重试。' }
            if (!result.success) return result.error === 'cancelled' ? null : {
              error: true,
              message: backupFailureMessage(action, result.error),
            }
            return { message: `${action === 'export' ? '导出' : '导入'}成功：${result.stats?.sessions ?? 0} 个会话、${result.stats?.memories ?? 0} 条记忆、${result.stats?.livingAssets ?? 0} 条生活记录。` }
          } finally {
            dataBusyRef.current = false
            setDataBusy(null)
          }
        },
      }}
      about={{
        appIconDataUrl: appIcon?.dataUrl,
        developerMode: form.developerMode === 'true',
        onDeveloperModeChange: (enabled) => update('developerMode', enabled ? 'true' : 'false'),
        onOpenDataDir: () => { void handleOpenDataDir() },
        appVersion: runtimeSummary?.appVersion,
        isPackaged: runtimeSummary?.isPackaged,
        dataDir: runtimeSummary?.dataDir,
        updateState: aboutUpdateState,
        onCheckUpdate: () => { void handleCheckUpdate() },
        onDownloadUpdate: () => { void handleDownloadUpdate() },
        onInstallUpdate: () => { void window.electronAPI?.updater?.install() },
        onOpenManualUpdate: (target, version) => { void handleOpenManualRelease(target, version, 'update') },
        updateManualBusy,
        updateManualFeedback,
        onCopyUpdateManualUrl: (url) => {
          if (!navigator.clipboard?.writeText) {
            setUpdateManualFeedback({ tone: 'warning', text: '无法写入剪贴板，请手动选中复制下方官方链接。', url })
            return
          }
          void navigator.clipboard.writeText(url).then(
            () => setUpdateManualFeedback({ tone: 'success', text: '已复制官方下载链接，请粘贴到浏览器打开。', url }),
            () => setUpdateManualFeedback({ tone: 'warning', text: '无法写入剪贴板，请手动选中复制下方官方链接。', url }),
          )
        },
        macArch: runtimeSummary?.runtimeArch?.osPlatform === 'darwin' ? {
          info: runtimeSummary.runtimeArch,
          busy: macArchBusy,
          abnormalNotice: runtimeSummary.runtimeArch.macStatus === 'unknown'
            ? {
                tone: 'warning',
                text: '无法确认当前 Mac 芯片或转译状态，自动更新已暂停自动下载。请按本机芯片前往官方 Release 页面手动选择安装包。',
              }
            : null,
          showManualSteps: macArchManualStepsOpen,
          onToggleManualSteps: () => setMacArchManualStepsOpen((v) => !v),
          onDownloadArm64: () => { void handleOpenManualRelease('arm64_dmg', runtimeSummary.runtimeArch?.appVersion, 'macArch') },
          onOpenOfficialReleases: () => { void handleOpenManualRelease('release_page', undefined, 'macArch') },
          feedback: macArchFeedback,
          onCopyUrl: (url) => {
            if (!navigator.clipboard?.writeText) {
              setMacArchFeedback({ tone: 'warning', text: '无法写入剪贴板，请手动选中复制下方官方链接。', url })
              return
            }
            void navigator.clipboard.writeText(url).then(
              () => setMacArchFeedback({ tone: 'success', text: '已复制官方下载链接，请粘贴到浏览器打开。', url }),
              () => setMacArchFeedback({ tone: 'warning', text: '无法写入剪贴板，请手动选中复制下方官方链接。', url }),
            )
          },
        } : undefined,
        health: {
          monitoringEnabled: form.appHealthMonitoringEnabled !== 'false',
          proactiveTipsEnabled: form.appHealthProactiveTipsEnabled !== 'false',
          saving: healthSaving,
          onMonitoringEnabledChange: (enabled) => { void handleToggleHealthSetting('appHealthMonitoringEnabled', enabled) },
          onProactiveTipsEnabledChange: (enabled) => { void handleToggleHealthSetting('appHealthProactiveTipsEnabled', enabled) },
          summary: healthSummary,
          summaryLoading: healthSummaryLoading,
          summaryError: healthSummaryError,
          onRefreshSummary: () => { void refreshHealthSummary() },
          onClearSamples: () => { void handleClearHealthSamples() },
          onOpenPerformanceFeedback: () => setHealthPreviewOpen(true),
          onOpenHealthDebug,
        },
        onCopyDiagnostics: () => {
          const report = buildDiagnosticReport({
            appVersion: runtimeSummary?.appVersion,
            isPackaged: runtimeSummary?.isPackaged,
            platform: runtimeSummary?.runtimeArch?.osPlatform ?? (navigator.platform || navigator.userAgent),
            hardwareArch: runtimeSummary?.runtimeArch?.hardwareArch,
            processArch: runtimeSummary?.runtimeArch?.processArch,
            translationStatus: runtimeSummary?.runtimeArch?.translationStatus,
            activeRoleId: form.activeRoleId,
            modelBaseUrl: primaryTestTarget?.baseUrl,
            modelName: primaryTestTarget?.model,
            webSearchProvider,
          })
          void navigator.clipboard.writeText(report).then(
            () => toast('已复制脱敏诊断信息，可直接粘贴到 GitHub Issue', 'success'),
            () => toast('复制失败，请稍后重试', 'error'),
          )
        },
        onReportIssue: () => {
          const report = buildDiagnosticReport({
            appVersion: runtimeSummary?.appVersion,
            isPackaged: runtimeSummary?.isPackaged,
            platform: runtimeSummary?.runtimeArch?.osPlatform ?? (navigator.platform || navigator.userAgent),
            hardwareArch: runtimeSummary?.runtimeArch?.hardwareArch,
            processArch: runtimeSummary?.runtimeArch?.processArch,
            translationStatus: runtimeSummary?.runtimeArch?.translationStatus,
            activeRoleId: form.activeRoleId,
            modelBaseUrl: primaryTestTarget?.baseUrl,
            modelName: primaryTestTarget?.model,
            webSearchProvider,
          })
          window.open(buildGitHubIssueUrl(report), '_blank', 'noopener,noreferrer')
        },
        modalContent: (
          <RealHealthFeedbackPreviewModal
            open={healthPreviewOpen}
            scope="last_5m"
            onClose={() => setHealthPreviewOpen(false)}
          />
        ),
      }}
    />
  )
}
