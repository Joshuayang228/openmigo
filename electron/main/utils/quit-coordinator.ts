/**
 * 主进程 will-quit 异步收尾协调器。
 *
 * 背景：Electron 不会 await 异步 will-quit 监听器；而若在首次 preventDefault() 后的微任务内同步重入 app.quit()，
 *       Electron 在当前 will-quit 派发尚未返回事件循环时会静默忽略该次退出请求，导致数据库已关闭但进程常驻；
 *       同时若在异步清理尚未完成时收到重复 will-quit 却直接放行，会打断 runtime.shutdown() 与 closeDatabase()。
 * 设计意图：用三态机（idle → cleaning → completed）协调退出收尾：cleaning 期间所有重复 will-quit 继续 preventDefault()
 *           并复用同一清理链路；完成后经 setImmediate 切到下一宏任务再调用 app.quit()，让已完成的 will-quit 放行退出。
 * 关键约束：finalize（如 closeDatabase）必须在所有异步清理完成后、最终 app.quit() 之前执行且仅执行一次；
 *           即使清理阶段抛错也必须完成收尾并触发最终退出，不能把应用卡死在 cleaning 状态。
 */

type QuitCleanupPhase = 'idle' | 'cleaning' | 'completed'

export interface QuitEventLike {
  preventDefault(): void
}

export interface QuitCoordinatorOptions {
  /** 首次进入清理时同步执行的停机动作（停止定时采样、注销快捷键等）。 */
  runSyncCleanup: () => void
  /** 需要等待完成的异步清理动作（终端回收、Agent Runtime 关闭、MCP 断开等）。 */
  runAsyncCleanup: () => Promise<void>
  /** 所有异步清理完成后执行的最终同步收尾（例如 closeDatabase）。 */
  finalize: () => void
  /** 清理完成后重新发起退出的回调（生产传入 () => app.quit()）。 */
  requestQuit: () => void
  /** 推迟最终退出到新宏任务的调度器，默认 setImmediate 避开 Electron will-quit 重入拦截。 */
  scheduleFinalQuit?: (callback: () => void) => void
}

export interface QuitCoordinator {
  readonly phase: QuitCleanupPhase
  handleWillQuit: (event: QuitEventLike) => void
}

export function createQuitCoordinator(options: QuitCoordinatorOptions): QuitCoordinator {
  const scheduleFinalQuit = options.scheduleFinalQuit ?? ((callback) => { setImmediate(callback) })
  let phase: QuitCleanupPhase = 'idle'

  return {
    get phase() {
      return phase
    },
    handleWillQuit(event: QuitEventLike) {
      if (phase === 'completed') return
      event.preventDefault()
      if (phase === 'cleaning') return
      phase = 'cleaning'

      void (async () => {
        try {
          try {
            options.runSyncCleanup()
          } finally {
            // 同步清理失败也必须等待终端与运行时停止后再关闭数据库。
            await options.runAsyncCleanup()
          }
        } catch {
          // 单个子系统清理异常不能阻止数据库关闭与进程退出；子系统各自负责记录错误日志。
        } finally {
          try {
            options.finalize()
          } catch {
            // 退出阶段无法重试，继续请求退出，避免产生未处理的 Promise 拒绝。
          } finally {
            phase = 'completed'
            scheduleFinalQuit(() => {
              options.requestQuit()
            })
          }
        }
      })()
    },
  }
}
