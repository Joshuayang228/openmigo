/**
 * Debug 系统状态页：应用卡顿诊断与运行性能只读技术细节面板。
 *
 * 背景：施工合同约定设置关于页仅保留开关与脱敏反馈入口，详细进程采样分位、主线程/渲染指标、
 *       白名单 IPC 类别统计、诊断历史统计投影与本地归因规则统一收敛到 Debug 只读页面。
 * 设计意图：复现单层白卡 + Foundation 原语风格，支持 4 个固定时间范围切换，明确区分加载失败、
 *           监测已关闭、样本不足、自熔断与正常数据，不在缺失数据时补零或伪造统计。
 * 关键约束：
 * - 严格只读展示 `health:get-summary` 快照；不写入设置、不触发模型调用、不自动打开外链。
 * - 不使用任何原生 `<button>`/`<select>`/`<input>`（遵守 Foundation 门禁）。
 */

import type { ReactNode } from 'react'
import {
  renderCauseText,
  renderFactText,
  renderMissingEvidenceText,
  renderSuggestionText,
  type AppHealthIpcCategory,
  type AppHealthProcessCategory,
  type AppHealthScope,
  type AppHealthSummary,
} from '../../shared/app-health'
import { ActionButton } from '../foundation/ActionButton'
import { Badge } from '../foundation/Badge'
import { InlineNotice } from '../foundation/InlineNotice'
import { MetricStrip } from '../foundation/MetricStrip'
import { SegmentedControl } from '../foundation/SegmentedControl'
import { SurfaceCard } from '../foundation/SurfaceCard'

export interface DebugAppHealthSectionProps {
  summary: AppHealthSummary | null
  scope: AppHealthScope
  onScopeChange: (scope: AppHealthScope) => void
  loading: boolean
  error: string
  onRetry: () => void
}

const SCOPE_ITEMS: ReadonlyArray<{ id: AppHealthScope; label: string }> = [
  { id: 'last_incident', label: '最近异常' },
  { id: 'last_2m', label: '2 分钟' },
  { id: 'last_5m', label: '5 分钟' },
  { id: 'last_10m', label: '10 分钟' },
]

const PROCESS_LABELS: Record<AppHealthProcessCategory, string> = {
  browser: '主进程',
  renderer: '渲染进程',
  gpu: 'GPU 进程',
  utility: '辅助进程',
  other: '其他进程',
}

const IPC_LABELS: Record<AppHealthIpcCategory, string> = {
  session_io: '会话读写',
  settings_io: '设置读写',
  companion_read: '伙伴只读查询',
  workspace_io: '工作区文件读写',
  chat_control: '对话控制',
  debug_query: '诊断查询',
  other_whitelisted: '其他白名单',
}

const TRANSLATION_LABELS: Record<AppHealthSummary['translationStatus'], string> = {
  native: '原生运行',
  rosetta2: 'Rosetta 2 转译',
  wow64: 'WoW64 转译',
  unknown: '未知',
}

const GPU_LABELS: Record<AppHealthSummary['gpuCompositing'], string> = {
  enabled: '硬件合成已启用',
  disabled_software: '软件合成（GPU 降级）',
  disabled_off: '合成已禁用',
  unavailable_off: 'GPU 不可用',
  unknown: '未知',
}

const STARTUP_LABELS: Record<AppHealthSummary['startupStage'], string> = {
  boot: '进程启动',
  imports_done: '主进程载入完成',
  tools_ready: '工具与服务就绪',
  window_shown: '主窗口已显示',
  ready: '应用就绪',
  unknown: '未知',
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

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

function statusBadge(summary: AppHealthSummary): { label: string; tone: 'success' | 'accent' | 'danger' | 'neutral' } {
  if (summary.monitoringStatus === 'disabled') return { label: '监测已关闭', tone: 'neutral' }
  if (summary.monitoringStatus === 'circuit_open') return { label: '已触发过载熔断', tone: 'danger' }
  if (summary.monitoringStatus === 'insufficient_data') return { label: '样本不足', tone: 'neutral' }
  if (summary.severity === 'severe') return { label: '检测到严重阻塞', tone: 'danger' }
  if (summary.severity === 'degraded') return { label: '存在性能波动', tone: 'accent' }
  return { label: '运行平稳', tone: 'success' }
}

function SectionCard({
  title,
  badge,
  children,
}: {
  title: string
  badge?: ReactNode
  children: ReactNode
}) {
  return (
    <SurfaceCard padding="none" className="overflow-hidden">
      <div
        className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <h3 className="m-0 text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
          {title}
        </h3>
        {badge}
      </div>
      <div className="px-4 py-3 text-[12.5px]">{children}</div>
    </SurfaceCard>
  )
}

export function DebugAppHealthSection({
  summary,
  scope,
  onScopeChange,
  loading,
  error,
  onRetry,
}: DebugAppHealthSectionProps) {
  const status = summary ? statusBadge(summary) : null

  return (
    <section className="space-y-4" data-testid="debug-app-health-section">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="m-0 text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            应用卡顿诊断与本地性能采样（只读）
          </h3>
          {status && (
            <span data-testid="debug-app-health-status">
              <Badge tone={status.tone}>
                {status.label}
              </Badge>
            </span>
          )}
        </div>
        <SegmentedControl
          ariaLabel="诊断时间范围"
          items={SCOPE_ITEMS}
          value={scope}
          onChange={(next) => onScopeChange(next as AppHealthScope)}
        />
      </div>

      {error && (
        <InlineNotice
          tone="danger"
          testId="debug-app-health-error"
          action={
            <ActionButton size="sm" onClick={onRetry} data-testid="debug-app-health-retry">
              重试
            </ActionButton>
          }
        >
          {error}
        </InlineNotice>
      )}

      {loading && !summary && (
        <SurfaceCard padding="md">
          <p className="m-0 text-[13px]" style={{ color: 'var(--text-muted)' }} role="status">
            正在读取本地性能采样摘要…
          </p>
        </SurfaceCard>
      )}

      {summary && (
        <>
          <MetricStrip
            variant="flush"
            aria-label="应用性能关键分位"
            data-testid="debug-app-health-metrics"
            items={[
              {
                label: '输入延迟 P95',
                value: fmtMs(summary.rendererMetrics.inputDelayP95Ms),
                subValue: summary.rendererMetrics.coldStartFirstClickMs !== null
                  ? `冷启首击 ${fmtMs(summary.rendererMetrics.coldStartFirstClickMs)}`
                  : summary.rendererMetrics.capabilityAvailable ? '已采集' : '能力不可用',
                tone: (summary.rendererMetrics.inputDelayP95Ms ?? 0) >= 1_000 ? 'danger' : 'default',
              },
              {
                label: '主线程事件循环',
                value: `${summary.mainEventLoop.blockingEventCount} 次阻塞`,
                subValue: `P95 ${fmtMs(summary.mainEventLoop.lagP95Ms)} · 峰值 ${fmtMs(summary.mainEventLoop.lagMaxMs)}`,
                tone: summary.mainEventLoop.blockingEventCount > 0 ? 'danger' : 'default',
              },
              {
                label: '渲染长任务',
                value: `${summary.rendererMetrics.longTaskCount} 次`,
                subValue: `峰值 ${fmtMs(summary.rendererMetrics.longTaskMaxMs)} · 独立阻塞 ${summary.rendererMetrics.blockingIncidentCount} 次`,
                tone: summary.rendererMetrics.blockingIncidentCount >= 3 ? 'danger' : 'default',
              },
              {
                label: '空闲内存趋势',
                value: summary.memoryTrend.status === 'suspected_growth'
                  ? '疑似增长'
                  : summary.memoryTrend.status === 'stable'
                    ? '平稳'
                    : summary.memoryTrend.status === 'reset'
                      ? '基线已重置'
                      : '样本不足',
                subValue: `${summary.memoryTrend.comparableIdleWindows} 个可比窗口`,
                tone: summary.memoryTrend.status === 'suspected_growth' ? 'accent' : 'default',
              },
            ]}
          />

          <div className="grid gap-4 lg:grid-cols-2">
            <SectionCard title="采样边界与运行架构">
              <dl className="m-0 divide-y divide-[var(--border-subtle)]">
                {[
                  ['架构与转译', `${summary.osPlatform} ${summary.osMajorVersion} · 硬件 ${summary.hardwareArch} / 运行 ${summary.processArch}（${TRANSLATION_LABELS[summary.translationStatus]}）`],
                  ['GPU 合成', GPU_LABELS[summary.gpuCompositing]],
                  ['启动阶段', `${STARTUP_LABELS[summary.startupStage]} · 启动前段未覆盖 ${fmtMs(summary.uncoveredStartupWindowMs)}`],
                  ['采样间隔', `${Math.round(summary.bufferStats.sampleIntervalMs / 1000)} 秒（窗口约 ${summary.relativeWindowSec} 秒）`],
                  ['内存环形缓冲', `${fmtBytes(summary.bufferStats.usedBytes)} / ${fmtBytes(summary.bufferStats.maxBytes)} · ${summary.bufferStats.sampleCount} 条样本（淘汰 ${summary.bufferStats.evictedCount}）`],
                ].map(([label, value]) => (
                  <div key={label} className="grid grid-cols-[110px_minmax(0,1fr)] items-baseline gap-3 py-2">
                    <dt style={{ color: 'var(--text-muted)' }}>{label}</dt>
                    <dd className="m-0 min-w-0 break-words tabular-nums" style={{ color: 'var(--text-primary)' }}>{value}</dd>
                  </div>
                ))}
              </dl>
            </SectionCard>

            <SectionCard title="进程分类资源与历史投影">
              <div className="space-y-3">
                {summary.processMetrics.length > 0 ? (
                  <dl className="m-0 divide-y divide-[var(--border-subtle)]">
                    {summary.processMetrics.map((proc) => (
                      <div key={proc.category} className="grid grid-cols-[96px_minmax(0,1fr)] items-baseline gap-3 py-1.5">
                        <dt style={{ color: 'var(--text-muted)' }}>{PROCESS_LABELS[proc.category]}</dt>
                        <dd className="m-0 min-w-0 tabular-nums" style={{ color: 'var(--text-primary)' }}>
                          CPU P50 {fmtPct(proc.cpuPercentP50)} / P95 {fmtPct(proc.cpuPercentP95)} · 内存 P50 {fmtMiB(proc.memoryMiBP50)} / P95 {fmtMiB(proc.memoryMiBP95)}（{proc.sampleCount}）
                        </dd>
                      </div>
                    ))}
                  </dl>
                ) : (
                  <p className="m-0 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                    当前时间窗尚无进程分类采样记录。
                  </p>
                )}

                <div className="border-t pt-2.5 text-[12px]" style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}>
                  {summary.historyProjection.state === 'ready' ? (
                    <span>
                      历史投影（近 {summary.historyProjection.windowSec} 秒）：模型请求 {summary.historyProjection.llmRequestCount} 次（错误 {summary.historyProjection.llmErrorCount}，P95 {fmtMs(summary.historyProjection.llmDurationP95Ms)}）；工具 {summary.historyProjection.toolCallCount} 次（错误 {summary.historyProjection.toolErrorCount}，P95 {fmtMs(summary.historyProjection.toolDurationP95Ms)}）；压缩 {summary.historyProjection.compressCount} 次。
                    </span>
                  ) : (
                    <span style={{ color: 'var(--text-muted)' }}>
                      历史统计投影当前不可用，不补零。
                    </span>
                  )}
                </div>
              </div>
            </SectionCard>
          </div>

          <SectionCard title="白名单 IPC 类别统计">
            {summary.ipcMetrics.length > 0 ? (
              <dl className="m-0 divide-y divide-[var(--border-subtle)]">
                {summary.ipcMetrics.map((ipc) => (
                  <div key={ipc.category} className="grid grid-cols-[120px_minmax(0,1fr)] items-baseline gap-3 py-1.5">
                    <dt style={{ color: 'var(--text-muted)' }}>{IPC_LABELS[ipc.category]}</dt>
                    <dd className="m-0 min-w-0 tabular-nums" style={{ color: 'var(--text-primary)' }}>
                      {ipc.count} 次 · P50 {fmtMs(ipc.durationP50Ms)} / P95 {fmtMs(ipc.durationP95Ms)} / 峰值 {fmtMs(ipc.durationMaxMs)} · 慢调用 {ipc.slowCount} 次
                    </dd>
                  </div>
                ))}
              </dl>
            ) : (
              <p className="m-0 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                所选时间窗内暂无白名单 IPC 耗时样本（流式推送与诊断自循环频道已排除）。
              </p>
            )}
          </SectionCard>

          <SectionCard title="本地规则归因（事实 / 相关原因 / 缺失证据 / 建议）">
            <div className="grid gap-4 lg:grid-cols-2" data-testid="debug-app-health-diagnosis">
              <div className="space-y-1.5">
                <div className="font-medium" style={{ color: 'var(--text-primary)' }}>观察事实</div>
                {summary.diagnosis.observedFacts.length > 0 ? (
                  <ul className="m-0 list-none space-y-1 p-0" style={{ color: 'var(--text-secondary)' }}>
                    {summary.diagnosis.observedFacts.map((fact, idx) => (
                      <li key={`${fact.code}-${idx}`}>· {renderFactText(fact)}</li>
                    ))}
                  </ul>
                ) : (
                  <p className="m-0" style={{ color: 'var(--text-muted)' }}>当前窗口暂无可核实观察事实。</p>
                )}
              </div>

              <div className="space-y-1.5">
                <div className="font-medium" style={{ color: 'var(--text-primary)' }}>可能原因（时间重合仅标相关）与缺失证据</div>
                <ul className="m-0 list-none space-y-1 p-0" style={{ color: 'var(--text-secondary)' }}>
                  {summary.diagnosis.possibleCauses.map((cause, idx) => (
                    <li key={`${cause.code}-${idx}`}>· {renderCauseText(cause)}</li>
                  ))}
                  {summary.diagnosis.missingEvidence.map((code) => (
                    <li key={code} style={{ color: 'var(--text-muted)' }}>· [缺失证据] {renderMissingEvidenceText(code)}</li>
                  ))}
                </ul>
              </div>
            </div>

            {summary.diagnosis.suggestions.length > 0 && (
              <div className="mt-3 border-t pt-2.5 text-[12px]" style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}>
                <span className="font-medium" style={{ color: 'var(--text-primary)' }}>建议：</span>
                {summary.diagnosis.suggestions.map((code) => renderSuggestionText(code)).join(' ')}
              </div>
            )}
          </SectionCard>
        </>
      )}
    </section>
  )
}
