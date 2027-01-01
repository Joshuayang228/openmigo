/**
 * 聊天输入框语音听写原语（正式 ChatComposer 与 Playground 语音候选唯一共享源）。
 *
 * 背景：聊天输入框内的「本次听写预览区」、麦克风入口按钮与录音/2 分钟尾段确认/转写中/部分失败/报错
 *       五态原位底栏此前在 Playground 的 SpeechChatPreviewCard 中独立手写。步骤 2 回流正式 Chat 时，
 *       抽为纯 UI 共享原语嵌入共享 ChatComposer，保证正式聊天与 Playground 一字不差、一像素不漂。
 * 设计意图：
 * - `ChatDictationPreview`：仅在「边说边转」活动态展示实时识别文字与必要加载图标，与下方用户草稿/附件彻底分离；
 * - `ChatDictationBar`：在 ChatComposer 底栏固定高度内原位替换，无高度塌陷、无重复文案；
 * - `ChatMicButton`：位于发送按钮左侧的 28px 图标入口，未开启或受阻时禁用。
 * 关键约束：
 * - 严禁直接访问 window.electronAPI、localStorage、fetch、navigator.mediaDevices 或 window.speechSynthesis；
 * - 所有 IconButton hover title 保持 2–4 字短语。
 */

import { AlertTriangle, Check, Loader2, Mic, Square, Volume2, VolumeX, X } from 'lucide-react'
import { type SpeechDictationSnapshot } from '../../services/speech-dictation-controller'
import { type SpeechTtsMode } from '../../shared/speech'
import { ActionButton } from '../foundation/ActionButton'
import { Badge } from '../foundation/Badge'
import { IconButton } from '../foundation/IconButton'
import { Tooltip } from '../foundation/Tooltip'

const WAVEFORM_BARS = [36, 72, 100, 58, 86, 44, 68] as const

function formatSpeechDuration(sec: number): string {
  const clamped = Math.max(0, Math.floor(sec))
  const mm = String(Math.floor(clamped / 60)).padStart(2, '0')
  const ss = String(clamped % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

export function ChatMicButton({
  disabled,
  onClick,
  testId = 'speech-record-start-btn',
}: {
  disabled: boolean
  onClick: () => void
  testId?: string
}) {
  return (
    <IconButton
      label="语音输入"
      title="语音输入"
      size={28}
      disabled={disabled}
      data-testid={testId}
      onClick={onClick}
      className="text-[var(--text-secondary)] transition hover:bg-[var(--hover-overlay)] hover:text-[var(--text-primary)]"
    >
      <Mic size={16} strokeWidth={1.7} aria-hidden="true" />
    </IconButton>
  )
}

export function ChatDictationPreview({
  dictation,
}: {
  dictation: SpeechDictationSnapshot
}) {
  const visible =
    dictation.mode === 'segmented'
    && (
      dictation.phase === 'recording'
      || dictation.phase === 'finishing'
      || dictation.phase === 'awaiting-tail-confirm'
      || dictation.phase === 'partial-failed'
    )

  if (!visible) return null

  return (
    <div
      data-testid="speech-dictation-preview"
      aria-label="本次听写内容"
      className="mb-2 flex items-start gap-2 rounded-[var(--radius-md)] px-3 py-2"
      style={{ background: 'var(--bg-secondary)' }}
    >
      {dictation.inFlightCount > 0 && dictation.phase !== 'partial-failed' && (
        <Loader2
          size={14}
          className="mt-1 shrink-0 animate-spin motion-reduce:animate-none"
          style={{ color: 'var(--accent-fg)' }}
          aria-hidden="true"
        />
      )}
      <p
        data-testid="speech-dictation-preview-text"
        className="min-w-0 flex-1 text-[13px] leading-relaxed"
        style={{ color: dictation.previewText ? 'var(--text-primary)' : 'var(--text-muted)' }}
      >
        {dictation.previewText || '停顿后显示识别文字…'}
      </p>
    </div>
  )
}

export interface ChatDictationBarProps {
  dictation: SpeechDictationSnapshot
  onFinishRecording: () => void
  onCancelDictation: () => void
  onConfirmTailUpload: () => void
  onDiscardTailAndInsert: () => void
  onInsertPartial: () => void
}

export function ChatDictationBar({
  dictation,
  onFinishRecording,
  onCancelDictation,
  onConfirmTailUpload,
  onDiscardTailAndInsert,
  onInsertPartial,
}: ChatDictationBarProps) {
  if (dictation.phase === 'idle') return null

  const partialFailureLabel =
    dictation.errorCode === 'RATE_LIMITED'
      ? '服务较忙，已停止上传'
      : dictation.errorCode === 'QUEUE_LIMIT_EXCEEDED'
        ? '处理较慢，已停止上传'
        : '连接中断，已停止上传'

  if (dictation.phase === 'recording') {
    return (
      <div className="flex w-full flex-wrap items-center justify-between gap-2" data-testid="speech-recording-bar">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            className="h-2 w-2 shrink-0 rounded-full animate-pulse motion-reduce:animate-none"
            style={{ background: 'var(--danger)' }}
            aria-hidden="true"
          />
          <div className="flex h-5 items-center gap-[3px]" aria-hidden="true" data-testid="speech-waveform">
            {WAVEFORM_BARS.map((heightPct, idx) => (
              <span
                key={idx}
                className="w-[3px] rounded-full animate-pulse motion-reduce:animate-none"
                style={{
                  height: `${Math.max(25, heightPct)}%`,
                  background: 'var(--accent-fg)',
                  animationDelay: `${idx * 90}ms`,
                }}
              />
            ))}
          </div>
          <span
            className="text-[12px] font-medium tabular-nums"
            style={{ color: 'var(--text-primary)' }}
            data-testid="speech-recording-duration"
          >
            {formatSpeechDuration(dictation.elapsedSec)} / {formatSpeechDuration(dictation.maxDurationSec)}
          </span>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <ActionButton
            size="sm"
            variant="plain"
            data-testid="speech-record-cancel-btn"
            onClick={onCancelDictation}
          >
            <X size={14} aria-hidden="true" />
            <span>取消</span>
          </ActionButton>
          <ActionButton
            size="sm"
            variant="solid"
            tone="accent"
            data-testid="speech-record-stop-btn"
            onClick={onFinishRecording}
          >
            <Check size={14} aria-hidden="true" />
            <span>{dictation.mode === 'segmented' ? '完成' : '完成并转写'}</span>
          </ActionButton>
        </div>
      </div>
    )
  }

  if (dictation.phase === 'awaiting-tail-confirm') {
    return (
      <div className="flex w-full flex-wrap items-center justify-between gap-2" data-testid="speech-limit-confirm-notice">
        <span className="inline-flex items-center gap-1.5 text-[12px] font-medium tabular-nums" style={{ color: 'var(--warning)' }}>
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{dictation.mode === 'segmented' ? '已达 2 分钟，尾段待确认' : '已达 2 分钟上限'}</span>
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <ActionButton
            size="sm"
            variant="plain"
            data-testid="speech-discard-limit-btn"
            onClick={onCancelDictation}
          >
            放弃
          </ActionButton>
          {dictation.mode === 'segmented' && dictation.previewText && (
            <ActionButton
              size="sm"
              variant="default"
              data-testid="speech-discard-tail-insert-btn"
              onClick={onDiscardTailAndInsert}
            >
              仅插入已识别
            </ActionButton>
          )}
          <ActionButton
            size="sm"
            variant="solid"
            tone="accent"
            data-testid="speech-confirm-upload-btn"
            onClick={onConfirmTailUpload}
          >
            {dictation.mode === 'segmented' ? '上传尾段' : '上传转写'}
          </ActionButton>
        </div>
      </div>
    )
  }

  if (dictation.phase === 'finishing') {
    return (
      <div className="flex w-full flex-wrap items-center justify-between gap-2" data-testid="speech-transcribing-bar">
        <div className="flex items-center gap-2 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
          <Loader2 size={14} className="animate-spin motion-reduce:animate-none" style={{ color: 'var(--accent-fg)' }} aria-hidden="true" />
          <span>转写中…</span>
        </div>
        <ActionButton
          size="sm"
          variant="plain"
          data-testid="speech-transcribe-cancel-btn"
          onClick={onCancelDictation}
        >
          <X size={14} aria-hidden="true" />
          <span>取消</span>
        </ActionButton>
      </div>
    )
  }

  if (dictation.phase === 'partial-failed') {
    return (
      <div className="flex w-full flex-wrap items-center justify-between gap-2" data-testid="speech-partial-failed-bar">
        <span className="inline-flex items-center gap-1.5 text-[12px] font-medium" style={{ color: 'var(--warning)' }}>
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{partialFailureLabel}</span>
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <ActionButton
            size="sm"
            variant="plain"
            data-testid="speech-record-cancel-btn"
            onClick={onCancelDictation}
          >
            丢弃
          </ActionButton>
          <ActionButton
            size="sm"
            variant="solid"
            tone="accent"
            data-testid="speech-insert-partial-btn"
            onClick={onInsertPartial}
          >
            插入草稿
          </ActionButton>
        </div>
      </div>
    )
  }

  return (
    <div className="flex w-full flex-wrap items-center justify-between gap-2" data-testid="speech-inline-error-bar">
      <span className="truncate text-[12px]" style={{ color: 'var(--danger)' }}>
        {dictation.errorMessage || '转写失败，请重试。'}
      </span>
      <ActionButton
        size="sm"
        variant="plain"
        data-testid="speech-record-cancel-btn"
        onClick={onCancelDictation}
      >
        关闭
      </ActionButton>
    </div>
  )
}

export function ChatSpeechPlaybackBadge({
  label,
  showStop = false,
  onStop,
}: {
  label: string
  showStop?: boolean
  onStop?: () => void
}) {
  return (
    <div className="inline-flex items-center gap-1.5" data-testid="speech-active-playback-indicator">
      <Badge tone="accent">{label}</Badge>
      {showStop && onStop && (
        <IconButton
          label="停止朗读"
          title="停止朗读"
          size={24}
          data-testid="speech-stop-autoread-btn"
          onClick={onStop}
          className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
        >
          <Square size={10} fill="currentColor" aria-hidden="true" />
        </IconButton>
      )}
    </div>
  )
}

export function ChatSpeechSpeakerButton({
  ttsMode,
  speaking,
  onClick,
  testId = 'chat-message-speaker-btn',
}: {
  ttsMode: SpeechTtsMode
  speaking: boolean
  onClick: () => void
  testId?: string
}) {
  const title = ttsMode === 'off' ? '朗读已关闭' : speaking ? '停止朗读' : '朗读'
  return (
    <Tooltip label={title} side="top" align="center">
      <IconButton
        label={title}
        title=""
        size={24}
        disabled={ttsMode === 'off'}
        data-testid={testId}
        onClick={onClick}
        className="rounded-[var(--radius-sm)] hover:!text-[var(--text-primary)]"
        style={{ color: 'var(--text-muted)' }}
      >
        {ttsMode === 'off' ? (
          <VolumeX size={14} />
        ) : speaking ? (
          <Square size={12} fill="currentColor" />
        ) : (
          <Volume2 size={14} />
        )}
      </IconButton>
    </Tooltip>
  )
}
