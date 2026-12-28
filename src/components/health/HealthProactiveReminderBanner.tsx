/**
 * 严重卡顿恢复后的伙伴独立轻提示条（正式 UI 与 Playground 单源共用）。
 *
 * 背景：施工合同要求连续严重阻塞在应用恢复后，由当前伙伴给出一次自然简短、可核实的本地轻提示，
 *       且必须完全独立于对话消息流、计时器、工具结果与附件，不主动提交任何报告。
 * 设计意图：窄屏/侧栏挤压态（<1024px）采用上下排布避免按钮挤窄正文，宽屏左右排布；
 *           复用 Foundation `ActionButton` 与共享文案格式化器，保留真实伙伴身份与可核实指标，
 *           不包含任何 IPC 或全局状态依赖。
 * 关键约束：不写入消息列表，不触发任何模型请求或外发动作，不引入 `border-l-*` 竖条。
 */

import { ActionButton } from '../foundation/ActionButton'
import { formatCompanionReminderCopy } from './health-summary-presentation'

export interface HealthProactiveReminderBannerProps {
  companionName?: string
  incidentCount?: number
  maxBlockingMs?: number
  headline: string
  factSummary: string
  onOpenReport: () => void
  onDismiss: () => void
  testId?: string
}

export function HealthProactiveReminderBanner({
  companionName,
  incidentCount,
  maxBlockingMs,
  headline,
  factSummary,
  onOpenReport,
  onDismiss,
  testId = 'app-health-proactive-banner',
}: HealthProactiveReminderBannerProps) {
  const { title, subtitle } = formatCompanionReminderCopy({
    companionName,
    incidentCount,
    maxBlockingMs,
    headline,
    factSummary,
  })

  return (
    <div
      role="status"
      data-testid={testId}
      className="flex flex-col gap-2.5 rounded-[var(--radius-md)] border px-3.5 py-3 lg:flex-row lg:items-center lg:justify-between"
      style={{
        borderColor: 'color-mix(in srgb, var(--warning) 35%, var(--border-subtle))',
        background: 'color-mix(in srgb, var(--warning) 8%, var(--bg-secondary))',
      }}
    >
      <div className="min-w-0 space-y-0.5" data-testid="app-health-banner-text">
        <div className="text-[13px] font-medium leading-snug" style={{ color: 'var(--text-primary)' }}>
          {title}
        </div>
        <div className="text-[11.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
          {subtitle}
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2" data-testid="app-health-banner-actions">
        <ActionButton
          size="sm"
          tone="accent"
          onClick={onOpenReport}
          data-testid="app-health-banner-open-preview"
        >
          查看报告
        </ActionButton>
        <ActionButton
          size="sm"
          onClick={onDismiss}
          data-testid="app-health-banner-dismiss"
        >
          今日不再提醒
        </ActionButton>
      </div>
    </div>
  )
}
