/**
 * Content 通道相位指示与 Codex 风格实时工作计时（正文仍在消息气泡里增量渲染）。
 *
 * 背景：长思考或生成大体积文件（如动态 SVG）期间，若用户未展开思考过程，界面易显得静止不动；
 *       且伙伴先输出一句开场白后再进入思考时，正文下方缺少活态提示。
 * 设计意图：把 1 秒跳动计时器封装在独立轻组件 `WorkingTimerBadge` 内，避免驱动 `App.tsx` 每秒重渲染，
 *           同时在身份栏与正文底部提供克制、清晰的「正在做什么 + 已工作 Xs」心跳反馈。
 * 关键约束：计时器只在 `active === true` 时挂载，结束立即清理 `setInterval`。
 */

import { useEffect, useState } from 'react'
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

function useWorkingElapsedSeconds(active: boolean): number {
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    if (!active) {
      setElapsed(0)
      return
    }
    const startedAt = Date.now()
    setElapsed(0)
    const timer = window.setInterval(() => {
      setElapsed(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [active])
  return elapsed
}

/** Codex 风格身份栏实时工作计时器（独立 tick，不触发父组件重渲染） */
export function WorkingTimerBadge({
  active,
  label,
}: {
  active: boolean
  label?: string
}) {
  const elapsed = useWorkingElapsedSeconds(active)
  if (!active) return null
  return (
    <span
      data-testid="working-timer-badge"
      role="status"
      aria-live="polite"
      className="ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] tabular-nums"
      style={{
        color: 'var(--accent-fg)',
        background: 'color-mix(in srgb, var(--accent-subtle) 75%, transparent)',
      }}
    >
      <span className="h-1.5 w-1.5 animate-pulse rounded-full" style={{ background: 'var(--accent-fg)' }} />
      <span>{label ? `${label} · 已工作 ${formatWorkingElapsed(elapsed)}` : `已工作 ${formatWorkingElapsed(elapsed)}`}</span>
    </span>
  )
}

/** 先输出开场白正文后仍处于思考/工具流式生成时，在消息底部展示的轻量活态提示 */
export function StreamingTailStatus({
  active,
  text,
}: {
  active: boolean
  text: string
}) {
  if (!active || !text) return null
  return (
    <div
      data-testid="streaming-tail-status"
      role="status"
      aria-live="polite"
      className="mt-1.5 inline-flex items-center gap-1.5 text-[12px]"
      style={{ color: 'var(--text-muted)' }}
    >
      <span className="h-1.5 w-1.5 animate-pulse rounded-full" style={{ background: 'var(--accent-fg)' }} />
      <span className="text-shimmer">{text}</span>
    </div>
  )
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
