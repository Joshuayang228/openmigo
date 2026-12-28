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

import { type CSSProperties, type ReactNode, useEffect, useState } from 'react'
import { ChevronRight, Copy, ExternalLink, RefreshCw, ShieldCheck } from 'lucide-react'
import {
  APP_HEALTH_GITHUB_DISCLOSURE,
  APP_HEALTH_GITHUB_REPO,
  renderFactText,
  renderMissingEvidenceText,
  renderSuggestionText,
  type AppHealthSummary,
} from '../../shared/app-health'
import { ActionButton } from '../foundation/ActionButton'
import { InlineNotice } from '../foundation/InlineNotice'
import { ModalShell } from '../foundation/ModalShell'
import {
  buildPlainHealthHeadline,
  resolveHealthModalStatus,
  type HealthFeedbackNotice,
} from './health-summary-presentation'

export type { HealthFeedbackNotice }

export interface HealthFeedbackPreviewModalProps {
  open: boolean
  onClose: () => void
  title?: string
  targetRepo?: string
  disclosure?: string
  summary?: AppHealthSummary | null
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
  summary = null,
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
  const [rawMarkdownOpen, setRawMarkdownOpen] = useState(false)

  useEffect(() => {
    if (!open) {
      setRawMarkdownOpen(false)
      return
    }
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
  const plainHeadline = summary ? buildPlainHealthHeadline(summary) : null

  // 单一状态槽：隐私与外发披露独立常驻，复制/失败/过期反馈均走唯一 InlineNotice 且永不覆盖披露
  const activeModalStatus = resolveHealthModalStatus({
    expired,
    loadError,
    openFailedBanner,
    notice,
    urlTooLong,
  })

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      ariaLabel="脱敏性能报告预览"
      closeOnBackdrop={false}
      closeOnEscape={false}
      testId="app-health-preview-modal"
      panelStyle={panelStyle}
      panelClassName="flex max-h-[min(88vh,calc(100vh-1.5rem))] w-full max-w-xl flex-col overflow-hidden p-0"
    >
      <div
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-3 sm:px-5"
        style={{ borderColor: 'var(--border-subtle)' }}
        data-testid="app-health-preview-header"
      >
        <div className="min-w-0">
          <h3 className="m-0 text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            {title}
          </h3>
          <p className="m-0 mt-0.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
            {targetRepo} · 不会自动提交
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

      <div
        className="scrollbar-hover min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3.5 sm:px-5"
        data-testid="app-health-preview-body"
      >
        <div
          className="flex items-start gap-2 text-[11.5px] leading-relaxed"
          style={{ color: 'var(--text-secondary)' }}
          data-testid="app-health-preview-disclosure"
        >
          <ShieldCheck size={13} className="mt-0.5 shrink-0" style={{ color: 'var(--accent-fg)' }} aria-hidden="true" />
          <span>{disclosure}</span>
        </div>

        {activeModalStatus && (
          <InlineNotice tone={activeModalStatus.tone} testId="app-health-modal-status">
            {activeModalStatus.text}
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
            data-testid="app-health-preview-loading"
          >
            正在生成严格脱敏的性能报告快照…
          </div>
        ) : (
          <>
            {summary && plainHeadline && (
              <div className="space-y-2.5 text-[12.5px]" data-testid="app-health-preview-plain-summary">
                <div>
                  <div className="text-[12px] font-medium" style={{ color: 'var(--text-muted)' }}>
                    结论摘要
                  </div>
                  <p className="m-0 mt-1 text-[13px] leading-relaxed" style={{ color: 'var(--text-primary)' }}>
                    {plainHeadline}
                  </p>
                </div>

                {summary.diagnosis.suggestions.length > 0 && (
                  <div>
                    <div className="text-[12px] font-medium" style={{ color: 'var(--text-muted)' }}>
                      建议优先尝试
                    </div>
                    <ul className="m-0 mt-1 list-none space-y-1 p-0" style={{ color: 'var(--text-secondary)' }}>
                      {summary.diagnosis.suggestions.map((code) => (
                        <li key={code}>· {renderSuggestionText(code)}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {(summary.diagnosis.observedFacts.length > 0 || summary.diagnosis.missingEvidence.length > 0) && (
                  <div>
                    <div className="text-[12px] font-medium" style={{ color: 'var(--text-muted)' }}>
                      可核实事实与采集边界
                    </div>
                    <ul className="m-0 mt-1 list-none space-y-1 p-0" style={{ color: 'var(--text-secondary)' }}>
                      {summary.diagnosis.observedFacts.slice(0, 4).map((fact, idx) => (
                        <li key={`${fact.code}-${idx}`}>· {renderFactText(fact)}</li>
                      ))}
                      {summary.diagnosis.missingEvidence.slice(0, 2).map((code) => (
                        <li key={code} style={{ color: 'var(--text-muted)' }}>· [边界] {renderMissingEvidenceText(code)}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}

            {markdown && (
              summary ? (
                <div className="border-t pt-3" style={{ borderColor: 'var(--border-subtle)' }}>
                  <ActionButton
                    size="sm"
                    variant="plain"
                    aria-expanded={rawMarkdownOpen}
                    onClick={() => setRawMarkdownOpen((isOpen) => !isOpen)}
                    data-testid="app-health-preview-raw-toggle"
                    className="!px-1.5 text-[12px]"
                  >
                    <ChevronRight
                      size={13}
                      aria-hidden="true"
                      className={`transition-transform ${rawMarkdownOpen ? 'rotate-90' : ''}`}
                    />
                    {rawMarkdownOpen ? '收起完整脱敏原文' : '核对完整脱敏原文（与发送至 GitHub 的内容完全一致）'}
                  </ActionButton>
                  {rawMarkdownOpen && (
                    <pre
                      className="mt-2 whitespace-pre-wrap break-words rounded-[var(--radius-md)] border p-3 font-mono text-[11.5px] leading-5"
                      style={{
                        borderColor: 'var(--border-subtle)',
                        background: 'var(--bg-secondary)',
                        color: 'var(--text-primary)',
                      }}
                      data-testid="app-health-preview-markdown"
                    >
                      {markdown}
                    </pre>
                  )}
                </div>
              ) : (
                <pre
                  className="whitespace-pre-wrap break-words rounded-[var(--radius-md)] border p-3 font-mono text-[11.5px] leading-5"
                  style={{
                    borderColor: 'var(--border-subtle)',
                    background: 'var(--bg-secondary)',
                    color: 'var(--text-primary)',
                  }}
                  data-testid="app-health-preview-markdown"
                >
                  {markdown}
                </pre>
              )
            )}
          </>
        )}
      </div>

      <div
        className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t px-4 py-3 sm:px-5"
        style={{ borderColor: 'var(--border-subtle)' }}
        data-testid="app-health-preview-footer"
      >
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
    </ModalShell>
  )
}
