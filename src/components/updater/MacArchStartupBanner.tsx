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
import { InlineNotice } from '../foundation/InlineNotice'

export interface MacArchActionFeedback {
  tone: 'info' | 'success' | 'warning' | 'danger'
  text: string
  url?: string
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
  testId?: string
  /** 是否在轻提示条内联展开替换步骤（正式启动条开启，Playground 可在关于卡片集中展示）。 */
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
  testId = 'mac-arch-startup-banner',
  renderInlineSteps = true,
}: MacArchStartupBannerProps) {
  return (
    <div className="space-y-2.5">
      <div
        role="status"
        data-testid={testId}
        className="flex flex-col gap-3 rounded-[var(--radius-md)] border px-3.5 py-3 lg:flex-row lg:items-center lg:justify-between"
        style={{
          borderColor: 'color-mix(in srgb, var(--warning) 35%, var(--border-subtle))',
          background: 'color-mix(in srgb, var(--warning) 8%, var(--bg-secondary))',
        }}
      >
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2 text-[13px] font-medium leading-snug" style={{ color: 'var(--text-primary)' }}>
            <Cpu size={14} className="shrink-0" style={{ color: 'var(--warning)' }} aria-hidden="true" />
            <span>当前运行的是 Intel 版 OpenMigo（Rosetta 2 转译）</span>
          </div>
          <p className="m-0 text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            你的 Mac 使用 Apple 芯片。换用原生版后，无需再通过 Rosetta 转译。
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
            onClick={onToggleSteps}
            data-testid="mac-arch-banner-steps-toggle"
          >
            {showSteps && renderInlineSteps ? '收起说明' : '替换说明'}
          </ActionButton>
          <ActionButton
            size="sm"
            variant="plain"
            onClick={onDismissForVersion}
            data-testid="mac-arch-banner-dismiss"
          >
            <X size={12} aria-hidden="true" />
            本版本不再提示
          </ActionButton>
        </div>
      </div>

      {renderInlineSteps && showSteps && <MacArchManualStepsPanel />}

      {feedback && (
        <InlineNotice
          tone={feedback.tone}
          testId="mac-arch-banner-feedback"
          action={feedback.url && onCopyFallbackUrl ? (
            <ActionButton
              size="sm"
              onClick={() => onCopyFallbackUrl(feedback.url!)}
              data-testid="mac-arch-banner-copy-url"
            >
              <Copy size={12} aria-hidden="true" />
              复制官方链接
            </ActionButton>
          ) : undefined}
        >
          <div className="space-y-1">
            <div>{feedback.text}</div>
            {feedback.url && (
              <div className="break-all font-mono text-[11px]" style={{ color: 'var(--text-muted)' }}>
                {feedback.url}
              </div>
            )}
          </div>
        </InlineNotice>
      )}
    </div>
  )
}
