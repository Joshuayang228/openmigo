import { Activity, Copy, Download, ExternalLink, FolderOpen, LoaderCircle, RefreshCw, Sparkles, Trash2 } from 'lucide-react'
import { APP_HEALTH_GITHUB_REPO, type AppHealthSummary } from '../../shared/app-health'
import type { MacUpdateTargetArch, ManualDownloadTarget, RuntimeArchitectureInfo } from '../../shared/mac-architecture'
import { ActionButton } from '../foundation/ActionButton'
import { Badge } from '../foundation/Badge'
import { InlineNotice } from '../foundation/InlineNotice'
import { MacArchAboutSection } from '../updater/MacArchAboutSection'
import { MacArchFeedbackNotice, type MacArchActionFeedback } from '../updater/MacArchStartupBanner'
import { SettingCard, SettingGroup, SettingRow, SettingsPageHeader, SettingSwitch } from './SettingsFields'
import { LAYOUT_CLASSES } from '../../shared/content-layout'

interface AboutMacArchProps {
  info: RuntimeArchitectureInfo
  busy?: boolean
  abnormalNotice?: { tone: 'warning' | 'danger'; text: string } | null
  showManualSteps: boolean
  onToggleManualSteps: () => void
  onDownloadArm64: () => void
  onOpenOfficialReleases: () => void
  feedback?: MacArchActionFeedback | null
  onCopyUrl?: (url: string) => void
}

export interface AboutHealthSettingsProps {
  monitoringEnabled: boolean
  proactiveTipsEnabled: boolean
  saving?: boolean
  onMonitoringEnabledChange: (enabled: boolean) => void
  onProactiveTipsEnabledChange: (enabled: boolean) => void
  summary?: AppHealthSummary | null
  summaryLoading?: boolean
  summaryError?: string | null
  onRefreshSummary?: () => void
  onClearSamples?: () => void
  onOpenPerformanceFeedback?: () => void
  onOpenHealthDebug?: () => void
}

export type AboutUpdateState =
  | { phase: 'idle' }
  | { phase: 'checking' }
  | { phase: 'up-to-date' }
  | { phase: 'available'; version: string }
  | { phase: 'manual-only'; version: string; message: string; targetArch?: MacUpdateTargetArch | null; manualDownloadUrl?: string }
  | { phase: 'downloading'; version: string; percent: number }
  | { phase: 'downloaded'; version: string }
  | { phase: 'error'; message: string; version?: string; manualFallbackTarget?: ManualDownloadTarget; manualFallbackUrl?: string }

export interface AboutSettingsContentProps {
  developerMode: boolean
  onDeveloperModeChange: (enabled: boolean) => void
  onOpenDataDir?: () => void
  /** 当前应用图标（优先显示用户自定义应用图标，否则跟随当前激活伙伴头像） */
  appIconDataUrl?: string | null
  appVersion?: string
  isPackaged?: boolean
  dataDir?: string
  updateState?: AboutUpdateState
  onCheckUpdate?: () => void
  onDownloadUpdate?: () => void
  onInstallUpdate?: () => void
  onOpenManualUpdate?: (target: ManualDownloadTarget, version?: string) => void
  updateManualBusy?: boolean
  updateManualFeedback?: MacArchActionFeedback | null
  onCopyUpdateManualUrl?: (url: string) => void
  onCopyDiagnostics?: () => void
  onReportIssue?: () => void
  macArch?: AboutMacArchProps
  health?: AboutHealthSettingsProps
  testIdPrefix?: string
  showHeader?: boolean
}

/**
 * 关于页内容同时服务正式设置和 Playground 样张。
 *
 * 背景：开发者模式决定侧栏 Debug / Playground 入口，但不能把入口开关做成孤儿控件，
 *       也不能让候选页直接写生产设置。
 * 设计意图：页面结构和 SettingSwitch 只维护一份；正式页注入真实 developerMode 与更新状态，
 *       候选页只改内存样张。调用方负责保存、失败恢复和入口刷新。
 * 关键约束：组件不直接读取任何 IPC；关闭开发者模式只表示入口收回，
 *       不删除诊断数据、资产或后台服务。
 */
export function AboutSettingsContent({
  developerMode,
  onDeveloperModeChange,
  onOpenDataDir,
  appIconDataUrl,
  appVersion = '0.1.0',
  isPackaged = false,
  dataDir,
  updateState = { phase: 'idle' },
  onCheckUpdate,
  onDownloadUpdate,
  onInstallUpdate,
  onOpenManualUpdate,
  updateManualBusy = false,
  updateManualFeedback = null,
  onCopyUpdateManualUrl,
  onCopyDiagnostics,
  onReportIssue,
  macArch,
  health,
  testIdPrefix = '',
  showHeader = true,
}: AboutSettingsContentProps) {
  const updateDescription = updateState.phase === 'checking'
    ? '正在检查新版本…'
    : updateState.phase === 'up-to-date'
      ? `当前 v${appVersion} 已是最新版本`
      : updateState.phase === 'available'
        ? `发现新版本 v${updateState.version}，可立即下载`
        : updateState.phase === 'manual-only'
          ? `发现新版本 v${updateState.version}，自动下载已暂停`
          : updateState.phase === 'downloading'
            ? `正在下载更新… ${updateState.percent}%`
            : updateState.phase === 'downloaded'
              ? `新版本 v${updateState.version} 已下载完成，重启应用即可安装`
              : updateState.phase === 'error'
                ? '自动更新未完成，请按下方提示处理'
                : `当前版本 v${appVersion}${isPackaged ? '' : '（开发模式）'}`

  return (
    <div className={LAYOUT_CLASSES.section} data-testid={`${testIdPrefix}section-about`}>
      {showHeader ? <SettingsPageHeader title="关于 OpenMigo" /> : null}
      <SettingCard>
        <div className="flex items-center gap-3.5">
          <div
            className="flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-full border"
            style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-secondary)' }}
          >
            {appIconDataUrl ? (
              <img
                src={appIconDataUrl}
                alt="OpenMigo 头像"
                data-testid={`${testIdPrefix}about-app-icon`}
                className="h-full w-full object-cover"
              />
            ) : (
              <Sparkles size={18} style={{ color: 'var(--companion-accent-warm)' }} aria-hidden="true" />
            )}
          </div>
          <div>
            <div className="text-[15.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>OpenMigo</div>
            <p className="mt-1 text-[13px]" style={{ color: 'var(--text-muted)' }}>有性格、有记忆，也会和你一起成长。</p>
          </div>
        </div>
        <div className="mt-5 grid gap-3 border-t pt-4 text-[12px] sm:grid-cols-2" style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}>
          <div><div style={{ color: 'var(--text-muted)' }}>版本</div><div className="mt-1 text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>{appVersion}{isPackaged ? '' : ' · 开发中'}</div></div>
          <div><div style={{ color: 'var(--text-muted)' }}>运行环境</div><div className="mt-1 text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>Electron</div></div>
        </div>
        <div className="mt-4 border-t pt-4" style={{ borderColor: 'var(--border-subtle)' }}>
          <SettingRow
            label="数据位置"
            description={dataDir || '本地应用数据目录'}
          >
            {onOpenDataDir && (
              <ActionButton size="sm" onClick={onOpenDataDir} data-testid={`${testIdPrefix}about-open-data-dir`}>
                <FolderOpen size={12} aria-hidden="true" />
                打开目录
              </ActionButton>
            )}
          </SettingRow>
        </div>
        {onCheckUpdate && (
          <div className="mt-4 space-y-3 border-t pt-4" style={{ borderColor: 'var(--border-subtle)' }}>
            <SettingRow label="软件更新" description={updateDescription}>
              <div className="flex flex-wrap items-center gap-2">
                {updateState.phase === 'available' && onDownloadUpdate ? (
                  <ActionButton tone="accent" variant="solid" onClick={onDownloadUpdate} data-testid={`${testIdPrefix}about-download-update`}>
                    <Download size={13} aria-hidden="true" />
                    下载更新
                  </ActionButton>
                ) : updateState.phase === 'manual-only' && onOpenManualUpdate ? (
                  <ActionButton
                    tone="accent"
                    variant="solid"
                    disabled={updateManualBusy}
                    onClick={() => onOpenManualUpdate(
                      updateState.targetArch === 'arm64'
                        ? 'arm64_dmg'
                        : updateState.targetArch === 'x64'
                          ? 'x64_dmg'
                          : 'release_page',
                      updateState.version,
                    )}
                    data-testid={`${testIdPrefix}about-manual-download-update`}
                  >
                    <ExternalLink size={13} aria-hidden="true" />
                    前往官方下载
                  </ActionButton>
                ) : updateState.phase === 'downloaded' && onInstallUpdate ? (
                  <ActionButton tone="accent" variant="solid" onClick={onInstallUpdate} data-testid={`${testIdPrefix}about-install-update`}>
                    重启并安装
                  </ActionButton>
                ) : (
                  <>
                    {updateState.phase === 'error' && updateState.manualFallbackTarget && onOpenManualUpdate && (
                      <ActionButton
                        tone="accent"
                        variant="solid"
                        disabled={updateManualBusy}
                        onClick={() => onOpenManualUpdate(updateState.manualFallbackTarget!, updateState.version)}
                        data-testid={`${testIdPrefix}about-manual-download-update`}
                      >
                        <ExternalLink size={13} aria-hidden="true" />
                        前往官方下载
                      </ActionButton>
                    )}
                    <ActionButton
                      onClick={onCheckUpdate}
                      disabled={updateState.phase === 'checking' || updateState.phase === 'downloading'}
                      data-testid={`${testIdPrefix}about-check-update`}
                    >
                      {(updateState.phase === 'checking' || updateState.phase === 'downloading') ? (
                        <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
                      ) : (
                        <RefreshCw size={13} aria-hidden="true" />
                      )}
                      {updateState.phase === 'downloading' ? `下载中 ${updateState.percent}%` : '检查更新'}
                    </ActionButton>
                  </>
                )}
              </div>
            </SettingRow>
            {(updateState.phase === 'error' || updateState.phase === 'manual-only') && (
              <InlineNotice
                tone={updateState.phase === 'error' ? 'danger' : 'warning'}
                testId={`${testIdPrefix}about-update-notice`}
              >
                {updateState.message}
              </InlineNotice>
            )}
            {updateManualFeedback && (
              <MacArchFeedbackNotice
                feedback={updateManualFeedback}
                onCopyUrl={onCopyUpdateManualUrl}
                testId={`${testIdPrefix}about-update-manual-feedback`}
                copyTestId={`${testIdPrefix}about-update-copy-manual-url`}
              />
            )}
          </div>
        )}
        {(onCopyDiagnostics || onReportIssue) && (
          <div className="mt-4 border-t pt-4" style={{ borderColor: 'var(--border-subtle)' }}>
            <SettingRow
              label="问题反馈与诊断"
              description="自动脱敏并复制版本、模型端点与运行环境信息（不含任何 API Key 或对话内容）。"
            >
              <div className="flex flex-wrap items-center gap-2">
                {onCopyDiagnostics && (
                  <ActionButton size="sm" onClick={onCopyDiagnostics} data-testid={`${testIdPrefix}about-copy-diagnostics`}>
                    <Copy size={12} aria-hidden="true" />
                    复制诊断信息
                  </ActionButton>
                )}
                {onReportIssue && (
                  <ActionButton size="sm" tone="accent" onClick={onReportIssue} data-testid={`${testIdPrefix}about-report-issue`}>
                    <ExternalLink size={12} aria-hidden="true" />
                    提 Issue
                  </ActionButton>
                )}
              </div>
            </SettingRow>
          </div>
        )}
      </SettingCard>
      {macArch && macArch.info.osPlatform === 'darwin' && (
        <SettingGroup title="运行架构与原生版">
          <MacArchAboutSection
            info={macArch.info}
            busy={macArch.busy}
            abnormalNotice={macArch.abnormalNotice}
            showManualSteps={macArch.showManualSteps}
            onToggleManualSteps={macArch.onToggleManualSteps}
            onDownloadArm64={macArch.onDownloadArm64}
            onOpenOfficialReleases={macArch.onOpenOfficialReleases}
            feedback={macArch.feedback}
            onCopyUrl={macArch.onCopyUrl}
            testIdPrefix={`${testIdPrefix}mac-arch-`}
          />
        </SettingGroup>
      )}
      {health && (
        <SettingGroup title="性能监测与卡顿反馈">
          <SettingCard testId={`${testIdPrefix}about-health-card`}>
            <div className="space-y-4">
              <SettingSwitch
                checked={health.monitoringEnabled}
                disabled={health.saving}
                label="卡顿监测"
                description="只在本机保留最近 10 分钟的性能记录，关闭监测或退出应用时清空。"
                onChange={health.onMonitoringEnabledChange}
                testId={`${testIdPrefix}settings-app-health-monitoring`}
              />

              <div className="border-t pt-4" style={{ borderColor: 'var(--border-subtle)' }}>
                <SettingSwitch
                  checked={health.proactiveTipsEnabled}
                  disabled={!health.monitoringEnabled || health.saving}
                  label="卡顿时提醒我"
                  description="连续卡顿后，伙伴会在界面恢复时提醒你。静音或勿扰时不打扰。"
                  onChange={health.onProactiveTipsEnabledChange}
                  testId={`${testIdPrefix}settings-app-health-proactive`}
                />
              </div>

              {health.summaryError && (
                <InlineNotice
                  tone="danger"
                  testId={`${testIdPrefix}about-health-error`}
                  action={health.onRefreshSummary ? (
                    <ActionButton size="sm" onClick={health.onRefreshSummary} data-testid={`${testIdPrefix}about-health-retry`}>
                      重试
                    </ActionButton>
                  ) : undefined}
                >
                  {health.summaryError}
                </InlineNotice>
              )}

              <div className="border-t pt-4" style={{ borderColor: 'var(--border-subtle)' }}>
                <SettingRow
                  label="脱敏性能报告"
                  description={`不含设备/角色/模型名、会话、密钥或原始日志；确认后前往 ${APP_HEALTH_GITHUB_REPO}。`}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    {health.summary && (
                      <span data-testid={`${testIdPrefix}about-health-status-badge`}>
                        <Badge
                          tone={
                            !health.monitoringEnabled || health.summary.monitoringStatus === 'disabled'
                              ? 'neutral'
                              : health.summary.monitoringStatus === 'circuit_open' || health.summary.severity === 'severe'
                                ? 'danger'
                                : health.summary.severity === 'degraded'
                                  ? 'accent'
                                  : 'success'
                          }
                        >
                          <Activity size={11} className="mr-1 shrink-0" aria-hidden="true" />
                          {!health.monitoringEnabled || health.summary.monitoringStatus === 'disabled'
                            ? '已关闭'
                            : health.summary.monitoringStatus === 'circuit_open'
                              ? '已过载保护'
                              : health.summary.monitoringStatus === 'insufficient_data'
                                ? '样本不足'
                                : health.summary.severity === 'severe'
                                  ? '近期严重卡顿'
                                  : health.summary.severity === 'degraded'
                                    ? '近期有波动'
                                    : '运行平稳'}
                        </Badge>
                      </span>
                    )}
                    {developerMode && health.onOpenHealthDebug && (
                      <ActionButton
                        size="sm"
                        onClick={health.onOpenHealthDebug}
                        data-testid={`${testIdPrefix}about-health-open-debug`}
                      >
                        技术细节
                      </ActionButton>
                    )}
                    {health.onOpenPerformanceFeedback && (
                      <ActionButton
                        size="sm"
                        tone="accent"
                        disabled={!health.monitoringEnabled || health.summaryLoading}
                        onClick={health.onOpenPerformanceFeedback}
                        data-testid={`${testIdPrefix}about-health-open-preview`}
                      >
                        <ExternalLink size={12} aria-hidden="true" />
                        查看报告
                      </ActionButton>
                    )}
                  </div>
                </SettingRow>
              </div>

              {health.onClearSamples && (
                <div
                  className="border-t pt-4"
                  style={{ borderColor: 'var(--border-subtle)' }}
                  data-testid={`${testIdPrefix}about-health-clear-row`}
                >
                  <SettingRow
                    label="本地性能记录"
                    description={
                      !health.monitoringEnabled
                        ? '监测已关闭，暂无记录。'
                        : (health.summary?.bufferStats.sampleCount ?? 0) > 0
                          ? `已暂存 ${health.summary?.bufferStats.sampleCount} 条记录，退出应用时清空。`
                          : '暂无记录。'
                    }
                  >
                    <ActionButton
                      size="sm"
                      variant="plain"
                      disabled={
                        !health.monitoringEnabled
                        || health.saving
                        || (health.summary != null && health.summary.bufferStats.sampleCount === 0)
                      }
                      onClick={health.onClearSamples}
                      data-testid={`${testIdPrefix}about-health-clear-samples`}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                      清除记录
                    </ActionButton>
                  </SettingRow>
                </div>
              )}
            </div>
          </SettingCard>
        </SettingGroup>
      )}
      <SettingGroup title="开发者选项">
        <SettingCard>
          <SettingSwitch
            checked={developerMode}
            label="开发者模式"
            description="开启后显示 Debug 与 Playground 入口；关闭不会删除任何数据或设置。"
            onChange={onDeveloperModeChange}
            testId={`${testIdPrefix}settings-developer-mode`}
          />
        </SettingCard>
      </SettingGroup>
    </div>
  )
}
