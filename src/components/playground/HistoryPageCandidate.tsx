import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChatMessageFrame } from '../chat/ChatMessageFrame'
import { ActionButton } from '../foundation/ActionButton'

const lines = [
  '周末想去江边走走，你还记得上次那条路吗？',
  '记得。沿着旧码头往北，走过两棵香樟就能看见那家书店。',
  '这次想顺便拍几张落日。',
  '那就从书店往西走。上次没来得及坐的那张长椅，正好能看到太阳落在桥后面。',
]

/** 万条样例只生成已请求的页，保持与正式消息一致的排版。翻页前记录高度，
 * React 提交后补偿新增内容，禁用原生锚定以免双重位移。卸载时必须取消模拟读取。 */
export function HistoryPageCandidate({ name }: { name: string }) {
  const [total, setTotal] = useState(10000)
  const [count, setCount] = useState(100)
  const [state, setState] = useState<'ready' | 'loading' | 'failed'>('ready')
  const list = useRef<HTMLDivElement>(null)
  const previousHeight = useRef(0)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  useLayoutEffect(() => {
    const node = list.current
    if (!node) return
    node.scrollTop = previousHeight.current ? node.scrollHeight - previousHeight.current + node.scrollTop : node.scrollHeight
    previousHeight.current = 0
  }, [count, total])

  function load() {
    if (timer.current !== undefined || count >= total) return
    setState('loading')
    timer.current = window.setTimeout(() => {
      timer.current = undefined
      previousHeight.current = list.current?.scrollHeight ?? 0
      setCount(value => Math.min(total, value + 100))
      setState('ready')
    }, 350)
  }

  return <section className="mx-auto flex min-h-0 w-full min-w-0 flex-col pt-8" style={{ maxWidth: 'var(--layout-width)', height: 'clamp(320px, 50vh, 580px)' }} aria-label="长会话候选">
    <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-2 text-xs" style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}>
      <span aria-live="polite">已显示 {count} / {total} 条</span>
      <div className="flex flex-wrap gap-1">
        <ActionButton size="sm" disabled={state === 'loading'} onClick={() => {
          setTotal(total ? 0 : 10000)
          setCount(total ? 0 : 100)
          setState('ready')
        }}>{total ? '查看空会话' : '恢复样例'}</ActionButton>
        <ActionButton size="sm" disabled={count >= total || state !== 'ready'} onClick={() => {
          setState('failed')
          if (list.current) list.current.scrollTop = 0
        }}>模拟读取失败</ActionButton>
      </div>
    </div>
    <div ref={list} data-testid="history-pages" className="min-h-0 flex-1 space-y-4 overflow-y-auto py-2" style={{ overflowAnchor: 'none' }}
      onScroll={event => { if (event.currentTarget.scrollTop < 24 && state === 'ready') load() }}>
      <div className="flex min-h-9 flex-wrap items-center justify-center gap-2 text-xs" style={{ color: 'var(--text-muted)' }}>
        {!total ? '还没有消息' : count >= total ? '已到会话开头' : state === 'failed'
          ? <><span role="alert">更早的消息读取失败</span><ActionButton size="sm" onClick={load}>重试</ActionButton></>
          : <ActionButton size="sm" variant="plain" disabled={state === 'loading'} onClick={load}>{state === 'loading' ? '正在读取…' : '加载更早的消息'}</ActionButton>}
      </div>
      {Array.from({ length: count }, (_, index) => {
        const id = total - count + index + 1
        return <ChatMessageFrame key={id} role={id % 2 ? 'user' : 'assistant'} name={name} showUserAvatar={false}>
          <span data-history-id={id}>{lines[(id - 1) % lines.length]}</span>
        </ChatMessageFrame>
      })}
    </div>
  </section>
}
