/**
 * Mac 原生版启动轻提示与手动替换步骤单源共享展示组件（正式 UI 与 Playground 共用）。
 *
 * 背景：Apple 芯片用户误装 Intel（x64）包在 Rosetta 2 下运行时，需要在首屏就绪后展示非阻塞轻提示，
 *       提供同版本原生 arm64 DMG 官方入口、手动替换步骤与按版本关闭能力。
 * 设计意图：纯 props 展示组件，零 IPC、零 localStorage、零外链/剪贴板直接调用；正式宿主
 *           `MacArchStartupHost` 注入真实 IPC 与持久化回调，Playground `MacArchitectureCandidate`
 *           注入纯内存状态与外链拦截器，消除双份重复布局。
 * 关键约束：
 * - 全部交互控件使用 Foundation `ActionButton` / `InlineNotice`，禁止裸 `<button>` 与左侧色条。
 * - 窄屏（<1024px）自动上下排布，不挤压正文与按钮。
 */

import { Copy, Cpu, Download, X } from 'lucide-react'
import {
  MAC_ARM64_MANUAL_REPLACEMENT_STEPS,
  MAC_CHIP_IDENTIFY_HINT,
} from '../../shared/mac-architecture'
import { ActionButton } from '../foundation/ActionButton'
import { IconButton } from '../foundation/IconButton'
import { InlineNotice } from '../foundation/InlineNotice'
import { Tooltip } from '../foundation/Tooltip'

export interface MacArchActionFeedback {
  tone: 'info' | 'success' | 'warning' | 'danger'
  text: string
  url?: string
}

interface MacArchFeedbackNoticeProps {
  feedback: MacArchActionFeedback
  onCopyUrl?: (url: string) => void
  onDismiss?: () => void
  testId: string
  copyTestId: string
  dismissTestId?: string
}

/**
 * Mac 官方下载 / 复制反馈共享行内提示（启动条、更新弹窗、关于页单源共用）。
 *
 * 背景：打开浏览器成功或复制成功后展示长裸 URL 会造成视觉噪音与窄屏断行；仅在打开或写入
 *       剪贴板失败时才需要保留完整可选、可复制的官方地址供手动恢复。
 * 设计意图：仅 `danger` / `warning` 失败态展示完整全宽等宽 URL（`select-all`）与「复制官方链接」
 *           按钮；`success` / `info` 态收口为简洁单行提示并隐藏裸 URL。
 * 关键约束：复用 Foundation `InlineNotice` 与 `ActionButton`，零剪贴板/IPC 直接调用。
 */
export function MacArchFeedbackNotice({
  feedback,
  onCopyUrl,
  onDismiss,
  testId,
  copyTestId,
  dismissTestId,
}: MacArchFeedbackNoticeProps) {
  const showRecoveryUrl = Boolean(feedback.url) && (feedback.tone === 'danger' || feedback.tone === 'warning')

  return (
    <InlineNotice tone={feedback.tone} testId={testId}>
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 flex-1">{feedback.text}</div>
          {(showRecoveryUrl && onCopyUrl) || onDismiss ? (
            <div className="flex shrink-0 items-center gap-1.5">
              {showRecoveryUrl && onCopyUrl && (
                <ActionButton
                  size="sm"
                  onClick={() => onCopyUrl(feedback.url!)}
                  data-testid={copyTestId}
                >
                  <Copy size={12} aria-hidden="true" />
                  复制官方链接
                </ActionButton>
              )}
              {onDismiss && (
                <ActionButton
                  size="sm"
                  variant="plain"
                  aria-label="收起提示"
                  onClick={onDismiss}
                  data-testid={dismissTestId}
                >
                  <X size={12} aria-hidden="true" />
                  收起
                </ActionButton>
              )}
            </div>
          ) : null}
        </div>
        {showRecoveryUrl && (
          <div
            className="select-all break-all font-mono text-[11px] leading-relaxed"
            style={{ color: 'var(--text-secondary)' }}
            data-testid={`${testId}-url`}
          >
            {feedback.url}
          </div>
        )}
      </div>
    </InlineNotice>
  )
}

export interface MacArchManualStepsPanelProps {
  testId?: string
}

export function MacArchManualStepsPanel({
  testId = 'mac-arch-manual-steps-panel',
}: MacArchManualStepsPanelProps) {
  return (
    <div
      className="rounded-[var(--radius-md)] border px-3.5 py-3 text-[12px] leading-relaxed"
      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
      data-testid={testId}
    >
      <div className="mb-1.5 font-medium" style={{ color: 'var(--text-primary)' }}>
        手动切换为原生 Apple 芯片版步骤
      </div>
      <ol className="m-0 list-decimal space-y-1 pl-4">
        {MAC_ARM64_MANUAL_REPLACEMENT_STEPS.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      <p className="mt-2 mb-0 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
        {MAC_CHIP_IDENTIFY_HINT}
      </p>
    </div>
  )
}

export interface MacArchStartupBannerProps {
  busy?: boolean
  showSteps?: boolean
  feedback?: MacArchActionFeedback | null
  onDownloadArm64: () => void
  onToggleSteps: () => void
  onDismissForVersion: () => void
  onCopyFallbackUrl?: (url: string) => void
  onDismissFeedback?: () => void
  testId?: string
  /** 是否在轻提示条下方内联展开替换步骤（正式宿主走弹窗，Playground 在关于卡片展示）。 */
  renderInlineSteps?: boolean
}

export function MacArchStartupBanner({
  busy = false,
  showSteps = false,
  feedback = null,
  onDownloadArm64,
  onToggleSteps,
  onDismissForVersion,
  onCopyFallbackUrl,
  onDismissFeedback,
  testId = 'mac-arch-startup-banner',
  renderInlineSteps = true,
}: MacArchStartupBannerProps) {
  const hasInlineDetails = (renderInlineSteps && showSteps) || Boolean(feedback)

  return (
    <div className="space-y-2">
      <div
        role="status"
        data-testid={testId}
        className="flex items-start gap-2 rounded-[var(--radius-md)] border px-3.5 py-2.5"
        style={{
          borderColor: 'color-mix(in srgb, var(--warning) 35%, var(--border-subtle))',
          background: 'color-mix(in srgb, var(--warning) 8%, var(--bg-secondary))',
        }}
      >
        <div className="flex min-w-0 flex-1 flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0 space-y-0.5">
            <div className="flex items-start gap-2 text-[13px] font-medium leading-snug" style={{ color: 'var(--text-primary)' }}>
              <Cpu size={14} className="mt-[3px] shrink-0" style={{ color: 'var(--warning)' }} aria-hidden="true" />
              <span>正在使用 Intel 版</span>
            </div>
            <p className="m-0 text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
              换用原生版可免去 Rosetta 2 转译。
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <ActionButton
              size="sm"
              tone="accent"
              variant="solid"
              disabled={busy}
              onClick={onDownloadArm64}
              data-testid="mac-arch-banner-download"
            >
              <Download size={12} aria-hidden="true" />
              下载 Apple 芯片版
            </ActionButton>
            <ActionButton
              size="sm"
              aria-expanded={showSteps}
              onClick={onToggleSteps}
              data-testid="mac-arch-banner-steps-toggle"
            >
              {showSteps && renderInlineSteps ? '收起说明' : '替换说明'}
            </ActionButton>
          </div>
        </div>
        <Tooltip
          label="本版本不再提示"
          side="bottom"
          align="end"
          className="-mr-1 -mt-0.5 shrink-0 lg:mt-0 lg:self-center"
        >
          <IconButton
            label="本版本不再提示"
            title=""
            size={28}
            className="text-[var(--text-muted)]"
            onClick={onDismissForVersion}
            data-testid="mac-arch-banner-dismiss"
          >
            <X size={14} aria-hidden="true" />
          </IconButton>
        </Tooltip>
      </div>

      {hasInlineDetails && (
        <div className="space-y-2" data-testid="mac-arch-banner-details">
          {renderInlineSteps && showSteps && <MacArchManualStepsPanel />}
          {feedback && (
            <MacArchFeedbackNotice
              feedback={feedback}
              onCopyUrl={onCopyFallbackUrl}
              onDismiss={onDismissFeedback}
              testId="mac-arch-banner-feedback"
              copyTestId="mac-arch-banner-copy-url"
              dismissTestId="mac-arch-banner-feedback-dismiss"
            />
          )}
        </div>
      )}
    </div>
  )
}
