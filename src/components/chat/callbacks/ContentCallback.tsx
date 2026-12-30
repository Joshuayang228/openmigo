/**
 * Content 通道相位指示与耗时格式化工具函数（正文仍在消息气泡里增量渲染）。
 *
 * 背景：右上计时胶囊与正文底部重复尾标进度已在对话显示 P1 回流中收口为单一左对齐可展开过程行 `ChatProcessRow`。
 * 设计意图：保留纯相位函数 `contentPhase`、`formatWorkingElapsed` 与基础等待指示 `ContentCallbackCue` 供共用与回归测试。
 * 关键约束：不再渲染重复的身份栏右上计时胶囊或底部尾标进度。
 */

import type { CallbackPhase } from './types'

/**
 * 正文 Progress 只在「已开流、尚无首字」时亮起；有正文后靠气泡光标表示 Progress，避免双指示。
 */
export function contentPhase(hasAssistantText: boolean, streaming: boolean): CallbackPhase {
  if (streaming && !hasAssistantText) return 'active'
  if (!streaming && hasAssistantText) return 'complete'
  return 'idle'
}

export function formatWorkingElapsed(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds))
  if (safe < 60) return `${safe}s`
  const mins = Math.floor(safe / 60)
  const rem = safe % 60
  return `${mins}m ${rem}s`
}

export function ContentCallbackCue({
  phase,
}: {
  phase: CallbackPhase
}) {
  if (phase !== 'active') return null
  return (
    <div
      className="flex items-center gap-1 py-1.5"
      data-callback="content"
      data-phase={phase}
      role="status"
      aria-label="正在输入"
      aria-live="polite"
    >
      <span className="h-1.5 w-1.5 animate-pulse rounded-full" style={{ background: 'var(--text-muted)', animationDelay: '0ms' }} />
      <span className="h-1.5 w-1.5 animate-pulse rounded-full" style={{ background: 'var(--text-muted)', animationDelay: '180ms' }} />
      <span className="h-1.5 w-1.5 animate-pulse rounded-full" style={{ background: 'var(--text-muted)', animationDelay: '360ms' }} />
    </div>
  )
}
