/**
 * DeepSeek 语音 Playground 对话卡（消息朗读 + 输入框一体化录音与静默听写区）。
 *
 * 背景：按前端规范去除静态「未朗读」徽章、重复计数与重复报错行：
 *       - 朗读徽章仅在播报进行中按需呈现；
 *       - 输入框内听写区只呈现识别文字与必要加载图标，与下方用户草稿/附件彻底分离；
 *       - 部分失败与 2 分钟上限在底栏单处简洁说明原因与操作，绝不在预览区和底栏重复念两遍；
 *       - 所有 IconButton 的 hover title 保持 2–4 字短语，不写操作教学句。
 */

import { type ChangeEvent } from 'react'
import {
  AlertTriangle,
  ArrowUp,
  Check,
  Loader2,
  Mic,
  Plus,
  Square,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react'
import { type SpeechTtsMode } from '../../../shared/speech'
import { type SpeechDictationSnapshot } from '../../../services/speech-dictation-controller'
import { ChatAttachmentTray, type ChatFileAttachmentView } from '../../chat/ChatAttachments'
import { ChatMessageFrame } from '../../chat/ChatMessageFrame'
import { ActionButton } from '../../foundation/ActionButton'
import { Badge } from '../../foundation/Badge'
import { IconButton } from '../../foundation/IconButton'
import { SurfaceCard } from '../../foundation/SurfaceCard'
import { TextField } from '../../foundation/TextField'
import { SettingGroup } from '../../settings/SettingsFields'
import { formatDuration, WAVEFORM_BARS, type PlaybackChannel } from './speech-candidate-fixtures'

export interface SpeechChatPreviewCardProps {
  activeCompanionName: string
  chatModel: string
  streamText: string
  effectiveTtsMode: SpeechTtsMode
  playbackChannel: PlaybackChannel
  playbackBadgeText: string | null
  effectiveInputEnabled: boolean
  isMicBlockedByError: boolean
  draftText: string
  attachments: readonly ChatFileAttachmentView[]
  dictation: SpeechDictationSnapshot
  onManualRead: () => void
  onChangeDraft: (next: string) => void
  onRemoveAttachment: (index: number) => void
  onStartRecording: () => void
  onFinishRecording: () => void
  onCancelDictation: () => void
  onConfirmTailUpload: () => void
  onDiscardTailAndInsert: () => void
  onInsertPartial: () => void
  onSendDemoDraft: () => void
}

export function SpeechChatPreviewCard({
  activeCompanionName,
  chatModel,
  streamText,
  effectiveTtsMode,
  playbackChannel,
  playbackBadgeText,
  effectiveInputEnabled,
  isMicBlockedByError,
  draftText,
  attachments,
  dictation,
  onManualRead,
  onChangeDraft,
  onRemoveAttachment,
  onStartRecording,
  onFinishRecording,
  onCancelDictation,
  onConfirmTailUpload,
  onDiscardTailAndInsert,
  onInsertPartial,
  onSendDemoDraft,
}: SpeechChatPreviewCardProps) {
  const showDictationPreview =
    dictation.mode === 'segmented'
    && (
      dictation.phase === 'recording'
      || dictation.phase === 'finishing'
      || dictation.phase === 'awaiting-tail-confirm'
      || dictation.phase === 'partial-failed'
    )

  const partialFailureLabel =
    dictation.errorCode === 'RATE_LIMITED'
      ? '服务较忙，已停止上传'
      : dictation.errorCode === 'QUEUE_LIMIT_EXCEEDED'
        ? '处理较慢，已停止上传'
        : '连接中断，已停止上传'

  return (
    <SettingGroup title="对话">
      <SurfaceCard className="space-y-4" data-testid="speech-chat-preview-card">
        <div data-testid="speech-playback-card">
          <ChatMessageFrame
            role="assistant"
            name={activeCompanionName}
            previewTimeLabel="刚刚"
            statusSlot={playbackBadgeText ? <Badge tone="accent">{playbackBadgeText}</Badge> : undefined}
            actions={(
              <div className="mt-1.5 flex items-center gap-1.5">
                <IconButton
                  label={playbackChannel === 'manual' ? '停止朗读' : '朗读回复'}
                  title={playbackChannel === 'manual' ? '停止朗读' : '朗读'}
                  data-testid="speech-message-speaker-btn"
                  disabled={effectiveTtsMode === 'off'}
                  onClick={onManualRead}
                >
                  {effectiveTtsMode === 'off' ? (
                    <VolumeX size={16} strokeWidth={1.7} />
                  ) : playbackChannel === 'manual' ? (
                    <Square size={14} strokeWidth={1.7} />
                  ) : (
                    <Volume2 size={16} strokeWidth={1.7} />
                  )}
                </IconButton>
              </div>
            )}
          >
            <p className="text-[14px] leading-relaxed" style={{ color: 'var(--text-primary)' }}>
              {streamText}
            </p>
          </ChatMessageFrame>
        </div>

        {/* 聊天输入卡：对齐正式 ChatComposer，独立呈现本次听写内容并保留用户草稿与附件 */}
        <div
          data-testid="speech-input-card"
          className="chat-composer-card rounded-[var(--radius-xl)] border px-3.5 py-2.5"
        >
          <ChatAttachmentTray
            testId="speech-attachment-tray"
            images={[]}
            files={attachments}
            onRemoveFile={onRemoveAttachment}
          />

          {/* 听写区：仅展示实时识别文字与必要加载图标，无重复标题/计数/冗余提示 */}
          {showDictationPreview && (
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
          )}

          <TextField
            multiline
            rows={2}
            appearance="embedded"
            aria-label="消息草稿"
            data-testid="speech-draft-textarea"
            value={draftText}
            onChange={(event: ChangeEvent<HTMLTextAreaElement>) => onChangeDraft(event.target.value)}
            placeholder={`和${activeCompanionName}说说…`}
            className="chat-composer-input-no-ring min-h-[52px] w-full resize-none px-1 py-1 !text-[14px] leading-relaxed"
          />

          {/* 固定高度底栏操作槽：各态原位替换，无高度塌陷 */}
          <div
            className="flex min-h-9 flex-wrap items-center justify-between gap-2 pt-1.5"
            data-testid="speech-composer-bar"
          >
            {dictation.phase === 'idle' && (
              <>
                <div className="flex items-center gap-1.5">
                  <IconButton
                    label="添加附件"
                    title="添加附件"
                    size={28}
                    disabled
                    className="text-[var(--text-secondary)]"
                  >
                    <Plus size={16} aria-hidden="true" />
                  </IconButton>
                  <span className="truncate text-[12px]" style={{ color: 'var(--text-muted)' }}>
                    {chatModel}
                  </span>
                </div>
                <div className="ml-auto flex items-center gap-1.5">
                  <IconButton
                    label="语音输入"
                    title="语音输入"
                    size={28}
                    disabled={!effectiveInputEnabled || isMicBlockedByError}
                    data-testid="speech-record-start-btn"
                    onClick={onStartRecording}
                    className="text-[var(--text-secondary)] hover:bg-[var(--hover-overlay)] hover:text-[var(--text-primary)]"
                  >
                    <Mic size={16} strokeWidth={1.7} aria-hidden="true" />
                  </IconButton>
                  <IconButton
                    label="发送"
                    title="发送"
                    size={28}
                    disabled={!draftText.trim()}
                    data-testid="speech-send-btn"
                    onClick={onSendDemoDraft}
                    className="!rounded-full"
                    style={{
                      background: draftText.trim() ? 'var(--accent-emphasis)' : 'var(--bg-tertiary)',
                      color: draftText.trim() ? 'var(--bg-primary)' : 'var(--text-muted)',
                    }}
                  >
                    <ArrowUp size={16} aria-hidden="true" />
                  </IconButton>
                </div>
              </>
            )}

            {dictation.phase === 'recording' && (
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
                    {formatDuration(dictation.elapsedSec)} / 02:00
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
            )}

            {dictation.phase === 'awaiting-tail-confirm' && (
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
            )}

            {dictation.phase === 'finishing' && (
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
            )}

            {dictation.phase === 'partial-failed' && (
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
            )}

            {dictation.phase === 'error' && (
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
            )}
          </div>
        </div>
      </SurfaceCard>
    </SettingGroup>
  )
}
