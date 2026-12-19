/**
 * Tool 通道 UI：极简留白步骤流（无横线、无灰绿条、不写「已完成」、默认不摊开 JSON）。
 *
 * 背景：带框灰底手风琴表格与双色硬拼药丸在对话流中均过重；真实阅读时用户只想扫一眼自然语言步骤。
 * 设计意图：每一步只保留「柔和图标 + 一句自然人话」（仅进行中/失败标状态，朋友圈/生活资料右侧轻链接 `去查看`），
 * 行与行之间纯靠留白呼吸；点击某一行时在下方安静滑出紧凑输入/输出代码块；生成图片通过 `imagesOnly` 留在过程外展示。
 * 关键约束：保留 `data-callback="tool"`、`data-testid="tool-callback-list"`、`tool-moment-card`、`tool-asset-card`
 * 与 Foundation `ActionButton`。
 */

import {
  BookOpen,
  Camera,
  ChevronRight,
  FileSearch,
  FileText,
  Gift,
  Globe,
  Image as ImageIcon,
  Newspaper,
  Shirt,
  Sparkles,
  Terminal,
  Wrench,
} from 'lucide-react'
import { useCallback, type ReactNode } from 'react'
import { GeneratedImageResult, type GeneratedImageReader, type GeneratedImageRevealer } from './GeneratedImageResult'
import type { ToolCallbackItem } from './types'
import { toolItemPhase } from './types'
import { ActionButton } from '../../foundation/ActionButton'

interface ToolDisplayMeta {
  label: string
  icon: ReactNode
}

function isRejectedResult(result?: string): boolean {
  return Boolean(result?.trim().startsWith('用户拒绝'))
}

function isCancelledResult(result?: string): boolean {
  const trimmed = result?.trim() ?? ''
  return trimmed.startsWith('[用户已取消') || trimmed.startsWith('写入文件已取消')
}

/**
 * 按工具类型与当前状态生成准确动词，防止被用户拒绝或沙箱阻断的写入工具误报「修改了」。
 */
export function getToolDisplayLabel(
  name: string,
  status: ToolCallbackItem['status'] = 'done',
  result?: string,
): string {
  const rejected = status === 'error' && isRejectedResult(result)
  const cancelled = status === 'error' && isCancelledResult(result)
  const isActive = status === 'pending' || status === 'running'
  const isError = status === 'error'

  switch (name) {
    case 'file_read':
      if (isActive) return '正在读取'
      if (isError) return rejected ? '已拒绝读取' : '未能读取'
      return '读取了'
    case 'file_write':
    case 'file_edit':
    case 'apply_patch':
      if (isActive) return status === 'pending' ? '准备修改' : '正在修改'
      if (isError) return rejected ? '已拒绝修改' : cancelled ? '已取消修改' : '未能修改'
      return '修改了'
    case 'file_delete':
      if (isActive) return status === 'pending' ? '准备删除' : '正在删除'
      if (isError) return rejected ? '已拒绝删除' : cancelled ? '已取消删除' : '未能删除'
      return '删除了'
    case 'file_search':
    case 'grep_search':
    case 'list_dir':
      return isActive ? '正在检索' : isError ? '未能检索' : '检索了'
    case 'shell_exec':
      if (isActive) return status === 'pending' ? '准备执行' : '正在执行'
      if (isError) return rejected ? '已拒绝执行' : cancelled ? '已取消执行' : '未能执行'
      return '执行了'
    case 'web_search':
    case 'web_fetch':
      return isActive ? '正在检索网页' : isError ? '未能检索网页' : '检索网页'
    case 'image_generate':
      return isActive ? '正在生成图片' : isError ? '未能生成图片' : '生成了图片'
    case 'companion_take_photo':
      return isActive ? '正在拍照' : isError ? '未能拍照' : '拍了一张照片'
    case 'companion_post_moment':
      return isActive ? '正在发布朋友圈' : isError ? '未能发布朋友圈' : '发布了朋友圈'
    case 'companion_comment_moment':
      return isActive ? '正在评论朋友圈' : isError ? '未能评论朋友圈' : '评论了朋友圈'
    case 'companion_read_world':
      return isActive ? '正在查看生活世界' : isError ? '未能查看生活世界' : '查看了生活世界'
    case 'companion_create_asset':
    case 'companion_add_reading_note':
      return isActive ? '正在记录生活资料' : isError ? '未能记录生活资料' : '记录了生活资料'
    case 'companion_change_wardrobe':
      return isActive ? '正在更换穿搭' : isError ? '未能更换穿搭' : '更换了穿搭'
    case 'companion_receive_gift':
      return isActive ? '正在收下礼物' : isError ? '未能收下礼物' : '收下了礼物'
    case 'remember':
      return isActive ? '正在记下记忆' : isError ? '未能记下记忆' : '记下了记忆'
    case 'recall':
      return isActive ? '正在回忆记忆' : isError ? '未能回忆记忆' : '回忆了记忆'
    case 'forget':
      return isActive ? '正在遗忘记忆' : isError ? '未能遗忘记忆' : '遗忘了记忆'
    default:
      if (isError && rejected) return `已拒绝 ${name || '工具调用'}`
      return name || '调用工具'
  }
}

function getToolDisplayMeta(
  name: string,
  status: ToolCallbackItem['status'] = 'done',
  result?: string,
): ToolDisplayMeta {
  const label = getToolDisplayLabel(name, status, result)
  switch (name) {
    case 'file_read':
    case 'file_write':
    case 'file_edit':
    case 'apply_patch':
    case 'file_delete':
      return { label, icon: <FileText size={12} /> }
    case 'file_search':
    case 'grep_search':
    case 'list_dir':
      return { label, icon: <FileSearch size={12} /> }
    case 'shell_exec':
      return { label, icon: <Terminal size={12} /> }
    case 'web_search':
    case 'web_fetch':
      return { label, icon: <Globe size={12} /> }
    case 'image_generate':
      return { label, icon: <ImageIcon size={12} /> }
    case 'companion_take_photo':
      return { label, icon: <Camera size={12} /> }
    case 'companion_post_moment':
    case 'companion_comment_moment':
      return { label, icon: <Newspaper size={12} /> }
    case 'companion_read_world':
    case 'remember':
    case 'recall':
    case 'forget':
      return { label, icon: <Sparkles size={12} /> }
    case 'companion_create_asset':
    case 'companion_add_reading_note':
      return { label, icon: <BookOpen size={12} /> }
    case 'companion_change_wardrobe':
      return { label, icon: <Shirt size={12} /> }
    case 'companion_receive_gift':
      return { label, icon: <Gift size={12} /> }
    default:
      return { label, icon: <Wrench size={12} /> }
  }
}

function summarizeToolArgs(args: Record<string, unknown>): string {
  const candidate = args.name ?? args.giftName ?? args.path ?? args.pattern ?? args.command ?? args.query ?? args.prompt ?? args.text ?? args.view
  if (typeof candidate !== 'string' || !candidate.trim()) return ''
  // 背景：此前硬截断在 42 字符导致宽屏右侧留白仍显示省略号；改为压缩空白并交由 CSS `min-w-0 flex-1 truncate` 按实际可用宽度自适应省略。
  const normalized = candidate.trim().replace(/\s+/g, ' ')
  return normalized.length > 240 ? `${normalized.slice(0, 240)}…` : normalized
}

export function ToolCallbackList({
  tools,
  onToggleCollapse,
  className = '',
  sessionId,
  readGeneratedImage,
  revealGeneratedImage,
  onNavigateToWorld,
  imagesOnly = false,
  embedded = false,
}: {
  tools: ToolCallbackItem[]
  onToggleCollapse: (callId: string) => void
  className?: string
  sessionId?: string | null
  readGeneratedImage?: GeneratedImageReader
  revealGeneratedImage?: GeneratedImageRevealer
  onNavigateToWorld?: (tab: 'moments' | 'culture' | 'wardrobe' | 'home' | 'footprints') => void
  /** 仅渲染工具产出的图片（用于多轮任务收起过程后把生成图直接留在终答外展示） */
  imagesOnly?: boolean
  /** 内嵌在多轮过程浅底容器内时，省略自身外底色 */
  embedded?: boolean
}) {
  const readImage = useCallback<GeneratedImageReader>(async (imageId) => {
    if (readGeneratedImage) return readGeneratedImage(imageId)
    if (!sessionId || !window.electronAPI?.session.readGeneratedImage) return { ok: false, error: '当前会话无法读取图片。' }
    return window.electronAPI.session.readGeneratedImage(sessionId, imageId)
  }, [sessionId, readGeneratedImage])
  const revealImage = useCallback<GeneratedImageRevealer>(async (imageId) => {
    if (revealGeneratedImage) return revealGeneratedImage(imageId)
    if (!sessionId || !window.electronAPI?.session.revealGeneratedImage) return { ok: false, error: '当前会话无法定位图片。' }
    return window.electronAPI.session.revealGeneratedImage(sessionId, imageId)
  }, [sessionId, revealGeneratedImage])

  if (tools.length === 0) return null

  if (imagesOnly) {
    const images = tools.flatMap((tool) => tool.generatedImages ?? [])
    if (images.length === 0) return null
    return (
      <div className={`space-y-2 ${className}`} data-testid="tool-generated-images">
        {images.map((image) => (
          <GeneratedImageResult
            key={image.id}
            image={image}
            readImage={readImage}
            revealImage={sessionId || revealGeneratedImage ? revealImage : undefined}
            scope={sessionId ?? 'preview'}
          />
        ))}
      </div>
    )
  }

  return (
    <div
      className={`space-y-0.5 ${className}`}
      data-callback="tool"
      data-testid="tool-callback-list"
    >
      {tools.map((tool) => {
        const phase = toolItemPhase(tool.status)
        const collapsed = tool.collapsed !== false
        const meta = getToolDisplayMeta(tool.name, tool.status, tool.result)
        const argSummary = summarizeToolArgs(tool.args)
        const isActive = tool.status === 'pending' || tool.status === 'running'
        const isError = tool.status === 'error'
        const isMomentDone = tool.name === 'companion_post_moment' && tool.status === 'done'
        const isAssetDone = tool.name === 'companion_create_asset' && tool.status === 'done'
        const showWorldLink = Boolean(onNavigateToWorld && (isMomentDone || isAssetDone))
        const hasArgs = Object.keys(tool.args).length > 0
        const hasStreamingArgs = tool.status === 'pending' && Boolean(tool.streamingArgs)
        const hasResult = Boolean(tool.result)
        const handleWorldNavigate = () => {
          if (!onNavigateToWorld) return
          if (isMomentDone) {
            onNavigateToWorld('moments')
            return
          }
          onNavigateToWorld(
            tool.args?.kind === 'culture' || tool.args?.kind === 'bookshelf'
              ? 'culture'
              : tool.args?.kind === 'wardrobe'
                ? 'wardrobe'
                : 'home',
          )
        }

        return (
          <div
            key={tool.callId}
            data-phase={phase}
            data-testid={isMomentDone ? 'tool-moment-card' : isAssetDone ? 'tool-asset-card' : undefined}
          >
            <div className="group/row flex items-center">
              <ActionButton
                variant="plain"
                onClick={() => onToggleCollapse(tool.callId)}
                aria-expanded={!collapsed}
                className="-mx-1.5 min-w-0 flex-1 !min-h-0 !justify-start gap-2 rounded-[var(--radius-sm)] border-0 !px-1.5 !py-0.5 text-left text-[12px] leading-5 hover:bg-[var(--hover-overlay)]"
              >
                <span
                  className={`shrink-0 ${isActive ? 'animate-pulse' : ''}`}
                  style={{ color: isError ? 'var(--danger)' : isActive ? 'var(--accent-fg)' : 'var(--text-muted)' }}
                >
                  {meta.icon}
                </span>
                <span
                  className="shrink-0"
                  style={{ color: isError ? 'var(--danger)' : 'var(--text-secondary)' }}
                >
                  {meta.label}
                </span>
                {argSummary && (
                  <span className="min-w-0 flex-1 truncate text-[12px]" style={{ color: 'var(--text-muted)' }}>
                    {argSummary}
                  </span>
                )}
                {isActive && (
                  <span className="text-shimmer ml-auto shrink-0 text-[11px]">
                    {tool.status === 'pending' ? '准备中…' : '进行中…'}
                  </span>
                )}
                {isError && (
                  <span className="ml-auto shrink-0 text-[11px]" style={{ color: 'var(--danger)' }}>
                    {isRejectedResult(tool.result) ? '已拒绝' : isCancelledResult(tool.result) ? '已取消' : '未通过'}
                  </span>
                )}
                <span
                  className={`${isActive || isError ? '' : 'ml-auto'} flex h-4 w-4 shrink-0 items-center justify-center transition-opacity ${
                    collapsed
                      ? 'opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100'
                      : 'opacity-100'
                  }`}
                  style={{ color: 'var(--text-muted)' }}
                >
                  <ChevronRight
                    size={12}
                    className={`transition-transform ${collapsed ? '' : 'rotate-90'}`}
                  />
                </span>
              </ActionButton>
            </div>
            {!collapsed && (hasStreamingArgs || hasArgs || hasResult || showWorldLink) && (
              <div
                className="scrollbar-hover mt-1 mb-2 space-y-2 rounded-[var(--radius-md)] border px-3 py-2 font-mono text-[11px] leading-5 backdrop-blur-[2px]"
                style={{
                  borderColor: 'var(--border-subtle)',
                  background: 'color-mix(in srgb, var(--card-bg) 40%, transparent)',
                  color: 'var(--text-secondary)',
                }}
              >
                {hasStreamingArgs && (
                  <pre className="scrollbar-hover max-h-24 overflow-y-auto overflow-x-hidden whitespace-pre-wrap break-all" style={{ color: 'var(--text-muted)' }}>
                    {tool.streamingArgs}
                  </pre>
                )}
                {hasArgs && (
                  <pre className="scrollbar-hover max-h-28 overflow-y-auto overflow-x-hidden whitespace-pre-wrap break-all" style={{ color: 'var(--text-muted)' }}>
                    {JSON.stringify(tool.args, null, 2)}
                  </pre>
                )}
                {hasResult && (
                  <pre
                    className={`scrollbar-hover max-h-32 overflow-auto whitespace-pre-wrap break-words ${hasArgs || hasStreamingArgs ? 'border-t pt-2' : ''}`}
                    style={{
                      borderColor: 'var(--border-subtle)',
                      color: isError ? 'var(--danger)' : 'var(--text-secondary)',
                    }}
                  >
                    {tool.result!.slice(0, 2000)}
                  </pre>
                )}
                {showWorldLink && (
                  <div
                    className={`flex justify-end font-sans ${hasStreamingArgs || hasArgs || hasResult ? 'border-t pt-1.5' : ''}`}
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    <ActionButton
                      variant="plain"
                      onClick={handleWorldNavigate}
                      className="!min-h-0 rounded-[var(--radius-sm)] border-0 !px-1.5 !py-0.5 text-[11px] hover:bg-[var(--hover-overlay)]"
                      style={{ color: 'var(--accent-fg)' }}
                    >
                      {isMomentDone ? '去朋友圈查看 →' : '去人物世界查看 →'}
                    </ActionButton>
                  </div>
                )}
              </div>
            )}
            {tool.generatedImages?.map((image) => (
              <div key={image.id} className="mt-2">
                <GeneratedImageResult
                  image={image}
                  readImage={readImage}
                  revealImage={sessionId || revealGeneratedImage ? revealImage : undefined}
                  scope={sessionId ?? 'preview'}
                />
              </div>
            ))}
          </div>
        )
      })}
    </div>
  )
}
