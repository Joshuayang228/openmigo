/**
 * 严重卡顿恢复后的伙伴独立轻提示条（正式 UI 与 Playground 单源共用）。
 *
 * 背景：施工合同要求连续严重阻塞在应用恢复后，由当前伙伴给出一次克制、可核实的本地轻提示，
 *       且必须完全独立于对话消息流、计时器、工具结果与附件，不主动提交任何报告。
 * 设计意图：基于 Foundation `InlineNotice` + `ActionButton` 统一视觉与交互语义，
 *           仅接收可核实本地事实与查看/忽略回调，不包含任何 IPC 或全局状态依赖。
 * 关键约束：不写入消息列表，不触发任何模型请求或外发动作。
 */

import { ActionButton } from '../foundation/ActionButton'
import { InlineNotice } from '../foundation/InlineNotice'

export interface HealthProactiveReminderBannerProps {
  companionName?: string
  headline: string
  factSummary: string
  onOpenReport: () => void
  onDismiss: () => void
  testId?: string
}

export function HealthProactiveReminderBanner({
  companionName,
  headline,
  factSummary,
  onOpenReport,
  onDismiss,
  testId = 'app-health-proactive-banner',
}: HealthProactiveReminderBannerProps) {
  const titlePrefix = companionName ? `${companionName}提醒：` : ''
  return (
    <InlineNotice
      tone="warning"
      testId={testId}
      action={
        <div className="flex flex-wrap items-center gap-1.5">
          <ActionButton
            size="sm"
            tone="accent"
            onClick={onOpenReport}
            data-testid="app-health-banner-open-preview"
          >
            查看脱敏报告
          </ActionButton>
          <ActionButton
            size="sm"
            onClick={onDismiss}
            data-testid="app-health-banner-dismiss"
          >
            今日不再提醒
          </ActionButton>
        </div>
      }
    >
      <div className="font-medium" style={{ color: 'var(--text-primary)' }}>
        {titlePrefix}{headline}
      </div>
      <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
        {factSummary}
      </div>
    </InlineNotice>
  )
}
