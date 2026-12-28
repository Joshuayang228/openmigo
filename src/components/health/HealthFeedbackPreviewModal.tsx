/**
 * 脱敏性能报告预览与受控 GitHub 草稿确认弹窗（正式 UI 与 Playground 单源共用）。
 *
 * 背景：性能反馈必须先展示严格白名单脱敏后的冻结快照，明确告知将前往 GitHub 且提交后可能公开，
 *       用户确认后仅在浏览器打开草稿页（绝不自动提交），取消或按 Esc 绝不触碰外链，过期后强制重新预览。
 * 设计意图：将视觉与键盘交互收敛为纯受控展示组件，由正式调用方注入真实 IPC 状态与回调，
 *           Playground 候选注入隔离夹具与模拟过期按钮，避免维护两套外观与无障碍逻辑。
 * 关键约束：
 * - 组件内严禁调用 `window.electronAPI`，不直接访问外网或修改设置。
 * - `closeOnBackdrop={false}` 防止误触遮罩；弹窗开启期间捕获 Escape 关闭弹窗且不泄漏到外层视图。
 * - 打开草稿成功文案只能表述「尚未提交」，绝不伪称「已提交」。
 */

import { type CSSProperties, type ReactNode, useEffect } from 'react'
import { Copy, ExternalLink, RefreshCw } from 'lucide-react'
import { APP_HEALTH_GITHUB_DISCLOSURE, APP_HEALTH_GITHUB_REPO } from '../../shared/app-health'
import { ActionButton } from '../foundation/ActionButton'
import { InlineNotice } from '../foundation/InlineNotice'
import { ModalShell } from '../foundation/ModalShell'

export interface HealthFeedbackNotice {
  tone: 'info' | 'success' | 'warning' | 'danger'
  text: string
}

export interface HealthFeedbackPreviewModalProps {
  open: boolean
  onClose: () => void
  title?: string
  targetRepo?: string
  disclosure?: string
  markdown: string | null
  loading?: boolean
  loadError?: string | null
  expired?: boolean
  urlTooLong?: boolean
  opening?: boolean
  notice?: HealthFeedbackNotice | null
  openFailedBanner?: string | null
  headerAction?: ReactNode
  onCopy: () => void
  onRefresh?: () => void
  onOpenDraft: () => void
  panelStyle?: CSSProperties
}

export function HealthFeedbackPreviewModal({
  open,
  onClose,
  title = '脱敏性能报告预览',
  targetRepo = APP_HEALTH_GITHUB_REPO,
  disclosure = APP_HEALTH_GITHUB_DISCLOSURE,
  markdown,
  loading = false,
  loadError = null,
  expired = false,
  urlTooLong = false,
  opening = false,
  notice = null,
  openFailedBanner = null,
  headerAction,
  onCopy,
  onRefresh,
  onOpenDraft,
  panelStyle,
}: HealthFeedbackPreviewModalProps) {
  useEffect(() => {
    if (!open) return
    // 背景：全局 App 与 Playground 外壳均监听 Escape 返回上层视图。
    // 设计意图：仅在预览弹窗开启期间于捕获阶段消费 Escape 并触发取消关闭，避免误关底层页面。
    // 关键约束：取消绝不触发外发草稿回调。
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        event.stopImmediatePropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onEscape, true)
    return () => window.removeEventListener('keydown', onEscape, true)
  }, [open, onClose])

  const canCopy = Boolean(markdown) && !loading
  const canOpenDraft = Boolean(markdown) && !loading && !loadError && !expired && !urlTooLong && !opening

  return (
    <ModalShell
      open={open}
      onClose={onClose}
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
              {title}
            </h3>
            <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-muted)' }}>
              目标仓库：{targetRepo} · {expired ? '预览已过期，需重新预览' : '已冻结快照，打开草稿不会自动提交'}
            </p>
          </div>
          {headerAction ?? (onRefresh ? (
            <ActionButton
              size="sm"
              disabled={loading || opening}
              onClick={onRefresh}
              data-testid="app-health-preview-refresh"
            >
              <RefreshCw size={12} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
              重新生成预览
            </ActionButton>
          ) : null)}
        </div>

        <InlineNotice tone={expired || urlTooLong ? 'warning' : 'info'} testId="app-health-preview-disclosure">
          {expired
            ? '当前冻结预览已过期，为避免外发过时摘要，请点击「重新生成预览」后再打开 GitHub 草稿。'
            : urlTooLong
              ? '当前脱敏报告超出浏览器地址栏安全长度，请点击「复制脱敏报告」后手动粘贴到 GitHub Issue；不会自动提交。'
              : disclosure}
        </InlineNotice>

        {loadError && (
          <InlineNotice tone="danger" testId="app-health-preview-load-error">
            {loadError}
          </InlineNotice>
        )}

        {openFailedBanner && (
          <InlineNotice tone="danger" testId="app-health-open-failed-notice">
            {openFailedBanner}
          </InlineNotice>
        )}

        {notice && (
          <InlineNotice tone={notice.tone} testId="app-health-preview-notice">
            {notice.text}
          </InlineNotice>
        )}

        {loading && !markdown ? (
          <div
            className="rounded-[var(--radius-md)] border p-4 text-[12px]"
            style={{
              borderColor: 'var(--border-subtle)',
              background: 'var(--bg-secondary)',
              color: 'var(--text-muted)',
            }}
            role="status"
            data-testid="app-health-preview-loading"
          >
            正在生成严格脱敏的性能报告快照…
          </div>
        ) : markdown ? (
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
        ) : null}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <ActionButton
            size="sm"
            disabled={!canCopy}
            onClick={onCopy}
            data-testid="app-health-preview-copy"
          >
            <Copy size={12} aria-hidden="true" />
            复制脱敏报告
          </ActionButton>
          <ActionButton size="sm" onClick={onClose} data-testid="app-health-preview-cancel">
            取消
          </ActionButton>
          <ActionButton
            size="sm"
            tone="accent"
            disabled={!canOpenDraft}
            onClick={onOpenDraft}
            data-testid="app-health-preview-open-github"
          >
            <ExternalLink size={12} aria-hidden="true" />
            {opening ? '正在打开草稿…' : '在 GitHub 打开草稿'}
          </ActionButton>
        </div>
      </div>
    </ModalShell>
  )
}
