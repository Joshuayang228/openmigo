/**
 * 语音云端计费与隐私授权确认弹窗（正式设置、Playground 九区预览与语音实验候选唯一共享源）。
 *
 * 背景：语音输入的「边说边转」（分段上传）与「结束后转写」（整段上传）分别对应不同隐私与计费风险，
 *       且 DeepSeek 云端朗读与新回复自动朗读也需要显式独立授权；此前授权文案散落在 Playground 候选中。
 * 设计意图：把 5 类语音授权确认收敛为单一纯 UI 组件，复用 Foundation ConfirmDialog 与 SegmentedControl，
 *           保证正式页与 Playground 的授权说明、按钮措辞与遮罩/Esc 交互严格一致。
 * 关键约束：
 * - 严禁直接访问 window.electronAPI、localStorage、fetch 或浏览器音频 API；
 * - 必须保持 closeOnBackdrop={false} 防止误触遮罩导致未阅读即关闭，Esc 经 ModalShell 捕获阶段仅关闭弹窗本身。
 */

import type { CSSProperties } from 'react'
import { AlertTriangle } from 'lucide-react'
import type { SpeechInputMode } from '../../shared/speech'
import { ConfirmDialog } from '../foundation/ModalShell'
import { SegmentedControl } from '../foundation/SegmentedControl'

export type SpeechConsentDialogKind =
  | 'input-enable'
  | 'input-switch-segmented'
  | 'input-switch-whole'
  | 'tts'
  | 'auto-read'
  | null

export interface SpeechConsentDialogProps {
  kind: SpeechConsentDialogKind
  /** 仅在 kind === 'input-enable' 时使用：用户在首次启用弹窗中选择的默认转写模式（默认优先边说边转）。 */
  draftEnableMode: SpeechInputMode
  onChangeDraftEnableMode: (mode: SpeechInputMode) => void
  /** 区分「切换为 DeepSeek 朗读」与「首次点击试听」的确认按钮文案。 */
  ttsIntent?: 'audition' | 'tts-deepseek' | null
  panelStyle?: CSSProperties
  testId?: string
  onClose: () => void
  onConfirm: () => void
}

export function SpeechConsentDialog({
  kind,
  draftEnableMode,
  onChangeDraftEnableMode,
  ttsIntent = null,
  panelStyle,
  testId = 'speech-consent-modal',
  onClose,
  onConfirm,
}: SpeechConsentDialogProps) {
  const meta = (() => {
    if (kind === 'input-enable') {
      return draftEnableMode === 'segmented'
        ? {
            title: '开启语音输入',
            description: '停顿后会将音频分段上传至 DeepSeek 官方转写，按每段时长计费。录音中可随时取消，已上传片段无法撤回。',
            confirmLabel: '开启边说边转',
            cancelLabel: '暂不开启',
          }
        : {
            title: '开启语音输入',
            description: '停录后会将整段音频上传至 DeepSeek 官方转写，按时长计费；达 2 分钟上限先等你确认。已上传内容无法撤回。',
            confirmLabel: '开启整段转写',
            cancelLabel: '暂不开启',
          }
    }
    if (kind === 'input-switch-segmented') {
      return {
        title: '开启边说边转',
        description: '录音期间会在自然停顿处分段上传至 DeepSeek 官方转写并按段计费，取消无法撤回已上传片段。',
        confirmLabel: '开启边说边转',
        cancelLabel: '保持当前模式',
      }
    }
    if (kind === 'input-switch-whole') {
      return {
        title: '切换为结束后转写',
        description: '停录后整段上传至 DeepSeek 官方转写并按时长计费，达 2 分钟上限先等你确认。',
        confirmLabel: '切换为结束后转写',
        cancelLabel: '保持当前模式',
      }
    }
    if (kind === 'tts') {
      return {
        title: '启用 DeepSeek 朗读',
        description: '朗读与试听会将正文发送至 DeepSeek 官方合成语音，按字符计费。可随时停止或切回免费系统朗读。',
        confirmLabel: ttsIntent === 'audition' ? '确认并试听' : '启用 DeepSeek 朗读',
        cancelLabel: '暂不启用',
      }
    }
    return {
      title: '开启新回复自动朗读',
      description: '开启后当前会话的每条新回复都会自动请求云端朗读并持续产生费用，可随时关闭或撤销授权。',
      confirmLabel: '开启自动朗读',
      cancelLabel: '暂不开启',
    }
  })()

  return (
    <ConfirmDialog
      open={kind !== null}
      onClose={onClose}
      onConfirm={onConfirm}
      title={meta.title}
      description={meta.description}
      icon={<AlertTriangle size={16} strokeWidth={1.7} />}
      tone="warning"
      confirmLabel={meta.confirmLabel}
      cancelLabel={meta.cancelLabel}
      closeOnBackdrop={false}
      closeOnEscape
      panelStyle={panelStyle}
      testId={testId}
    >
      {kind === 'input-enable' && (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1" data-testid="speech-consent-mode-picker">
          <span className="text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>转写方式</span>
          <SegmentedControl
            ariaLabel="首次启用转写方式"
            value={draftEnableMode}
            onChange={(id) => onChangeDraftEnableMode(id as SpeechInputMode)}
            items={[
              { id: 'segmented', label: '边说边转' },
              { id: 'whole', label: '结束后转写' },
            ]}
          />
        </div>
      )}
    </ConfirmDialog>
  )
}
