/**
 * 应用卡顿诊断与性能反馈 Playground 四态隔离样张。
 *
 * 背景：P1 已将设置简明与分离清空、伙伴自然简短窄屏提醒、首次授权默认折叠 JSON、
 *       人话优先可核对完整原文报告、单一反馈槽及 640×400 单层滚动固定底栏全部回流正式组件。
 * 设计意图：移除所有重复手抄的弹窗、提醒条与授权卡片布局，直接复用正式单源组件
 *           （`HealthProactiveReminderBanner`、`PermissionConfirmCard`、`HealthFeedbackPreviewModal`
 *           及 `buildPlainHealthHeadline`），仅保留四态确定性夹具、场景切换器、过期模拟按钮与外链拦截器。
 * 关键约束：
 * - 不调用 `window.electronAPI`，不修改正式设置或真实数据，不创建真实 GitHub Issue。
 * - 外发草稿经受控拦截器验证：取消与过期绝不触发外链，打开草稿只提示「尚未提交」。
 */

import { type CSSProperties, useCallback, useMemo, useState } from 'react'
import { Activity, ExternalLink, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react'
import {
  APP_DIAGNOSTICS_FIRST_USE_CONSENT_NOTICE,
  APP_HEALTH_GITHUB_DISCLOSURE,
  APP_HEALTH_GITHUB_REPO,
  APP_HEALTH_LIMITS,
  appHealthSummarySchema,
  buildPerformanceGitHubIssueUrl,
  formatPerformanceFeedbackMarkdown,
  isAllowedPerformanceIssueUrl,
  renderCauseText,
  renderFactText,
  renderMissingEvidenceText,
  renderSuggestionText,
  type AppHealthSummary,
} from '../../shared/app-health'
import { LAYOUT_CLASSES } from '../../shared/content-layout'
import { PermissionConfirmCard } from '../chat/PermissionConfirmCard'
import { ActionButton } from '../foundation/ActionButton'
import { Badge } from '../foundation/Badge'
import { InlineNotice } from '../foundation/InlineNotice'
import { MetricStrip } from '../foundation/MetricStrip'
import { HealthFeedbackPreviewModal, type HealthFeedbackNotice } from '../health/HealthFeedbackPreviewModal'
import { HealthProactiveReminderBanner } from '../health/HealthProactiveReminderBanner'
import { buildPlainHealthHeadline } from '../health/health-summary-presentation'
import { SettingCard, SettingRow, SettingSwitch } from '../settings/SettingsFields'

export type AppHealthCandidateScene = 'normal' | 'insufficient' | 'severe_lag' | 'open_failed'

const SCENE_OPTIONS: readonly { id: AppHealthCandidateScene; label: string }[] = [
  { id: 'normal', label: '正常' },
  { id: 'insufficient', label: '证据不足' },
  { id: 'severe_lag', label: '严重卡顿' },
  { id: 'open_failed', label: '打开失败' },
]

export interface AppHealthDiagnosticsCandidateProps {
  panelStyle?: CSSProperties
  initialScene?: AppHealthCandidateScene
  /** 测试/验收外发拦截器：验证 URL 与取消不外发，绝不创建真实 GitHub Issue。 */
  onOpenExternalInterceptor?: (url: string) => Promise<{ ok: boolean; error?: string }>
}

function buildFixtureSummary(scene: AppHealthCandidateScene): AppHealthSummary {
  const baseBuffer = {
    usedBytes: 48_120,
    maxBytes: APP_HEALTH_LIMITS.maxRingBufferBytes,
    sampleCount: 42,
    evictedCount: 0,
    sampleIntervalMs: APP_HEALTH_LIMITS.defaultProcessSampleIntervalMs,
  } as const

  if (scene === 'normal') {
    return appHealthSummarySchema.parse({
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
      uncoveredStartupWindowMs: 420,
      processMetrics: [
        { category: 'browser', sampleCount: 30, cpuPercentP50: 1.8, cpuPercentP95: 4.6, cpuPercentMax: 6.2, memoryMiBP50: 142, memoryMiBP95: 151, memoryMiBMax: 154 },
        { category: 'renderer', sampleCount: 30, cpuPercentP50: 3.1, cpuPercentP95: 7.4, cpuPercentMax: 11.2, memoryMiBP50: 218, memoryMiBP95: 230, memoryMiBMax: 234 },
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
      ipcMetrics: [
        { category: 'session_io', count: 14, durationP50Ms: 5.1, durationP95Ms: 18.4, durationMaxMs: 26.2, slowCount: 0 },
        { category: 'companion_read', count: 9, durationP50Ms: 3.8, durationP95Ms: 12.1, durationMaxMs: 19.0, slowCount: 0 },
      ],
      historyProjection: {
        state: 'ready',
        windowSec: 300,
        llmRequestCount: 3,
        llmErrorCount: 0,
        llmDurationP50Ms: 1_240,
        llmDurationP95Ms: 2_180,
        toolCallCount: 4,
        toolErrorCount: 0,
        toolDurationP95Ms: 92,
        compressCount: 0,
      },
      memoryTrend: {
        status: 'stable',
        comparableIdleWindows: 6,
        firstMedianMiB: 356,
        latestMedianMiB: 364,
        deltaMiB: 8,
        deltaPercent: 2.25,
      },
      diagnosis: {
        observedFacts: [{ code: 'no_recent_blocking' }],
        possibleCauses: [{ code: 'insufficient_evidence_to_locate', relation: 'suspected', confidence: 'low' }],
        missingEvidence: ['early_startup_gap'],
        suggestions: ['wait_and_collect_more_samples'],
      },
      bufferStats: baseBuffer,
    })
  }

  if (scene === 'insufficient') {
    return appHealthSummarySchema.parse({
      schemaVersion: 1,
      scope: 'last_5m',
      monitoringStatus: 'insufficient_data',
      severity: 'insufficient_data',
      relativeWindowSec: 45,
      appVersion: '0.1.12',
      osPlatform: 'darwin',
      osMajorVersion: '15',
      processArch: 'arm64',
      translationStatus: 'native',
      gpuCompositing: 'unknown',
      startupStage: 'ready',
      uncoveredStartupWindowMs: 1_850,
      processMetrics: [],
      mainEventLoop: { lagP50Ms: null, lagP95Ms: null, lagMaxMs: null, blockingEventCount: 0 },
      rendererMetrics: {
        capabilityAvailable: false,
        longTaskCount: 0,
        longTaskP95Ms: null,
        longTaskMaxMs: null,
        inputDelayP50Ms: null,
        inputDelayP95Ms: null,
        inputDelayMaxMs: null,
        paintDelayP95Ms: null,
        blockingIncidentCount: 0,
        coldStartFirstClickMs: null,
      },
      ipcMetrics: [],
      historyProjection: {
        state: 'unavailable',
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
        status: 'insufficient_data',
        comparableIdleWindows: 1,
        firstMedianMiB: null,
        latestMedianMiB: null,
        deltaMiB: null,
        deltaPercent: null,
      },
      diagnosis: {
        observedFacts: [],
        possibleCauses: [{ code: 'insufficient_evidence_to_locate', relation: 'suspected', confidence: 'low' }],
        missingEvidence: [
          'early_startup_gap',
          'renderer_capability_unavailable',
          'insufficient_idle_memory_windows',
          'history_projection_unavailable',
        ],
        suggestions: ['wait_and_collect_more_samples'],
      },
      bufferStats: { ...baseBuffer, usedBytes: 0, sampleCount: 0 },
    })
  }

  // severe_lag 与 open_failed 共用严重卡顿样张，后者演示外链打开失败的恢复路径
  return appHealthSummarySchema.parse({
    schemaVersion: 1,
    scope: 'last_incident',
    monitoringStatus: 'active',
    severity: 'severe',
    relativeWindowSec: 120,
    appVersion: '0.1.12',
    osPlatform: 'darwin',
    osMajorVersion: '15',
    processArch: 'x64',
    translationStatus: 'rosetta2',
    gpuCompositing: 'disabled_software',
    startupStage: 'ready',
    uncoveredStartupWindowMs: 920,
    processMetrics: [
      { category: 'browser', sampleCount: 40, cpuPercentP50: 14.2, cpuPercentP95: 62.5, cpuPercentMax: 88.4, memoryMiBP50: 210, memoryMiBP95: 248, memoryMiBMax: 256 },
      { category: 'renderer', sampleCount: 40, cpuPercentP50: 24.5, cpuPercentP95: 94.0, cpuPercentMax: 118.2, memoryMiBP50: 412, memoryMiBP95: 538, memoryMiBMax: 560 },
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
    ipcMetrics: [
      { category: 'session_io', count: 18, durationP50Ms: 42, durationP95Ms: 480, durationMaxMs: 1_120, slowCount: 4 },
      { category: 'workspace_io', count: 6, durationP50Ms: 28, durationP95Ms: 310, durationMaxMs: 640, slowCount: 2 },
    ],
    historyProjection: {
      state: 'ready',
      windowSec: 120,
      llmRequestCount: 2,
      llmErrorCount: 0,
      llmDurationP50Ms: 1_450,
      llmDurationP95Ms: 1_920,
      toolCallCount: 2,
      toolErrorCount: 0,
      toolDurationP95Ms: 180,
      compressCount: 0,
    },
    memoryTrend: {
      status: 'suspected_growth',
      comparableIdleWindows: 6,
      firstMedianMiB: 420,
      latestMedianMiB: 548,
      deltaMiB: 128,
      deltaPercent: 30.48,
    },
    diagnosis: {
      observedFacts: [
        { code: 'renderer_input_blocking_observed', count: 4, durationMs: 2_640 },
        { code: 'cold_start_first_click_slow', durationMs: 2_640 },
        { code: 'main_loop_blocking_observed', count: 3, durationMs: 1_260 },
        { code: 'slow_ipc_observed', count: 6, durationMs: 1_120 },
        { code: 'rosetta_translation_active' },
        { code: 'gpu_software_compositing' },
        { code: 'memory_suspected_growth', deltaMiB: 128, deltaPercent: 30.5 },
      ],
      possibleCauses: [
        { code: 'renderer_main_thread_busy', relation: 'correlated', confidence: 'medium' },
        { code: 'main_thread_contention', relation: 'correlated', confidence: 'medium' },
        { code: 'ipc_roundtrip_wait', relation: 'correlated', confidence: 'medium' },
        { code: 'rosetta_arch_mismatch', relation: 'correlated', confidence: 'medium' },
        { code: 'gpu_software_fallback', relation: 'correlated', confidence: 'low' },
        { code: 'memory_growth_unproven_leak', relation: 'suspected', confidence: 'low' },
      ],
      missingEvidence: ['early_startup_gap'],
      suggestions: ['use_native_arm64_build', 'check_gpu_acceleration', 'share_sanitized_github_report'],
    },
    bufferStats: { ...baseBuffer, usedBytes: 186_400, sampleCount: 184 },
  })
}

export function AppHealthDiagnosticsCandidate({
  panelStyle,
  initialScene = 'normal',
  onOpenExternalInterceptor,
}: AppHealthDiagnosticsCandidateProps) {
  const [scene, setScene] = useState<AppHealthCandidateScene>(initialScene)
  const [monitoringEnabled, setMonitoringEnabled] = useState(true)
  const [proactiveTipsEnabled, setProactiveTipsEnabled] = useState(true)
  const [samplesCleared, setSamplesCleared] = useState(false)
  const [reminderDismissed, setReminderDismissed] = useState(false)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewRevision, setPreviewRevision] = useState(1)
  const [previewExpired, setPreviewExpired] = useState(false)
  const [modalNotice, setModalNotice] = useState<HealthFeedbackNotice | null>(null)
  const [feedbackNotice, setFeedbackNotice] = useState<HealthFeedbackNotice | null>(null)
  const [lastInterceptedUrl, setLastInterceptedUrl] = useState<string | null>(null)
  const [consentPreviewOpen, setConsentPreviewOpen] = useState(false)

  const summary = useMemo(() => buildFixtureSummary(scene), [scene])
  const markdown = useMemo(() => formatPerformanceFeedbackMarkdown(summary), [summary])
  const issueUrlInfo = useMemo(() => buildPerformanceGitHubIssueUrl(markdown), [markdown])
  const plainHeadline = useMemo(() => buildPlainHealthHeadline(summary), [summary])

  const selectScene = (next: AppHealthCandidateScene) => {
    setScene(next)
    setSamplesCleared(false)
    setReminderDismissed(false)
    setPreviewExpired(false)
    setModalNotice(null)
    setFeedbackNotice(null)
    if (next === 'open_failed') {
      setPreviewOpen(true)
    }
  }

  const openPreviewModal = useCallback(() => {
    setPreviewExpired(false)
    setModalNotice(null)
    setPreviewRevision((rev) => rev + 1)
    setFeedbackNotice(null)
    setPreviewOpen(true)
  }, [])

  const closePreviewModal = useCallback(() => {
    setPreviewOpen(false)
    setModalNotice(null)
    setFeedbackNotice({ tone: 'info', text: '已取消外发，未访问任何外部地址。' })
  }, [])

  const copyReport = useCallback(async () => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(markdown)
        setModalNotice({ tone: 'success', text: '已复制完整脱敏报告，可直接粘贴到 GitHub 反馈页。' })
        return
      }
      throw new Error('clipboard unavailable')
    } catch {
      setModalNotice({ tone: 'warning', text: '剪贴板暂不可用，请展开「核对完整脱敏原文」手动复制。' })
    }
  }, [markdown])

  const openDraft = useCallback(async () => {
    if (previewExpired) {
      setModalNotice({ tone: 'warning', text: '冻结预览已过期，请点击「重新生成预览」后再打开草稿。' })
      return
    }
    if (issueUrlInfo.urlTooLong || !issueUrlInfo.url || !isAllowedPerformanceIssueUrl(issueUrlInfo.url)) {
      setModalNotice({ tone: 'warning', text: '脱敏报告超出浏览器地址栏上限，请点击「复制脱敏报告」手动提交（尚未提交）。' })
      return
    }
    if (scene === 'open_failed') {
      const msg: HealthFeedbackNotice = {
        tone: 'danger',
        text: '无法在系统浏览器打开草稿页（模拟离线或无关联浏览器），请点击「复制脱敏报告」手动提交；当前尚未提交。',
      }
      setModalNotice(msg)
      setFeedbackNotice(msg)
      return
    }

    const globalInterceptor = typeof window !== 'undefined'
      ? (window as unknown as { __appHealthOpenExternalInterceptor?: (url: string) => Promise<{ ok: boolean; error?: string }> }).__appHealthOpenExternalInterceptor
      : undefined
    const interceptor = onOpenExternalInterceptor ?? globalInterceptor

    if (interceptor) {
      const result = await interceptor(issueUrlInfo.url)
      if (!result.ok) {
        const errMsg: HealthFeedbackNotice = {
          tone: 'danger',
          text: result.error || '浏览器打开失败，请改用「复制脱敏报告」手动提交；尚未提交。',
        }
        setModalNotice(errMsg)
        setFeedbackNotice(errMsg)
        return
      }
      setLastInterceptedUrl(issueUrlInfo.url)
      const okMsg: HealthFeedbackNotice = {
        tone: 'success',
        text: '已在拦截器中打开 GitHub Issue 草稿（尚未提交，未创建真实 Issue）。',
      }
      setModalNotice(okMsg)
      setFeedbackNotice(okMsg)
      return
    }

    setLastInterceptedUrl(issueUrlInfo.url)
    const dryRunMsg: HealthFeedbackNotice = {
      tone: 'success',
      text: '隔离预览已验证草稿链接合法（尚未提交，Playground 不访问外网）。',
    }
    setModalNotice(dryRunMsg)
    setFeedbackNotice(dryRunMsg)
  }, [issueUrlInfo, onOpenExternalInterceptor, previewExpired, scene])

  const statusMeta = !monitoringEnabled
    ? { label: '已关闭', tone: 'neutral' as const }
    : samplesCleared || summary.monitoringStatus === 'insufficient_data'
      ? { label: '样本不足', tone: 'neutral' as const }
      : summary.severity === 'severe'
        ? { label: '近期严重卡顿', tone: 'danger' as const }
        : { label: '运行平稳', tone: 'success' as const }

  const metrics = useMemo(() => [
    {
      label: '输入延迟 P95',
      value: summary.rendererMetrics.inputDelayP95Ms === null ? '未知' : `${Math.round(summary.rendererMetrics.inputDelayP95Ms)} ms`,
      tone: (summary.rendererMetrics.inputDelayP95Ms ?? 0) >= 1_000 ? 'danger' as const : 'default' as const,
    },
    {
      label: '主线程阻塞',
      value: `${summary.mainEventLoop.blockingEventCount} 次`,
      subValue: summary.mainEventLoop.lagMaxMs === null ? '未知' : `峰值 ${Math.round(summary.mainEventLoop.lagMaxMs)} ms`,
      tone: summary.mainEventLoop.blockingEventCount > 0 ? 'danger' as const : 'default' as const,
    },
    {
      label: '独立卡顿',
      value: `${summary.rendererMetrics.blockingIncidentCount} 次`,
      tone: summary.rendererMetrics.blockingIncidentCount >= 3 ? 'danger' as const : 'default' as const,
    },
    {
      label: '内存趋势',
      value: summary.memoryTrend.status === 'suspected_growth'
        ? '疑似增长'
        : summary.memoryTrend.status === 'stable'
          ? '平稳'
          : '样本不足',
      subValue: `${summary.memoryTrend.comparableIdleWindows} 个窗口`,
      tone: summary.memoryTrend.status === 'suspected_growth' ? 'accent' as const : 'default' as const,
    },
  ], [summary])

  const sampleCount = !monitoringEnabled || samplesCleared ? 0 : summary.bufferStats.sampleCount

  return (
    <div className={LAYOUT_CLASSES.section} data-testid="app-health-candidate">
      <SettingCard testId="app-health-candidate-card">
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Activity size={15} style={{ color: 'var(--accent-fg)' }} aria-hidden="true" />
              <span className="text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                性能监测与卡顿反馈（隔离样张）
              </span>
            </div>
            <div
              className="flex flex-wrap items-center gap-1"
              data-playground-switcher
              role="tablist"
              aria-label="应用卡顿诊断样张状态"
              data-testid="app-health-scene-switcher"
            >
              {SCENE_OPTIONS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={scene === item.id}
                  data-selected={scene === item.id ? 'true' : undefined}
                  data-testid={`app-health-scene-${item.id}`}
                  onClick={() => selectScene(item.id)}
                  className="settings-option px-2.5 py-1 text-[11px]"
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          <SettingSwitch
            checked={monitoringEnabled}
            label="卡顿监测"
            description="只在本机保留最近 10 分钟的性能记录，关闭监测或退出应用时清空。"
            onChange={(checked) => {
              setMonitoringEnabled(checked)
              if (!checked) setSamplesCleared(true)
              else setSamplesCleared(false)
              setFeedbackNotice({
                tone: 'info',
                text: checked ? '已开启本地性能监测（隔离样张）。' : '已关闭本地监测并清空内存样本（隔离样张）。',
              })
            }}
            testId="app-health-toggle-monitoring"
          />

          <div className="border-t pt-4" style={{ borderColor: 'var(--border-subtle)' }}>
            <SettingSwitch
              checked={proactiveTipsEnabled}
              disabled={!monitoringEnabled}
              label="卡顿时提醒我"
              description="连续卡顿后，伙伴会在界面恢复时提醒你。静音或勿扰时不打扰。"
              onChange={setProactiveTipsEnabled}
              testId="app-health-toggle-proactive"
            />
          </div>

          {/* 复用正式单源伙伴轻提示组件 */}
          {scene === 'severe_lag' && monitoringEnabled && proactiveTipsEnabled && !reminderDismissed && (
            <HealthProactiveReminderBanner
              companionName="小林"
              incidentCount={summary.rendererMetrics.blockingIncidentCount}
              maxBlockingMs={summary.rendererMetrics.inputDelayMaxMs ?? undefined}
              headline="刚才界面有点卡顿。"
              factSummary="记录只保存在本机"
              onOpenReport={openPreviewModal}
              onDismiss={() => {
                setReminderDismissed(true)
                setFeedbackNotice({ tone: 'info', text: '今日不再弹出卡顿提醒（不影响对话记录）。' })
              }}
            />
          )}

          <div className="space-y-3 border-t pt-4" style={{ borderColor: 'var(--border-subtle)' }} data-testid="app-health-diagnosis-grid">
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>当前判断</span>
                <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
              </div>
              <p className="m-0 text-[13px] leading-relaxed" style={{ color: 'var(--text-primary)' }} data-testid="app-health-plain-verdict">
                {plainHeadline}
              </p>
              {summary.diagnosis.suggestions.length > 0 && (
                <p className="m-0 text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  <span className="font-medium" style={{ color: 'var(--text-primary)' }}>建议：</span>
                  {summary.diagnosis.suggestions.map((code) => renderSuggestionText(code)).join(' ')}
                </p>
              )}
            </div>

            <MetricStrip
              items={metrics}
              variant="flush"
              aria-label="当前样张性能关键指标"
              data-testid="app-health-metric-strip"
            />

            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),1fr))] gap-3 text-[12px]" data-testid="app-health-evidence">
              <div className="space-y-1">
                <div className="font-medium" style={{ color: 'var(--text-primary)' }}>观察事实</div>
                {summary.diagnosis.observedFacts.length > 0 ? (
                  <ul className="m-0 list-none space-y-1 p-0" style={{ color: 'var(--text-secondary)' }}>
                    {summary.diagnosis.observedFacts.map((fact, idx) => (
                      <li key={`${fact.code}-${idx}`}>· {renderFactText(fact)}</li>
                    ))}
                  </ul>
                ) : (
                  <div style={{ color: 'var(--text-muted)' }}>当前窗口暂无足够观测样本。</div>
                )}
              </div>

              <div className="space-y-1">
                <div className="font-medium" style={{ color: 'var(--text-primary)' }}>可能原因（仅表相关）与边界</div>
                <ul className="m-0 list-none space-y-1 p-0" style={{ color: 'var(--text-secondary)' }}>
                  {summary.diagnosis.possibleCauses.map((cause, idx) => (
                    <li key={`${cause.code}-${idx}`}>· {renderCauseText(cause)}</li>
                  ))}
                  {summary.diagnosis.missingEvidence.map((code) => (
                    <li key={code} style={{ color: 'var(--text-muted)' }}>· [边界] {renderMissingEvidenceText(code)}</li>
                  ))}
                </ul>
              </div>
            </div>
          </div>

          <div className="border-t pt-4" style={{ borderColor: 'var(--border-subtle)' }}>
            <SettingRow
              label="脱敏性能报告"
              description={`不含设备/角色/模型名、会话、密钥或原始日志；确认后前往 ${APP_HEALTH_GITHUB_REPO}。`}
            >
              <div className="flex flex-wrap items-center gap-2">
                <ActionButton
                  size="sm"
                  onClick={() => setConsentPreviewOpen((open) => !open)}
                  data-testid="app-health-toggle-consent-preview"
                >
                  <ShieldCheck size={12} aria-hidden="true" />
                  首次授权样式
                </ActionButton>
                <ActionButton
                  size="sm"
                  tone="accent"
                  disabled={!monitoringEnabled}
                  onClick={openPreviewModal}
                  data-testid="app-health-open-preview"
                >
                  <ExternalLink size={12} aria-hidden="true" />
                  查看报告
                </ActionButton>
              </div>
            </SettingRow>
          </div>

          <div className="border-t pt-4" style={{ borderColor: 'var(--border-subtle)' }} data-testid="app-health-clear-row">
            <SettingRow
              label="本地性能记录"
              description={sampleCount > 0 ? `已暂存 ${sampleCount} 条记录，退出应用时清空。` : '暂无记录。'}
            >
              <ActionButton
                size="sm"
                variant="plain"
                disabled={!monitoringEnabled || sampleCount === 0}
                onClick={() => {
                  setSamplesCleared(true)
                  setFeedbackNotice({ tone: 'info', text: '已清空本地内存样本（隔离样张）。' })
                }}
                data-testid="app-health-clear-samples"
              >
                <Trash2 size={12} aria-hidden="true" />
                清除记录
              </ActionButton>
            </SettingRow>
          </div>

          {/* 复用正式单源首次授权确认卡片（隔离回调，不写生产权限状态） */}
          {consentPreviewOpen && (
            <div data-testid="app-health-consent-card">
              <PermissionConfirmCard
                toolName="app_diagnostics"
                args={{ scope: 'last_5m', _privacyNotice: APP_DIAGNOSTICS_FIRST_USE_CONSENT_NOTICE }}
                embedded
                onViewLocalDiagnostics={() => {
                  setConsentPreviewOpen(false)
                  openPreviewModal()
                  setFeedbackNotice({ tone: 'info', text: '已改为仅在本地查看摘要，未发送给模型。' })
                }}
                onDeny={() => {
                  setConsentPreviewOpen(false)
                  setFeedbackNotice({ tone: 'info', text: '已拒绝本次读取，未向模型提供性能摘要。' })
                }}
                onAllow={() => {
                  setConsentPreviewOpen(false)
                  setFeedbackNotice({ tone: 'success', text: '已授权本次读取脱敏摘要（隔离样张）。' })
                }}
              />
            </div>
          )}

          {/* 页面级单一反馈槽：弹窗打开时不重复展示，避免双处同时报错或堆叠 Toast */}
          {!previewOpen && feedbackNotice && (
            <InlineNotice tone={feedbackNotice.tone} testId="app-health-feedback-notice">
              {feedbackNotice.text}
            </InlineNotice>
          )}

          {!previewOpen && lastInterceptedUrl && (
            <div className="truncate font-mono text-[11px]" style={{ color: 'var(--text-muted)' }} data-testid="app-health-intercepted-url">
              拦截草稿地址：{lastInterceptedUrl}
            </div>
          )}
        </div>
      </SettingCard>

      {/* 复用正式单源冻结报告预览弹窗，仅通过 headerAction 注入 Playground 模拟过期按钮 */}
      <HealthFeedbackPreviewModal
        open={previewOpen}
        onClose={closePreviewModal}
        title={`脱敏性能报告预览（快照 #${previewRevision}）`}
        targetRepo={APP_HEALTH_GITHUB_REPO}
        disclosure={APP_HEALTH_GITHUB_DISCLOSURE}
        summary={summary}
        markdown={markdown}
        expired={previewExpired}
        urlTooLong={issueUrlInfo.urlTooLong}
        notice={modalNotice}
        openFailedBanner={
          scene === 'open_failed' && !modalNotice
            ? '无法在系统浏览器打开草稿页（模拟离线或无关联浏览器）。可先点击「复制脱敏报告」手动粘贴到 GitHub；当前未提交。'
            : null
        }
        headerAction={
          <ActionButton
            size="sm"
            onClick={() => {
              if (previewExpired) {
                setPreviewExpired(false)
                setPreviewRevision((rev) => rev + 1)
                setModalNotice({ tone: 'info', text: '已重新生成冻结性能报告预览。' })
              } else {
                setPreviewExpired(true)
                setModalNotice(null)
              }
            }}
            data-testid="app-health-preview-expire-toggle"
          >
            <RefreshCw size={12} aria-hidden="true" />
            {previewExpired ? '重新生成预览' : '模拟预览过期'}
          </ActionButton>
        }
        onCopy={() => { void copyReport() }}
        onOpenDraft={() => { void openDraft() }}
        panelStyle={panelStyle}
      />
    </div>
  )
}
