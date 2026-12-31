/**
 * DeepSeek 语音 Playground 对话体验预览卡（消息朗读 + 聊天输入框一体化录音与听写预览）。
 *
 * 背景：本次听写预览在聊天输入框内部展示，但与用户手动编辑的草稿完全分开管理：
 *       - 录音期间用户可自由编辑草稿、保留附件，不被预览覆盖；
 *       - 完成时按原会话插入点合并一次；取消只清本次听写预览；
 *       - 部分失败（断网/限流/超队）时标明未完成片段，保留已识别内容供用户插入或丢弃；
 *       - 到达 2 分钟上限时停止采集，等待用户确认上传或放弃尾段（或整段）。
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
import { type SpeechInputMode, type SpeechTtsMode } from '../../../shared/speech'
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
  sessionName: '会话 A' | '会话 B'
  chatModel: string
  streamText: string
  effectiveTtsMode: SpeechTtsMode
  playbackChannel: PlaybackChannel
  playbackBadgeText: string
  effectiveInputEnabled: boolean
  inputMode: SpeechInputMode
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
  sessionName,
  chatModel,
  streamText,
  effectiveTtsMode,
  playbackChannel,
  playbackBadgeText,
  effectiveInputEnabled,
  inputMode,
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

  const previewTitle =
    dictation.phase === 'partial-failed'
      ? '部分转写已保留'
      : dictation.phase === 'awaiting-tail-confirm'
        ? '已识别预览 · 尾段待确认'
        : dictation.phase === 'finishing'
          ? '正在收尾听写预览…'
          : '边说边转预览'

  return (
    <SettingGroup title="对话体验预览">
      <SurfaceCard className="space-y-4" data-testid="speech-chat-preview-card">
        <div data-testid="speech-playback-card">
          <ChatMessageFrame
            role="assistant"
            name={activeCompanionName}
            previewTimeLabel={sessionName}
            statusSlot={<Badge tone={playbackChannel === 'none' ? 'neutral' : 'accent'}>{playbackBadgeText}</Badge>}
            actions={(
              <div className="mt-1.5 flex items-center gap-1.5">
                <IconButton
                  label={playbackChannel === 'manual' ? '停止朗读' : '朗读该条回复'}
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

        {/* 聊天输入卡：对齐正式 ChatComposer，独立展示本次听写预览并保留用户草稿与附件 */}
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

          {/* 本次听写预览区：位于输入卡内，但与下方用户编辑草稿彻底分离 */}
          {showDictationPreview && (
            <div
              data-testid="speech-dictation-preview"
              className="mb-2 space-y-1.5 rounded-[var(--radius-md)] px-3 py-2"
              style={{ background: 'var(--bg-secondary)' }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <span
                  className="inline-flex items-center gap-1.5 font-medium"
                  style={{ color: dictation.phase === 'partial-failed' ? 'var(--warning)' : 'var(--accent-fg)' }}
                >
                  {dictation.phase === 'partial-failed' && <AlertTriangle size={12} aria-hidden="true" />}
                  <span>{previewTitle}</span>
                </span>
                <span className="tabular-nums" style={{ color: 'var(--text-muted)' }}>
                  {dictation.unfinishedSegmentCount > 0
                    ? `${dictation.unfinishedSegmentCount} 段未完成`
                    : dictation.inFlightCount > 0
                      ? `转写中 ${dictation.inFlightCount} 段`
                      : dictation.segments.length > 0
                        ? `已识别 ${dictation.segments.filter((s) => s.status === 'done').length} 段`
                        : '停顿后将显示识别文字'}
                </span>
              </div>
              <p
                data-testid="speech-dictation-preview-text"
                className="text-[13px] leading-relaxed"
                style={{ color: dictation.previewText ? 'var(--text-primary)' : 'var(--text-muted)' }}
              >
                {dictation.previewText || '等待自然停顿后逐句显示，不会改动你下方正在编辑的草稿…'}
              </p>
              {dictation.phase === 'partial-failed' && dictation.errorMessage && (
                <p className="text-[11.5px]" style={{ color: 'var(--warning)' }}>
                  {dictation.errorMessage}
                </p>
              )}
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

          {/* 固定高度底栏操作槽：idle / recording / awaiting-tail-confirm / finishing / partial-failed / error 原位替换 */}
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
                    title={
                      isMicBlockedByError
                        ? '当前麦克风或连接异常，无法录音'
                        : effectiveInputEnabled
                          ? inputMode === 'segmented'
                            ? '语音输入（边说边转）'
                            : '语音输入（结束后转写）'
                          : '请先在上方开启语音输入'
                    }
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
                    <span>{dictation.mode === 'segmented' ? '完成并插入' : '完成并转写'}</span>
                  </ActionButton>
                </div>
              </div>
            )}

            {dictation.phase === 'awaiting-tail-confirm' && (
              <div className="flex w-full flex-wrap items-center justify-between gap-2" data-testid="speech-limit-confirm-notice">
                <span className="text-[12px] font-medium tabular-nums" style={{ color: 'var(--warning)' }}>
                  {dictation.mode === 'segmented'
                    ? '02:00 · 已停止采集，尾段待确认'
                    : '02:00 · 已达录音上限，确认上传转写？'}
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
                    {dictation.mode === 'segmented' ? '上传尾段并插入' : '上传转写'}
                  </ActionButton>
                </div>
              </div>
            )}

            {dictation.phase === 'finishing' && (
              <div className="flex w-full flex-wrap items-center justify-between gap-2" data-testid="speech-transcribing-bar">
                <div className="flex items-center gap-2 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                  <Loader2 size={14} className="animate-spin motion-reduce:animate-none" style={{ color: 'var(--accent-fg)' }} aria-hidden="true" />
                  <span>{dictation.mode === 'segmented' ? '正在完成剩余片段转写…' : '正在转写录音…'}</span>
                </div>
                <ActionButton
                  size="sm"
                  variant="plain"
                  data-testid="speech-transcribe-cancel-btn"
                  onClick={onCancelDictation}
                >
                  <X size={14} aria-hidden="true" />
                  <span>取消转写</span>
                </ActionButton>
              </div>
            )}

            {dictation.phase === 'partial-failed' && (
              <div className="flex w-full flex-wrap items-center justify-between gap-2" data-testid="speech-partial-failed-bar">
                <span className="text-[12px] font-medium" style={{ color: 'var(--warning)' }}>
                  已停止继续上传（{dictation.unfinishedSegmentCount} 段未完成）
                </span>
                <div className="ml-auto flex shrink-0 items-center gap-1.5">
                  <ActionButton
                    size="sm"
                    variant="plain"
                    data-testid="speech-record-cancel-btn"
                    onClick={onCancelDictation}
                  >
                    丢弃预览
                  </ActionButton>
                  <ActionButton
                    size="sm"
                    variant="solid"
                    tone="accent"
                    data-testid="speech-insert-partial-btn"
                    onClick={onInsertPartial}
                  >
                    插入已识别内容
                  </ActionButton>
                </div>
              </div>
            )}

            {dictation.phase === 'error' && (
              <div className="flex w-full flex-wrap items-center justify-between gap-2" data-testid="speech-inline-error-bar">
                <span className="truncate text-[12px]" style={{ color: 'var(--danger)' }}>
                  {dictation.errorMessage || '录音或转写失败，请重试。'}
                </span>
                <ActionButton
                  size="sm"
                  variant="plain"
                  data-testid="speech-record-cancel-btn"
                  onClick={onCancelDictation}
                >
                  返回
                </ActionButton>
              </div>
            )}
          </div>
        </div>
      </SurfaceCard>
    </SettingGroup>
  )
}
