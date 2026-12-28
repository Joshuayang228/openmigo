/**
 * 应用健康人话摘要与文案格式化纯函数单元测试。
 *
 * 背景：正式 UI 与 Playground 共用 `health-summary-presentation.ts`，必须确保人话结论
 *       严格只引用真实存在的指标与可能原因，不编造 Rosetta/软件合成等未观测事实。
 * 设计意图：覆盖禁用、过载保护、严重卡顿（有/无特定因素）、轻度波动、样本不足、平稳、
 *           伙伴提醒真实计数与回退、及 `app_diagnostics` 时间窗标签。
 * 关键约束：无外部 I/O，纯内存断言。
 */

import { describe, expect, it } from 'vitest'
import { APP_HEALTH_LIMITS, type AppHealthSummary } from '../../src/shared/app-health'
import {
  buildPlainHealthHeadline,
  formatAppDiagnosticsScopeLabel,
  formatBlockingDuration,
  formatCompanionReminderCopy,
  resolveHealthModalStatus,
} from '../../src/components/health/health-summary-presentation'

function makeSummary(overrides: Partial<AppHealthSummary> = {}): AppHealthSummary {
  return {
    schemaVersion: 1,
    scope: 'last_5m',
    monitoringStatus: 'active',
    severity: 'normal',
    relativeWindowSec: 300,
    appVersion: '0.1.12',
    osPlatform: 'darwin',
    osMajorVersion: '15',
    processArch: 'arm64',
    translationStatus: 'native',
    gpuCompositing: 'enabled',
    startupStage: 'ready',
    uncoveredStartupWindowMs: 400,
    processMetrics: [],
    mainEventLoop: { lagP50Ms: 5, lagP95Ms: 14, lagMaxMs: 25, blockingEventCount: 0 },
    rendererMetrics: {
      capabilityAvailable: true,
      longTaskCount: 0,
      longTaskP95Ms: null,
      longTaskMaxMs: null,
      inputDelayP50Ms: 8,
      inputDelayP95Ms: 16,
      inputDelayMaxMs: 28,
      paintDelayP95Ms: 16,
      blockingIncidentCount: 0,
      coldStartFirstClickMs: 80,
    },
    ipcMetrics: [],
    historyProjection: {
      state: 'ready',
      windowSec: 300,
      llmRequestCount: 0,
      llmErrorCount: 0,
      llmDurationP50Ms: null,
      llmDurationP95Ms: null,
      toolCallCount: 0,
      toolErrorCount: 0,
      toolDurationP95Ms: null,
      compressCount: 0,
    },
    memoryTrend: {
      status: 'stable',
      comparableIdleWindows: 6,
      firstMedianMiB: 300,
      latestMedianMiB: 305,
      deltaMiB: 5,
      deltaPercent: 1.6,
    },
    diagnosis: {
      observedFacts: [{ code: 'no_recent_blocking' }],
      possibleCauses: [{ code: 'insufficient_evidence_to_locate', relation: 'suspected', confidence: 'low' }],
      missingEvidence: [],
      suggestions: ['wait_and_collect_more_samples'],
    },
    bufferStats: {
      usedBytes: 1024,
      maxBytes: APP_HEALTH_LIMITS.maxRingBufferBytes,
      sampleCount: 10,
      evictedCount: 0,
      sampleIntervalMs: APP_HEALTH_LIMITS.defaultProcessSampleIntervalMs,
    },
    ...overrides,
  }
}

describe('health-summary-presentation', () => {
  it('formats blocking durations concisely', () => {
    expect(formatBlockingDuration(1_890)).toBe('1.9 秒')
    expect(formatBlockingDuration(2_640)).toBe('2.6 秒')
    expect(formatBlockingDuration(420)).toBe('420 ms')
    expect(formatBlockingDuration(null)).toBe('1 秒以上')
    expect(formatBlockingDuration(0)).toBe('1 秒以上')
  })

  it('builds accurate plain headlines without fabricating unobserved causes', () => {
    expect(buildPlainHealthHeadline(makeSummary({ monitoringStatus: 'disabled', severity: 'insufficient_data' })))
      .toContain('已关闭')
    expect(buildPlainHealthHeadline(makeSummary({ monitoringStatus: 'circuit_open', severity: 'insufficient_data' })))
      .toContain('过载保护')
    expect(buildPlainHealthHeadline(makeSummary({ monitoringStatus: 'insufficient_data', severity: 'insufficient_data' })))
      .toContain('有效样本还不够')
    expect(buildPlainHealthHeadline(makeSummary({ severity: 'degraded' })))
      .toContain('轻度卡顿波动')
    expect(buildPlainHealthHeadline(makeSummary({ severity: 'normal' })))
      .toContain('运行平稳')

    const severeNative = makeSummary({
      severity: 'severe',
      rendererMetrics: {
        ...makeSummary().rendererMetrics,
        blockingIncidentCount: 3,
        inputDelayMaxMs: 1_890,
      },
      diagnosis: {
        observedFacts: [{ code: 'renderer_input_blocking_observed', count: 3, durationMs: 1_890 }],
        possibleCauses: [
          { code: 'renderer_main_thread_busy', relation: 'correlated', confidence: 'medium' },
          { code: 'main_thread_contention', relation: 'correlated', confidence: 'medium' },
        ],
        missingEvidence: [],
        suggestions: ['share_sanitized_github_report'],
      },
    })
    const headline = buildPlainHealthHeadline(severeNative)
    expect(headline).toContain('3 次明显界面卡顿')
    expect(headline).toContain('1.9 秒')
    expect(headline).toContain('界面渲染线程繁忙、主进程线程繁忙')
    expect(headline).not.toContain('转译运行')
    expect(headline).not.toContain('软件图形合成')
  })

  it('formats companion reminder copy with real companion identity and metrics, with fallback', () => {
    const structured = formatCompanionReminderCopy({
      companionName: '小林',
      incidentCount: 3,
      maxBlockingMs: 1_890,
      headline: '旧标题',
      factSummary: '旧摘要',
    })
    expect(structured.title).toBe('小林：刚才卡了 3 次，我记下来了。要看看怎么回事吗？')
    expect(structured.subtitle).toBe('最长一次约 1.9 秒 · 记录只保存在本机')

    const fallback = formatCompanionReminderCopy({
      companionName: '小林',
      headline: '本地摘要已记录。',
      factSummary: '仅存内存',
    })
    expect(fallback.title).toBe('小林：本地摘要已记录。')
    expect(fallback.subtitle).toBe('仅存内存')
  })

  it('formats app_diagnostics scope labels for human-readable consent copy', () => {
    expect(formatAppDiagnosticsScopeLabel('last_2m')).toBe('最近 2 分钟')
    expect(formatAppDiagnosticsScopeLabel('last_5m')).toBe('最近 5 分钟')
    expect(formatAppDiagnosticsScopeLabel('last_10m')).toBe('最近 10 分钟')
    expect(formatAppDiagnosticsScopeLabel('last_incident')).toBe('最近一次卡顿窗口')
    expect(formatAppDiagnosticsScopeLabel(undefined)).toBe('最近 5 分钟')
  })

  it('resolves single modal status without replacing disclosure or hiding expired copy results', () => {
    // 默认正常态：无状态横幅，仅展示常驻隐私外发披露
    expect(resolveHealthModalStatus({
      expired: false,
      loadError: null,
      openFailedBanner: null,
      notice: null,
      urlTooLong: false,
    })).toBeNull()

    // 正常态复制成功与打开失败各自作为唯一状态输出
    const activeCopy = resolveHealthModalStatus({
      expired: false,
      loadError: null,
      openFailedBanner: null,
      notice: { tone: 'success', text: '已复制完整脱敏报告，可直接粘贴到 GitHub 反馈页。' },
      urlTooLong: false,
    })
    expect(activeCopy).toEqual({ tone: 'success', text: '已复制完整脱敏报告，可直接粘贴到 GitHub 反馈页。' })

    const activeOpenFailed = resolveHealthModalStatus({
      expired: false,
      loadError: null,
      openFailedBanner: '无法打开浏览器；尚未提交。',
      notice: null,
      urlTooLong: false,
    })
    expect(activeOpenFailed).toEqual({ tone: 'danger', text: '无法打开浏览器；尚未提交。' })

    // 过期基础态
    const expiredOnly = resolveHealthModalStatus({
      expired: true,
      loadError: null,
      openFailedBanner: null,
      notice: null,
      urlTooLong: false,
    })
    expect(expiredOnly?.tone).toBe('warning')
    expect(expiredOnly?.text).toContain('已过期')

    // 过期后复制成功：同时保留复制成功反馈与过期不可外发提醒，绝不误报已提交
    const expiredCopyOk = resolveHealthModalStatus({
      expired: true,
      loadError: null,
      openFailedBanner: null,
      notice: { tone: 'success', text: '已复制完整脱敏报告，可直接粘贴到 GitHub 反馈页。' },
      urlTooLong: false,
    })
    expect(expiredCopyOk?.tone).toBe('success')
    expect(expiredCopyOk?.text).toContain('已复制完整脱敏报告')
    expect(expiredCopyOk?.text).toContain('当前预览已过期')
    expect(expiredCopyOk?.text).toContain('尚未提交')
    expect(expiredCopyOk?.text).not.toContain('已提交')

    // 过期后复制失败：同样清晰呈现剪贴板失败与过期提醒
    const expiredCopyFail = resolveHealthModalStatus({
      expired: true,
      loadError: null,
      openFailedBanner: null,
      notice: { tone: 'warning', text: '剪贴板暂不可用，请展开「核对完整脱敏原文」手动复制。' },
      urlTooLong: false,
    })
    expect(expiredCopyFail?.tone).toBe('warning')
    expect(expiredCopyFail?.text).toContain('剪贴板暂不可用')
    expect(expiredCopyFail?.text).toContain('当前预览已过期')
    expect(expiredCopyFail?.text).toContain('尚未提交')
    expect(expiredCopyFail?.text).not.toContain('已提交')

    // 加载失败与 URL 超长降级
    expect(resolveHealthModalStatus({
      expired: true,
      loadError: '生成预览失败',
      openFailedBanner: null,
      notice: null,
      urlTooLong: false,
    })).toEqual({ tone: 'danger', text: '生成预览失败' })

    const tooLong = resolveHealthModalStatus({
      expired: false,
      loadError: null,
      openFailedBanner: null,
      notice: null,
      urlTooLong: true,
    })
    expect(tooLong?.tone).toBe('warning')
    expect(tooLong?.text).toContain('尚未提交')
  })
})
