/**
 * 更新弹窗与 Mac 架构启动轻提示的渲染侧互斥协调器。
 *
 * 背景：主进程在首屏就绪后会并行检测新版本更新与 Rosetta 转译环境；若同时弹出更新模态框与
 *       架构轻提示条会造成视觉干扰和重复下载引导。
 * 设计意图：用极轻的进程内发布/订阅协调更新提示是否处于活跃态；当更新弹窗活跃或检测到新版本
 *           更新提示时，启动架构轻提示自动让位隐藏，且不读写任何持久化存储或触发 IPC。
 * 关键约束：纯内存状态，组件卸载必须释放监听，测试可调用 `resetUpdaterPromptCoordination()` 重置。
 */

type Listener = (active: boolean) => void

let updatePromptActive = false
const listeners = new Set<Listener>()

export function isUpdatePromptActive(): boolean {
  return updatePromptActive
}

export function setUpdatePromptActive(active: boolean): void {
  if (updatePromptActive === active) return
  updatePromptActive = active
  for (const listener of [...listeners]) {
    listener(active)
  }
}

export function subscribeUpdatePromptActive(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function resetUpdaterPromptCoordination(): void {
  updatePromptActive = false
  listeners.clear()
}
