import type { ReactNode } from 'react'
import { ArrowUpRight } from 'lucide-react'
import { getWorldSurfaceIcon } from '../../shared/icon-registry'
import { ActionButton } from '../foundation/ActionButton'

interface ChatWelcomeLatestMoment {
  id: string
  text: string
  publishedAt: number
  /** 首张配图缩略图（若有）；多图时配合 imageCount 展示 +N 角标 */
  thumbSrc?: string | null
  imageCount?: number
  onOpen: () => void
  onTalkAbout: () => void
}

export interface ChatWelcomeStarterPrompt {
  id: string
  label: string
  prompt: string
  onSelect: (prompt: string) => void
}

export function buildChatWelcomeSuggestions(
  personaName: string,
  onSend: (prompt: string) => void,
): ChatWelcomeStarterPrompt[] {
  return [
    {
      id: 'svg-pelican',
      label: '画一个鹈鹕骑自行车 SVG 预览',
      prompt: '请帮我画一个鹈鹕骑自行车的动态 SVG HTML 页面，保存到工作区并展示预览。',
      onSelect: onSend,
    },
    {
      id: 'excel-q4',
      label: '建一个 Q4 项目进度 Excel 表',
      prompt: '请帮我在工作区新建一个 Q4 项目进度跟踪 Excel 表格，包含任务名、负责人、进度百分比和状态列。',
      onSelect: onSend,
    },
    {
      id: 'companion-chat',
      label: `聊聊${personaName}今天在忙什么`,
      prompt: '你今天都在忙些什么？跟我聊聊吧。',
      onSelect: onSend,
    },
  ]
}

interface ChatWelcomeProps {
  title: string
  subtitle: string
  roleName?: string
  /** 居中输入框插槽：置于问候标题台词与毛玻璃朋友圈回声悬浮卡之间 */
  composer?: ReactNode
  /** 可选的首屏体验推荐项 */
  starterPrompts?: readonly ChatWelcomeStarterPrompt[]
  /** 最新 1 条真实朋友圈动态悬浮切片卡：克制展示伙伴近期生活（支持有图/纯文两种形态） */
  latestMoment?: ChatWelcomeLatestMoment | null
  /** 未连接模型时展示的温和快捷入口，点击重新唤起首页快速配置弹窗 */
  onOpenQuickSetup?: () => void
}

function formatRelativeMomentTime(publishedAt: number): string {
  const diffMin = Math.max(0, Math.floor((Date.now() - publishedAt) / 60_000))
  if (diffMin < 1) return '刚刚'
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return `${diffHour} 小时前`
  const diffDay = Math.floor(diffHour / 24)
  if (diffDay < 7) return `${diffDay} 天前`
  return new Date(publishedAt).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
}

/**
 * 对话空态欢迎屏（ChatWelcome）。
 *
 * 背景：去掉输入框上方拦截视线的 3 颗模板胶囊后，中央首屏回归「时段问候 + 角色台词 → 居中嵌套输入卡 → 等宽毛玻璃朋友圈悬浮切片卡」。
 * 设计意图：以极简三段式聚焦呼吸感呈现数字伙伴的当下在场与独立生活世界，卡片点击即可聊聊这条动态。
 * 关键约束：仅使用 Foundation `ActionButton` 且不直连主进程 IPC，朋友圈图标严格从 `icon-registry` 派生。
 */
export function ChatWelcome({
  title,
  subtitle,
  roleName,
  composer,
  starterPrompts,
  latestMoment,
  onOpenQuickSetup,
}: ChatWelcomeProps) {
  const MomentsIcon = getWorldSurfaceIcon('moments')

  return (
    <div
      className="m-auto flex w-full min-w-0 flex-col items-center text-center"
      style={{ maxWidth: composer ? 'var(--layout-width)' : '32rem' }}
      data-testid="chat-welcome"
    >
      <h1
        className="max-w-full break-words font-display text-[2.1rem] font-medium tracking-tight"
        style={{
          color: 'var(--text-primary)',
          overflowWrap: 'anywhere',
          textShadow: '0 1px 12px color-mix(in srgb, var(--bg-primary) 85%, transparent)',
        }}
      >
        {title}
      </h1>
      <p
        className="mt-2.5 max-w-lg whitespace-pre-wrap break-words text-[14.5px] leading-relaxed"
        style={{
          color: 'color-mix(in srgb, var(--text-primary) 72%, var(--text-secondary))',
          overflowWrap: 'anywhere',
          textShadow: '0 1px 12px color-mix(in srgb, var(--bg-primary) 85%, transparent)',
        }}
      >
        {subtitle}
      </p>

      {onOpenQuickSetup ? (
        <div className="mt-4 max-w-full">
          <ActionButton
            size="sm"
            variant="default"
            onClick={onOpenQuickSetup}
            title="尚未连接模型 · 点此 30 秒快速配置"
            className="max-w-full min-w-0 !rounded-full !px-4 text-[12px]"
            data-testid="chat-welcome-open-quick-setup"
          >
            <span className="block max-w-full min-w-0 truncate">尚未连接模型 · 点此 30 秒快速配置</span>
          </ActionButton>
        </div>
      ) : null}

      {composer ? (
        <div className="mt-[clamp(44px,9vh,76px)] w-full min-w-0 text-left" data-testid="chat-welcome-composer">
          {composer}
        </div>
      ) : null}

      {starterPrompts && starterPrompts.length > 0 ? (
        <div
          className="mt-4 flex w-full min-w-0 flex-wrap items-center justify-center gap-2"
          data-testid="chat-welcome-starter-prompts"
        >
          {starterPrompts.map((item) => (
            <ActionButton
              key={item.id}
              size="sm"
              variant="default"
              onClick={() => item.onSelect(item.prompt)}
              title={item.label}
              className="max-w-full min-w-0 !rounded-full !px-3.5 text-[12px]"
              data-testid={`starter-prompt-${item.id}`}
            >
              <span className="block max-w-full min-w-0 truncate">{item.label}</span>
            </ActionButton>
          ))}
        </div>
      ) : null}

      {latestMoment ? (
        <section
          role="button"
          tabIndex={0}
          onClick={latestMoment.onTalkAbout}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              latestMoment.onTalkAbout()
            }
          }}
          className="group mt-7 w-[92%] max-w-[92%] cursor-pointer select-none rounded-[var(--radius-lg)] border border-[color-mix(in_srgb,var(--border-color)_48%,transparent)] bg-[color-mix(in_srgb,var(--card-bg)_82%,transparent)] px-3.5 py-2.5 text-left transition-all duration-200 hover:-translate-y-0.5 hover:border-[color-mix(in_srgb,var(--border-color)_68%,transparent)] hover:bg-[color-mix(in_srgb,var(--card-bg)_92%,transparent)] hover:shadow-md"
          data-testid="chat-welcome-latest-moment"
          aria-label="聊聊这条动态"
        >
          <div className="flex items-center gap-3">
            {latestMoment.thumbSrc ? (
              <div
                className="relative h-9 w-9 shrink-0 overflow-hidden rounded-[var(--radius-md)] border"
                style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-secondary)' }}
                data-testid="chat-welcome-moment-thumb"
              >
                <img
                  src={latestMoment.thumbSrc}
                  alt="最新动态配图"
                  decoding="async"
                  className="block h-full w-full object-cover"
                />
                {(latestMoment.imageCount ?? 1) > 1 && (
                  <span
                    className="absolute bottom-0.5 right-0.5 rounded px-1 text-[9px] font-medium leading-tight text-white"
                    style={{ background: 'rgba(0, 0, 0, 0.58)' }}
                  >
                    +{(latestMoment.imageCount ?? 1) - 1}
                  </span>
                )}
              </div>
            ) : (
              <div
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
                style={{ background: 'var(--accent-subtle)', color: 'var(--accent-fg)' }}
                aria-hidden="true"
              >
                <MomentsIcon size={15} strokeWidth={1.7} />
              </div>
            )}

            <div className="min-w-0 flex-1">
              <div className="truncate text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                <span className="font-medium" style={{ color: 'var(--text-secondary)' }}>
                  {roleName?.trim() || '伙伴'}
                </span>
                <span> · {formatRelativeMomentTime(latestMoment.publishedAt)}在朋友圈</span>
              </div>
              <p
                className="mt-0.5 truncate text-[13px] leading-relaxed"
                style={{ color: 'var(--text-primary)' }}
              >
                {latestMoment.text}
              </p>
            </div>

            <div
              className="flex shrink-0 items-center"
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.stopPropagation()}
            >
              <ActionButton
                variant="plain"
                size="sm"
                onClick={latestMoment.onOpen}
                aria-label="前往朋友圈查看"
                title="前往朋友圈查看"
                className="!min-h-8 !rounded-[var(--radius-md)] border-0 !px-2.5 !text-[12px] font-medium transition hover:bg-[var(--hover-overlay)] hover:!text-[var(--text-primary)]"
                style={{ color: 'var(--text-muted)' }}
              >
                <span>去看看</span>
                <ArrowUpRight size={13} className="ml-0.5" aria-hidden="true" />
              </ActionButton>
            </div>
          </div>
        </section>
      ) : null}
    </div>
  )
}
