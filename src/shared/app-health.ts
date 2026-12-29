/**
 * 应用卡顿诊断与性能反馈的统一隐私白名单契约、有界阈值与固定模板渲染器。
 *
 * 背景：主进程监测服务、渲染进程遥测上报、`app_diagnostics` 工具返回、既有诊断历史统计投影
 *       与 GitHub 性能反馈草稿需要共享同一套严苛白名单与容量上限，避免任一链路夹带设备标识、
 *       角色/模型名与主机、会话、密钥、路径、堆栈、原始日志或自由文本。
 * 设计意图：用纯 TypeScript + Zod `.strict()` 集中声明所有枚举、有界数值、量化防误报/开销阈值
 *           与固定中文模板渲染器；主进程、渲染进程、Playground 候选和测试共同消费本模块。
 * 关键约束：
 * - 严禁引入任何 Node / Electron 专属依赖，确保渲染层与 Playground 可直接复用。
 * - 所有对外摘要与报告正文只由枚举和有界数字经固定模板拼接，严禁拼入任意 IPC 参数、日志或模型自由文本。
 * - GitHub 反馈目标仓库固定为 Joshuayang228/openmigo，不接受外部 URL 覆盖。
 */

import { z } from 'zod'

export const APP_HEALTH_GITHUB_REPO = 'Joshuayang228/openmigo' as const
export const APP_HEALTH_GITHUB_ISSUE_BASE = 'https://github.com/Joshuayang228/openmigo/issues/new' as const

export const APP_HEALTH_LIMITS = {
  /** 内存环形缓冲字节硬上限（1 MiB） */
  maxRingBufferBytes: 1 * 1024 * 1024,
  /** 样本最长保留时间（10 分钟） */
  maxRetentionMs: 10 * 60 * 1000,
  /** 主进程进程指标采样最小间隔硬下限（至少 2 秒） */
  minProcessSampleIntervalMs: 2_000,
  /** 主进程默认进程指标采样间隔（5 秒：在 1 分钟空闲窗口保留 12 样本，同时显著降低 Mach/OS 查询开销） */
  defaultProcessSampleIntervalMs: 5_000,
  /** 过载降级后的采样间隔（10 秒） */
  degradedProcessSampleIntervalMs: 10_000,
  /** 主进程事件循环延迟直方图采样分辨率（50ms：保留 >=100ms 阻塞捕获精度，同时将空闲 libuv 唤醒频率降至 20Hz） */
  eventLoopDelayResolutionMs: 50,
  /** 渲染进程事件按秒聚合周期（1 秒） */
  rendererBucketIntervalMs: 1_000,
  /** 渲染进程每秒最多上报 1 次 */
  rendererMaxPushPerSecond: 1,
  /** 渲染进程单次上报载荷最大字节数 */
  rendererMaxPayloadBytes: 2_048,
  /** 渲染进程单秒桶内最多保留的输入延迟 / 绘制近似样本数 */
  rendererMaxSamplesPerBucket: 16,
  /** 同一次卡顿中用户急点的去抖合并窗口（2.5 秒内归并计为 1 次独立阻塞） */
  incidentDebounceMergeMs: 2_500,
  /** 冷启动后主动提醒宽限期（8 秒，避免冷启编译期误弹提醒；冷启首击慢仍计入观察事实） */
  startupGraceMs: 8_000,
  /** 休眠唤醒 / 切回前台后的宽限期与基线重置窗口（5 秒） */
  resumeGraceMs: 5_000,
  /** 主动提醒统计滑动窗口（前台 60 秒） */
  proactiveWindowMs: 60_000,
  /** 构成严重交互阻塞的单次耗时阈值（1 秒） */
  proactiveBlockingThresholdMs: 1_000,
  /** 60 秒窗口内触发提醒的最小独立严重阻塞次数 */
  proactiveMinIncidents: 3,
  /** 严重卡顿后等待恢复的静默确认窗口（2 秒内无新阻塞才发轻提示） */
  proactiveRecoverySettleMs: 2_000,
  /** 每日卡顿主动轻提示硬上限（最多 1 次） */
  proactiveMaxPerDay: 1,
  /** 内存趋势可比空闲窗口长度（1 分钟） */
  memoryIdleWindowMs: 60_000,
  /** 连续上升可比空闲窗口数下限（至少 5 个） */
  memoryMinConsecutiveWindows: 5,
  /** 内存疑似增长最小累计增量（100 MiB） */
  memoryMinDeltaMiB: 100,
  /** 内存疑似增长最小累计百分比（20%） */
  memoryMinDeltaPercent: 20,
  /** app_diagnostics 工具返回文本最大 UTF-8 字节数（6 KiB） */
  maxToolOutputBytes: 6_144,
  /** GitHub 性能报告 Markdown 最大字符数 */
  maxReportChars: 4_000,
  /** GitHub Issue 草稿 URL 最大长度（考虑中文 UTF-8 百分号编码放大，控制在 8KB 以内，超出改为手动复制） */
  maxGitHubUrlLength: 7_500,
  /** 冻结预览有效期（5 分钟，过期强制重新预览） */
  previewTtlMs: 5 * 60 * 1000,
  /** 主进程最多同时缓存的冻结预览数量 */
  maxActivePreviews: 8,
  /** 单次采样耗时超过此值视为采样过载（25ms） */
  circuitBreakerMaxTickCostMs: 25,
  /** 连续过载达到此次数先降频，再次达到则熔断 */
  circuitBreakerConsecutiveTicks: 3,
  /** 监测开关对照：输入 P95 增量红线（10ms） */
  overheadInputP95DeltaBudgetMs: 10,
  /** 监测开关对照：空闲 CPU 均值增量红线（1 个百分点） */
  overheadIdleCpuDeltaBudgetPct: 1,
  /** 单值耗时统计最大上界（10 分钟） */
  maxDurationMs: 600_000,
  /** 慢 IPC 阈值（200ms） */
  slowIpcThresholdMs: 200,
  /** 主线程事件循环明显阻塞阈值（100ms） */
  mainLoopBlockingThresholdMs: 100,
  /** 冷启首击明显卡顿观察阈值（1,000ms） */
  coldStartFirstClickSlowMs: 1_000,
  /** 模型响应明显偏慢阈值（4,000ms） */
  slowModelResponseThresholdMs: 4_000,
  /** 渲染进程输入延迟明显偏慢观察阈值（200ms） */
  slowInputDelayThresholdMs: 200,
  /** 单次长任务观察阈值（50ms） */
  longTaskThresholdMs: 50,
} as const

export const APP_HEALTH_SCOPES = ['last_incident', 'last_2m', 'last_5m', 'last_10m'] as const
export type AppHealthScope = typeof APP_HEALTH_SCOPES[number]

export const APP_HEALTH_PLATFORMS = ['darwin', 'win32', 'linux', 'unknown'] as const
export type AppHealthPlatform = typeof APP_HEALTH_PLATFORMS[number]

export const APP_HEALTH_ARCHES = ['arm64', 'x64', 'ia32', 'unknown'] as const
export type AppHealthArch = typeof APP_HEALTH_ARCHES[number]

export const APP_HEALTH_TRANSLATION_STATUSES = ['native', 'rosetta2', 'wow64', 'unknown'] as const
export type AppHealthTranslationStatus = typeof APP_HEALTH_TRANSLATION_STATUSES[number]

export const APP_HEALTH_GPU_STATUSES = [
  'enabled',
  'disabled_software',
  'disabled_off',
  'unavailable_off',
  'unknown',
] as const
export type AppHealthGpuStatus = typeof APP_HEALTH_GPU_STATUSES[number]

export const APP_HEALTH_STARTUP_STAGES = [
  'boot',
  'imports_done',
  'tools_ready',
  'window_shown',
  'ready',
  'unknown',
] as const
export type AppHealthStartupStage = typeof APP_HEALTH_STARTUP_STAGES[number]

export const APP_HEALTH_MONITOR_STATUSES = [
  'active',
  'disabled',
  'circuit_open',
  'insufficient_data',
] as const
export type AppHealthMonitorStatus = typeof APP_HEALTH_MONITOR_STATUSES[number]

export const APP_HEALTH_PROCESS_CATEGORIES = [
  'browser',
  'renderer',
  'gpu',
  'utility',
  'other',
] as const
export type AppHealthProcessCategory = typeof APP_HEALTH_PROCESS_CATEGORIES[number]

export const APP_HEALTH_IPC_CATEGORIES = [
  'session_io',
  'settings_io',
  'companion_read',
  'workspace_io',
  'chat_control',
  'debug_query',
  'other_whitelisted',
] as const
export type AppHealthIpcCategory = typeof APP_HEALTH_IPC_CATEGORIES[number]

/**
 * 明确排除的高频流式与诊断自循环 IPC 频道。
 * 这些频道绝不进入打点白名单，防止流式输出或诊断上报产生观察者效应与额外分配。
 */
export const APP_HEALTH_EXCLUDED_STREAM_CHANNELS: ReadonlySet<string> = new Set([
  'chat:event',
  'terminal:output',
  'terminal:exit',
  'debug:llm-call-event',
  'debug:eval-run-event',
  'debug:eval-unified-progress',
  'health:report-renderer-metrics',
  'health:proactive-reminder',
  'health:acknowledge-reminder',
  'health:get-summary',
  'health:prepare-feedback-preview',
  'health:open-feedback-draft',
  'health:clear-samples',
])

/**
 * 允许统计耗时与次数的白名单 IPC 频道到抽象类别的映射。
 * 绝不向外暴露原始频道名或任何调用参数。
 */
export const APP_HEALTH_IPC_WHITELIST: Readonly<Record<string, AppHealthIpcCategory>> = {
  'session:list': 'session_io',
  'session:get': 'session_io',
  'session:getMessagesPage': 'session_io',
  'session:create': 'session_io',
  'session:delete': 'session_io',
  'session:fork': 'session_io',
  'settings:get': 'settings_io',
  'settings:set': 'settings_io',
  'settings:get-runtime-summary': 'settings_io',
  'settings:save-model-configuration': 'settings_io',
  'companion:get-active': 'companion_read',
  'companion:get-moments': 'companion_read',
  'companion:get-assets': 'companion_read',
  'companion:get-contacts': 'companion_read',
  'companion:get-role-visuals': 'companion_read',
  'companion:get-today-timeline': 'companion_read',
  'project:readFile': 'workspace_io',
  'project:writeFile': 'workspace_io',
  'project:listFiles': 'workspace_io',
  'project:saveSpreadsheetCells': 'workspace_io',
  'chat:send': 'chat_control',
  'chat:compact': 'chat_control',
  'chat:abort': 'chat_control',
  'debug:system-info': 'debug_query',
  'debug:traces': 'debug_query',
  'debug:history-query': 'debug_query',
}

export const APP_HEALTH_MEMORY_TREND_STATUSES = [
  'stable',
  'suspected_growth',
  'insufficient_data',
  'reset',
] as const
export type AppHealthMemoryTrendStatus = typeof APP_HEALTH_MEMORY_TREND_STATUSES[number]

export const APP_HEALTH_SEVERITY_LEVELS = [
  'normal',
  'insufficient_data',
  'degraded',
  'severe',
] as const
export type AppHealthSeverity = typeof APP_HEALTH_SEVERITY_LEVELS[number]

export const APP_HEALTH_FACT_CODES = [
  'monitoring_disabled',
  'monitoring_circuit_open',
  'no_recent_blocking',
  'main_loop_blocking_observed',
  'renderer_long_tasks_observed',
  'renderer_input_blocking_observed',
  'cold_start_first_click_slow',
  'slow_ipc_observed',
  'gpu_software_compositing',
  'rosetta_translation_active',
  'memory_suspected_growth',
  'memory_spike_recovered',
  'model_response_slow_ui_responsive',
] as const
export type AppHealthFactCode = typeof APP_HEALTH_FACT_CODES[number]

export const APP_HEALTH_CAUSE_CODES = [
  'main_thread_contention',
  'renderer_main_thread_busy',
  'ipc_roundtrip_wait',
  'gpu_software_fallback',
  'rosetta_arch_mismatch',
  'memory_growth_unproven_leak',
  'model_slow_not_ui_freeze',
  'insufficient_evidence_to_locate',
] as const
export type AppHealthCauseCode = typeof APP_HEALTH_CAUSE_CODES[number]

export const APP_HEALTH_MISSING_EVIDENCE_CODES = [
  'early_startup_gap',
  'renderer_capability_unavailable',
  'insufficient_idle_memory_windows',
  'baseline_recently_reset',
  'history_projection_unavailable',
  'monitoring_paused_or_disabled',
  'crash_context_unavailable',
] as const
export type AppHealthMissingEvidenceCode = typeof APP_HEALTH_MISSING_EVIDENCE_CODES[number]

export const APP_HEALTH_SUGGESTION_CODES = [
  'wait_and_collect_more_samples',
  'use_native_arm64_build',
  'check_gpu_acceleration',
  'check_model_endpoint_latency',
  'close_heavy_workspace_preview',
  'restart_app_if_memory_keeps_rising',
  'share_sanitized_github_report',
  'enable_monitoring_to_diagnose',
] as const
export type AppHealthSuggestionCode = typeof APP_HEALTH_SUGGESTION_CODES[number]

export const APP_DIAGNOSTICS_FIRST_USE_CONSENT_NOTICE =
  '即将读取脱敏后的本地应用性能摘要（仅包含版本、系统大版本、架构与性能分位数等枚举与数值，不含对话正文、密钥、路径、堆栈或原始日志）。该摘要会进入当前模型请求并随本次对话历史保存在本地；你也可以随时在本地设置或 Debug 页面直接查看而无需发给模型。' as const

export const APP_HEALTH_GITHUB_DISCLOSURE =
  '确认后将使用系统浏览器打开 GitHub Issue 草稿页，以下严格脱敏的性能摘要会随草稿带入 GitHub；应用不会自动提交，请在浏览器中审阅并手动决定是否公开提交。' as const

const safeVersionSchema = z.union([
  z.literal('unknown'),
  z.string().regex(/^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}(?:[-+][0-9A-Za-z.-]{1,24})?$/),
])

const safeOsMajorSchema = z.union([
  z.literal('unknown'),
  z.string().regex(/^[0-9]{1,3}(?:\.[0-9]{1,2})?$/),
])

const boundedDurationSchema = z.number().finite().min(0).max(APP_HEALTH_LIMITS.maxDurationMs)
const boundedCountSchema = z.number().int().min(0).max(1_000_000)
const boundedCpuSchema = z.number().finite().min(0).max(1_600)
const boundedMemoryMiBSchema = z.number().finite().min(0).max(262_144)

export const rendererHealthBucketSchema = z.object({
  /** 相对于渲染进程启动的单调秒桶或递增序号，仅用于聚合排序 */
  bucketTsMs: z.number().finite().min(0).max(9_000_000_000_000),
  durationMs: z.number().int().min(200).max(10_000),
  longTaskCount: z.number().int().min(0).max(500),
  longTaskMaxMs: boundedDurationSchema,
  longTaskTotalMs: boundedDurationSchema,
  inputDelaySamplesMs: z.array(boundedDurationSchema).max(APP_HEALTH_LIMITS.rendererMaxSamplesPerBucket),
  paintDelaySamplesMs: z.array(boundedDurationSchema).max(APP_HEALTH_LIMITS.rendererMaxSamplesPerBucket),
  firstClickAfterReadyMs: boundedDurationSchema.nullable().optional(),
  userTyping: z.boolean(),
  capabilityAvailable: z.boolean(),
  visible: z.boolean(),
}).strict()

export type RendererHealthBucket = z.infer<typeof rendererHealthBucketSchema>

export const processMetricSummarySchema = z.object({
  category: z.enum(APP_HEALTH_PROCESS_CATEGORIES),
  sampleCount: boundedCountSchema,
  cpuPercentP50: boundedCpuSchema.nullable(),
  cpuPercentP95: boundedCpuSchema.nullable(),
  cpuPercentMax: boundedCpuSchema.nullable(),
  memoryMiBP50: boundedMemoryMiBSchema.nullable(),
  memoryMiBP95: boundedMemoryMiBSchema.nullable(),
  memoryMiBMax: boundedMemoryMiBSchema.nullable(),
}).strict()

export type ProcessMetricSummary = z.infer<typeof processMetricSummarySchema>

export const ipcCategoryMetricSchema = z.object({
  category: z.enum(APP_HEALTH_IPC_CATEGORIES),
  count: boundedCountSchema,
  durationP50Ms: boundedDurationSchema.nullable(),
  durationP95Ms: boundedDurationSchema.nullable(),
  durationMaxMs: boundedDurationSchema.nullable(),
  slowCount: boundedCountSchema,
}).strict()

export type IpcCategoryMetric = z.infer<typeof ipcCategoryMetricSchema>

export const diagnosticHistoryProjectionSchema = z.object({
  state: z.enum(['ready', 'unavailable']),
  windowSec: z.number().int().min(0).max(600),
  llmRequestCount: boundedCountSchema,
  llmErrorCount: boundedCountSchema,
  llmDurationP50Ms: boundedDurationSchema.nullable(),
  llmDurationP95Ms: boundedDurationSchema.nullable(),
  toolCallCount: boundedCountSchema,
  toolErrorCount: boundedCountSchema,
  toolDurationP95Ms: boundedDurationSchema.nullable(),
  compressCount: boundedCountSchema,
}).strict()

export type DiagnosticHistoryStatProjection = z.infer<typeof diagnosticHistoryProjectionSchema>

export const memoryTrendSummarySchema = z.object({
  status: z.enum(APP_HEALTH_MEMORY_TREND_STATUSES),
  comparableIdleWindows: z.number().int().min(0).max(60),
  firstMedianMiB: boundedMemoryMiBSchema.nullable(),
  latestMedianMiB: boundedMemoryMiBSchema.nullable(),
  deltaMiB: z.number().finite().min(-262_144).max(262_144).nullable(),
  deltaPercent: z.number().finite().min(-100).max(10_000).nullable(),
}).strict()

export type MemoryTrendSummary = z.infer<typeof memoryTrendSummarySchema>

export const appHealthObservedFactSchema = z.object({
  code: z.enum(APP_HEALTH_FACT_CODES),
  count: boundedCountSchema.optional(),
  durationMs: boundedDurationSchema.optional(),
  deltaMiB: boundedMemoryMiBSchema.optional(),
  deltaPercent: z.number().finite().min(0).max(10_000).optional(),
}).strict()

export type AppHealthObservedFact = z.infer<typeof appHealthObservedFactSchema>

export const appHealthPossibleCauseSchema = z.object({
  code: z.enum(APP_HEALTH_CAUSE_CODES),
  relation: z.enum(['correlated', 'suspected']),
  confidence: z.enum(['low', 'medium']),
}).strict()

export type AppHealthPossibleCause = z.infer<typeof appHealthPossibleCauseSchema>

export const appHealthSummarySchema = z.object({
  schemaVersion: z.literal(1),
  scope: z.enum(APP_HEALTH_SCOPES),
  monitoringStatus: z.enum(APP_HEALTH_MONITOR_STATUSES),
  severity: z.enum(APP_HEALTH_SEVERITY_LEVELS),
  relativeWindowSec: z.number().int().min(0).max(600),
  appVersion: safeVersionSchema,
  osPlatform: z.enum(APP_HEALTH_PLATFORMS),
  osMajorVersion: safeOsMajorSchema,
  hardwareArch: z.enum(APP_HEALTH_ARCHES).default('unknown'),
  processArch: z.enum(APP_HEALTH_ARCHES),
  translationStatus: z.enum(APP_HEALTH_TRANSLATION_STATUSES),
  gpuCompositing: z.enum(APP_HEALTH_GPU_STATUSES),
  startupStage: z.enum(APP_HEALTH_STARTUP_STAGES),
  uncoveredStartupWindowMs: boundedDurationSchema.nullable(),
  processMetrics: z.array(processMetricSummarySchema).max(APP_HEALTH_PROCESS_CATEGORIES.length),
  mainEventLoop: z.object({
    lagP50Ms: boundedDurationSchema.nullable(),
    lagP95Ms: boundedDurationSchema.nullable(),
    lagMaxMs: boundedDurationSchema.nullable(),
    blockingEventCount: boundedCountSchema,
  }).strict(),
  rendererMetrics: z.object({
    capabilityAvailable: z.boolean(),
    longTaskCount: boundedCountSchema,
    longTaskP95Ms: boundedDurationSchema.nullable(),
    longTaskMaxMs: boundedDurationSchema.nullable(),
    inputDelayP50Ms: boundedDurationSchema.nullable(),
    inputDelayP95Ms: boundedDurationSchema.nullable(),
    inputDelayMaxMs: boundedDurationSchema.nullable(),
    paintDelayP95Ms: boundedDurationSchema.nullable(),
    blockingIncidentCount: boundedCountSchema,
    coldStartFirstClickMs: boundedDurationSchema.nullable(),
  }).strict(),
  ipcMetrics: z.array(ipcCategoryMetricSchema).max(APP_HEALTH_IPC_CATEGORIES.length),
  historyProjection: diagnosticHistoryProjectionSchema,
  memoryTrend: memoryTrendSummarySchema,
  diagnosis: z.object({
    observedFacts: z.array(appHealthObservedFactSchema).max(16),
    possibleCauses: z.array(appHealthPossibleCauseSchema).max(8),
    missingEvidence: z.array(z.enum(APP_HEALTH_MISSING_EVIDENCE_CODES)).max(8),
    suggestions: z.array(z.enum(APP_HEALTH_SUGGESTION_CODES)).max(8),
  }).strict(),
  bufferStats: z.object({
    usedBytes: z.number().int().min(0).max(APP_HEALTH_LIMITS.maxRingBufferBytes),
    maxBytes: z.literal(APP_HEALTH_LIMITS.maxRingBufferBytes),
    sampleCount: boundedCountSchema,
    evictedCount: boundedCountSchema,
    sampleIntervalMs: z.number().int().min(APP_HEALTH_LIMITS.minProcessSampleIntervalMs).max(60_000),
  }).strict(),
}).strict()

export type AppHealthSummary = z.infer<typeof appHealthSummarySchema>

export const frozenFeedbackPreviewSchema = z.object({
  previewId: z.string().regex(/^[a-zA-Z0-9_-]{8,80}$/),
  fingerprint: z.string().regex(/^[a-f0-9]{16,64}$/),
  generatedAt: z.number().int().min(0),
  expiresAt: z.number().int().min(0),
  targetRepo: z.literal(APP_HEALTH_GITHUB_REPO),
  disclosure: z.literal(APP_HEALTH_GITHUB_DISCLOSURE),
  summary: appHealthSummarySchema,
  markdown: z.string().min(1).max(APP_HEALTH_LIMITS.maxReportChars),
  githubUrl: z.string().max(APP_HEALTH_LIMITS.maxGitHubUrlLength).nullable(),
  urlTooLong: z.boolean(),
}).strict()

export type FrozenFeedbackPreview = z.infer<typeof frozenFeedbackPreviewSchema>

export const openFeedbackDraftInputSchema = z.object({
  previewId: z.string().regex(/^[a-zA-Z0-9_-]{8,80}$/),
  fingerprint: z.string().regex(/^[a-f0-9]{16,64}$/),
}).strict()

export type OpenFeedbackDraftInput = z.infer<typeof openFeedbackDraftInputSchema>

export interface OpenFeedbackDraftResult {
  ok: boolean
  opened?: boolean
  status: 'opened_draft' | 'expired' | 'not_found' | 'fingerprint_mismatch' | 'url_too_long' | 'open_failed' | 'invalid_input'
  message: string
  fallbackCopyAvailable: boolean
}

export interface AppHealthProactiveReminderPayload {
  attemptId: string
  receiptToken: string
  roleId: string
  severity: 'severe'
  incidentCount: number
  windowSec: number
  maxBlockingMs: number
  headline: string
  factSummary: string
  createdAt: number
}

export const healthReminderReceiptSchema = z.object({
  attemptId: z.string().regex(/^health-[a-zA-Z0-9_-]{8,64}$/),
  receiptToken: z.string().regex(/^[a-zA-Z0-9_-]{8,80}$/),
  action: z.enum(['presented', 'dismissed', 'opened_report']),
}).strict()

export type HealthReminderReceipt = z.infer<typeof healthReminderReceiptSchema>

export function normalizeAppVersion(raw: unknown): AppHealthSummary['appVersion'] {
  if (typeof raw !== 'string') return 'unknown'
  const trimmed = raw.trim().replace(/^v/i, '')
  const parsed = safeVersionSchema.safeParse(trimmed)
  return parsed.success ? parsed.data : 'unknown'
}

export function normalizeOsPlatform(raw: unknown): AppHealthPlatform {
  if (raw === 'darwin' || raw === 'win32' || raw === 'linux') return raw
  return 'unknown'
}

export function normalizeOsMajorVersion(raw: unknown): AppHealthSummary['osMajorVersion'] {
  if (typeof raw !== 'string') return 'unknown'
  const match = /^(\d{1,3}(?:\.\d{1,2})?)/.exec(raw.trim())
  if (!match) return 'unknown'
  const parsed = safeOsMajorSchema.safeParse(match[1])
  return parsed.success ? parsed.data : 'unknown'
}

export function normalizeProcessArch(raw: unknown): AppHealthArch {
  if (raw === 'arm64' || raw === 'x64' || raw === 'ia32') return raw
  return 'unknown'
}

export function normalizeGpuCompositing(raw: unknown): AppHealthGpuStatus {
  if (typeof raw !== 'string') return 'unknown'
  const lower = raw.trim().toLowerCase()
  if (lower === 'enabled' || lower === 'enabled_force' || lower === 'enabled_on') return 'enabled'
  if (lower.includes('software')) return 'disabled_software'
  if (lower === 'disabled_off' || lower === 'disabled_off_ok') return 'disabled_off'
  if (lower === 'unavailable_off' || lower === 'unavailable_off_ok') return 'unavailable_off'
  return 'unknown'
}

export function resolveWhitelistedIpcCategory(channel: string): AppHealthIpcCategory | null {
  if (!channel || APP_HEALTH_EXCLUDED_STREAM_CHANNELS.has(channel)) return null
  return APP_HEALTH_IPC_WHITELIST[channel] ?? null
}

export function isAllowedPerformanceIssueUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > APP_HEALTH_LIMITS.maxGitHubUrlLength) {
    return false
  }
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false
    if (parsed.origin !== 'https://github.com') return false
    if (parsed.pathname !== `/${APP_HEALTH_GITHUB_REPO}/issues/new`) return false
    return true
  } catch {
    return false
  }
}

const PLATFORM_LABELS: Record<AppHealthPlatform, string> = {
  darwin: 'macOS',
  win32: 'Windows',
  linux: 'Linux',
  unknown: '未知系统',
}

const ARCH_LABELS: Record<AppHealthArch, string> = {
  arm64: 'arm64',
  x64: 'x64',
  ia32: 'ia32',
  unknown: '未知架构',
}

const TRANSLATION_LABELS: Record<AppHealthTranslationStatus, string> = {
  native: '原生运行',
  rosetta2: 'Rosetta 2 转译',
  wow64: 'WoW64 转译',
  unknown: '未知',
}

const GPU_LABELS: Record<AppHealthGpuStatus, string> = {
  enabled: '硬件合成已启用',
  disabled_software: '软件合成（GPU 降级）',
  disabled_off: '合成已禁用',
  unavailable_off: 'GPU 不可用',
  unknown: '未知',
}

const STARTUP_STAGE_LABELS: Record<AppHealthStartupStage, string> = {
  boot: '进程刚启动',
  imports_done: '主进程模块载入完成',
  tools_ready: '工具与服务已初始化',
  window_shown: '主窗口已显示',
  ready: '应用就绪',
  unknown: '未知',
}

const SCOPE_LABELS: Record<AppHealthScope, string> = {
  last_incident: '最近一次异常窗口',
  last_2m: '最近 2 分钟',
  last_5m: '最近 5 分钟',
  last_10m: '最近 10 分钟',
}

const PROCESS_LABELS: Record<AppHealthProcessCategory, string> = {
  browser: '主进程',
  renderer: '渲染进程',
  gpu: 'GPU 进程',
  utility: '辅助进程',
  other: '其他进程',
}

const IPC_CATEGORY_LABELS: Record<AppHealthIpcCategory, string> = {
  session_io: '会话读写',
  settings_io: '设置读写',
  companion_read: '伙伴只读查询',
  workspace_io: '工作区文件读写',
  chat_control: '对话控制',
  debug_query: '诊断查询',
  other_whitelisted: '其他受控通道',
}

const MONITOR_STATUS_LABELS: Record<AppHealthMonitorStatus, string> = {
  active: '正常运行',
  disabled: '已关闭（样本已清空）',
  circuit_open: '已触发过载保护并暂停采样',
  insufficient_data: '样本尚不足',
}

const MEMORY_TREND_LABELS: Record<AppHealthMemoryTrendStatus, string> = {
  stable: '平稳',
  suspected_growth: '连续多窗口疑似增长（不可直接证明对象泄漏）',
  insufficient_data: '空闲窗口样本不足',
  reset: '切角或恢复前台后已重置基线',
}

function fmtMs(value: number | null): string {
  return value === null ? '未知' : `${Math.round(value)} ms`
}

function fmtPct(value: number | null): string {
  return value === null ? '未知' : `${Math.round(value * 10) / 10}%`
}

function fmtMiB(value: number | null): string {
  return value === null ? '未知' : `${Math.round(value)} MiB`
}

export function renderFactText(fact: AppHealthObservedFact): string {
  switch (fact.code) {
    case 'monitoring_disabled':
      return '本地性能监测当前已关闭，未保留运行样本。'
    case 'monitoring_circuit_open':
      return '本地监测因采样耗时超预算已自动降级熔断，保护界面零干扰。'
    case 'no_recent_blocking':
      return '所选窗口内未观察到 1 秒以上的界面交互阻塞或主线程长阻塞。'
    case 'main_loop_blocking_observed':
      return `主进程事件循环出现 ${fact.count ?? 0} 次明显阻塞，峰值延迟 ${fmtMs(fact.durationMs ?? null)}。`
    case 'renderer_long_tasks_observed':
      return `渲染进程记录到 ${fact.count ?? 0} 次长任务，最长 ${fmtMs(fact.durationMs ?? null)}。`
    case 'renderer_input_blocking_observed':
      return `前台交互出现 ${fact.count ?? 0} 次独立阻塞，峰值输入延迟 ${fmtMs(fact.durationMs ?? null)}。`
    case 'cold_start_first_click_slow':
      return `冷启动就绪后的首次输入点击响应较慢，耗时约 ${fmtMs(fact.durationMs ?? null)}。`
    case 'slow_ipc_observed':
      return `受控白名单 IPC 出现 ${fact.count ?? 0} 次慢调用，峰值耗时 ${fmtMs(fact.durationMs ?? null)}。`
    case 'gpu_software_compositing':
      return '当前 GPU 处于软件合成或禁用状态。'
    case 'rosetta_translation_active':
      return '当前进程运行在转译层（Rosetta 2 / WoW64）下，而非原生架构。'
    case 'memory_suspected_growth':
      return `在多个可比前台空闲窗口中内存持续上升，累计增长约 ${fmtMiB(fact.deltaMiB ?? null)}（+${Math.round(fact.deltaPercent ?? 0)}%）。`
    case 'memory_spike_recovered':
      return '观察到单次内存高峰但后续已回落，未构成持续增长趋势。'
    case 'model_response_slow_ui_responsive':
      return `近期模型请求 P95 耗时约 ${fmtMs(fact.durationMs ?? null)}，同时界面事件循环与交互延迟保持正常。`
  }
}

export function renderCauseText(cause: AppHealthPossibleCause): string {
  const rel = cause.relation === 'correlated' ? '时间相关，尚不能直接认定因果' : '存在疑似关联'
  switch (cause.code) {
    case 'main_thread_contention':
      return `主进程事件循环繁忙或同步任务竞争（${rel}）。`
    case 'renderer_main_thread_busy':
      return `渲染进程主线程长任务占用交互帧（${rel}）。`
    case 'ipc_roundtrip_wait':
      return `白名单 IPC 往返等待与界面卡顿时间重合（${rel}）。`
    case 'gpu_software_fallback':
      return `GPU 软件合成可能放大绘制与首帧输入延迟（${rel}）。`
    case 'rosetta_arch_mismatch':
      return `在 Apple Silicon 上运行转译架构包可能增加启动与交互开销（${rel}）。`
    case 'memory_growth_unproven_leak':
      return `空闲窗口内存呈持续上升趋势，但采样本身不能证明存在对象泄漏（${rel}）。`
    case 'model_slow_not_ui_freeze':
      return `当前慢感更可能来自远端模型响应等待，而非本地界面卡死（${rel}）。`
    case 'insufficient_evidence_to_locate':
      return '当前可核实证据不足，无法定位具体卡顿原因。'
  }
}

export function renderMissingEvidenceText(code: AppHealthMissingEvidenceCode): string {
  switch (code) {
    case 'early_startup_gap':
      return '应用启动最早期尚未挂载采样器，无法覆盖该段启动耗时。'
    case 'renderer_capability_unavailable':
      return '当前渲染环境缺少部分 PerformanceObserver 指标能力，相关分位标为未知。'
    case 'insufficient_idle_memory_windows':
      return '尚未集齐至少 5 个间隔 1 分钟的同角色同负载前台空闲窗口，无法判断内存趋势。'
    case 'baseline_recently_reset':
      return '系统休眠唤醒、窗口切后台或切换角色后已重置基线，先前窗口不参与比较。'
    case 'history_projection_unavailable':
      return '诊断历史统计投影暂不可用，未纳入模型/工具耗时分位对照。'
    case 'monitoring_paused_or_disabled':
      return '本地监测已关闭或因过载保护暂停，当前无连续采样。'
    case 'crash_context_unavailable':
      return '内存环形缓冲在进程退出或崩溃时会清空，无法还原崩溃瞬间现场。'
  }
}

export function renderSuggestionText(code: AppHealthSuggestionCode): string {
  switch (code) {
    case 'wait_and_collect_more_samples':
      return '可继续正常使用几分钟待样本充足后再复查，避免依据瞬时抖动误判。'
    case 'use_native_arm64_build':
      return '建议确认安装与本机芯片匹配的原生 arm64 安装包，避免长期运行在 Rosetta 2 下。'
    case 'check_gpu_acceleration':
      return '可检查系统硬件加速或图形驱动状态，软件合成会明显增加界面渲染开销。'
    case 'check_model_endpoint_latency':
      return '界面本身未卡死，建议检查模型服务网络延迟或切换响应更快的模型路由。'
    case 'close_heavy_workspace_preview':
      return '如工作区同时打开大型预览或高频面板，可先关闭闲置标签页观察交互是否恢复。'
    case 'restart_app_if_memory_keeps_rising':
      return '若内存持续上升且体感变慢，可先重启应用释放内存，并附上脱敏报告反馈排查。'
    case 'share_sanitized_github_report':
      return '可在审阅脱敏预览后复制报告，或在浏览器打开 GitHub Issue 草稿手动提交。'
    case 'enable_monitoring_to_diagnose':
      return '如需排查卡顿，请先在设置中开启本地性能监测后再复现一次。'
  }
}

/**
 * 按严格白名单与固定中文模板生成 `app_diagnostics` 工具文本输出。
 *
 * 背景：模型请求与聊天历史会持久化工具返回，绝不能输出无界内容或任何自由文本字段。
 * 设计意图：先通过 Zod 严格校验输入，再以固定模板渲染观察事实、可能原因、缺失证据与建议，
 *           最后按 UTF-8 字节上限兜底截断。
 * 关键约束：总长度严格不超过 `APP_HEALTH_LIMITS.maxToolOutputBytes`。
 */
export function formatAppHealthToolText(rawSummary: AppHealthSummary): string {
  const summary = appHealthSummarySchema.parse(rawSummary)
  const lines: string[] = [
    `【应用本地性能诊断摘要（已严格脱敏 · ${SCOPE_LABELS[summary.scope]}）】`,
    `- 监测状态：${MONITOR_STATUS_LABELS[summary.monitoringStatus]}（统计窗口约 ${summary.relativeWindowSec} 秒，启动阶段：${STARTUP_STAGE_LABELS[summary.startupStage]}）`,
    `- 运行环境：OpenMigo v${summary.appVersion} | ${PLATFORM_LABELS[summary.osPlatform]} ${summary.osMajorVersion} | 硬件架构：${ARCH_LABELS[summary.hardwareArch]} | 运行架构：${ARCH_LABELS[summary.processArch]} | 转译状态：${TRANSLATION_LABELS[summary.translationStatus]} | GPU：${GPU_LABELS[summary.gpuCompositing]}`,
    `- 启动前段未覆盖：${summary.uncoveredStartupWindowMs === null ? '未知' : `约 ${Math.round(summary.uncoveredStartupWindowMs)} ms`}`,
    `- 主线程事件循环：P50 ${fmtMs(summary.mainEventLoop.lagP50Ms)} / P95 ${fmtMs(summary.mainEventLoop.lagP95Ms)} / 峰值 ${fmtMs(summary.mainEventLoop.lagMaxMs)}，阻塞 ${summary.mainEventLoop.blockingEventCount} 次`,
    `- 渲染交互指标：长任务 ${summary.rendererMetrics.longTaskCount} 次（峰值 ${fmtMs(summary.rendererMetrics.longTaskMaxMs)}），输入延迟 P50 ${fmtMs(summary.rendererMetrics.inputDelayP50Ms)} / P95 ${fmtMs(summary.rendererMetrics.inputDelayP95Ms)} / 峰值 ${fmtMs(summary.rendererMetrics.inputDelayMaxMs)}，后续绘制近似 P95 ${fmtMs(summary.rendererMetrics.paintDelayP95Ms)}，独立严重阻塞 ${summary.rendererMetrics.blockingIncidentCount} 次`,
    `- 内存趋势：${MEMORY_TREND_LABELS[summary.memoryTrend.status]}（可比空闲窗口 ${summary.memoryTrend.comparableIdleWindows} 个）`,
  ]

  if (summary.processMetrics.length > 0) {
    lines.push('- 进程资源分位：')
    for (const proc of summary.processMetrics) {
      lines.push(`  · ${PROCESS_LABELS[proc.category]}（${proc.sampleCount} 样本）：CPU P50 ${fmtPct(proc.cpuPercentP50)} / P95 ${fmtPct(proc.cpuPercentP95)}，内存 P50 ${fmtMiB(proc.memoryMiBP50)} / P95 ${fmtMiB(proc.memoryMiBP95)}`)
    }
  }

  if (summary.ipcMetrics.length > 0) {
    lines.push('- 白名单 IPC 类别统计：')
    for (const ipc of summary.ipcMetrics) {
      lines.push(`  · ${IPC_CATEGORY_LABELS[ipc.category]}：${ipc.count} 次，P95 ${fmtMs(ipc.durationP95Ms)}，峰值 ${fmtMs(ipc.durationMaxMs)}，慢调用 ${ipc.slowCount} 次`)
    }
  }

  if (summary.historyProjection.state === 'ready') {
    lines.push(
      `- 诊断历史统计投影（近 ${summary.historyProjection.windowSec} 秒）：模型请求 ${summary.historyProjection.llmRequestCount} 次（错误 ${summary.historyProjection.llmErrorCount}，P95 ${fmtMs(summary.historyProjection.llmDurationP95Ms)}），工具执行 ${summary.historyProjection.toolCallCount} 次（错误 ${summary.historyProjection.toolErrorCount}，P95 ${fmtMs(summary.historyProjection.toolDurationP95Ms)}），上下文压缩 ${summary.historyProjection.compressCount} 次`,
    )
  }

  lines.push('', '### 观察事实')
  for (const fact of summary.diagnosis.observedFacts) {
    lines.push(`- ${renderFactText(fact)}`)
  }

  lines.push('', '### 可能原因（时间重合仅表示相关，非直接因果）')
  for (const cause of summary.diagnosis.possibleCauses) {
    lines.push(`- ${renderCauseText(cause)}`)
  }

  if (summary.diagnosis.missingEvidence.length > 0) {
    lines.push('', '### 缺失证据与边界')
    for (const item of summary.diagnosis.missingEvidence) {
      lines.push(`- ${renderMissingEvidenceText(item)}`)
    }
  }

  if (summary.diagnosis.suggestions.length > 0) {
    lines.push('', '### 建议')
    for (const item of summary.diagnosis.suggestions) {
      lines.push(`- ${renderSuggestionText(item)}`)
    }
  }

  return truncateUtf8(lines.join('\n'), APP_HEALTH_LIMITS.maxToolOutputBytes)
}

/**
 * 构造用于复制或 GitHub Issue 草稿的严格脱敏 Markdown 性能报告。
 *
 * 关键约束：绝不包含设备标识、角色标识、模型名与主机、会话、密钥、路径、堆栈或原始日志。
 */
export function formatPerformanceFeedbackMarkdown(rawSummary: AppHealthSummary): string {
  const summary = appHealthSummarySchema.parse(rawSummary)
  const lines: string[] = [
    '### OpenMigo 性能诊断报告（严格白名单脱敏）',
    `- **应用版本**：v${summary.appVersion}`,
    `- **系统平台**：${PLATFORM_LABELS[summary.osPlatform]} ${summary.osMajorVersion}`,
    `- **硬件架构**：${ARCH_LABELS[summary.hardwareArch]}`,
    `- **运行架构**：${ARCH_LABELS[summary.processArch]}`,
    `- **转译状态**：${TRANSLATION_LABELS[summary.translationStatus]}`,
    `- **GPU 合成状态**：${GPU_LABELS[summary.gpuCompositing]}`,
    `- **统计范围**：${SCOPE_LABELS[summary.scope]}（约 ${summary.relativeWindowSec} 秒，启动阶段：${STARTUP_STAGE_LABELS[summary.startupStage]}，启动前段未覆盖：${fmtMs(summary.uncoveredStartupWindowMs)}）`,
    `- **监测状态**：${MONITOR_STATUS_LABELS[summary.monitoringStatus]}`,
    '',
    '#### 关键指标分位',
    `- **主线程事件循环延迟**：P50 ${fmtMs(summary.mainEventLoop.lagP50Ms)} / P95 ${fmtMs(summary.mainEventLoop.lagP95Ms)} / Max ${fmtMs(summary.mainEventLoop.lagMaxMs)}（阻塞 ${summary.mainEventLoop.blockingEventCount} 次）`,
    `- **渲染长任务与输入延迟**：长任务 ${summary.rendererMetrics.longTaskCount} 次（Max ${fmtMs(summary.rendererMetrics.longTaskMaxMs)}）；输入延迟 P50 ${fmtMs(summary.rendererMetrics.inputDelayP50Ms)} / P95 ${fmtMs(summary.rendererMetrics.inputDelayP95Ms)} / Max ${fmtMs(summary.rendererMetrics.inputDelayMaxMs)}；后续绘制近似 P95 ${fmtMs(summary.rendererMetrics.paintDelayP95Ms)}；独立阻塞 ${summary.rendererMetrics.blockingIncidentCount} 次`,
    `- **内存趋势**：${MEMORY_TREND_LABELS[summary.memoryTrend.status]}（可比空闲窗口 ${summary.memoryTrend.comparableIdleWindows} 个）`,
  ]

  if (summary.processMetrics.length > 0) {
    lines.push('', '#### 进程资源')
    for (const proc of summary.processMetrics) {
      lines.push(`- ${PROCESS_LABELS[proc.category]}：CPU P50 ${fmtPct(proc.cpuPercentP50)} / P95 ${fmtPct(proc.cpuPercentP95)}，内存 P50 ${fmtMiB(proc.memoryMiBP50)} / P95 ${fmtMiB(proc.memoryMiBP95)}（${proc.sampleCount} 样本）`)
    }
  }

  if (summary.ipcMetrics.length > 0) {
    lines.push('', '#### 受控 IPC 类别')
    for (const ipc of summary.ipcMetrics) {
      lines.push(`- ${IPC_CATEGORY_LABELS[ipc.category]}：${ipc.count} 次，P95 ${fmtMs(ipc.durationP95Ms)}，Max ${fmtMs(ipc.durationMaxMs)}（慢调用 ${ipc.slowCount} 次）`)
    }
  }

  lines.push('', '#### 观察事实')
  for (const fact of summary.diagnosis.observedFacts) {
    lines.push(`- ${renderFactText(fact)}`)
  }

  lines.push('', '#### 可能原因（仅表相关）')
  for (const cause of summary.diagnosis.possibleCauses) {
    lines.push(`- ${renderCauseText(cause)}`)
  }

  if (summary.diagnosis.missingEvidence.length > 0) {
    lines.push('', '#### 缺失证据与采集边界')
    for (const item of summary.diagnosis.missingEvidence) {
      lines.push(`- ${renderMissingEvidenceText(item)}`)
    }
  }

  const out = lines.join('\n')
  return out.length <= APP_HEALTH_LIMITS.maxReportChars
    ? out
    : `${out.slice(0, APP_HEALTH_LIMITS.maxReportChars - 12)}\n（报告已按上限截断）`
}

/**
 * 构造固定仓库目标的 GitHub Issue 草稿 URL；超出安全长度时返回 `url: null` 强制改走手动复制。
 */
export function buildPerformanceGitHubIssueUrl(markdown: string): {
  url: string | null
  urlTooLong: boolean
  urlLength: number
} {
  const safeMarkdown = markdown.slice(0, APP_HEALTH_LIMITS.maxReportChars)
  const body = [
    '### 现象与触发场景',
    '（请用 1–2 句话描述卡顿发生的时机；下方为严格脱敏性能报告）',
    '',
    safeMarkdown,
  ].join('\n')
  const params = new URLSearchParams({
    title: '[性能反馈] 应用卡顿诊断报告',
    body,
  })
  const fullUrl = `${APP_HEALTH_GITHUB_ISSUE_BASE}?${params.toString()}`
  if (fullUrl.length > APP_HEALTH_LIMITS.maxGitHubUrlLength || !isAllowedPerformanceIssueUrl(fullUrl)) {
    return { url: null, urlTooLong: true, urlLength: fullUrl.length }
  }
  return { url: fullUrl, urlTooLong: false, urlLength: fullUrl.length }
}

function truncateUtf8(input: string, maxBytes: number): string {
  const encoder = new TextEncoder()
  if (encoder.encode(input).byteLength <= maxBytes) return input
  let low = 0
  let high = input.length
  const suffix = '\n（摘要已按字节上限截断）'
  const budget = Math.max(0, maxBytes - encoder.encode(suffix).byteLength)
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if (encoder.encode(input.slice(0, mid)).byteLength <= budget) low = mid
    else high = mid - 1
  }
  return `${input.slice(0, low)}${suffix}`
}
