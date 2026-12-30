/**
 * 正式 Chat 助手回合正文区域：串联伙伴独立回复、单一左对齐可展开过程行、文件/图片产物与实际用量行。
 *
 * 背景：App.tsx 原先内联了多轮过程折叠、思考回调、尾标进度与工具列表四套分支，代码膨胀且重复播报状态。
 * 设计意图：收口为单一纯展示组件，保证伙伴独立回复、审批/错误、生成图片与写出文件始终可见，
 *           仅在执行结束且实际用量存在时展示用量，缺少可靠单价时隐藏费用估算。
 * 关键约束：严禁访问 IPC 或 localStorage；所有写文件产物与生成图片不因隐藏工具详情而被吞掉。
 */

import {
  estimateActualCostDisplay,
  formatActualUsageSummary,
  type ChatDisplayPreferences,
} from '../../shared/chat-display'
import type { ChatMessage } from '../../shared/types'
import { MarkdownRenderer } from '../MarkdownRenderer'
import { FileArtifactCards, ToolCallbackList, type ToolCallbackItem } from './callbacks'
import type { WrittenFileArtifact } from './callbacks/file-artifacts'
import { ChatProcessRow } from './ChatProcessRow'

export interface ChatAssistantTurnContentProps {
  intermediateSteps: readonly ChatMessage[]
  finalMsg: ChatMessage
  isRunStreaming: boolean
  turnStartedAt: number | null
  reasoningText: string
  reasoningActive: boolean
  allRunTools: ToolCallbackItem[]
  fileArtifacts: readonly WrittenFileArtifact[]
  displayPrefs: ChatDisplayPreferences
  sessionId: string | null
  projectPath: string | null
  onOpenFile: (filePath: string) => void
  onToggleToolCollapse: (callId: string) => void
  onNavigateToWorld: (tab: 'moments' | 'culture' | 'wardrobe' | 'home' | 'footprints') => void
}

export function ChatAssistantTurnContent({
  intermediateSteps,
  finalMsg,
  isRunStreaming,
  turnStartedAt,
  reasoningText,
  reasoningActive,
  allRunTools,
  fileArtifacts,
  displayPrefs,
  sessionId,
  projectPath,
  onOpenFile,
  onToggleToolCollapse,
  onNavigateToWorld,
}: ChatAssistantTurnContentProps) {
  const intermediateReplies = intermediateSteps.filter((step) => step.content.trim().length > 0)
  const generatedImageTools = allRunTools.filter((item) => Boolean(item.generatedImages?.length))
  const actualUsage = !isRunStreaming ? (finalMsg.displayMeta?.usage ?? null) : null
  const usageSummary = displayPrefs.usage ? formatActualUsageSummary(actualUsage) : null
  const costSummary = displayPrefs.cost ? estimateActualCostDisplay({ usage: actualUsage }) : null

  return (
    <>
      {intermediateReplies.map((step) => (
        <div key={step.id} className="mb-2" style={{ color: 'var(--text-primary)' }}>
          <MarkdownRenderer
            content={step.content}
            onOpenFile={onOpenFile}
            projectPath={projectPath}
            knownArtifacts={fileArtifacts}
          />
        </div>
      ))}
      <ChatProcessRow
        isStreaming={isRunStreaming}
        startedAt={isRunStreaming ? turnStartedAt : null}
        elapsedMs={finalMsg.displayMeta?.elapsedMs}
        reasoningText={reasoningText}
        reasoningActive={reasoningActive}
        tools={allRunTools}
        displayPrefs={displayPrefs}
        sessionId={sessionId}
        onToggleToolCollapse={onToggleToolCollapse}
        onNavigateToWorld={onNavigateToWorld}
        className={(finalMsg.content || generatedImageTools.length > 0 || fileArtifacts.length > 0) ? 'mb-2' : 'mb-0.5'}
      />
      {finalMsg.content && (
        <div className="mb-2" style={{ color: 'var(--text-primary)' }}>
          <MarkdownRenderer
            content={finalMsg.content}
            onOpenFile={onOpenFile}
            projectPath={projectPath}
            knownArtifacts={fileArtifacts}
          />
        </div>
      )}
      {generatedImageTools.length > 0 && (
        <ToolCallbackList
          tools={generatedImageTools}
          sessionId={sessionId}
          onToggleCollapse={onToggleToolCollapse}
          imagesOnly
          className="mt-2"
        />
      )}
      {fileArtifacts.length > 0 && (
        <FileArtifactCards
          artifacts={fileArtifacts}
          onOpenFile={onOpenFile}
          className="mt-2"
        />
      )}
      {(usageSummary || costSummary) && (
        <div
          data-testid="chat-message-usage"
          className="mt-1.5 flex flex-wrap items-center gap-3 text-[11.5px] tabular-nums"
          style={{ color: 'var(--text-muted)' }}
        >
          {usageSummary && <span>{usageSummary}</span>}
          {costSummary && <span>{costSummary}</span>}
        </div>
      )}
    </>
  )
}
