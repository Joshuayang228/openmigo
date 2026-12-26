import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { AppUpdateModalHost } from './components/AppUpdateModalHost'
import { RootErrorBoundary } from './RootErrorBoundary'
import { syncAppHealthCollectorWithMain } from './services/app-health-collector'
import './index.css'

// 全局滚动条显隐控制：滚动或指针移至可滚动容器右侧滚动条热区时挂 data-scrolling="true"（淡入），
// 离开或停滚 750ms 后切 data-scrolling="idle"（按 --motion-slow 平滑淡出），避免移开滚动条时瞬间闪灭。
const scrollTimers = new WeakMap<Element, { idle?: number; cleanup?: number }>()

function markScrollbarActive(target: Element) {
  const prev = scrollTimers.get(target)
  if (prev?.idle !== undefined) window.clearTimeout(prev.idle)
  if (prev?.cleanup !== undefined) window.clearTimeout(prev.cleanup)

  if (target.getAttribute('data-scrolling') !== 'true') {
    target.setAttribute('data-scrolling', 'true')
  }
  const timers: { idle?: number; cleanup?: number } = {}
  timers.idle = window.setTimeout(() => {
    target.setAttribute('data-scrolling', 'idle')
    timers.cleanup = window.setTimeout(() => {
      if (target.getAttribute('data-scrolling') === 'idle') {
        target.removeAttribute('data-scrolling')
      }
      scrollTimers.delete(target)
    }, 340)
  }, 750)
  scrollTimers.set(target, timers)
}

document.addEventListener(
  'scroll',
  (event) => {
    if (event.target instanceof Element) markScrollbarActive(event.target)
  },
  { capture: true, passive: true },
)

// 背景：此前全局 pointermove 在每个指针帧同步读取 target.scrollHeight / clientHeight / getBoundingClientRect，
// 在 60~120Hz 触控板移动或点击输入框时持续触发强制同步布局（Layout Thrashing）。
// 设计意图：用 requestAnimationFrame 合并同帧指针事件，并跳过表单输入控件，仅在非表单元素上检查右侧滚动条热区。
// 关键约束：保持滚动容器右侧 14px 热区保活与淡出语义不变，避免破坏全局滚动条基线。
let pendingPointerMove: { target: HTMLElement; clientX: number } | null = null
let pointerMoveRafId = 0

document.addEventListener(
  'pointermove',
  (event) => {
    const target = event.target
    if (!(target instanceof HTMLElement)) return
    const tag = target.tagName
    if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT' || tag === 'BUTTON') return
    pendingPointerMove = { target, clientX: event.clientX }
    if (pointerMoveRafId) return
    pointerMoveRafId = window.requestAnimationFrame(() => {
      pointerMoveRafId = 0
      const latest = pendingPointerMove
      pendingPointerMove = null
      if (!latest || !latest.target.isConnected) return
      if (latest.target.scrollHeight <= latest.target.clientHeight + 1) return
      const rect = latest.target.getBoundingClientRect()
      // 指针位于滚动容器右侧 14px 滚动条热区时保活，离开后先回落到 4px 轻态再平滑淡出
      if (latest.clientX >= rect.right - 14 && latest.clientX <= rect.right + 2) {
        markScrollbarActive(latest.target)
      }
    })
  },
  { passive: true },
)

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <RootErrorBoundary>
      <App />
      <AppUpdateModalHost />
    </RootErrorBoundary>
  </React.StrictMode>,
)

// 首屏挂载后按主进程真实监测开关按需启用渲染遥测（默认关闭时零 observer、零定时器）
queueMicrotask(() => {
  void syncAppHealthCollectorWithMain()
})
