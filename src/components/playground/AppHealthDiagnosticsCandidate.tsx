/**
 * 应用卡顿诊断与性能反馈 Playground P0 四态隔离候选。
 *
 * 背景：正式设置关于页、伙伴轻提示与外发 GitHub 草稿确认弹窗必须先在 Playground 完成四态、
 *       明暗主题、窄屏、键盘、取消与过期重预览验收，再经用户明确授权回流正式 UI。
 * 设计意图：完全基于 `src/shared/app-health.ts` 同一白名单契约与固定模板构造四态确定性夹具
 *           （正常 / 证据不足 / 严重卡顿 / 打开失败），复用 Foundation 原语验证交互，零 IPC 写盘与零真实外网请求。
 * 关键约束：
 * - 不调用 `window.electronAPI`，不修改正式设置或创建真实 GitHub Issue。
 * - 外发草稿经受控拦截器验证：取消与过期绝不触发外链，打开草稿只提示「已在浏览器打开草稿，尚未提交」。
 */

import { type CSSProperties, useCallback, useEffect, useMemo, useState } from 'react'
import { Activity, Copy, ExternalLink, RefreshCw, ShieldCheck } from 'lucide-react'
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
import { ActionButton } from '../foundation/ActionButton'
import { InlineNotice } from '../foundation/InlineNotice'
import { MetricStrip } from '../foundation/MetricStrip'
import { ModalShell } from '../foundation/ModalShell'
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
    sampleIntervalMs: APP_HEALTH_LIMITS.minProcessSampleIntervalMs,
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
  const [reminderDismissed, setReminderDismissed] = useState(false)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewRevision, setPreviewRevision] = useState(1)
  const [previewExpired, setPreviewExpired] = useState(false)
  const [feedbackNotice, setFeedbackNotice] = useState<{ tone: 'info' | 'success' | 'warning' | 'danger'; text: string } | null>(null)
  const [lastInterceptedUrl, setLastInterceptedUrl] = useState<string | null>(null)
  const [consentPreviewOpen, setConsentPreviewOpen] = useState(false)

  const summary = useMemo(() => buildFixtureSummary(scene), [scene])
  const markdown = useMemo(() => formatPerformanceFeedbackMarkdown(summary), [summary])
  const issueUrlInfo = useMemo(() => buildPerformanceGitHubIssueUrl(markdown), [markdown])

  const selectScene = (next: AppHealthCandidateScene) => {
    setScene(next)
    setReminderDismissed(false)
    setPreviewExpired(false)
    setFeedbackNotice(null)
    if (next === 'open_failed') {
      setPreviewOpen(true)
    }
  }

  const openPreviewModal = useCallback(() => {
    setPreviewExpired(false)
    setPreviewRevision((rev) => rev + 1)
    setFeedbackNotice(null)
    setPreviewOpen(true)
  }, [])

  const closePreviewModal = useCallback(() => {
    setPreviewOpen(false)
    setFeedbackNotice({ tone: 'info', text: '已取消外发，未访问任何外部地址。' })
  }, [])

  useEffect(() => {
    if (!previewOpen) return
    // 仅在候选预览弹窗打开期间于捕获阶段消费 Escape，避免改动全局 ModalShell 行为同时防止误退 Playground
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        event.stopImmediatePropagation()
        closePreviewModal()
      }
    }
    window.addEventListener('keydown', onEscape, true)
    return () => window.removeEventListener('keydown', onEscape, true)
  }, [previewOpen, closePreviewModal])

  const copyReport = useCallback(async () => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(markdown)
      }
      setFeedbackNotice({ tone: 'success', text: '已复制严格脱敏的性能报告，可随时手动粘贴到反馈页。' })
    } catch {
      setFeedbackNotice({ tone: 'warning', text: '剪贴板暂不可用，请直接选中下方预览文本手动复制。' })
    }
  }, [markdown])

  const openDraft = useCallback(async () => {
    if (previewExpired) {
      setFeedbackNotice({ tone: 'warning', text: '当前冻结预览已过期，请先点击「重新生成预览」再打开草稿。' })
      return
    }
    if (issueUrlInfo.urlTooLong || !issueUrlInfo.url || !isAllowedPerformanceIssueUrl(issueUrlInfo.url)) {
      setFeedbackNotice({ tone: 'warning', text: '报告内容超出浏览器地址栏上限，请点击「复制脱敏报告」后手动粘贴提交。' })
      return
    }
    if (scene === 'open_failed') {
      setFeedbackNotice({ tone: 'danger', text: '浏览器打开失败（模拟离线或系统未关联浏览器），请使用「复制脱敏报告」手动提交；当前尚未提交任何 Issue。' })
      return
    }

    const globalInterceptor = typeof window !== 'undefined'
      ? (window as unknown as { __appHealthOpenExternalInterceptor?: (url: string) => Promise<{ ok: boolean; error?: string }> }).__appHealthOpenExternalInterceptor
      : undefined
    const interceptor = onOpenExternalInterceptor ?? globalInterceptor

    if (interceptor) {
      const result = await interceptor(issueUrlInfo.url)
      if (!result.ok) {
        setFeedbackNotice({ tone: 'danger', text: result.error || '浏览器打开失败，请改用「复制脱敏报告」手动提交；尚未提交。' })
        return
      }
      setLastInterceptedUrl(issueUrlInfo.url)
      setFeedbackNotice({ tone: 'success', text: '已在拦截器中模拟打开 GitHub Issue 草稿（尚未提交，未创建真实 Issue）。' })
      return
    }

    setLastInterceptedUrl(issueUrlInfo.url)
    setFeedbackNotice({ tone: 'success', text: '隔离预览已验证草稿链接合法（尚未提交，Playground 不访问外网）。' })
  }, [issueUrlInfo, onOpenExternalInterceptor, previewExpired, scene])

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
      subValue: `${summary.memoryTrend.comparableIdleWindows} 个空闲窗口`,
      tone: summary.memoryTrend.status === 'suspected_growth' ? 'accent' as const : 'default' as const,
    },
  ], [summary])

  return (
    <div className={LAYOUT_CLASSES.section} data-testid="app-health-candidate">
      <SettingCard testId="app-health-candidate-card">
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Activity size={15} style={{ color: 'var(--accent-fg)' }} aria-hidden="true" />
              <span className="text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                应用卡顿诊断与性能反馈（候选）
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
            label="本地性能监测"
            description="仅保留最近 10 分钟（最多 1 MiB）内存样本，关闭立即清空，退出清空，不写入数据库。"
            onChange={(checked) => {
              setMonitoringEnabled(checked)
              setFeedbackNotice({
                tone: 'info',
                text: checked ? '已开启本地性能监测（隔离样张）。' : '已关闭本地监测并清空内存样本（隔离样张）。',
              })
            }}
            testId="app-health-toggle-monitoring"
          />

          <SettingSwitch
            checked={proactiveTipsEnabled}
            disabled={!monitoringEnabled}
            label="严重卡顿后伙伴轻提示"
            description="前台 60 秒内出现 3 次以上独立 1 秒阻塞并在恢复后提示一次；静音、勿扰与每日额度优先。"
            onChange={setProactiveTipsEnabled}
            testId="app-health-toggle-proactive"
          />

          <MetricStrip
            items={metrics}
            variant="flush"
            aria-label="当前样张性能关键指标"
            data-testid="app-health-metric-strip"
          />

          {scene === 'severe_lag' && monitoringEnabled && proactiveTipsEnabled && !reminderDismissed && (
            <InlineNotice
              tone="warning"
              testId="app-health-proactive-banner"
              action={
                <div className="flex flex-wrap items-center gap-1.5">
                  <ActionButton
                    size="sm"
                    tone="accent"
                    onClick={openPreviewModal}
                    data-testid="app-health-banner-open-preview"
                  >
                    查看脱敏报告
                  </ActionButton>
                  <ActionButton
                    size="sm"
                    onClick={() => {
                      setReminderDismissed(true)
                      setFeedbackNotice({ tone: 'info', text: '今日不再弹出卡顿轻提示（不影响对话记录）。' })
                    }}
                    data-testid="app-health-banner-dismiss"
                  >
                    今日不再提醒
                  </ActionButton>
                </div>
              }
            >
              <div className="font-medium" style={{ color: 'var(--text-primary)' }}>
                伙伴轻提示：刚才界面连续卡了 4 次（峰值 2,640 ms），我记下了本地脱敏性能摘要。
              </div>
              <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                仅保存本地内存，不改写对话记录，也不会自动提交。
              </div>
            </InlineNotice>
          )}

          <div className="grid gap-3 text-[12px] sm:grid-cols-2" data-testid="app-health-diagnosis-grid">
            <div className="space-y-1.5 rounded-[var(--radius-md)] p-3" style={{ background: 'var(--bg-secondary)' }}>
              <div className="font-medium" style={{ color: 'var(--text-primary)' }}>观察事实</div>
              {summary.diagnosis.observedFacts.length > 0 ? (
                <ul className="space-y-1" style={{ color: 'var(--text-secondary)' }}>
                  {summary.diagnosis.observedFacts.map((fact, idx) => (
                    <li key={`${fact.code}-${idx}`}>· {renderFactText(fact)}</li>
                  ))}
                </ul>
              ) : (
                <div style={{ color: 'var(--text-muted)' }}>当前窗口暂无足够观测样本。</div>
              )}
            </div>

            <div className="space-y-1.5 rounded-[var(--radius-md)] p-3" style={{ background: 'var(--bg-secondary)' }}>
              <div className="font-medium" style={{ color: 'var(--text-primary)' }}>可能原因与缺失证据</div>
              <ul className="space-y-1" style={{ color: 'var(--text-secondary)' }}>
                {summary.diagnosis.possibleCauses.map((cause, idx) => (
                  <li key={`${cause.code}-${idx}`}>· {renderCauseText(cause)}</li>
                ))}
                {summary.diagnosis.missingEvidence.map((code) => (
                  <li key={code} style={{ color: 'var(--text-muted)' }}>· [边界] {renderMissingEvidenceText(code)}</li>
                ))}
              </ul>
            </div>
          </div>

          {summary.diagnosis.suggestions.length > 0 && (
            <div className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
              <span className="font-medium" style={{ color: 'var(--text-primary)' }}>建议：</span>
              {summary.diagnosis.suggestions.map((code) => renderSuggestionText(code)).join(' ')}
            </div>
          )}

          <SettingRow
            label="脱敏性能报告与外发预览"
            description={`固定目标仓库 ${APP_HEALTH_GITHUB_REPO}；不含设备标识、角色/模型名、密钥、路径、堆栈或原始日志。`}
          >
            <div className="flex flex-wrap items-center gap-2">
              <ActionButton
                size="sm"
                onClick={() => setConsentPreviewOpen((open) => !open)}
                data-testid="app-health-toggle-consent-preview"
              >
                <ShieldCheck size={12} aria-hidden="true" />
                首次审批说明
              </ActionButton>
              <ActionButton
                size="sm"
                tone="accent"
                onClick={openPreviewModal}
                data-testid="app-health-open-preview"
              >
                <ExternalLink size={12} aria-hidden="true" />
                预览并反馈性能
              </ActionButton>
            </div>
          </SettingRow>

          {consentPreviewOpen && (
            <InlineNotice tone="info" testId="app-health-consent-notice">
              <div className="font-medium" style={{ color: 'var(--text-primary)' }}>
                首次调用 `app_diagnostics` 审批说明预览
              </div>
              <div className="mt-1">{APP_DIAGNOSTICS_FIRST_USE_CONSENT_NOTICE}</div>
            </InlineNotice>
          )}

          {feedbackNotice && (
            <InlineNotice tone={feedbackNotice.tone} testId="app-health-feedback-notice">
              {feedbackNotice.text}
            </InlineNotice>
          )}

          {lastInterceptedUrl && (
            <div className="truncate font-mono text-[11px]" style={{ color: 'var(--text-muted)' }} data-testid="app-health-intercepted-url">
              拦截草稿地址：{lastInterceptedUrl}
            </div>
          )}
        </div>
      </SettingCard>

      <ModalShell
        open={previewOpen}
        onClose={closePreviewModal}
        ariaLabel="脱敏性能报告预览"
        closeOnBackdrop={false}
        closeOnEscape={false}
        testId="app-health-preview-modal"
        panelStyle={panelStyle}
        panelClassName="max-w-xl max-h-[90vh] overflow-y-auto p-5"
      >
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                脱敏性能报告预览（快照 #{previewRevision}）
              </h3>
              <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                目标仓库：{APP_HEALTH_GITHUB_REPO} · {previewExpired ? '预览已过期，需重新预览' : '已冻结快照，打开草稿不会自动提交'}
              </p>
            </div>
            <ActionButton
              size="sm"
              onClick={() => {
                if (previewExpired) {
                  setPreviewExpired(false)
                  setPreviewRevision((rev) => rev + 1)
                  setFeedbackNotice({ tone: 'info', text: '已重新生成冻结性能报告预览。' })
                } else {
                  setPreviewExpired(true)
                  setFeedbackNotice({ tone: 'warning', text: '已模拟预览过期：外发按钮已阻止，请重新预览。' })
                }
              }}
              data-testid="app-health-preview-expire-toggle"
            >
              <RefreshCw size={12} aria-hidden="true" />
              {previewExpired ? '重新生成预览' : '模拟预览过期'}
            </ActionButton>
          </div>

          <InlineNotice tone={previewExpired ? 'warning' : 'info'} testId="app-health-preview-disclosure">
            {previewExpired
              ? '当前冻结预览已过期，为避免外发过时摘要，请点击「重新生成预览」后再打开 GitHub 草稿。'
              : APP_HEALTH_GITHUB_DISCLOSURE}
          </InlineNotice>

          {scene === 'open_failed' && (
            <InlineNotice tone="danger" testId="app-health-open-failed-notice">
              系统浏览器打开草稿失败（模拟离线或无关联浏览器）。你可以先复制下方脱敏报告，联网后手动粘贴到 GitHub；当前未提交。
            </InlineNotice>
          )}

          <pre
            className="scrollbar-hover max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded-[var(--radius-md)] border p-3 font-mono text-[11.5px] leading-5"
            style={{
              borderColor: 'var(--border-subtle)',
              background: 'var(--bg-secondary)',
              color: 'var(--text-primary)',
            }}
            data-testid="app-health-preview-markdown"
          >
            {markdown}
          </pre>

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            <ActionButton size="sm" onClick={copyReport} data-testid="app-health-preview-copy">
              <Copy size={12} aria-hidden="true" />
              复制脱敏报告
            </ActionButton>
            <ActionButton size="sm" onClick={closePreviewModal} data-testid="app-health-preview-cancel">
              取消
            </ActionButton>
            <ActionButton
              size="sm"
              tone="accent"
              disabled={previewExpired}
              onClick={() => { void openDraft() }}
              data-testid="app-health-preview-open-github"
            >
              <ExternalLink size={12} aria-hidden="true" />
              在 GitHub 打开草稿
            </ActionButton>
          </div>
        </div>
      </ModalShell>
    </div>
  )
}
