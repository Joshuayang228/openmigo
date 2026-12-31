/**
 * 正式 Chat 单一左对齐可展开过程行。
 *
 * 背景：旧版对话流同时在身份栏右上角挂计时胶囊、正文上方挂过程折叠/思考过程、正文下方再挂尾标进度，
 *       造成重复播报与视觉干扰。
 * 设计意图：收口为正文左对齐的单一过程行：进行中独立 1s tick 更新耗时不触发 App 重渲染；
 *           默认折叠，仅在允许展示思考或工具且存在对应详情时可展开；
 *           即使关闭工具详情，工具报错/拒绝仍单独外露可见。
 * 关键约束：严禁访问 IPC 或 localStorage；展开容器采用柔和语义表面边框（不使用左侧色条），
 *           审批卡片、错误与文件产物始终可见不受折叠/隐藏开关影响。
 */

import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { AlertCircle, ChevronRight } from 'lucide-react'
import { formatProcessElapsedZh, type ChatDisplayPreferences } from '../../shared/chat-display'
import { ActionButton } from '../foundation/ActionButton'
import { buildStreamingProcessStatusText } from './callbacks/resolve-tools-for-message'
import { getToolDisplayLabel, ToolCallbackList } from './callbacks/ToolCallbackList'
import type { ToolCallbackItem } from './callbacks/types'

const BOTTOM_PIN_THRESHOLD_PX = 24

function useLiveElapsedSeconds(active: boolean, startedAt?: number | null): number {
  const [elapsed, setElapsed] = useState(() => {
    if (!active) return 0
    if (typeof startedAt === 'number' && Number.isFinite(startedAt)) {
      return Math.max(0, Math.floor((Date.now() - startedAt) / 1000))
    }
    return 0
  })

  useEffect(() => {
    if (!active) {
      setElapsed(0)
      return
    }
    const anchor = typeof startedAt === 'number' && Number.isFinite(startedAt) ? startedAt : Date.now()
    const sync = () => setElapsed(Math.max(0, Math.floor((Date.now() - anchor) / 1000)))
    sync()
    const timer = window.setInterval(sync, 1000)
    return () => window.clearInterval(timer)
  }, [active, startedAt])

  return elapsed
}

function summarizeLiveStatus(input: {
  tools: readonly ToolCallbackItem[]
  reasoningActive: boolean
}): string {
  const activeTool = [...input.tools].reverse().find((tool) => tool.status === 'pending' || tool.status === 'running')
  if (activeTool) {
    const raw = buildStreamingProcessStatusText({
      completedSteps: input.tools.filter((tool) => tool.status === 'done' || tool.status === 'error').length,
      activeTools: input.tools,
      reasoningActive: input.reasoningActive,
    })
    return raw.replace(/…$/, '')
  }
  if (input.reasoningActive) return '思考中'
  return '处理中'
}

/**
 * 清洗过程行外露的工具错误摘要：取首个非空行并将本机绝对内部路径脱敏为末级文件名，避免对外错误直接暴露内部路径。
 */
function sanitizeProcessErrorLine(raw?: string): string {
  const firstLine = (raw || '')
    .trim()
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean)
  if (!firstLine) return ''
  const redacted = firstLine
    .replace(/[A-Za-z]:\\(?:[^\\\s"'<>|]+\\)+([^\\\s"'<>|]+)/g, '$1')
    .replace(/(?:^|[\s"'(:：])(\/(?:Users|home|var|tmp|private|etc|opt|mnt)\/(?:[^\s"'<>|/]+\/)+([^\s"'<>|/]+))/g, (match, fullPath: string, fileName: string) => match.replace(fullPath, fileName))
  return redacted.slice(0, 140)
}

export interface ChatProcessRowProps {
  isStreaming: boolean
  startedAt?: number | null
  elapsedMs?: number | null
  reasoningText: string
  reasoningActive?: boolean
  tools: ToolCallbackItem[]
  displayPrefs: ChatDisplayPreferences
  sessionId?: string | null
  onToggleToolCollapse: (callId: string) => void
  onNavigateToWorld?: (tab: 'moments' | 'culture' | 'wardrobe' | 'home' | 'footprints') => void
  className?: string
}

export function ChatProcessRow({
  isStreaming,
  startedAt,
  elapsedMs,
  reasoningText,
  reasoningActive = false,
  tools,
  displayPrefs,
  sessionId,
  onToggleToolCollapse,
  onNavigateToWorld,
  className = '',
}: ChatProcessRowProps) {
  const [expanded, setExpanded] = useState(false)
  const detailsId = useId()
  const liveSeconds = useLiveElapsedSeconds(isStreaming && displayPrefs.elapsed, startedAt)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const pinnedToBottomRef = useRef(true)

  const trimmedReasoning = reasoningText.trim()
  const hasReasoning = trimmedReasoning.length > 0
  const hasTools = tools.length > 0
  const errorTools = tools.filter((tool) => tool.status === 'error')
  const showReasoningDetails = displayPrefs.reasoning && hasReasoning
  const showToolDetails = displayPrefs.tools && hasTools
  const canExpand = showReasoningDetails || showToolDetails

  const completedSeconds = typeof elapsedMs === 'number' && Number.isFinite(elapsedMs) && elapsedMs >= 0
    ? Math.max(0, Math.round(elapsedMs / 1000))
    : null

  useEffect(() => {
    if (!canExpand && expanded) setExpanded(false)
  }, [canExpand, expanded])

  useLayoutEffect(() => {
    if (expanded && isStreaming && showReasoningDetails && pinnedToBottomRef.current && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight
    }
  }, [expanded, isStreaming, showReasoningDetails, reasoningText])

  const handleReasoningScroll = () => {
    const el = scrollRef.current
    if (!el) return
    pinnedToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_PIN_THRESHOLD_PX
  }

  let title: string | null = null
  if (isStreaming) {
    const statusText = summarizeLiveStatus({ tools, reasoningActive: reasoningActive || hasReasoning })
    title = displayPrefs.elapsed ? `${statusText} · ${formatProcessElapsedZh(liveSeconds)}` : statusText
  } else {
    const hasElapsed = displayPrefs.elapsed && completedSeconds !== null
    if (hasElapsed && (canExpand || hasReasoning || hasTools || completedSeconds > 0)) {
      title = `用时 ${formatProcessElapsedZh(completedSeconds)}`
    } else if (canExpand) {
      title = '查看过程'
    }
  }

  // 审批、错误与文件产物始终可见：关闭工具详情或过程行处于默认折叠态时，失败工具单独外露；
  // 展开工具详情后交由 ToolCallbackList 展示，避免重复渲染。
  const showVisibleToolErrors = (!showToolDetails || !expanded) && errorTools.length > 0

  if (!title && !showVisibleToolErrors) return null

  return (
    <div className={className} data-testid="chat-process-row" data-streaming={isStreaming ? 'true' : 'false'}>
      {title && (
        canExpand ? (
          <ActionButton
            variant="plain"
            onClick={() => setExpanded((open) => !open)}
            aria-expanded={expanded}
            aria-controls={detailsId}
            data-testid="chat-process-row-toggle"
            className="-mx-1.5 max-w-[calc(100%+0.75rem)] min-h-7 !justify-start gap-1 rounded-[var(--radius-sm)] border-0 !px-1.5 py-1 text-left text-[12px] text-[var(--text-muted)] tabular-nums hover:bg-[var(--hover-overlay)] hover:text-[var(--text-primary)]"
            style={{ color: undefined }}
          >
            <span className={`min-w-0 truncate ${isStreaming ? 'text-shimmer' : ''}`}>{title}</span>
            <ChevronRight
              size={14}
              aria-hidden="true"
              className={`shrink-0 transition-transform ${expanded ? 'rotate-90' : ''}`}
            />
          </ActionButton>
        ) : (
          <div
            data-testid="chat-process-row-status"
            role={isStreaming ? 'status' : undefined}
            aria-live={isStreaming && !displayPrefs.elapsed ? 'polite' : undefined}
            className="flex min-h-7 items-center py-1 text-[12px] tabular-nums"
            style={{ color: 'var(--text-muted)' }}
          >
            <span className={`min-w-0 truncate ${isStreaming ? 'text-shimmer' : ''}`}>{title}</span>
          </div>
        )
      )}

      {expanded && canExpand && (
        <div
          id={detailsId}
          data-testid="chat-process-row-details"
          className="view-transition mt-1.5 mb-2 space-y-2 rounded-[var(--radius-md)] border px-3 py-2.5 text-[12px]"
          style={{
            borderColor: 'var(--border-subtle)',
            background: 'color-mix(in srgb, var(--card-bg) 42%, transparent)',
            color: 'var(--text-secondary)',
          }}
        >
          {showReasoningDetails && (
            <div
              ref={scrollRef}
              onScroll={handleReasoningScroll}
              data-testid="chat-process-reasoning"
              className="scrollbar-hover max-h-48 overflow-y-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] leading-6"
            >
              {trimmedReasoning}
            </div>
          )}
          {showToolDetails && (
            <div className={showReasoningDetails ? 'border-t pt-2' : ''} style={{ borderColor: 'var(--border-subtle)' }}>
              <ToolCallbackList
                tools={tools.map((tool) => ({ ...tool, generatedImages: undefined }))}
                sessionId={sessionId}
                onToggleCollapse={onToggleToolCollapse}
                onNavigateToWorld={onNavigateToWorld}
                embedded
              />
            </div>
          )}
        </div>
      )}

      {showVisibleToolErrors && (
        <div data-testid="chat-process-tool-errors" className="mt-1 space-y-1">
          {errorTools.map((tool) => {
            const label = getToolDisplayLabel(tool.name, tool.status, tool.result)
            const firstLine = sanitizeProcessErrorLine(tool.result)
            return (
              <div
                key={tool.callId}
                role="alert"
                className="flex items-start gap-1.5 text-[12px] leading-5"
                style={{ color: 'var(--danger)' }}
              >
                <AlertCircle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0 break-words [overflow-wrap:anywhere]">
                  {label}
                  {firstLine ? `：${firstLine}` : ''}
                </span>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
