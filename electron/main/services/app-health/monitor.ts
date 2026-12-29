/**
 * 主进程本地应用健康监测内部服务（纯内存环形缓冲，零写盘、零强制 GC、零高频轮询）。
 *
 * 背景：主进程需要按进程类型周期采样 CPU/内存与事件循环延迟、统计白名单 IPC 耗时、接收受控
 *       渲染进程按秒聚合指标，并在休眠/切后台/窗口销毁/切角时暂停或重置基线。
 * 设计意图：依赖注入进程指标与事件循环采样适配器，支持生产 Electron 环境与隔离测试环境；
 *           内置过载自降频与自熔断，确保观察者效应控制在预算红线内。
 * 关键约束：
 * - 进程采样间隔 >= 2 秒；过载连续 3 次先降频至 5 秒，再次连续 3 次则熔断并暂停采样。
 * - 关闭监测立即停止定时器、解绑事件循环监控并清空 1 MiB 内存环形缓冲。
 * - 绝不执行同步读盘、绝不触发强制 GC、绝不记录按键/输入值/路径/堆栈/原始日志。
 */

import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks'
import {
  APP_HEALTH_LIMITS,
  normalizeAppVersion,
  normalizeGpuCompositing,
  normalizeOsMajorVersion,
  normalizeOsPlatform,
  normalizeProcessArch,
  rendererHealthBucketSchema,
  resolveWhitelistedIpcCategory,
  type AppHealthMonitorStatus,
  type AppHealthProcessCategory,
  type AppHealthScope,
  type AppHealthStartupStage,
  type AppHealthSummary,
  type AppHealthTranslationStatus,
  type DiagnosticHistoryStatProjection,
} from '../../../../src/shared/app-health'
import type { DiagnosticHistoryResult } from '../../../../src/shared/debug-history'
import { BoundedTimeRingBuffer } from './ring-buffer'
import {
  analyzeAppHealth,
  projectDiagnosticHistoryStats,
  type HealthBufferRecord,
  type HealthEnvironmentMeta,
  type RawBlockingEvent,
} from './analyzer'

export interface RawAppProcessMetric {
  type: string
  cpuPercent: number
  workingSetSizeKiB: number
}

export interface AppHealthHostAdapter {
  nowMonotonicMs?: () => number
  nowEpochMs?: () => number
  getProcessMetrics: () => readonly RawAppProcessMetric[]
  getEnvironmentMeta: () => {
    appVersion?: string
    osPlatform?: string
    osRelease?: string
    hardwareArch?: string
    processArch?: string
    translationStatus?: AppHealthTranslationStatus
    gpuCompositing?: string
  }
  getActiveRoleId: () => string
  isChatGenerating: () => boolean
  isRoleSwitching: () => boolean
  queryDiagnosticHistory?: (fromEpochMs: number) => DiagnosticHistoryResult | null
  createEventLoopMonitor?: () => {
    enable: () => void
    disable: () => void
    reset: () => void
    percentile: (p: number) => number
    max: number
  } | null
  onBlockingRecorded?: (events: readonly RawBlockingEvent[]) => void
}

function mapProcessCategory(rawType: string): AppHealthProcessCategory {
  const lower = rawType.trim().toLowerCase()
  if (lower === 'browser') return 'browser'
  if (lower === 'tab' || lower === 'renderer') return 'renderer'
  if (lower === 'gpu') return 'gpu'
  if (lower.includes('utility') || lower.includes('network') || lower.includes('audio')) return 'utility'
  return 'other'
}

export class AppHealthMonitor {
  private readonly host: AppHealthHostAdapter
  private readonly nowMono: () => number
  private readonly nowEpoch: () => number
  private readonly buffer: BoundedTimeRingBuffer<HealthBufferRecord>

  private enabled = false
  private circuitOpen = false
  private sampleIntervalMs: number = APP_HEALTH_LIMITS.defaultProcessSampleIntervalMs
  private consecutiveOverloadTicks = 0
  private degradedOnce = false
  private sampleTimer: ReturnType<typeof setInterval> | null = null
  private loopMonitor: ReturnType<NonNullable<AppHealthHostAdapter['createEventLoopMonitor']>> = null

  private isForeground = true
  private isSuspended = false
  private isUserTyping = false
  private activeRoleId = 'default'
  private startupStage: AppHealthStartupStage = 'boot'
  private readonly monitorCreatedMonoMs: number
  private uncoveredStartupWindowMs: number | null = null
  private startupGraceUntilMs = 0
  private resumeGraceUntilMs = 0
  private lastBaselineResetAtMs = 0

  private readonly lastRendererPushBySender = new Map<number, number>()
  private readonly recentBlockingEvents: RawBlockingEvent[] = []
  private cachedEnvMeta: HealthEnvironmentMeta | null = null

  constructor(host: AppHealthHostAdapter, opts?: { maxBufferBytes?: number; maxRetentionMs?: number; uncoveredStartupWindowMs?: number | null }) {
    this.host = host
    this.nowMono = host.nowMonotonicMs ?? (() => performance.now())
    this.nowEpoch = host.nowEpochMs ?? (() => Date.now())
    this.buffer = new BoundedTimeRingBuffer<HealthBufferRecord>({
      maxBytes: opts?.maxBufferBytes ?? APP_HEALTH_LIMITS.maxRingBufferBytes,
      maxRetentionMs: opts?.maxRetentionMs ?? APP_HEALTH_LIMITS.maxRetentionMs,
    })
    this.monitorCreatedMonoMs = this.nowMono()
    this.uncoveredStartupWindowMs = opts?.uncoveredStartupWindowMs !== undefined
      ? opts.uncoveredStartupWindowMs
      : Math.min(APP_HEALTH_LIMITS.maxDurationMs, Math.max(0, Math.round(this.monitorCreatedMonoMs)))
    this.activeRoleId = host.getActiveRoleId() || 'default'
    this.startupGraceUntilMs = this.monitorCreatedMonoMs + APP_HEALTH_LIMITS.startupGraceMs
  }

  isEnabled(): boolean {
    return this.enabled
  }

  getStatus(): AppHealthMonitorStatus {
    if (!this.enabled) return 'disabled'
    if (this.circuitOpen) return 'circuit_open'
    return this.buffer.getStats(this.nowMono()).sampleCount > 0 ? 'active' : 'insufficient_data'
  }

  getSampleIntervalMs(): number {
    return this.sampleIntervalMs
  }

  /** 启动监测（幂等，防止重复挂载多个定时器）。 */
  start(): void {
    if (this.enabled && !this.circuitOpen && (this.sampleTimer || !this.isForeground || this.isSuspended)) return
    this.enabled = true
    this.circuitOpen = false
    this.consecutiveOverloadTicks = 0
    this.degradedOnce = false
    this.sampleIntervalMs = APP_HEALTH_LIMITS.defaultProcessSampleIntervalMs
    if (this.isForeground && !this.isSuspended) {
      this.ensureLoopMonitor()
      this.scheduleSampler()
    }
  }

  /** 关闭监测并立即清空所有内存样本与限流态。 */
  stopAndClear(): void {
    this.enabled = false
    this.circuitOpen = false
    this.stopSampler()
    this.teardownLoopMonitor()
    this.buffer.clear()
    this.recentBlockingEvents.length = 0
    this.lastRendererPushBySender.clear()
    this.isUserTyping = false
  }

  setEnabled(enabled: boolean): void {
    if (enabled) this.start()
    else this.stopAndClear()
  }

  clearSamples(): void {
    const now = this.nowMono()
    this.buffer.clear()
    this.recentBlockingEvents.length = 0
    this.lastBaselineResetAtMs = now
  }

  markStartupStage(stage: AppHealthStartupStage): void {
    this.startupStage = stage
    if (stage === 'ready') {
      this.startupGraceUntilMs = this.nowMono() + APP_HEALTH_LIMITS.startupGraceMs
    }
  }

  /** 休眠或锁屏：暂停采样并在恢复后重置基线（保留窗口前后台态，便于唤醒后按真实可见性恢复）。 */
  onSystemSuspend(): void {
    this.isSuspended = true
    this.isUserTyping = false
    this.stopSampler()
    this.loopMonitor?.disable()
    this.loopMonitor?.reset()
  }

  onSystemResume(): void {
    const now = this.nowMono()
    this.isSuspended = false
    this.resetBaseline(now)
    if (this.enabled && !this.circuitOpen && this.isForeground) {
      this.ensureLoopMonitor()
      this.scheduleSampler()
    }
  }

  onWindowVisibilityChanged(visible: boolean): void {
    const now = this.nowMono()
    if (!visible) {
      this.isForeground = false
      this.isUserTyping = false
      // 背景：窗口隐藏、最小化或失焦进入后台时继续周期采样会产生无意义空闲 CPU 消耗。
      // 设计意图：后台暂停周期定时器与事件循环直方图唤醒，保留已采集的环形缓冲供回查，切回前台后重置基线恢复采样。
      // 关键约束：不清空现有样本，不阻止单元测试显式调用 sampleOnce() 验证后台防误报逻辑。
      this.stopSampler()
      this.loopMonitor?.disable()
      this.loopMonitor?.reset()
      return
    }
    const wasBackground = !this.isForeground
    this.isForeground = true
    if (wasBackground) {
      this.resetBaseline(now)
    }
    if (this.enabled && !this.circuitOpen && !this.isSuspended && (wasBackground || !this.sampleTimer)) {
      this.ensureLoopMonitor()
      this.scheduleSampler()
    }
  }

  onWindowDestroyed(senderId?: number): void {
    if (senderId !== undefined) this.lastRendererPushBySender.delete(senderId)
    this.isForeground = false
    this.isUserTyping = false
    this.stopSampler()
    this.loopMonitor?.disable()
    this.resetBaseline(this.nowMono())
  }

  onRoleChanged(nextRoleId: string): void {
    const normalized = nextRoleId.trim() || 'default'
    if (normalized !== this.activeRoleId) {
      this.activeRoleId = normalized
      this.resetBaseline(this.nowMono())
    }
  }

  /** 仅记录白名单 IPC 类别与耗时，绝不记录参数、载荷或高频流式频道。 */
  recordIpcTiming(channel: string, durationMs: number): boolean {
    if (!this.enabled || this.circuitOpen || this.isSuspended) return false
    const category = resolveWhitelistedIpcCategory(channel)
    if (!category) return false
    if (!Number.isFinite(durationMs) || durationMs < 0) return false
    const now = this.nowMono()
    return this.buffer.push(now, {
      kind: 'ipc',
      tsMs: now,
      category,
      durationMs: Math.min(APP_HEALTH_LIMITS.maxDurationMs, Math.round(durationMs * 100) / 100),
    }, 64)
  }

  /** 接收渲染进程主文档发来的限频、限长、数值有界聚合桶。 */
  ingestRendererSample(senderId: number, rawPayload: unknown): { accepted: boolean; reason?: string } {
    if (!this.enabled || this.circuitOpen || this.isSuspended) {
      return { accepted: false, reason: 'monitoring_inactive' }
    }
    let byteLength = 0
    try {
      byteLength = Buffer.byteLength(JSON.stringify(rawPayload ?? null), 'utf8')
    } catch {
      return { accepted: false, reason: 'invalid_payload' }
    }
    if (byteLength > APP_HEALTH_LIMITS.rendererMaxPayloadBytes) {
      return { accepted: false, reason: 'payload_too_large' }
    }

    const parsed = rendererHealthBucketSchema.safeParse(rawPayload)
    if (!parsed.success) {
      return { accepted: false, reason: 'schema_rejected' }
    }

    const now = this.nowMono()
    const lastPush = this.lastRendererPushBySender.get(senderId)
    // 允许 100ms 定时器抖动，严格限频 <= ~1 次/秒
    if (lastPush !== undefined && now - lastPush < APP_HEALTH_LIMITS.rendererBucketIntervalMs - 100) {
      return { accepted: false, reason: 'rate_limited' }
    }
    this.lastRendererPushBySender.set(senderId, now)

    const bucket = parsed.data
    this.isUserTyping = bucket.userTyping
    if (!bucket.visible) {
      this.isForeground = false
    } else if (!this.isForeground) {
      this.isForeground = true
      this.resetBaseline(now)
    }

    this.buffer.push(now, {
      kind: 'renderer',
      tsMs: now,
      longTaskCount: bucket.longTaskCount,
      longTaskMaxMs: bucket.longTaskMaxMs,
      longTaskTotalMs: bucket.longTaskTotalMs,
      inputDelaySamplesMs: [...bucket.inputDelaySamplesMs],
      paintDelaySamplesMs: [...bucket.paintDelaySamplesMs],
      firstClickAfterReadyMs: bucket.firstClickAfterReadyMs ?? null,
      userTyping: bucket.userTyping,
      capabilityAvailable: bucket.capabilityAvailable,
      visible: bucket.visible,
    }, Math.min(APP_HEALTH_LIMITS.rendererMaxPayloadBytes, Math.max(128, byteLength)))

    if (bucket.visible) {
      const roleId = this.host.getActiveRoleId() || this.activeRoleId
      const newEvents: RawBlockingEvent[] = []
      for (const delay of bucket.inputDelaySamplesMs) {
        if (delay >= APP_HEALTH_LIMITS.proactiveBlockingThresholdMs) {
          newEvents.push({ tsMs: now, durationMs: delay, source: 'renderer_input', roleId })
        }
      }
      if (bucket.longTaskMaxMs >= APP_HEALTH_LIMITS.proactiveBlockingThresholdMs) {
        newEvents.push({ tsMs: now, durationMs: bucket.longTaskMaxMs, source: 'renderer_longtask', roleId })
      }
      if (newEvents.length > 0) {
        this.recordBlockingEvents(newEvents, now)
      }
    }

    return { accepted: true }
  }

  /** 执行单次主进程采样（含过载自降频 / 自熔断护栏）。 */
  sampleOnce(): void {
    if (!this.enabled || this.circuitOpen || this.isSuspended) return
    const tickStart = this.nowMono()
    const now = tickStart
    const roleId = this.host.getActiveRoleId() || this.activeRoleId
    if (roleId !== this.activeRoleId) {
      this.activeRoleId = roleId
      this.resetBaseline(now)
    }

    let totalMemoryMiB = 0
    try {
      const metrics = this.host.getProcessMetrics()
      for (const proc of metrics) {
        const category = mapProcessCategory(proc.type)
        const memoryMiB = Math.max(0, proc.workingSetSizeKiB / 1024)
        totalMemoryMiB += memoryMiB
        this.buffer.push(now, {
          kind: 'process',
          tsMs: now,
          category,
          cpuPercent: Math.max(0, proc.cpuPercent),
          memoryMiB,
        }, 72)
      }
    } catch {
      // 采样异常绝不中断主进程正常运行
    }

    if (this.loopMonitor) {
      try {
        const lagP50Ms = Math.max(0, this.loopMonitor.percentile(50) / 1e6)
        const lagP95Ms = Math.max(0, this.loopMonitor.percentile(95) / 1e6)
        const lagMaxMs = Math.max(0, this.loopMonitor.max / 1e6)
        const blockingEvents = lagMaxMs >= APP_HEALTH_LIMITS.mainLoopBlockingThresholdMs ? 1 : 0
        this.loopMonitor.reset()
        this.buffer.push(now, {
          kind: 'main_loop',
          tsMs: now,
          lagP50Ms,
          lagP95Ms,
          lagMaxMs,
          blockingEvents,
          isForeground: this.isForeground,
        }, 72)
        if (lagMaxMs >= APP_HEALTH_LIMITS.proactiveBlockingThresholdMs && this.isForeground) {
          this.recordBlockingEvents([{ tsMs: now, durationMs: lagMaxMs, source: 'main_loop', roleId: this.activeRoleId }], now)
        }
      } catch {
        // 忽略单次事件循环采样异常
      }
    }

    const isIdle = this.isForeground && !this.isUserTyping && !this.host.isChatGenerating() && !this.host.isRoleSwitching()
    if (totalMemoryMiB > 0) {
      this.buffer.push(now, {
        kind: 'memory_idle',
        tsMs: now,
        totalMiB: totalMemoryMiB,
        isForeground: this.isForeground,
        roleId: this.activeRoleId,
        isIdle,
      }, 80)
    }

    const tickCostMs = this.nowMono() - tickStart
    this.evaluateSelfOverhead(tickCostMs)
  }

  /** 生成当前窗口的严格白名单诊断摘要（不触发模型调用、不写盘；关闭态零历史读盘）。 */
  getSummary(scope: AppHealthScope = 'last_5m'): AppHealthSummary {
    const nowMono = this.nowMono()
    const nowEpoch = this.nowEpoch()
    const env = this.resolveEnvironmentMeta()
    const stats = this.buffer.getStats(nowMono)
    const records = this.enabled ? this.buffer.all(nowMono) : []
    const windowSec = scope === 'last_10m' ? 600 : scope === 'last_5m' ? 300 : 120
    let historyProjection: DiagnosticHistoryStatProjection
    if (!this.enabled) {
      historyProjection = projectDiagnosticHistoryStats(null, windowSec, nowEpoch)
    } else {
      try {
        const rawHistory = this.host.queryDiagnosticHistory?.(nowEpoch - windowSec * 1_000) ?? null
        historyProjection = projectDiagnosticHistoryStats(rawHistory, windowSec, nowEpoch)
      } catch {
        historyProjection = projectDiagnosticHistoryStats(null, windowSec, nowEpoch)
      }
    }

    return analyzeAppHealth({
      scope,
      nowMs: nowMono,
      monitoringStatus: this.getStatus(),
      env,
      records,
      activeRoleId: this.host.getActiveRoleId() || this.activeRoleId,
      lastBaselineResetAtMs: this.lastBaselineResetAtMs,
      startupGraceUntilMs: this.startupGraceUntilMs,
      resumeGraceUntilMs: this.resumeGraceUntilMs,
      historyProjection,
      bufferStats: stats,
      sampleIntervalMs: this.sampleIntervalMs,
    })
  }

  getProactiveRuntimeContext(): {
    rawEvents: readonly RawBlockingEvent[]
    isForeground: boolean
    isSuspended: boolean
    activeRoleId: string
    isUserTyping: boolean
    isChatGenerating: boolean
    isRoleSwitching: boolean
    startupGraceUntilMs: number
    resumeGraceUntilMs: number
    lastBaselineResetAtMs: number
  } {
    const now = this.nowMono()
    this.pruneRecentBlockingEvents(now)
    return {
      rawEvents: [...this.recentBlockingEvents],
      isForeground: this.isForeground,
      isSuspended: this.isSuspended,
      activeRoleId: this.host.getActiveRoleId() || this.activeRoleId,
      isUserTyping: this.isUserTyping,
      isChatGenerating: this.host.isChatGenerating(),
      isRoleSwitching: this.host.isRoleSwitching(),
      startupGraceUntilMs: this.startupGraceUntilMs,
      resumeGraceUntilMs: this.resumeGraceUntilMs,
      lastBaselineResetAtMs: this.lastBaselineResetAtMs,
    }
  }

  private recordBlockingEvents(events: readonly RawBlockingEvent[], now: number): void {
    this.pruneRecentBlockingEvents(now)
    for (const event of events) {
      if (this.recentBlockingEvents.length >= 256) this.recentBlockingEvents.shift()
      this.recentBlockingEvents.push(event)
    }
    this.host.onBlockingRecorded?.(this.recentBlockingEvents)
  }

  private pruneRecentBlockingEvents(now: number): void {
    const cutoff = now - APP_HEALTH_LIMITS.maxRetentionMs
    while (this.recentBlockingEvents.length > 0 && this.recentBlockingEvents[0].tsMs < cutoff) {
      this.recentBlockingEvents.shift()
    }
  }

  private resetBaseline(now: number): void {
    this.lastBaselineResetAtMs = now
    this.resumeGraceUntilMs = now + APP_HEALTH_LIMITS.resumeGraceMs
    this.loopMonitor?.reset()
  }

  private evaluateSelfOverhead(tickCostMs: number): void {
    if (tickCostMs > APP_HEALTH_LIMITS.circuitBreakerMaxTickCostMs) {
      this.consecutiveOverloadTicks += 1
      if (this.consecutiveOverloadTicks >= APP_HEALTH_LIMITS.circuitBreakerConsecutiveTicks) {
        if (!this.degradedOnce) {
          this.degradedOnce = true
          this.consecutiveOverloadTicks = 0
          this.sampleIntervalMs = APP_HEALTH_LIMITS.degradedProcessSampleIntervalMs
          this.scheduleSampler()
        } else {
          // 降频后仍连续超预算，触发自熔断，停止采样保护界面零干扰
          this.circuitOpen = true
          this.stopSampler()
          this.teardownLoopMonitor()
        }
      }
    } else {
      this.consecutiveOverloadTicks = 0
    }
  }

  private ensureLoopMonitor(): void {
    if (!this.loopMonitor) {
      if (this.host.createEventLoopMonitor) {
        this.loopMonitor = this.host.createEventLoopMonitor()
      } else {
        try {
          const histogram: IntervalHistogram = monitorEventLoopDelay({
            resolution: APP_HEALTH_LIMITS.eventLoopDelayResolutionMs,
          })
          this.loopMonitor = histogram
        } catch {
          this.loopMonitor = null
        }
      }
    }
    this.loopMonitor?.enable()
  }

  private teardownLoopMonitor(): void {
    try {
      this.loopMonitor?.disable()
    } catch {
      // 忽略释放阶段异常
    }
    this.loopMonitor = null
  }

  private scheduleSampler(): void {
    this.stopSampler()
    const timer = setInterval(() => this.sampleOnce(), this.sampleIntervalMs)
    timer.unref?.()
    this.sampleTimer = timer
  }

  private stopSampler(): void {
    if (this.sampleTimer) {
      clearInterval(this.sampleTimer)
      this.sampleTimer = null
    }
  }

  private resolveEnvironmentMeta(): HealthEnvironmentMeta {
    if (!this.cachedEnvMeta) {
      const raw = this.host.getEnvironmentMeta()
      this.cachedEnvMeta = {
        appVersion: normalizeAppVersion(raw.appVersion),
        osPlatform: normalizeOsPlatform(raw.osPlatform),
        osMajorVersion: normalizeOsMajorVersion(raw.osRelease),
        hardwareArch: normalizeProcessArch(raw.hardwareArch),
        processArch: normalizeProcessArch(raw.processArch),
        translationStatus: raw.translationStatus ?? 'unknown',
        gpuCompositing: normalizeGpuCompositing(raw.gpuCompositing),
        startupStage: this.startupStage,
        uncoveredStartupWindowMs: this.uncoveredStartupWindowMs,
      }
    }
    return {
      ...this.cachedEnvMeta,
      startupStage: this.startupStage,
    }
  }
}
