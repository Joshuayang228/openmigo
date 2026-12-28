/**
 * 权限确认卡片（静态/可交互）。
 * 主聊天遮罩层与 Playground 故事矩阵共用视觉。
 *
 * 背景：`app_diagnostics` 首次调用必须向用户清楚披露脱敏性能摘要将进入当前模型请求与本地对话历史，
 *       并提供「本地查看（不发给模型）」途径，同时避免把原始 JSON 直接塞满普通用户首屏视野。
 * 设计意图：剥离 `_privacyNotice` 并用 Foundation `InlineNotice` 清晰呈现；针对 `app_diagnostics`
 *           展示简明中文说明与默认折叠的调用参数 JSON，保留普通工具的原始卡片结构不变。
 * 关键约束：点击本地查看必须拒绝本次发给模型的工具执行，不得绕过审批或自动触发模型调用。
 */

import { useState } from 'react'
import { AlertTriangle, ChevronRight, ShieldCheck } from 'lucide-react'
import { APP_DIAGNOSTICS_FIRST_USE_CONSENT_NOTICE } from '../../shared/app-health'
import { ActionButton } from '../foundation/ActionButton'
import { InlineNotice } from '../foundation/InlineNotice'
import { formatAppDiagnosticsScopeLabel } from '../health/health-summary-presentation'

export function PermissionConfirmCard({
  toolName,
  args,
  queueLength,
  onDeny,
  onAllow,
  onViewLocalDiagnostics,
  embedded = false,
}: {
  toolName: string
  args: Record<string, unknown>
  queueLength?: number
  onDeny?: () => void
  onAllow?: () => void
  onViewLocalDiagnostics?: () => void
  /** 内嵌展示（如 Playground 隔离预览）时去掉弹窗阴影与最大宽度限制；生产遮罩默认保持 false。 */
  embedded?: boolean
}) {
  const [argsExpanded, setArgsExpanded] = useState(false)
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
      className={embedded
        ? 'w-full rounded-[var(--radius-md)] border p-4'
        : 'w-full max-w-md rounded-lg border p-5 shadow-2xl'}
      style={{ borderColor: 'var(--border-color)', background: 'var(--bg-secondary)' }}
      data-testid="permission-confirm-card"
    >
      <h3 className="mb-2 flex items-center gap-1.5 text-sm font-semibold" style={{ color: isDiagnostics ? 'var(--accent-fg)' : 'var(--warning)' }}>
        {isDiagnostics ? <ShieldCheck size={14} aria-hidden="true" /> : <AlertTriangle size={14} aria-hidden="true" />}
        {isDiagnostics ? '首次性能摘要授权确认' : '操作确认'}
        {queueLength != null && queueLength > 1 && (
          <span className="ml-auto text-[11px] font-normal" style={{ color: 'var(--text-muted)' }}>
            队列 {queueLength}
          </span>
        )}
      </h3>
      <p className="mb-3 text-[13px]" style={{ color: isDiagnostics ? 'var(--text-primary)' : 'var(--text-secondary)' }}>
        {isDiagnostics
          ? `伙伴希望读取${formatAppDiagnosticsScopeLabel(displayArgs.scope)}的脱敏性能摘要，用于帮你判断刚才为什么变卡。`
          : 'AI 请求执行以下操作：'}
      </p>
      {rawNotice && (
        <div className="mb-3">
          <InlineNotice tone="info" testId="permission-confirm-privacy-notice">
            {rawNotice}
          </InlineNotice>
        </div>
      )}
      {isDiagnostics ? (
        <div className="mb-4">
          <ActionButton
            size="sm"
            variant="plain"
            aria-expanded={argsExpanded}
            onClick={() => setArgsExpanded((open) => !open)}
            data-testid="permission-confirm-json-toggle"
            className="!px-1.5 text-[11.5px]"
          >
            <ChevronRight
              size={12}
              aria-hidden="true"
              className={`transition-transform ${argsExpanded ? 'rotate-90' : ''}`}
            />
            {argsExpanded ? '收起调用参数' : '查看调用参数'}
          </ActionButton>
          {argsExpanded && (
            <pre
              className="mt-2 max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-[var(--radius-sm)] border px-3 py-2 font-mono text-[11px]"
              style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-primary)', color: 'var(--text-secondary)' }}
              data-testid="permission-confirm-json"
            >
              {`${toolName}\n${JSON.stringify(displayArgs, null, 2)}`}
            </pre>
          )}
        </div>
      ) : (
        <div className="mb-4 rounded-md border px-3 py-2" style={{ borderColor: 'var(--border-color)', background: 'var(--bg-primary)' }}>
          <div className="font-mono text-[13px]" style={{ color: 'var(--accent)' }}>{toolName}</div>
          <pre className="mt-1.5 max-h-36 overflow-auto text-[11px]" style={{ color: 'var(--text-secondary)' }}>
            {JSON.stringify(displayArgs, null, 2)}
          </pre>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {isDiagnostics && onViewLocalDiagnostics && (
          <ActionButton
            size="sm"
            onClick={onViewLocalDiagnostics}
            data-testid="permission-confirm-view-local"
            className="mr-auto"
          >
            本地查看（不发给模型）
          </ActionButton>
        )}
        <ActionButton
          size={isDiagnostics ? 'sm' : undefined}
          onClick={onDeny}
          data-testid="permission-confirm-deny"
          className={isDiagnostics ? undefined : '!min-h-0 rounded-md px-3 py-1.5 text-[13px] hover:bg-[var(--hover-overlay)]'}
          style={isDiagnostics ? undefined : { borderColor: 'var(--border-color)', color: 'var(--text-secondary)' }}
        >
          拒绝
        </ActionButton>
        <ActionButton
          size={isDiagnostics ? 'sm' : undefined}
          tone="accent"
          onClick={onAllow}
          data-testid="permission-confirm-allow"
          className={isDiagnostics ? undefined : '!min-h-0 rounded-md px-3 py-1.5 text-[13px] font-medium hover:!opacity-90'}
          style={isDiagnostics ? undefined : { background: 'var(--warning)', color: 'var(--bg-primary)', borderColor: 'var(--warning)' }}
        >
          允许执行
        </ActionButton>
      </div>
    </div>
  )
}
