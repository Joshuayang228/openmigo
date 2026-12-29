/**
 * 关于页 Mac 运行架构与官方原生版入口单源共享组件（正式设置与 Playground 共用）。
 *
 * 背景：用户关闭启动轻提示或架构处于未知/异常状态时，仍需在「关于 OpenMigo」查看当前硬件架构、
 *       运行架构与转译状态枚举，并能按需下载同版本原生 arm64 DMG 或打开官方 Release 页面。
 * 设计意图：纯 props 展示组件，复用 `SettingCard` / `SettingRow` / `InlineNotice` / `ActionButton`
 *           与 `MacArchManualStepsPanel`，零 IPC、零 localStorage、零外链直接调用。
 * 关键约束：
 * - 仅在 macOS（`info.osPlatform === 'darwin'`）展示；非 Mac 不渲染换包引导。
 * - 原生 arm64 与原生 Intel 仅客观展示三列架构状态，不提示更换；未知状态绝不猜测硬件。
 */

import { Copy, ExternalLink } from 'lucide-react'
import {
  formatHardwareArchLabel,
  formatProcessArchLabel,
  formatTranslationStatusLabel,
  MAC_CHIP_IDENTIFY_HINT,
  type RuntimeArchitectureInfo,
} from '../../shared/mac-architecture'
import { ActionButton } from '../foundation/ActionButton'
import { InlineNotice } from '../foundation/InlineNotice'
import { SettingCard, SettingRow } from '../settings/SettingsFields'
import {
  MacArchManualStepsPanel,
  type MacArchActionFeedback,
} from './MacArchStartupBanner'

export interface MacArchAboutSectionProps {
  info: RuntimeArchitectureInfo
  busy?: boolean
  abnormalNotice?: { tone: 'warning' | 'danger'; text: string } | null
  showManualSteps: boolean
  onToggleManualSteps: () => void
  onDownloadArm64: () => void
  onOpenOfficialReleases: () => void
  feedback?: MacArchActionFeedback | null
  onCopyUrl?: (url: string) => void
  /** 仅 Playground 隔离预览可挂载底部诊断字段预览槽，正式页不传。 */
  footerSlot?: React.ReactNode
  testIdPrefix?: string
}

export function MacArchAboutSection({
  info,
  busy = false,
  abnormalNotice = null,
  showManualSteps,
  onToggleManualSteps,
  onDownloadArm64,
  onOpenOfficialReleases,
  feedback = null,
  onCopyUrl,
  footerSlot,
  testIdPrefix = 'mac-arch-',
}: MacArchAboutSectionProps) {
  if (info.osPlatform !== 'darwin') return null

  const isUnknown = info.macStatus === 'unknown'
  const showArm64Download = info.shouldPromptNativeArm64
  const showReleasesButton = isUnknown
  const showManualStepsButton = showArm64Download || isUnknown || Boolean(abnormalNotice)

  const rowLabel = showArm64Download
    ? '更换原生 Apple 芯片版'
    : isUnknown
      ? '官方安装包下载'
      : '运行架构状态'

  const rowDescription = showArm64Download
    ? `同版本没有应用内更新事件；点击后仅打开官方 Release 下载 OpenMigo_${info.appVersion}_arm64.dmg。`
    : isUnknown
      ? MAC_CHIP_IDENTIFY_HINT
      : info.macStatus === 'native_arm64'
        ? '当前已是与 Apple 芯片匹配的原生 arm64 版本，自动更新将继续只接收 arm64 更新包。'
        : '当前已是与 Intel 芯片匹配的原生 x64 版本，自动更新将继续只接收 x64 更新包。'

  return (
    <SettingCard testId={`${testIdPrefix}about-card`}>
      <div className="space-y-4">
        <div className="grid gap-3 text-[12px] sm:grid-cols-3" style={{ color: 'var(--text-secondary)' }}>
          <div>
            <div style={{ color: 'var(--text-muted)' }}>硬件架构</div>
            <div className="mt-1 text-[13px] font-medium" style={{ color: 'var(--text-primary)' }} data-testid={`${testIdPrefix}hardware-value`}>
              {formatHardwareArchLabel(info.hardwareArch, info.osPlatform)}
            </div>
          </div>
          <div>
            <div style={{ color: 'var(--text-muted)' }}>运行架构</div>
            <div className="mt-1 text-[13px] font-medium" style={{ color: 'var(--text-primary)' }} data-testid={`${testIdPrefix}process-value`}>
              {formatProcessArchLabel(info.processArch)}
            </div>
          </div>
          <div>
            <div style={{ color: 'var(--text-muted)' }}>转译状态</div>
            <div className="mt-1 text-[13px] font-medium" style={{ color: 'var(--text-primary)' }} data-testid={`${testIdPrefix}translation-value`}>
              {formatTranslationStatusLabel(info.translationStatus)}
            </div>
          </div>
        </div>

        {abnormalNotice && (
          <InlineNotice
            tone={abnormalNotice.tone}
            testId={`${testIdPrefix}abnormal-notice`}
          >
            {abnormalNotice.text}
          </InlineNotice>
        )}

        <div className="border-t pt-4" style={{ borderColor: 'var(--border-subtle)' }}>
          <SettingRow
            label={rowLabel}
            description={rowDescription}
          >
            <div className="flex flex-wrap items-center gap-2">
              {showArm64Download && (
                <ActionButton
                  size="sm"
                  tone="accent"
                  variant="solid"
                  disabled={busy}
                  onClick={onDownloadArm64}
                  data-testid={`${testIdPrefix}about-download`}
                >
                  <ExternalLink size={12} aria-hidden="true" />
                  下载 Apple 芯片版（arm64）
                </ActionButton>
              )}
              {showReleasesButton && (
                <ActionButton
                  size="sm"
                  tone="accent"
                  disabled={busy}
                  onClick={onOpenOfficialReleases}
                  data-testid={`${testIdPrefix}about-open-releases`}
                >
                  <ExternalLink size={12} aria-hidden="true" />
                  前往官方 Release
                </ActionButton>
              )}
              {showManualStepsButton && (
                <ActionButton
                  size="sm"
                  onClick={onToggleManualSteps}
                  data-testid={`${testIdPrefix}about-manual-steps`}
                >
                  {showManualSteps ? '收起替换说明' : '手动替换说明'}
                </ActionButton>
              )}
            </div>
          </SettingRow>
        </div>

        {showManualSteps && (
          <MacArchManualStepsPanel testId={`${testIdPrefix}manual-steps-panel`} />
        )}

        {feedback && (
          <InlineNotice
            tone={feedback.tone}
            testId={`${testIdPrefix}action-feedback`}
            action={feedback.url && onCopyUrl ? (
              <ActionButton
                size="sm"
                onClick={() => onCopyUrl(feedback.url!)}
                data-testid={`${testIdPrefix}copy-url`}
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

        {footerSlot}
      </div>
    </SettingCard>
  )
}
