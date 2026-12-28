/**
 * 权限确认卡片（静态/可交互）。
 * 主聊天遮罩层与 Playground 故事矩阵共用视觉。
 *
 * 背景：`app_diagnostics` 首次调用必须向用户清楚披露脱敏性能摘要将进入当前模型请求与本地对话历史，
 *       并提供「本地查看（不发给模型）」途径，避免把披露说明埋在原始 JSON 中。
 * 设计意图：剥离 `_privacyNotice` 并用 Foundation `InlineNotice` 清晰呈现，同时保留普通工具的原始卡片结构。
 * 关键约束：点击本地查看必须拒绝本次发给模型的工具执行，不得绕过审批或自动触发模型调用。
 */

import { AlertTriangle, ShieldCheck } from 'lucide-react'
import { APP_DIAGNOSTICS_FIRST_USE_CONSENT_NOTICE } from '../../shared/app-health'
import { ActionButton } from '../foundation/ActionButton'
import { InlineNotice } from '../foundation/InlineNotice'

export function PermissionConfirmCard({
  toolName,
  args,
  queueLength,
  onDeny,
  onAllow,
  onViewLocalDiagnostics,
}: {
  toolName: string
  args: Record<string, unknown>
  queueLength?: number
  onDeny?: () => void
  onAllow?: () => void
  onViewLocalDiagnostics?: () => void
}) {
  const rawNotice = typeof args._privacyNotice === 'string' && args._privacyNotice.trim()
    ? args._privacyNotice.trim()
    : toolName === 'app_diagnostics'
      ? APP_DIAGNOSTICS_FIRST_USE_CONSENT_NOTICE
      : null
  const displayArgs = '_privacyNotice' in args
    ? Object.fromEntries(Object.entries(args).filter(([key]) => key !== '_privacyNotice'))
    : args
  const isDiagnostics = toolName === 'app_diagnostics'

  return (
    <div
      className="w-full max-w-md rounded-lg border p-5 shadow-2xl"
      style={{ borderColor: 'var(--border-color)', background: 'var(--bg-secondary)' }}
      data-testid="permission-confirm-card"
    >
      <h3 className="mb-2 flex items-center gap-1.5 text-sm font-semibold" style={{ color: isDiagnostics ? 'var(--accent-fg)' : 'var(--warning)' }}>
        {isDiagnostics ? <ShieldCheck size={14} /> : <AlertTriangle size={14} />}
        {isDiagnostics ? '首次性能摘要授权确认' : '操作确认'}
        {queueLength != null && queueLength > 1 && (
          <span className="ml-auto text-[11px] font-normal" style={{ color: 'var(--text-muted)' }}>
            队列 {queueLength}
          </span>
        )}
      </h3>
      <p className="mb-3 text-[13px]" style={{ color: 'var(--text-secondary)' }}>AI 请求执行以下操作：</p>
      {rawNotice && (
        <div className="mb-3">
          <InlineNotice tone="info" testId="permission-confirm-privacy-notice">
            {rawNotice}
          </InlineNotice>
        </div>
      )}
      <div className="mb-4 rounded-md border px-3 py-2" style={{ borderColor: 'var(--border-color)', background: 'var(--bg-primary)' }}>
        <div className="font-mono text-[13px]" style={{ color: 'var(--accent)' }}>{toolName}</div>
        <pre className="mt-1.5 max-h-36 overflow-auto text-[11px]" style={{ color: 'var(--text-secondary)' }}>
          {JSON.stringify(displayArgs, null, 2)}
        </pre>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {isDiagnostics && onViewLocalDiagnostics && (
          <ActionButton
            onClick={onViewLocalDiagnostics}
            data-testid="permission-confirm-view-local"
            className="mr-auto !min-h-0 rounded-md px-3 py-1.5 text-[12px]"
          >
            本地查看（不发给模型）
          </ActionButton>
        )}
        <ActionButton
          onClick={onDeny}
          data-testid="permission-confirm-deny"
          className="!min-h-0 rounded-md px-3 py-1.5 text-[13px] hover:bg-[var(--hover-overlay)]"
          style={{ borderColor: 'var(--border-color)', color: 'var(--text-secondary)' }}
        >
          拒绝
        </ActionButton>
        <ActionButton
          tone="accent"
          onClick={onAllow}
          data-testid="permission-confirm-allow"
          className="!min-h-0 rounded-md px-3 py-1.5 text-[13px] font-medium hover:!opacity-90"
          style={{ background: 'var(--warning)', color: 'var(--bg-primary)', borderColor: 'var(--warning)' }}
        >
          允许执行
        </ActionButton>
      </div>
    </div>
  )
}
