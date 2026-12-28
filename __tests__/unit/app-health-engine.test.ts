import { describe, expect, it, vi } from 'vitest'
import {
  APP_HEALTH_EXCLUDED_STREAM_CHANNELS,
  APP_HEALTH_GITHUB_ISSUE_BASE,
  APP_HEALTH_LIMITS,
  buildPerformanceGitHubIssueUrl,
  formatAppHealthToolText,
  formatPerformanceFeedbackMarkdown,
  isAllowedPerformanceIssueUrl,
  resolveWhitelistedIpcCategory,
} from '../../src/shared/app-health'
import { BoundedTimeRingBuffer } from '../../electron/main/services/app-health/ring-buffer'
import {
  evaluateMemoryTrend,
  mergeIndependentBlockingIncidents,
  projectDiagnosticHistoryStats,
  type MemoryIdleSample,
} from '../../electron/main/services/app-health/analyzer'
import { AppHealthMonitor } from '../../electron/main/services/app-health/monitor'
import { HealthFeedbackPreviewService } from '../../electron/main/services/app-health/feedback-preview'
import type { DiagnosticHistoryResult } from '../../src/shared/debug-history'

describe('应用健康监测引擎：环形缓冲、分析归因、生命周期与冻结预览', () => {
  it('环形缓冲严格遵守 1 MiB 字节上限、10 分钟淘汰与单条超限拒绝', () => {
    const buffer = new BoundedTimeRingBuffer<{ id: number }>({
      maxBytes: 2_048,
      maxRetentionMs: 10_000,
    })

    // 单条超过 maxBytes 直接拒绝
    expect(buffer.push(1_000, { id: -1 }, 4_096)).toBe(false)
    expect(buffer.getStats(1_000).sampleCount).toBe(0)

    // 连续写入触发字节上限 FIFO 淘汰
    for (let i = 0; i < 10; i += 1) {
      expect(buffer.push(1_000 + i * 100, { id: i }, 512)).toBe(true)
    }
    const statsAfterBytes = buffer.getStats(2_000)
    expect(statsAfterBytes.usedBytes).toBeLessThanOrEqual(2_048)
    expect(statsAfterBytes.sampleCount).toBe(4)
    expect(buffer.all(2_000).map((item) => item.id)).toEqual([6, 7, 8, 9])

    // 超过保留时间窗自动淘汰
    buffer.pruneExpired(20_000)
    expect(buffer.getStats(20_000).sampleCount).toBe(0)
    expect(buffer.getStats(20_000).usedBytes).toBe(0)
  })

  it('同一次卡顿中的急点事件在 2.5 秒去抖窗内合并为 1 次独立阻塞，跨窗口分别计数', () => {
    const merged = mergeIndependentBlockingIncidents([
      { tsMs: 10_000, durationMs: 1_200, source: 'renderer_input', roleId: 'luffy' },
      { tsMs: 10_600, durationMs: 1_500, source: 'renderer_input', roleId: 'luffy' },
      { tsMs: 11_400, durationMs: 1_100, source: 'renderer_longtask', roleId: 'luffy' },
      // 间隔 > 2500ms，视为第 2 次独立卡顿
      { tsMs: 16_000, durationMs: 1_300, source: 'renderer_input', roleId: 'luffy' },
      // 间隔 > 2500ms，视为第 3 次独立卡顿
      { tsMs: 22_000, durationMs: 1_400, source: 'main_loop', roleId: 'luffy' },
    ])

    expect(merged).toHaveLength(3)
    expect(merged[0].rawEventCount).toBe(3)
    expect(merged[0].maxDurationMs).toBe(1_500)
    expect(merged[0].sources).toEqual(['renderer_input', 'renderer_longtask'])
  })

  it('内存趋势：单次冲高后回落不误报；连续 5 个可比前台空闲 1 分钟窗口上升且 >= 100 MiB 与 >= 20% 才报疑似增长；切角重置基线', () => {
    // 1. 单次冲高后回落
    const spikeSamples: MemoryIdleSample[] = [
      { tsMs: 10_000, totalMiB: 300, isForeground: true, roleId: 'luffy', isIdle: true },
      { tsMs: 70_000, totalMiB: 480, isForeground: true, roleId: 'luffy', isIdle: true },
      { tsMs: 130_000, totalMiB: 320, isForeground: true, roleId: 'luffy', isIdle: true },
      { tsMs: 190_000, totalMiB: 315, isForeground: true, roleId: 'luffy', isIdle: true },
      { tsMs: 250_000, totalMiB: 310, isForeground: true, roleId: 'luffy', isIdle: true },
    ]
    const spikeResult = evaluateMemoryTrend(spikeSamples, {
      activeRoleId: 'luffy',
      lastBaselineResetAtMs: 0,
      nowMs: 260_000,
    })
    expect(spikeResult.trend.status).toBe('stable')
    expect(spikeResult.spikeRecovered).toBe(true)

    // 2. 连续 5 个 1 分钟空闲窗口严格递增且累计增长 120 MiB（+30%）
    const risingSamples: MemoryIdleSample[] = [
      { tsMs: 10_000, totalMiB: 400, isForeground: true, roleId: 'luffy', isIdle: true },
      { tsMs: 70_000, totalMiB: 430, isForeground: true, roleId: 'luffy', isIdle: true },
      { tsMs: 130_000, totalMiB: 460, isForeground: true, roleId: 'luffy', isIdle: true },
      { tsMs: 190_000, totalMiB: 490, isForeground: true, roleId: 'luffy', isIdle: true },
      { tsMs: 250_000, totalMiB: 520, isForeground: true, roleId: 'luffy', isIdle: true },
    ]
    const risingResult = evaluateMemoryTrend(risingSamples, {
      activeRoleId: 'luffy',
      lastBaselineResetAtMs: 0,
      nowMs: 260_000,
    })
    expect(risingResult.trend.status).toBe('suspected_growth')
    expect(risingResult.trend.comparableIdleWindows).toBe(5)
    expect(risingResult.trend.deltaMiB).toBe(120)
    expect(risingResult.trend.deltaPercent).toBe(30)

    // 3. 累计增幅 < 100 MiB（即使百分比 >= 20%）不误报
    const smallRiseSamples: MemoryIdleSample[] = [
      { tsMs: 10_000, totalMiB: 200, isForeground: true, roleId: 'luffy', isIdle: true },
      { tsMs: 70_000, totalMiB: 215, isForeground: true, roleId: 'luffy', isIdle: true },
      { tsMs: 130_000, totalMiB: 230, isForeground: true, roleId: 'luffy', isIdle: true },
      { tsMs: 190_000, totalMiB: 245, isForeground: true, roleId: 'luffy', isIdle: true },
      { tsMs: 250_000, totalMiB: 260, isForeground: true, roleId: 'luffy', isIdle: true },
    ]
    const smallRise = evaluateMemoryTrend(smallRiseSamples, {
      activeRoleId: 'luffy',
      lastBaselineResetAtMs: 0,
      nowMs: 260_000,
    })
    expect(smallRise.trend.status).toBe('stable')

    // 4. 切换角色或重置基线后重新计数
    const switchedRole = evaluateMemoryTrend(risingSamples, {
      activeRoleId: 'zoro',
      lastBaselineResetAtMs: 255_000,
      nowMs: 260_000,
    })
    expect(switchedRole.trend.status).toBe('reset')
    expect(switchedRole.trend.comparableIdleWindows).toBe(0)
  })

  it('白名单 IPC 排除高频流式通道；历史统计投影严禁泄露任何敏感标识或自由文本', () => {
    for (const excluded of APP_HEALTH_EXCLUDED_STREAM_CHANNELS) {
      expect(resolveWhitelistedIpcCategory(excluded)).toBeNull()
    }
    expect(resolveWhitelistedIpcCategory('session:get')).toBe('session_io')
    expect(resolveWhitelistedIpcCategory('unknown:arbitrary:channel')).toBeNull()

    const mockHistory: DiagnosticHistoryResult = {
      state: 'ready',
      records: [
        {
          id: 'run-secret:span:1',
          processRunId: 'run-secret',
          kind: 'span',
          occurredAt: 100_000,
          updatedAt: 105_500,
          status: 'ok',
          phase: 'ended',
          spanType: 'llm_request',
          caller: 'main',
          spanId: 'span-secret',
          roleId: 'luffy-secret-role',
          sessionId: 'sess-secret-123',
          durationMs: 5_500,
          omittedFields: 0,
        },
        {
          id: 'run-secret:span:2',
          processRunId: 'run-secret',
          kind: 'span',
          occurredAt: 101_000,
          updatedAt: 101_200,
          status: 'error',
          phase: 'ended',
          spanType: 'tool_execution',
          caller: 'tool',
          spanId: 'span-secret-2',
          durationMs: 200,
          omittedFields: 0,
        },
      ],
      hasMore: false,
      generatedAt: 106_000,
      coverage: {
        recordingSince: 90_000,
        retainedFrom: 0,
        processRunId: 'run-secret',
        pending: 0,
        dropped: 0,
        pruned: 0,
        writeFailures: 0,
        invalidStored: 0,
      },
      boundary: 'sk-secret-token-should-never-appear-in-projection',
    }

    const projection = projectDiagnosticHistoryStats(mockHistory, 300, 106_000)
    expect(projection).toEqual({
      state: 'ready',
      windowSec: 300,
      llmRequestCount: 1,
      llmErrorCount: 0,
      llmDurationP50Ms: 5_500,
      llmDurationP95Ms: 5_500,
      toolCallCount: 1,
      toolErrorCount: 1,
      toolDurationP95Ms: 200,
      compressCount: 0,
    })
    const serialized = JSON.stringify(projection)
    expect(serialized).not.toContain('secret')
    expect(serialized).not.toContain('luffy')
    expect(serialized).not.toContain('sk-')
  })

  it('监测器复现主/渲染阻塞、冷启首击、慢 IPC、模型慢区分、关闭清空、后台/休眠复位、重复挂载与过载自熔断', () => {
    let monoMs = 1_000
    let epochMs = 1_700_000_000_000
    let loopMaxNs = 5_000_000 // 5ms
    let tickExtraCostMs = 0
    let llmHistoryMs = 1_200

    const fakeLoopMonitor = {
      enable: vi.fn(),
      disable: vi.fn(),
      reset: vi.fn(),
      percentile: (p: number) => (p === 50 ? 2_000_000 : loopMaxNs),
      get max() { return loopMaxNs },
    }

    const historyQuerySpy = vi.fn(() => ({
      state: 'ready' as const,
      records: [{
        id: 'r:span:1',
        processRunId: 'r',
        kind: 'span' as const,
        occurredAt: epochMs - 5_000,
        updatedAt: epochMs - 5_000 + llmHistoryMs,
        status: 'ok' as const,
        phase: 'ended' as const,
        spanType: 'llm_request' as const,
        caller: 'main',
        spanId: 's1',
        durationMs: llmHistoryMs,
        omittedFields: 0,
      }],
      hasMore: false,
      generatedAt: epochMs,
      coverage: { recordingSince: null, retainedFrom: 0, processRunId: null, pending: 0, dropped: 0, pruned: 0, writeFailures: 0, invalidStored: 0 },
      boundary: '',
    }))

    const monitor = new AppHealthMonitor({
      nowMonotonicMs: () => monoMs,
      nowEpochMs: () => epochMs,
      getProcessMetrics: () => {
        if (tickExtraCostMs > 0) monoMs += tickExtraCostMs
        return [
          { type: 'Browser', cpuPercent: 3.5, workingSetSizeKiB: 150 * 1024 },
          { type: 'Tab', cpuPercent: 8.2, workingSetSizeKiB: 260 * 1024 },
        ]
      },
      getEnvironmentMeta: () => ({
        appVersion: '0.1.12',
        osPlatform: 'darwin',
        osRelease: '24.1.0',
        processArch: 'arm64',
        translationStatus: 'rosetta2',
        gpuCompositing: 'disabled_software',
      }),
      getActiveRoleId: () => 'luffy',
      isChatGenerating: () => false,
      isRoleSwitching: () => false,
      createEventLoopMonitor: () => fakeLoopMonitor,
      queryDiagnosticHistory: historyQuerySpy,
    }, { uncoveredStartupWindowMs: 640 })

    // 幂等重复 start 不重复 enable，且默认采样间隔 >= 2 秒（5 秒节能默认）
    monitor.start()
    monitor.start()
    expect(fakeLoopMonitor.enable).toHaveBeenCalledTimes(1)
    expect(monitor.getSampleIntervalMs()).toBe(APP_HEALTH_LIMITS.defaultProcessSampleIntervalMs)
    expect(monitor.getSampleIntervalMs()).toBeGreaterThanOrEqual(APP_HEALTH_LIMITS.minProcessSampleIntervalMs)

    // 模型慢 + 界面正常 → 准确区分 model_slow_not_ui_freeze
    llmHistoryMs = 6_200
    monoMs += 10_000
    monitor.sampleOnce()
    const modelSlowSummary = monitor.getSummary('last_5m')
    expect(modelSlowSummary.diagnosis.possibleCauses.some((c) => c.code === 'model_slow_not_ui_freeze')).toBe(true)

    // 注入主进程阻塞 + 慢 IPC + 渲染冷启首击与卡顿
    llmHistoryMs = 900
    loopMaxNs = 1_350_000_000 // 1350ms
    monoMs += 2_000
    monitor.sampleOnce()
    expect(monitor.recordIpcTiming('session:get', 620)).toBe(true)
    expect(monitor.recordIpcTiming('chat:event', 900)).toBe(false) // 流式通道排除

    const ingest1 = monitor.ingestRendererSample(1, {
      bucketTsMs: monoMs,
      durationMs: 1_000,
      longTaskCount: 2,
      longTaskMaxMs: 1_180,
      longTaskTotalMs: 1_500,
      inputDelaySamplesMs: [1_420],
      paintDelaySamplesMs: [180],
      firstClickAfterReadyMs: 1_420,
      userTyping: false,
      capabilityAvailable: true,
      visible: true,
    })
    expect(ingest1.accepted).toBe(true)

    // 1 秒内重复上报被限频拦截
    const ingestRateLimited = monitor.ingestRendererSample(1, {
      bucketTsMs: monoMs + 100,
      durationMs: 1_000,
      longTaskCount: 0,
      longTaskMaxMs: 0,
      longTaskTotalMs: 0,
      inputDelaySamplesMs: [],
      paintDelaySamplesMs: [],
      userTyping: false,
      capabilityAvailable: true,
      visible: true,
    })
    expect(ingestRateLimited).toEqual({ accepted: false, reason: 'rate_limited' })

    const diag = monitor.getSummary('last_incident')
    expect(diag.diagnosis.observedFacts.some((f) => f.code === 'main_loop_blocking_observed')).toBe(true)
    expect(diag.diagnosis.observedFacts.some((f) => f.code === 'cold_start_first_click_slow')).toBe(true)
    expect(diag.diagnosis.observedFacts.some((f) => f.code === 'slow_ipc_observed')).toBe(true)
    expect(diag.diagnosis.observedFacts.some((f) => f.code === 'rosetta_translation_active')).toBe(true)
    expect(diag.diagnosis.observedFacts.some((f) => f.code === 'gpu_software_compositing')).toBe(true)
    expect(diag.diagnosis.missingEvidence).toContain('early_startup_gap')

    // 文本渲染受字节/字符硬上限约束
    const toolText = formatAppHealthToolText(diag)
    expect(Buffer.byteLength(toolText, 'utf8')).toBeLessThanOrEqual(APP_HEALTH_LIMITS.maxToolOutputBytes)
    const reportMd = formatPerformanceFeedbackMarkdown(diag)
    expect(reportMd.length).toBeLessThanOrEqual(APP_HEALTH_LIMITS.maxReportChars)

    // 休眠暂停与唤醒重置基线（前台窗口唤醒后必须自动恢复 loopMonitor 与周期采样）
    const enableBeforeSuspend = fakeLoopMonitor.enable.mock.calls.length
    const disableBeforeSuspend = fakeLoopMonitor.disable.mock.calls.length
    monitor.onSystemSuspend()
    expect(fakeLoopMonitor.disable.mock.calls.length).toBeGreaterThan(disableBeforeSuspend)
    expect(monitor.recordIpcTiming('session:get', 500)).toBe(false)
    monoMs += 5_000
    monitor.onSystemResume()
    expect(fakeLoopMonitor.enable.mock.calls.length).toBeGreaterThan(enableBeforeSuspend)
    expect(monitor.recordIpcTiming('session:get', 50)).toBe(true)

    // 后台暂停事件循环监控与周期采样，且后台主线程长阻塞不计入前台独立卡顿也不升级为 severe
    monitor.clearSamples()
    const disableCallsBeforeBg = fakeLoopMonitor.disable.mock.calls.length
    monitor.onWindowVisibilityChanged(false)
    expect(fakeLoopMonitor.disable.mock.calls.length).toBeGreaterThan(disableCallsBeforeBg)
    loopMaxNs = 1_500_000_000
    for (let i = 0; i < 4; i += 1) {
      monoMs += 4_000
      monitor.sampleOnce()
    }
    const bgSummary = monitor.getSummary('last_5m')
    expect(bgSummary.rendererMetrics.blockingIncidentCount).toBe(0)
    expect(bgSummary.severity).not.toBe('severe')
    monitor.onWindowVisibilityChanged(true)

    // 过载自降频（5s → 10s）再连续过载触发熔断
    loopMaxNs = 2_000_000
    tickExtraCostMs = 40
    for (let i = 0; i < 3; i += 1) {
      monoMs += 2_000
      monitor.sampleOnce()
    }
    expect(monitor.getSampleIntervalMs()).toBe(APP_HEALTH_LIMITS.degradedProcessSampleIntervalMs)
    for (let i = 0; i < 3; i += 1) {
      monoMs += 5_000
      monitor.sampleOnce()
    }
    expect(monitor.getStatus()).toBe('circuit_open')

    // 关闭立即清空所有样本且关闭态读取摘要不触碰历史读盘
    monitor.stopAndClear()
    historyQuerySpy.mockClear()
    const disabledSummary = monitor.getSummary('last_5m')
    expect(disabledSummary.monitoringStatus).toBe('disabled')
    expect(disabledSummary.bufferStats.sampleCount).toBe(0)
    expect(disabledSummary.bufferStats.usedBytes).toBe(0)
    expect(disabledSummary.historyProjection.state).toBe('unavailable')
    expect(historyQuerySpy).not.toHaveBeenCalled()
  })

  it('冻结预览服务：验证指纹绑定、过期强阻断、外链拦截器、打开失败兜底与取消零外发', async () => {
    let nowMs = 1_700_000_000_000
    const openedUrls: string[] = []
    let shouldFailOpen = false
    const service = new HealthFeedbackPreviewService({
      now: () => nowMs,
      openExternal: async (url) => {
        if (shouldFailOpen) throw new Error('offline')
        openedUrls.push(url)
      },
    })

    const historyQuerySpy = vi.fn(() => ({
      state: 'ready' as const,
      records: [{
        id: 'r:span:1',
        processRunId: 'r',
        kind: 'span' as const,
        occurredAt: epochMs - 5_000,
        updatedAt: epochMs - 5_000 + llmHistoryMs,
        status: 'ok' as const,
        phase: 'ended' as const,
        spanType: 'llm_request' as const,
        caller: 'main',
        spanId: 's1',
        durationMs: llmHistoryMs,
        omittedFields: 0,
      }],
      hasMore: false,
      generatedAt: epochMs,
      coverage: { recordingSince: null, retainedFrom: 0, processRunId: null, pending: 0, dropped: 0, pruned: 0, writeFailures: 0, invalidStored: 0 },
      boundary: '',
    }))

    const monitor = new AppHealthMonitor({
      getProcessMetrics: () => [],
      getEnvironmentMeta: () => ({ appVersion: '0.1.12', osPlatform: 'darwin', osRelease: '15', processArch: 'arm64', translationStatus: 'native', gpuCompositing: 'enabled' }),
      getActiveRoleId: () => 'luffy',
      isChatGenerating: () => false,
      isRoleSwitching: () => false,
      createEventLoopMonitor: () => null,
    })
    monitor.start()
    const summary = monitor.getSummary('last_5m')
    monitor.stopAndClear()

    const preview = service.createPreview(summary)
    expect(preview.githubUrl).toBeTruthy()
    expect(isAllowedPerformanceIssueUrl(preview.githubUrl!)).toBe(true)
    expect(preview.githubUrl!.startsWith(APP_HEALTH_GITHUB_ISSUE_BASE)).toBe(true)

    // 指纹不匹配阻断
    const badFp = await service.openDraft({ previewId: preview.previewId, fingerprint: '0000000000000000' })
    expect(badFp.ok).toBe(false)
    expect(badFp.status).toBe('fingerprint_mismatch')
    expect(openedUrls).toHaveLength(0)

    // 正常打开草稿
    const okRes = await service.openDraft({ previewId: preview.previewId, fingerprint: preview.fingerprint })
    expect(okRes.ok).toBe(true)
    expect(okRes.status).toBe('opened_draft')
    expect(okRes.message).toContain('尚未提交')
    expect(openedUrls).toHaveLength(1)

    // 打开失败返回可复制兜底，绝不声称已提交
    shouldFailOpen = true
    const failRes = await service.openDraft({ previewId: preview.previewId, fingerprint: preview.fingerprint })
    expect(failRes.ok).toBe(false)
    expect(failRes.status).toBe('open_failed')
    expect(failRes.fallbackCopyAvailable).toBe(true)
    expect(failRes.message).not.toContain('已提交')
    shouldFailOpen = false

    // 过期后强制重新预览
    nowMs += APP_HEALTH_LIMITS.previewTtlMs + 1_000
    const expiredRes = await service.openDraft({ previewId: preview.previewId, fingerprint: preview.fingerprint })
    expect(expiredRes.ok).toBe(false)
    expect(expiredRes.status).toBe('expired')

    // URL 超长自动降级为手动复制
    const huge = buildPerformanceGitHubIssueUrl('卡顿报告'.repeat(1_200))
    expect(huge.urlTooLong).toBe(true)
    expect(huge.url).toBeNull()
    expect(isAllowedPerformanceIssueUrl('https://evil.example.com/issues/new')).toBe(false)
    expect(isAllowedPerformanceIssueUrl('javascript:alert(1)')).toBe(false)
  })
})
