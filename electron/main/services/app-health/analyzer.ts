/**
 * 应用卡顿诊断的纯确定性分析器与归因规则引擎。
 *
 * 背景：原始采样点无法直接回答「刚才为什么卡」「是界面卡还是模型慢」「内存是否疑似持续增长」，
 *       且若缺少去抖合并、宽限期过滤与基线重置，极易因用户急点、冷启编译或休眠唤醒产生误报。
 * 设计意图：将全部分位计算、独立卡顿去抖合并、可比空闲窗口内存趋势判定、历史统计投影及
 *           事实/原因/缺失证据/建议归因收口为纯函数，零 Electron 依赖、可完全用合成事件验证。
 * 关键约束：
 * - 时间重合只标 `correlated`，绝不直接认定因果。
 * - 内存趋势仅比较前台、同角色、同空闲负载下至少 5 个连续 1 分钟窗口中位数，且累计同时 >= 100 MiB 与 >= 20%。
 * - 既有诊断历史仅投影枚举类别与耗时分位，严禁读取或拼入 roleId、sessionId、错误文本或任意自由字符串。
 */

import {
  APP_HEALTH_LIMITS,
  appHealthSummarySchema,
  diagnosticHistoryProjectionSchema,
  type AppHealthArch,
  type AppHealthGpuStatus,
  type AppHealthIpcCategory,
  type AppHealthMissingEvidenceCode,
  type AppHealthMonitorStatus,
  type AppHealthObservedFact,
  type AppHealthPlatform,
  type AppHealthPossibleCause,
  type AppHealthProcessCategory,
  type AppHealthScope,
  type AppHealthSeverity,
  type AppHealthStartupStage,
  type AppHealthSuggestionCode,
  type AppHealthSummary,
  type AppHealthTranslationStatus,
  type DiagnosticHistoryStatProjection,
  type IpcCategoryMetric,
  type MemoryTrendSummary,
  type ProcessMetricSummary,
} from '../../../../src/shared/app-health'
import type { DiagnosticHistoryResult } from '../../../../src/shared/debug-history'
import type { RingBufferStats } from './ring-buffer'

export interface ProcessMetricSample {
  kind: 'process'
  tsMs: number
  category: AppHealthProcessCategory
  cpuPercent: number
  memoryMiB: number
}

export interface MainLoopSample {
  kind: 'main_loop'
  tsMs: number
  lagP50Ms: number
  lagP95Ms: number
  lagMaxMs: number
  blockingEvents: number
  isForeground: boolean
}

export interface RendererAggregatedSample {
  kind: 'renderer'
  tsMs: number
  longTaskCount: number
  longTaskMaxMs: number
  longTaskTotalMs: number
  inputDelaySamplesMs: number[]
  paintDelaySamplesMs: number[]
  firstClickAfterReadyMs: number | null
  userTyping: boolean
  capabilityAvailable: boolean
  visible: boolean
}

export interface IpcTimingSample {
  kind: 'ipc'
  tsMs: number
  category: AppHealthIpcCategory
  durationMs: number
}

export interface MemoryIdleSample {
  kind: 'memory_idle'
  tsMs: number
  totalMiB: number
  isForeground: boolean
  roleId: string
  isIdle: boolean
}

export type HealthBufferRecord =
  | ProcessMetricSample
  | MainLoopSample
  | RendererAggregatedSample
  | IpcTimingSample
  | MemoryIdleSample

export interface BlockingIncident {
  startTsMs: number
  endTsMs: number
  maxDurationMs: number
  rawEventCount: number
  roleId: string
  sources: Array<'renderer_input' | 'renderer_longtask' | 'main_loop'>
}

export interface RawBlockingEvent {
  tsMs: number
  durationMs: number
  source: 'renderer_input' | 'renderer_longtask' | 'main_loop'
  roleId: string
}

export interface HealthEnvironmentMeta {
  appVersion: AppHealthSummary['appVersion']
  osPlatform: AppHealthPlatform
  osMajorVersion: AppHealthSummary['osMajorVersion']
  hardwareArch?: AppHealthArch
  processArch: AppHealthArch
  translationStatus: AppHealthTranslationStatus
  gpuCompositing: AppHealthGpuStatus
  startupStage: AppHealthStartupStage
  uncoveredStartupWindowMs: number | null
}

export interface HealthAnalysisInput {
  scope: AppHealthScope
  nowMs: number
  monitoringStatus: AppHealthMonitorStatus
  env: HealthEnvironmentMeta
  records: readonly HealthBufferRecord[]
  activeRoleId: string
  lastBaselineResetAtMs: number
  startupGraceUntilMs: number
  resumeGraceUntilMs: number
  historyProjection: DiagnosticHistoryStatProjection
  bufferStats: RingBufferStats
  sampleIntervalMs: number
}

/** 计算数值序列的确定性分位数（线性最近秩），不修改原数组。 */
export function computePercentile(values: readonly number[], percentile: number): number | null {
  const valid = values.filter((v) => Number.isFinite(v) && v >= 0)
  if (valid.length === 0) return null
  const sorted = [...valid].sort((a, b) => a - b)
  if (sorted.length === 1) return round2(sorted[0])
  const clampedP = Math.min(100, Math.max(0, percentile))
  const rank = Math.ceil((clampedP / 100) * sorted.length) - 1
  const index = Math.min(sorted.length - 1, Math.max(0, rank))
  return round2(sorted[index])
}

export function computeMedian(values: readonly number[]): number | null {
  const valid = values.filter((v) => Number.isFinite(v) && v >= 0)
  if (valid.length === 0) return null
  const sorted = [...valid].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return round2(sorted[mid])
  return round2((sorted[mid - 1] + sorted[mid]) / 2)
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}

/**
 * 合并同一卡顿期间的连续急点/长阻塞事件为独立卡顿事件。
 *
 * 背景：界面卡死 1.5 秒时用户可能连续点击 5 次，若按原始事件计数会立刻误触发 3 次严重阻塞提醒。
 * 设计意图：把时间间隔在 `incidentDebounceMergeMs`（2.5 秒）内的 >= 1 秒阻塞合并为 1 次独立事件，
 *           同时保留峰值耗时与来源集合。
 */
export function mergeIndependentBlockingIncidents(
  events: readonly RawBlockingEvent[],
  opts?: {
    thresholdMs?: number
    debounceMergeMs?: number
    ignoreBeforeMs?: number
  },
): BlockingIncident[] {
  const thresholdMs = opts?.thresholdMs ?? APP_HEALTH_LIMITS.proactiveBlockingThresholdMs
  const debounceMergeMs = opts?.debounceMergeMs ?? APP_HEALTH_LIMITS.incidentDebounceMergeMs
  const ignoreBeforeMs = opts?.ignoreBeforeMs ?? 0

  const qualifying = events
    .filter((event) =>
      Number.isFinite(event.tsMs)
      && Number.isFinite(event.durationMs)
      && event.tsMs >= ignoreBeforeMs
      && event.durationMs >= thresholdMs,
    )
    .sort((a, b) => a.tsMs - b.tsMs)

  const merged: BlockingIncident[] = []
  for (const event of qualifying) {
    const prev = merged[merged.length - 1]
    if (prev && event.roleId === prev.roleId && event.tsMs - prev.endTsMs <= debounceMergeMs) {
      prev.endTsMs = Math.max(prev.endTsMs, event.tsMs)
      prev.maxDurationMs = Math.max(prev.maxDurationMs, event.durationMs)
      prev.rawEventCount += 1
      if (!prev.sources.includes(event.source)) prev.sources.push(event.source)
    } else {
      merged.push({
        startTsMs: event.tsMs,
        endTsMs: event.tsMs,
        maxDurationMs: event.durationMs,
        rawEventCount: 1,
        roleId: event.roleId,
        sources: [event.source],
      })
    }
  }
  return merged
}

/**
 * 评估可比前台空闲窗口的内存趋势。
 *
 * 关键约束：
 * - 仅比较基线重置之后、前台、同一角色且处于空闲负载的样本。
 * - 至少 5 个间隔 1 分钟的连续窗口中位数严格递增，且累计增长同时达到 >= 100 MiB 与 >= 20% 才标为疑似增长。
 * - 单次冲高后回落只标为平稳 + `spikeRecovered` 事实，绝不误报内存泄漏。
 */
export function evaluateMemoryTrend(
  samples: readonly MemoryIdleSample[],
  input: {
    activeRoleId: string
    lastBaselineResetAtMs: number
    nowMs: number
  },
): { trend: MemoryTrendSummary; spikeRecovered: boolean } {
  const comparable = samples
    .filter((sample) =>
      sample.tsMs >= input.lastBaselineResetAtMs
      && sample.isForeground
      && sample.isIdle
      && sample.roleId === input.activeRoleId
      && Number.isFinite(sample.totalMiB)
      && sample.totalMiB > 0,
    )
    .sort((a, b) => a.tsMs - b.tsMs)

  if (comparable.length === 0) {
    const recentlyReset = input.lastBaselineResetAtMs > 0
      && input.nowMs - input.lastBaselineResetAtMs < APP_HEALTH_LIMITS.memoryIdleWindowMs
    return {
      trend: {
        status: recentlyReset ? 'reset' : 'insufficient_data',
        comparableIdleWindows: 0,
        firstMedianMiB: null,
        latestMedianMiB: null,
        deltaMiB: null,
        deltaPercent: null,
      },
      spikeRecovered: false,
    }
  }

  const origin = comparable[0].tsMs
  const buckets = new Map<number, number[]>()
  for (const sample of comparable) {
    const idx = Math.floor((sample.tsMs - origin) / APP_HEALTH_LIMITS.memoryIdleWindowMs)
    const list = buckets.get(idx) ?? []
    list.push(sample.totalMiB)
    buckets.set(idx, list)
  }

  const orderedIndices = [...buckets.keys()].sort((a, b) => a - b)
  const windowMedians: Array<{ idx: number; median: number }> = []
  for (const idx of orderedIndices) {
    const median = computeMedian(buckets.get(idx) ?? [])
    if (median !== null) windowMedians.push({ idx, median })
  }

  if (windowMedians.length === 0) {
    return {
      trend: {
        status: 'insufficient_data',
        comparableIdleWindows: 0,
        firstMedianMiB: null,
        latestMedianMiB: null,
        deltaMiB: null,
        deltaPercent: null,
      },
      spikeRecovered: false,
    }
  }

  // 检测单次冲高后回落（峰值高于首窗口 >= 100 MiB，但最新窗口回落到峰值下方 >= 50%）
  const firstMedian = windowMedians[0].median
  const latestMedian = windowMedians[windowMedians.length - 1].median
  const maxMedian = Math.max(...windowMedians.map((w) => w.median))
  const peakRise = maxMedian - firstMedian
  const dropFromPeak = maxMedian - latestMedian
  const spikeRecovered = peakRise >= APP_HEALTH_LIMITS.memoryMinDeltaMiB && dropFromPeak >= peakRise * 0.5

  // 取最后连续 1 分钟窗口序列（允许最多 1 个窗口空洞前截断，严格要求连续可比窗口）
  const contiguousTail: number[] = [windowMedians[windowMedians.length - 1].median]
  for (let i = windowMedians.length - 2; i >= 0; i -= 1) {
    if (windowMedians[i + 1].idx - windowMedians[i].idx === 1) {
      contiguousTail.unshift(windowMedians[i].median)
    } else {
      break
    }
  }

  const requiredWindows = APP_HEALTH_LIMITS.memoryMinConsecutiveWindows
  if (contiguousTail.length < requiredWindows) {
    return {
      trend: {
        status: 'insufficient_data',
        comparableIdleWindows: contiguousTail.length,
        firstMedianMiB: round2(contiguousTail[0]),
        latestMedianMiB: round2(contiguousTail[contiguousTail.length - 1]),
        deltaMiB: round2(contiguousTail[contiguousTail.length - 1] - contiguousTail[0]),
        deltaPercent: contiguousTail[0] > 0
          ? round2(((contiguousTail[contiguousTail.length - 1] - contiguousTail[0]) / contiguousTail[0]) * 100)
          : null,
      },
      spikeRecovered,
    }
  }

  // 检查末尾连续窗口是否至少有 5 个连续严格上升窗口
  const checkSlice = contiguousTail.slice(-requiredWindows)
  let strictlyRising = true
  for (let i = 1; i < checkSlice.length; i += 1) {
    if (!(checkSlice[i] > checkSlice[i - 1])) {
      strictlyRising = false
      break
    }
  }

  const baseMedian = checkSlice[0]
  const endMedian = checkSlice[checkSlice.length - 1]
  const deltaMiB = round2(endMedian - baseMedian)
  const deltaPercent = baseMedian > 0 ? round2((deltaMiB / baseMedian) * 100) : 0

  const suspected = strictlyRising
    && deltaMiB >= APP_HEALTH_LIMITS.memoryMinDeltaMiB
    && deltaPercent >= APP_HEALTH_LIMITS.memoryMinDeltaPercent

  return {
    trend: {
      status: suspected ? 'suspected_growth' : 'stable',
      comparableIdleWindows: contiguousTail.length,
      firstMedianMiB: round2(baseMedian),
      latestMedianMiB: round2(endMedian),
      deltaMiB,
      deltaPercent,
    },
    spikeRecovered: !suspected && spikeRecovered,
  }
}

/**
 * 将既有诊断历史结果投影为严格白名单枚举与耗时分位统计。
 *
 * 关键约束：绝不读取或复制 roleId、sessionId、provider、model、toolName、error 或 boundary 字符串。
 */
export function projectDiagnosticHistoryStats(
  result: DiagnosticHistoryResult | null | undefined,
  windowSec: number,
  nowEpochMs: number,
): DiagnosticHistoryStatProjection {
  const safeWindowSec = Math.min(600, Math.max(0, Math.floor(windowSec)))
  if (!result || result.state !== 'ready') {
    return diagnosticHistoryProjectionSchema.parse({
      state: 'unavailable',
      windowSec: safeWindowSec,
      llmRequestCount: 0,
      llmErrorCount: 0,
      llmDurationP50Ms: null,
      llmDurationP95Ms: null,
      toolCallCount: 0,
      toolErrorCount: 0,
      toolDurationP95Ms: null,
      compressCount: 0,
    })
  }

  const cutoff = nowEpochMs - safeWindowSec * 1_000
  const llmDurations: number[] = []
  const toolDurations: number[] = []
  let llmRequestCount = 0
  let llmErrorCount = 0
  let toolCallCount = 0
  let toolErrorCount = 0
  let compressCount = 0

  for (const record of result.records) {
    if (record.kind !== 'span') continue
    if (record.occurredAt < cutoff) continue
    const dur = typeof record.durationMs === 'number' && Number.isFinite(record.durationMs) && record.durationMs >= 0
      ? clamp(record.durationMs, 0, APP_HEALTH_LIMITS.maxDurationMs)
      : null
    if (record.spanType === 'llm_request') {
      llmRequestCount += 1
      if (record.status === 'error' || record.status === 'interrupted') llmErrorCount += 1
      if (dur !== null) llmDurations.push(dur)
    } else if (record.spanType === 'tool' || record.spanType === 'tool_execution') {
      toolCallCount += 1
      if (record.status === 'error' || record.status === 'interrupted') toolErrorCount += 1
      if (dur !== null) toolDurations.push(dur)
    } else if (record.spanType === 'compress') {
      compressCount += 1
    }
  }

  return diagnosticHistoryProjectionSchema.parse({
    state: 'ready',
    windowSec: safeWindowSec,
    llmRequestCount,
    llmErrorCount,
    llmDurationP50Ms: computePercentile(llmDurations, 50),
    llmDurationP95Ms: computePercentile(llmDurations, 95),
    toolCallCount,
    toolErrorCount,
    toolDurationP95Ms: computePercentile(toolDurations, 95),
    compressCount,
  })
}

export function resolveScopeWindowMs(scope: AppHealthScope): number {
  switch (scope) {
    case 'last_incident':
      return 2 * 60 * 1_000
    case 'last_2m':
      return 2 * 60 * 1_000
    case 'last_5m':
      return 5 * 60 * 1_000
    case 'last_10m':
      return 10 * 60 * 1_000
  }
}

/** 汇总所有采样并生成严格白名单 `AppHealthSummary`。 */
export function analyzeAppHealth(input: HealthAnalysisInput): AppHealthSummary {
  const {
    scope,
    nowMs,
    monitoringStatus,
    env,
    records,
    activeRoleId,
    lastBaselineResetAtMs,
    startupGraceUntilMs,
    resumeGraceUntilMs,
    historyProjection,
    bufferStats,
    sampleIntervalMs,
  } = input

  const windowMs = resolveScopeWindowMs(scope)
  const cutoffMs = nowMs - windowMs

  // 当 scope 为 last_incident 时，若 10 分钟内存在阻塞事件，围绕最近一次异常前 90s / 后 30s 聚焦
  let scopedRecords = records.filter((rec) => rec.tsMs >= cutoffMs)
  let actualWindowSec = Math.round(windowMs / 1_000)

  if (scope === 'last_incident') {
    const allBlockingTs = findBlockingTimestamps(records)
    if (allBlockingTs.length > 0) {
      const latestIncidentTs = allBlockingTs[allBlockingTs.length - 1]
      const focusStart = latestIncidentTs - 90_000
      const focusEnd = latestIncidentTs + 30_000
      scopedRecords = records.filter((rec) => rec.tsMs >= focusStart && rec.tsMs <= focusEnd)
      actualWindowSec = Math.min(600, Math.max(1, Math.round((Math.min(nowMs, focusEnd) - Math.max(0, focusStart)) / 1_000)))
    }
  }

  const processBuckets = new Map<AppHealthProcessCategory, { cpu: number[]; mem: number[] }>()
  const mainLagP50s: number[] = []
  const mainLagP95s: number[] = []
  const mainLagMaxs: number[] = []
  let mainBlockingCount = 0

  let rendererCapabilitySeen = false
  let rendererCapabilityAvailable = false
  let longTaskCount = 0
  const longTaskMaxList: number[] = []
  const inputDelays: number[] = []
  const paintDelays: number[] = []
  let coldStartFirstClickMs: number | null = null

  const ipcBuckets = new Map<AppHealthIpcCategory, number[]>()
  const rawBlockingEvents: RawBlockingEvent[] = []
  const memoryIdleSamples: MemoryIdleSample[] = []

  for (const rec of records) {
    if (rec.kind === 'memory_idle') {
      memoryIdleSamples.push(rec)
    }
  }

  for (const rec of scopedRecords) {
    if (rec.kind === 'process') {
      const bucket = processBuckets.get(rec.category) ?? { cpu: [], mem: [] }
      bucket.cpu.push(clamp(rec.cpuPercent, 0, 1_600))
      bucket.mem.push(clamp(rec.memoryMiB, 0, 262_144))
      processBuckets.set(rec.category, bucket)
    } else if (rec.kind === 'main_loop') {
      mainLagP50s.push(clamp(rec.lagP50Ms, 0, APP_HEALTH_LIMITS.maxDurationMs))
      mainLagP95s.push(clamp(rec.lagP95Ms, 0, APP_HEALTH_LIMITS.maxDurationMs))
      mainLagMaxs.push(clamp(rec.lagMaxMs, 0, APP_HEALTH_LIMITS.maxDurationMs))
      mainBlockingCount += Math.max(0, Math.floor(rec.blockingEvents))
      if (rec.isForeground && rec.lagMaxMs >= APP_HEALTH_LIMITS.proactiveBlockingThresholdMs) {
        rawBlockingEvents.push({
          tsMs: rec.tsMs,
          durationMs: rec.lagMaxMs,
          source: 'main_loop',
          roleId: activeRoleId,
        })
      }
    } else if (rec.kind === 'renderer') {
      rendererCapabilitySeen = true
      if (rec.capabilityAvailable) rendererCapabilityAvailable = true
      longTaskCount += Math.max(0, Math.floor(rec.longTaskCount))
      if (rec.longTaskMaxMs > 0) {
        longTaskMaxList.push(clamp(rec.longTaskMaxMs, 0, APP_HEALTH_LIMITS.maxDurationMs))
      }
      for (const delay of rec.inputDelaySamplesMs) {
        const safe = clamp(delay, 0, APP_HEALTH_LIMITS.maxDurationMs)
        inputDelays.push(safe)
        if (safe >= APP_HEALTH_LIMITS.proactiveBlockingThresholdMs && rec.visible) {
          rawBlockingEvents.push({
            tsMs: rec.tsMs,
            durationMs: safe,
            source: 'renderer_input',
            roleId: activeRoleId,
          })
        }
      }
      for (const paint of rec.paintDelaySamplesMs) {
        paintDelays.push(clamp(paint, 0, APP_HEALTH_LIMITS.maxDurationMs))
      }
      if (rec.firstClickAfterReadyMs !== null && rec.firstClickAfterReadyMs > 0) {
        coldStartFirstClickMs = coldStartFirstClickMs === null
          ? clamp(rec.firstClickAfterReadyMs, 0, APP_HEALTH_LIMITS.maxDurationMs)
          : Math.max(coldStartFirstClickMs, clamp(rec.firstClickAfterReadyMs, 0, APP_HEALTH_LIMITS.maxDurationMs))
      }
      if (rec.longTaskMaxMs >= APP_HEALTH_LIMITS.proactiveBlockingThresholdMs && rec.visible) {
        rawBlockingEvents.push({
          tsMs: rec.tsMs,
          durationMs: rec.longTaskMaxMs,
          source: 'renderer_longtask',
          roleId: activeRoleId,
        })
      }
    } else if (rec.kind === 'ipc') {
      const list = ipcBuckets.get(rec.category) ?? []
      list.push(clamp(rec.durationMs, 0, APP_HEALTH_LIMITS.maxDurationMs))
      ipcBuckets.set(rec.category, list)
    }
  }

  const processMetrics: ProcessMetricSummary[] = []
  for (const [category, bucket] of processBuckets.entries()) {
    processMetrics.push({
      category,
      sampleCount: bucket.cpu.length,
      cpuPercentP50: computePercentile(bucket.cpu, 50),
      cpuPercentP95: computePercentile(bucket.cpu, 95),
      cpuPercentMax: bucket.cpu.length > 0 ? round2(Math.max(...bucket.cpu)) : null,
      memoryMiBP50: computePercentile(bucket.mem, 50),
      memoryMiBP95: computePercentile(bucket.mem, 95),
      memoryMiBMax: bucket.mem.length > 0 ? round2(Math.max(...bucket.mem)) : null,
    })
  }
  processMetrics.sort((a, b) => a.category.localeCompare(b.category))

  const ipcMetrics: IpcCategoryMetric[] = []
  let totalSlowIpcCount = 0
  let maxIpcDurationMs = 0
  for (const [category, durations] of ipcBuckets.entries()) {
    const slowCount = durations.filter((d) => d >= APP_HEALTH_LIMITS.slowIpcThresholdMs).length
    const maxMs = durations.length > 0 ? round2(Math.max(...durations)) : null
    totalSlowIpcCount += slowCount
    if (maxMs !== null && maxMs > maxIpcDurationMs) maxIpcDurationMs = maxMs
    ipcMetrics.push({
      category,
      count: durations.length,
      durationP50Ms: computePercentile(durations, 50),
      durationP95Ms: computePercentile(durations, 95),
      durationMaxMs: maxMs,
      slowCount,
    })
  }
  ipcMetrics.sort((a, b) => a.category.localeCompare(b.category))

  const mergedIncidents = mergeIndependentBlockingIncidents(rawBlockingEvents)
  const memoryEval = evaluateMemoryTrend(memoryIdleSamples, {
    activeRoleId,
    lastBaselineResetAtMs,
    nowMs,
  })

  const mainLoopLagP50 = computePercentile(mainLagP50s, 50)
  const mainLoopLagP95 = computePercentile(mainLagP95s, 95)
  const mainLoopLagMax = mainLagMaxs.length > 0 ? round2(Math.max(...mainLagMaxs)) : null

  const longTaskP95 = computePercentile(longTaskMaxList, 95)
  const longTaskMax = longTaskMaxList.length > 0 ? round2(Math.max(...longTaskMaxList)) : null
  const inputDelayP50 = computePercentile(inputDelays, 50)
  const inputDelayP95 = computePercentile(inputDelays, 95)
  const inputDelayMax = inputDelays.length > 0 ? round2(Math.max(...inputDelays)) : null
  const paintDelayP95 = computePercentile(paintDelays, 95)

  // ── 规则归因：分列观察事实、可能原因、缺失证据与建议 ──
  const observedFacts: AppHealthObservedFact[] = []
  const possibleCauses: AppHealthPossibleCause[] = []
  const missingEvidence: AppHealthMissingEvidenceCode[] = []
  const suggestions: AppHealthSuggestionCode[] = []

  const addMissing = (code: AppHealthMissingEvidenceCode) => {
    if (!missingEvidence.includes(code)) missingEvidence.push(code)
  }
  const addSuggestion = (code: AppHealthSuggestionCode) => {
    if (!suggestions.includes(code)) suggestions.push(code)
  }

  if (env.uncoveredStartupWindowMs !== null && env.uncoveredStartupWindowMs > 0) {
    addMissing('early_startup_gap')
  }
  if (!rendererCapabilitySeen || !rendererCapabilityAvailable) {
    addMissing('renderer_capability_unavailable')
  }
  if (memoryEval.trend.status === 'insufficient_data') {
    addMissing('insufficient_idle_memory_windows')
  }
  if (memoryEval.trend.status === 'reset' || (lastBaselineResetAtMs > 0 && nowMs - lastBaselineResetAtMs < APP_HEALTH_LIMITS.resumeGraceMs)) {
    addMissing('baseline_recently_reset')
  }
  if (historyProjection.state !== 'ready') {
    addMissing('history_projection_unavailable')
  }

  const hasEnoughSamples = processMetrics.length > 0 || mainLagMaxs.length > 0 || rendererCapabilitySeen || ipcMetrics.length > 0
  let effectiveStatus: AppHealthMonitorStatus = monitoringStatus
  if (monitoringStatus === 'active' && !hasEnoughSamples) {
    effectiveStatus = 'insufficient_data'
  }

  if (effectiveStatus === 'disabled') {
    observedFacts.push({ code: 'monitoring_disabled' })
    possibleCauses.push({ code: 'insufficient_evidence_to_locate', relation: 'suspected', confidence: 'low' })
    addMissing('monitoring_paused_or_disabled')
    addSuggestion('enable_monitoring_to_diagnose')
  } else if (effectiveStatus === 'circuit_open') {
    observedFacts.push({ code: 'monitoring_circuit_open' })
    possibleCauses.push({ code: 'insufficient_evidence_to_locate', relation: 'suspected', confidence: 'low' })
    addMissing('monitoring_paused_or_disabled')
    addSuggestion('share_sanitized_github_report')
  } else {
    if (mainBlockingCount > 0 || (mainLoopLagMax !== null && mainLoopLagMax >= APP_HEALTH_LIMITS.mainLoopBlockingThresholdMs)) {
      observedFacts.push({
        code: 'main_loop_blocking_observed',
        count: Math.max(mainBlockingCount, 1),
        durationMs: mainLoopLagMax ?? undefined,
      })
      possibleCauses.push({ code: 'main_thread_contention', relation: 'correlated', confidence: mainLoopLagMax && mainLoopLagMax >= 1_000 ? 'medium' : 'low' })
    }

    if (longTaskCount > 0) {
      observedFacts.push({
        code: 'renderer_long_tasks_observed',
        count: longTaskCount,
        durationMs: longTaskMax ?? undefined,
      })
      possibleCauses.push({ code: 'renderer_main_thread_busy', relation: 'correlated', confidence: longTaskMax && longTaskMax >= 500 ? 'medium' : 'low' })
      addSuggestion('close_heavy_workspace_preview')
    }

    if (mergedIncidents.length > 0) {
      observedFacts.push({
        code: 'renderer_input_blocking_observed',
        count: mergedIncidents.length,
        durationMs: Math.max(...mergedIncidents.map((item) => item.maxDurationMs)),
      })
      if (!possibleCauses.some((c) => c.code === 'renderer_main_thread_busy')) {
        possibleCauses.push({ code: 'renderer_main_thread_busy', relation: 'correlated', confidence: 'medium' })
      }
    }

    if (coldStartFirstClickMs !== null && coldStartFirstClickMs >= APP_HEALTH_LIMITS.coldStartFirstClickSlowMs) {
      observedFacts.push({
        code: 'cold_start_first_click_slow',
        durationMs: coldStartFirstClickMs,
      })
      addSuggestion('share_sanitized_github_report')
    }

    if (totalSlowIpcCount > 0) {
      observedFacts.push({
        code: 'slow_ipc_observed',
        count: totalSlowIpcCount,
        durationMs: maxIpcDurationMs,
      })
      possibleCauses.push({ code: 'ipc_roundtrip_wait', relation: 'correlated', confidence: maxIpcDurationMs >= 1_000 ? 'medium' : 'low' })
    }

    if (env.gpuCompositing === 'disabled_software' || env.gpuCompositing === 'disabled_off' || env.gpuCompositing === 'unavailable_off') {
      observedFacts.push({ code: 'gpu_software_compositing' })
      possibleCauses.push({ code: 'gpu_software_fallback', relation: 'correlated', confidence: 'low' })
      addSuggestion('check_gpu_acceleration')
    }

    if (env.translationStatus === 'rosetta2' || env.translationStatus === 'wow64') {
      observedFacts.push({ code: 'rosetta_translation_active' })
      if (env.osPlatform === 'darwin' && env.translationStatus === 'rosetta2') {
        possibleCauses.push({ code: 'rosetta_arch_mismatch', relation: 'correlated', confidence: 'medium' })
        addSuggestion('use_native_arm64_build')
      }
    }

    if (memoryEval.trend.status === 'suspected_growth') {
      observedFacts.push({
        code: 'memory_suspected_growth',
        deltaMiB: Math.max(0, memoryEval.trend.deltaMiB ?? 0),
        deltaPercent: Math.max(0, memoryEval.trend.deltaPercent ?? 0),
      })
      possibleCauses.push({ code: 'memory_growth_unproven_leak', relation: 'suspected', confidence: 'low' })
      addSuggestion('restart_app_if_memory_keeps_rising')
    } else if (memoryEval.spikeRecovered) {
      observedFacts.push({ code: 'memory_spike_recovered' })
    }

    // 明确区分模型响应慢与本地界面卡顿
    const uiResponsive = mergedIncidents.length === 0
      && mainBlockingCount === 0
      && (inputDelayP95 === null || inputDelayP95 < APP_HEALTH_LIMITS.slowInputDelayThresholdMs)
    if (
      historyProjection.state === 'ready'
      && historyProjection.llmDurationP95Ms !== null
      && historyProjection.llmDurationP95Ms >= APP_HEALTH_LIMITS.slowModelResponseThresholdMs
      && uiResponsive
    ) {
      observedFacts.push({
        code: 'model_response_slow_ui_responsive',
        durationMs: historyProjection.llmDurationP95Ms,
      })
      possibleCauses.push({ code: 'model_slow_not_ui_freeze', relation: 'correlated', confidence: 'medium' })
      addSuggestion('check_model_endpoint_latency')
    }

    if (observedFacts.length === 0) {
      if (effectiveStatus === 'insufficient_data') {
        possibleCauses.push({ code: 'insufficient_evidence_to_locate', relation: 'suspected', confidence: 'low' })
        addSuggestion('wait_and_collect_more_samples')
      } else {
        observedFacts.push({ code: 'no_recent_blocking' })
        possibleCauses.push({ code: 'insufficient_evidence_to_locate', relation: 'suspected', confidence: 'low' })
      }
    } else if (possibleCauses.length === 0) {
      possibleCauses.push({ code: 'insufficient_evidence_to_locate', relation: 'suspected', confidence: 'low' })
    }
  }

  // 计算严重度（内存趋势本身不触发 severe 卡顿提醒）
  const graceCutoff = Math.max(startupGraceUntilMs, resumeGraceUntilMs, lastBaselineResetAtMs)
  const foregroundProactiveIncidents = mergeIndependentBlockingIncidents(
    rawBlockingEvents.filter((event) => event.tsMs >= nowMs - APP_HEALTH_LIMITS.proactiveWindowMs),
    { ignoreBeforeMs: graceCutoff },
  )

  let severity: AppHealthSeverity = 'normal'
  if (effectiveStatus === 'disabled' || effectiveStatus === 'insufficient_data') {
    severity = 'insufficient_data'
  } else if (
    foregroundProactiveIncidents.length >= APP_HEALTH_LIMITS.proactiveMinIncidents
    || mergedIncidents.length >= APP_HEALTH_LIMITS.proactiveMinIncidents
  ) {
    severity = 'severe'
  } else if (
    mergedIncidents.length > 0
    || mainBlockingCount > 0
    || totalSlowIpcCount > 0
    || (coldStartFirstClickMs !== null && coldStartFirstClickMs >= APP_HEALTH_LIMITS.coldStartFirstClickSlowMs)
    || memoryEval.trend.status === 'suspected_growth'
  ) {
    severity = 'degraded'
  }

  if (severity === 'severe' || severity === 'degraded') {
    addSuggestion('share_sanitized_github_report')
  }

  return appHealthSummarySchema.parse({
    schemaVersion: 1,
    scope,
    monitoringStatus: effectiveStatus,
    severity,
    relativeWindowSec: Math.min(600, Math.max(0, actualWindowSec)),
    appVersion: env.appVersion,
    osPlatform: env.osPlatform,
    osMajorVersion: env.osMajorVersion,
    hardwareArch: env.hardwareArch ?? 'unknown',
    processArch: env.processArch,
    translationStatus: env.translationStatus,
    gpuCompositing: env.gpuCompositing,
    startupStage: env.startupStage,
    uncoveredStartupWindowMs: env.uncoveredStartupWindowMs,
    processMetrics,
    mainEventLoop: {
      lagP50Ms: mainLoopLagP50,
      lagP95Ms: mainLoopLagP95,
      lagMaxMs: mainLoopLagMax,
      blockingEventCount: mainBlockingCount,
    },
    rendererMetrics: {
      capabilityAvailable: rendererCapabilityAvailable,
      longTaskCount,
      longTaskP95Ms: longTaskP95,
      longTaskMaxMs: longTaskMax,
      inputDelayP50Ms: inputDelayP50,
      inputDelayP95Ms: inputDelayP95,
      inputDelayMaxMs: inputDelayMax,
      paintDelayP95Ms: paintDelayP95,
      blockingIncidentCount: mergedIncidents.length,
      coldStartFirstClickMs,
    },
    ipcMetrics,
    historyProjection,
    memoryTrend: memoryEval.trend,
    diagnosis: {
      observedFacts: observedFacts.slice(0, 16),
      possibleCauses: possibleCauses.slice(0, 8),
      missingEvidence: missingEvidence.slice(0, 8),
      suggestions: suggestions.slice(0, 8),
    },
    bufferStats: {
      usedBytes: Math.min(APP_HEALTH_LIMITS.maxRingBufferBytes, bufferStats.usedBytes),
      maxBytes: APP_HEALTH_LIMITS.maxRingBufferBytes,
      sampleCount: bufferStats.sampleCount,
      evictedCount: bufferStats.evictedCount,
      sampleIntervalMs: Math.max(APP_HEALTH_LIMITS.minProcessSampleIntervalMs, sampleIntervalMs),
    },
  })
}

function findBlockingTimestamps(records: readonly HealthBufferRecord[]): number[] {
  const tsList: number[] = []
  for (const rec of records) {
    if (rec.kind === 'main_loop' && rec.lagMaxMs >= APP_HEALTH_LIMITS.proactiveBlockingThresholdMs) {
      tsList.push(rec.tsMs)
    } else if (rec.kind === 'renderer') {
      const hasInputBlock = rec.inputDelaySamplesMs.some((d) => d >= APP_HEALTH_LIMITS.proactiveBlockingThresholdMs)
      if (hasInputBlock || rec.longTaskMaxMs >= APP_HEALTH_LIMITS.proactiveBlockingThresholdMs) {
        tsList.push(rec.tsMs)
      }
    }
  }
  return tsList.sort((a, b) => a - b)
}
