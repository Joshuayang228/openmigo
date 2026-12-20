import { describe, expect, it, vi } from 'vitest'
import { createQuitCoordinator, type QuitEventLike } from '../../electron/main/utils/quit-coordinator'

function createQuitEvent(): QuitEventLike & { defaultPrevented: boolean } {
  const event = {
    defaultPrevented: false,
    preventDefault() {
      event.defaultPrevented = true
    },
  }
  return event
}

describe('createQuitCoordinator', () => {
  it('微任务即可完成清理时延迟到新宏任务触发 app.quit，并在完成后放行 will-quit', async () => {
    const order: string[] = []
    const scheduled: Array<() => void> = []
    let quitCalls = 0

    const coordinator = createQuitCoordinator({
      runSyncCleanup: () => { order.push('sync') },
      runAsyncCleanup: async () => { order.push('async') },
      finalize: () => { order.push('finalize') },
      requestQuit: () => {
        quitCalls++
        order.push('requestQuit')
      },
      scheduleFinalQuit: (callback) => {
        order.push('scheduleFinalQuit')
        scheduled.push(callback)
      },
    })

    const first = createQuitEvent()
    coordinator.handleWillQuit(first)
    expect(first.defaultPrevented).toBe(true)
    expect(coordinator.phase).toBe('cleaning')

    // 排空微任务队列：清理和 finalize 应完成，但不得在 will-quit 同期微任务内直接重入 app.quit()。
    await Promise.resolve()
    await Promise.resolve()
    expect(order).toEqual(['sync', 'async', 'finalize', 'scheduleFinalQuit'])
    expect(coordinator.phase).toBe('completed')
    expect(quitCalls).toBe(0)
    expect(scheduled).toHaveLength(1)

    // 进入新宏任务后触发最终 app.quit()，随后的 will-quit 不再 preventDefault()。
    scheduled[0]()
    expect(quitCalls).toBe(1)
    const finalEvent = createQuitEvent()
    coordinator.handleWillQuit(finalEvent)
    expect(finalEvent.defaultPrevented).toBe(false)
    expect(order).toEqual(['sync', 'async', 'finalize', 'scheduleFinalQuit', 'requestQuit'])
  })

  it('异步清理进行中收到重复 will-quit 时必须继续拦截且不重复执行清理，避免抢跑退出', async () => {
    let releaseAsync!: () => void
    const asyncDone = new Promise<void>(resolve => { releaseAsync = resolve })
    const runSyncCleanup = vi.fn()
    const finalize = vi.fn()
    const requestQuit = vi.fn()
    const scheduled: Array<() => void> = []

    const coordinator = createQuitCoordinator({
      runSyncCleanup,
      runAsyncCleanup: async () => { await asyncDone },
      finalize,
      requestQuit,
      scheduleFinalQuit: (callback) => { scheduled.push(callback) },
    })

    const first = createQuitEvent()
    coordinator.handleWillQuit(first)
    expect(first.defaultPrevented).toBe(true)
    expect(coordinator.phase).toBe('cleaning')

    // 异步清理尚未结束时再次触发退出，必须继续拦截，不能放行导致数据库未关闭就被杀进程。
    const duplicate = createQuitEvent()
    coordinator.handleWillQuit(duplicate)
    expect(duplicate.defaultPrevented).toBe(true)
    expect(runSyncCleanup).toHaveBeenCalledTimes(1)
    expect(finalize).not.toHaveBeenCalled()
    expect(requestQuit).not.toHaveBeenCalled()
    expect(scheduled).toHaveLength(0)

    // 放行异步清理后，finalize 仅执行一次，并调度最终退出。
    releaseAsync()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(coordinator.phase).toBe('completed')
    expect(finalize).toHaveBeenCalledTimes(1)
    expect(scheduled).toHaveLength(1)

    scheduled[0]()
    expect(requestQuit).toHaveBeenCalledTimes(1)

    const finalEvent = createQuitEvent()
    coordinator.handleWillQuit(finalEvent)
    expect(finalEvent.defaultPrevented).toBe(false)
  })

  it('清理阶段抛错时仍必须执行 finalize 并触发最终退出，不卡死在 cleaning', async () => {
    const finalize = vi.fn()
    const requestQuit = vi.fn()

    const runAsyncCleanup = vi.fn(async () => { throw new Error('async boom') })
    const coordinator = createQuitCoordinator({
      runSyncCleanup: () => { throw new Error('sync boom') },
      runAsyncCleanup,
      finalize,
      requestQuit,
    })

    const first = createQuitEvent()
    coordinator.handleWillQuit(first)
    expect(first.defaultPrevented).toBe(true)

    await new Promise<void>(resolve => setImmediate(resolve))
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(coordinator.phase).toBe('completed')
    expect(runAsyncCleanup).toHaveBeenCalledTimes(1)
    expect(finalize).toHaveBeenCalledTimes(1)
    expect(requestQuit).toHaveBeenCalledTimes(1)

    const finalEvent = createQuitEvent()
    coordinator.handleWillQuit(finalEvent)
    expect(finalEvent.defaultPrevented).toBe(false)
  })
})
