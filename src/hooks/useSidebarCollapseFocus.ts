import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

/**
 * 管理侧栏折叠/展开的退场计时与提交后焦点转移。
 *
 * 背景：正式 Chat 与 Playground 候选侧栏在折叠后都会延迟显示浮动展开按钮；此前在 `setSidebarReopenReady(true)`
 * 同期调用 `requestAnimationFrame(() => focus())`，当 rAF 先于 React 提交移除 `hidden`/`inert` 或挂载按钮时，
 * 浏览器会静默丢弃焦点，且快速连续点击会被旧计时器污染。
 * 设计意图：收拢计时清理与焦点转移为单一 Hook，由 `useLayoutEffect` 对齐 220ms 退场动效并在每次切换/卸载时
 * 取消旧计时器，由提交后 `useEffect` 在真实 DOM 可聚焦时执行 `.focus()`。
 * 关键约束：计时必须与 `--motion-normal`（220ms）及 `prefers-reduced-motion: reduce` 对齐；仅主动折叠/展开
 * 记录焦点目标，程序化静默收展（如工作区自动避让、样张切宽）不抢占当前焦点。
 */
export function useSidebarCollapseFocus() {
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [sidebarReopenReady, setSidebarReopenReady] = useState(false)
  const sidebarShellRef = useRef<HTMLDivElement>(null)
  const sidebarReopenRef = useRef<HTMLButtonElement>(null)
  const focusTargetRef = useRef<'reopen' | 'close' | null>(null)

  useLayoutEffect(() => {
    setSidebarReopenReady(false)
    if (sidebarOpen) return
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (reducedMotion) {
      const raf = window.requestAnimationFrame(() => setSidebarReopenReady(true))
      return () => window.cancelAnimationFrame(raf)
    }
    const timer = window.setTimeout(() => setSidebarReopenReady(true), 220)
    return () => window.clearTimeout(timer)
  }, [sidebarOpen])

  useEffect(() => {
    if (!sidebarOpen && sidebarReopenReady && focusTargetRef.current === 'reopen') {
      focusTargetRef.current = null
      sidebarReopenRef.current?.focus()
      return
    }
    if (sidebarOpen && focusTargetRef.current === 'close') {
      focusTargetRef.current = null
      sidebarShellRef.current?.querySelector<HTMLButtonElement>('button[aria-label="收起侧栏"]')?.focus()
    }
  }, [sidebarOpen, sidebarReopenReady])

  const collapseSidebar = useCallback(() => {
    focusTargetRef.current = 'reopen'
    setSidebarOpen(false)
  }, [])

  const reopenSidebar = useCallback(() => {
    focusTargetRef.current = 'close'
    setSidebarOpen(true)
  }, [])

  const toggleSidebar = useCallback(() => {
    setSidebarOpen((prev) => {
      focusTargetRef.current = prev ? 'reopen' : 'close'
      return !prev
    })
  }, [])

  const setSidebarOpenSilent = useCallback((open: boolean) => {
    focusTargetRef.current = null
    setSidebarOpen(open)
  }, [])

  return {
    sidebarOpen,
    sidebarReopenReady,
    sidebarShellRef,
    sidebarReopenRef,
    collapseSidebar,
    reopenSidebar,
    toggleSidebar,
    setSidebarOpenSilent,
  }
}
