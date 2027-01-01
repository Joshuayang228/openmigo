import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject, type TextareaHTMLAttributes } from 'react'
import { ArrowUp, ImagePlus, Paperclip, Plus, Square } from 'lucide-react'
import { ActionButton } from '../foundation/ActionButton'
import { IconButton } from '../foundation/IconButton'
import { FloatingMenuItem, PopoverSurface } from '../foundation/PopoverSurface'
import { TextField } from '../foundation/TextField'
import { Tooltip } from '../foundation/Tooltip'

type ComposerInputProps = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'className' | 'style' | 'disabled' | 'onInput'> & { 'data-testid'?: string }

interface ChatComposerProps {
  inputProps: ComposerInputProps
  inputRef?: RefObject<HTMLTextAreaElement | null>
  prefix?: ReactNode
  /** 实时听写预览区插槽：位于附件下方、草稿输入框上方，与用户草稿和附件严格分离 */
  dictationPreview?: ReactNode
  approvalControl: ReactNode
  /** 项目工作区选择器插槽：置于嵌套式顶部环境托盘内，与下方主输入卡形成双层包裹结构 */
  projectControl?: ReactNode
  /** 本次会话思考强度快捷覆盖插槽：仅在开启快捷入口且当前模型支持调节时传入 */
  thinkingControl?: ReactNode
  /** 模型切换器插槽：传入时以可点击下拉呈现当前模型，未传时回退只读文本 */
  modelControl?: ReactNode
  /** 语音输入入口按钮插槽：位于发送按钮左侧 */
  micControl?: ReactNode
  /** 语音听写活动态底栏插槽：传入时原位替换底栏操作槽，保持固定高度无塌陷 */
  activeToolbarOverride?: ReactNode
  modelLabel: string
  streaming?: boolean
  sendDisabled: boolean
  /** 禁用 `+` 添加附件菜单（隔离样张使用） */
  attachDisabled?: boolean
  /** 流式回复中允许通过点击按钮将当前输入加入待发送队列 */
  canQueue?: boolean
  onQueue?: () => void
  /** 贴附在输入卡正上方的悬浮弹层（例如 `/` 斜杠命令补全面板） */
  floatingOverlay?: ReactNode
  onAttach: () => void
  onImageGenerate: () => void
  onSend: () => void
  onStop?: () => void
  /** 嵌入输入的焦点由外层卡片承担；保留参数兼容已有样张。 */
  inputFocusRing?: 'field' | 'card'
  cardTestId?: string
  toolbarTestId?: string
  sendTestId?: string
}

/**
 * 背景：正式 Chat 和候选各写输入卡片，且旧版外露回形针、生图按钮、竖线分割与框外双下巴导致底栏拥挤。
 * 设计意图：共享 Foundation 输入、ActionButton 与固定 IconButton，工作区退居上盖环境托盘，附件与生图收敛入 `+` 菜单。
 * 关键约束：发送 / 停止共用 28px 槽，模型名只能截断，hover 不改布局；输入高度只随内容变化且不超过 120px；严禁直连 IPC。
 */
export function ChatComposer({
  inputProps,
  inputRef,
  prefix,
  dictationPreview,
  approvalControl,
  projectControl,
  thinkingControl,
  modelControl,
  micControl,
  activeToolbarOverride,
  modelLabel,
  streaming = false,
  sendDisabled,
  attachDisabled = false,
  canQueue = false,
  onQueue,
  floatingOverlay,
  onAttach,
  onImageGenerate,
  onSend,
  onStop,
  inputFocusRing = 'field',
  cardTestId = 'chat-composer',
  toolbarTestId = 'chat-composer-toolbar',
  sendTestId,
}: ChatComposerProps) {
  const localRef = useRef<HTMLTextAreaElement>(null)
  const textareaRef = inputRef ?? localRef
  const plusMenuRef = useRef<HTMLDivElement>(null)
  const [plusMenuOpen, setPlusMenuOpen] = useState(false)

  // 背景：此前每次按键都会在 onInput 与 useLayoutEffect 两次重置 height='auto' 并同步读取 scrollHeight，
  // 且空输入态也会触发强制回流；输入卡内外还嵌套了两层 backdrop-blur-md，在 macOS Metal/Retina 上放大点击与按键延迟。
  // 设计意图：统一收口到受控值变更后的 useLayoutEffect 单次测量，空文本直接清空内联高度避免强制回流，
  // 并移除输入卡双重 backdrop-blur 改用高可读半透明表面。
  // 关键约束：输入最大高度维持 120px；外观仍继承 `.chat-composer-card` 的边框与 focus-within 交互。
  const resizeInput = () => {
    const node = textareaRef.current
    if (!node) return
    if (!node.value) {
      if (node.style.height) node.style.height = ''
      return
    }
    node.style.height = 'auto'
    node.style.height = Math.min(node.scrollHeight, 120) + 'px'
  }
  useLayoutEffect(resizeInput, [inputProps.value, textareaRef])

  const cardBody = (
    <>
      {prefix}
      {dictationPreview}
      <TextField
        multiline
        rows={1}
        aria-label="消息"
        {...inputProps}
        appearance="embedded"
        ref={textareaRef}
        className={`min-h-[56px] w-full resize-none px-1 py-1.5 !text-[14px] leading-relaxed ${inputFocusRing === 'card' ? 'chat-composer-input-no-ring' : ''}`}
        style={{ maxHeight: 120 }}
      />
      <div className="flex min-h-9 min-w-0 select-none flex-wrap items-center justify-between gap-x-2 gap-y-1.5 pt-1" data-testid={toolbarTestId}>
        {activeToolbarOverride ?? (
          <>
            <div className="flex shrink-0 items-center gap-1.5">
              <div className="relative" ref={plusMenuRef}>
                <IconButton
                  label="添加内容"
                  disabled={attachDisabled}
                  aria-expanded={plusMenuOpen}
                  aria-haspopup="menu"
                  onClick={(e) => {
                    e.stopPropagation()
                    setPlusMenuOpen((open) => !open)
                  }}
                  className="text-[var(--text-secondary)] transition hover:bg-[var(--hover-overlay)] hover:text-[var(--text-primary)]"
                >
                  <Plus size={16} aria-hidden="true" />
                </IconButton>
                <PopoverSurface
                  open={plusMenuOpen}
                  onClose={() => setPlusMenuOpen(false)}
                  containerRef={plusMenuRef}
                  placement="top-left"
                  role="menu"
                  ariaLabel="添加内容"
                  className="w-44"
                >
                  <FloatingMenuItem
                    icon={<Paperclip size={13} aria-hidden="true" style={{ color: 'var(--text-muted)' }} />}
                    onClick={() => {
                      setPlusMenuOpen(false)
                      onAttach()
                    }}
                  >
                    添加附件
                  </FloatingMenuItem>
                  <FloatingMenuItem
                    disabled={streaming}
                    icon={<ImagePlus size={13} aria-hidden="true" style={{ color: 'var(--text-muted)' }} />}
                    onClick={() => {
                      setPlusMenuOpen(false)
                      onImageGenerate()
                    }}
                  >
                    生成图片
                  </FloatingMenuItem>
                </PopoverSurface>
              </div>
              {approvalControl}
            </div>
            <div className="ml-auto flex min-w-0 max-w-full items-center justify-end gap-1.5">
              {thinkingControl}
              {modelControl ?? (
                <span
                  data-testid="chat-current-model"
                  className="min-w-0 max-w-44 truncate text-[12px]"
                  style={{ color: 'var(--text-muted)' }}
                  title={modelLabel}>{modelLabel}</span>
              )}
              {micControl}
              {streaming && canQueue && onQueue && (
                <Tooltip label="加入待发送队列" side="top" align="center">
                  <IconButton
                    label="加入待发送队列"
                    title=""
                    size={28}
                    onClick={onQueue}
                    className="shrink-0 !rounded-full border transition hover:brightness-95"
                    style={{
                      borderColor: 'var(--border-color)',
                      background: 'var(--card-bg)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <ArrowUp size={14} aria-hidden="true" />
                  </IconButton>
                </Tooltip>
              )}
              <IconButton
                label={streaming ? '停止' : '发送'}
                data-testid={sendTestId}
                onClick={streaming ? onStop : onSend}
                disabled={streaming ? !onStop : sendDisabled}
                className={`shrink-0 !rounded-full transition ${!streaming && !sendDisabled ? 'shadow-sm hover:brightness-95' : ''}`}
                style={{
                  background: streaming
                    ? 'var(--danger)'
                    : sendDisabled
                      ? 'var(--bg-tertiary)'
                      : 'var(--accent-emphasis)',
                  color: streaming || !sendDisabled ? 'var(--bg-primary)' : 'var(--text-muted)',
                }}
              >
                {streaming ? <Square size={10} fill="currentColor" aria-hidden="true" /> : <ArrowUp size={15} aria-hidden="true" />}
              </IconButton>
            </div>
          </>
        )}
      </div>
    </>
  )

  if (projectControl) {
    return (
      <div
        data-testid={cardTestId}
        className="relative rounded-[var(--radius-xl)] border"
        style={{
          borderColor: 'color-mix(in srgb, var(--border-color) 70%, transparent)',
          background: 'color-mix(in srgb, var(--bg-secondary) 88%, transparent)',
        }}
      >
        {floatingOverlay}
        <div className="flex select-none items-center justify-between gap-2 px-3 py-1.5">
          {projectControl}
        </div>
        <div className="chat-composer-card relative rounded-t-[var(--radius-xl)] rounded-b-[calc(var(--radius-xl)-1px)] border-t px-3.5 py-2.5">
          {cardBody}
        </div>
      </div>
    )
  }

  return (
    <div
      data-testid={cardTestId}
      className="chat-composer-card relative rounded-[var(--radius-xl)] border px-3.5 py-2.5"
    >
      {floatingOverlay}
      {cardBody}
    </div>
  )
}
