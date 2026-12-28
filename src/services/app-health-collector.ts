/**
 * 渲染进程轻量性能遥测采集器（可见窗口长任务、输入延迟与后续绘制近似值）。
 *
 * 背景：主进程无法直接感知渲染线程的 LongTask、首次点击延迟与输入后绘制耗时，需要在渲染侧做
 *       严格脱敏的按秒聚合上报，用于还原本机卡顿窗口。
 * 设计意图：仅挂载标准 `PerformanceObserver`（支持即采集、缺失即标记 `capabilityAvailable: false`），
 *           不运行常驻 `requestAnimationFrame` 循环（仅在较慢输入事件后借单次 rAF 估算后续绘制延迟），
 *           按 1 秒桶聚合后向主进程推送；切后台、隐藏或卸载时自动暂停并解绑。
 * 关键约束：
 * - 严禁记录按键内容、输入值、DOM 文本、窗口标题、文件路径或截图；输入状态仅保留 `userTyping: boolean`。
 * - 幂等启动：重复调用 `start()` 不会挂载多个 observer 或定时器。
 * - 不反向 import `App.tsx` 或任何页面级 UI 组件（遵守 `architecture-boundaries.test.ts`）。
 */

import { APP_HEALTH_LIMITS, type RendererHealthBucket } from '../shared/app-health'

export interface RendererHealthReporter {
  report: (bucket: RendererHealthBucket) => void | Promise<unknown>
}

export interface AppHealthCollectorOptions {
  reporter?: RendererHealthReporter
  bucketIntervalMs?: number
  now?: () => number
  typingIdleTimeoutMs?: number
}

export interface AppHealthCollectorHandle {
  start: () => void
  stop: () => void
  isRunning: () => boolean
  flushNow: () => void
}

const PAINT_PROBE_MIN_INPUT_DELAY_MS = 50
const EVENT_TIMING_DURATION_THRESHOLD_MS = 40
const DEFAULT_TYPING_IDLE_MS = 1_500

export function createAppHealthCollector(opts?: AppHealthCollectorOptions): AppHealthCollectorHandle {
  const intervalMs = Math.max(APP_HEALTH_LIMITS.rendererBucketIntervalMs, opts?.bucketIntervalMs ?? APP_HEALTH_LIMITS.rendererBucketIntervalMs)
  const now = opts?.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()))
  const typingIdleMs = opts?.typingIdleTimeoutMs ?? DEFAULT_TYPING_IDLE_MS

  let running = false
  let longTaskObserver: PerformanceObserver | null = null
  let eventObserver: PerformanceObserver | null = null
  let firstInputObserver: PerformanceObserver | null = null
  let flushTimer: ReturnType<typeof setTimeout> | null = null
  let typingTimer: ReturnType<typeof setTimeout> | null = null
  let pendingRafId: number | null = null

  let capabilityAvailable = false
  let longTaskCount = 0
  let longTaskMaxMs = 0
  let longTaskTotalMs = 0
  let inputDelaySamplesMs: number[] = []
  let paintDelaySamplesMs: number[] = []
  let firstClickRecorded = false
  let pendingFirstClickMs: number | null = null
  let userTyping = false
  let lastKeyDownAtMs = 0
  let lastBucketStartMs = 0
  let lastSentAtMs = -Infinity
  let initialHandshakeSent = false

  const sendBucket = (bucket: RendererHealthBucket) => {
    try {
      const target = opts?.reporter?.report
        ?? (typeof window !== 'undefined' && window.electronAPI?.health?.reportRendererMetrics
          ? (payload: RendererHealthBucket) => window.electronAPI.health.reportRendererMetrics(payload)
          : null)
      if (!target) return
      void Promise.resolve(target(bucket)).catch(() => {
        // 遥测上报失败静默降级，绝不影响用户交互
      })
    } catch {
      // 忽略同步桥接异常
    }
  }

  const resetBucket = (tsMs: number) => {
    longTaskCount = 0
    longTaskMaxMs = 0
    longTaskTotalMs = 0
    inputDelaySamplesMs = []
    paintDelaySamplesMs = []
    pendingFirstClickMs = null
    lastBucketStartMs = tsMs
  }

  const isDocumentVisible = (): boolean => {
    if (typeof document === 'undefined') return true
    return document.visibilityState !== 'hidden'
  }

  const clearScheduledFlush = () => {
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
  }

  /**
   * 事件驱动的按秒聚合调度。
   *
   * 背景：此前常驻 1 秒 setInterval 在窗口可见但完全空闲时仍每秒向主进程发起 IPC + Zod 解析，
   *       导致 Apple Silicon 空闲 CPU 增量超预算（+1.47% > 1%）。
   * 设计意图：仅在收到真实长任务/输入/绘制样本、初始能力握手或活跃状态变更时按 1 秒聚合窗口调度单次 setTimeout；
   *           空闲态零定时器唤醒、零空桶 IPC，同时完整保留所有异常与交互延迟检测。
   * 关键约束：两次实际发送间隔受 intervalMs 约束，严禁突破主进程 1 次/秒限频。
   */
  const scheduleFlush = (delayOverrideMs?: number) => {
    if (!running || flushTimer) return
    const tsMs = Math.max(0, Math.round(now()))
    const elapsedSinceLastSend = tsMs - lastSentAtMs
    const minDelay = elapsedSinceLastSend >= intervalMs ? 0 : intervalMs - elapsedSinceLastSend
    const waitMs = Math.max(minDelay, delayOverrideMs ?? intervalMs)
    flushTimer = setTimeout(() => {
      flushTimer = null
      flushNow()
    }, waitMs)
  }

  const flushNow = () => {
    if (!running) return
    clearScheduledFlush()
    const tsMs = Math.max(0, Math.round(now()))
    const visible = isDocumentVisible()
    const durationMs = Math.min(10_000, Math.max(200, Math.round(tsMs - lastBucketStartMs) || intervalMs))
    const hasActivity = longTaskCount > 0 || inputDelaySamplesMs.length > 0 || paintDelaySamplesMs.length > 0 || pendingFirstClickMs !== null

    // 不可见时不主动推空桶，避免后台唤醒与无效 IPC
    if (!visible && !hasActivity) {
      resetBucket(tsMs)
      return
    }

    const bucket: RendererHealthBucket = {
      bucketTsMs: tsMs,
      durationMs,
      longTaskCount: Math.min(500, longTaskCount),
      longTaskMaxMs: Math.min(APP_HEALTH_LIMITS.maxDurationMs, Math.round(longTaskMaxMs * 100) / 100),
      longTaskTotalMs: Math.min(APP_HEALTH_LIMITS.maxDurationMs, Math.round(longTaskTotalMs * 100) / 100),
      inputDelaySamplesMs: inputDelaySamplesMs.slice(0, APP_HEALTH_LIMITS.rendererMaxSamplesPerBucket),
      paintDelaySamplesMs: paintDelaySamplesMs.slice(0, APP_HEALTH_LIMITS.rendererMaxSamplesPerBucket),
      firstClickAfterReadyMs: pendingFirstClickMs,
      userTyping,
      capabilityAvailable,
      visible,
    }
    initialHandshakeSent = true
    lastSentAtMs = tsMs
    resetBucket(tsMs)
    sendBucket(bucket)
  }

  const recordInputSample = (delayMs: number, isPointerClick: boolean) => {
    if (!running || !isDocumentVisible()) return
    const clamped = Math.min(APP_HEALTH_LIMITS.maxDurationMs, Math.max(0, Math.round(delayMs * 100) / 100))
    let recorded = false
    if (inputDelaySamplesMs.length < APP_HEALTH_LIMITS.rendererMaxSamplesPerBucket) {
      inputDelaySamplesMs.push(clamped)
      recorded = true
    }
    if (isPointerClick && !firstClickRecorded) {
      firstClickRecorded = true
      pendingFirstClickMs = clamped
      recorded = true
    }
    if (recorded) {
      scheduleFlush()
    }
    if (clamped >= PAINT_PROBE_MIN_INPUT_DELAY_MS && pendingRafId === null && typeof requestAnimationFrame === 'function') {
      const start = now()
      pendingRafId = requestAnimationFrame(() => {
        pendingRafId = null
        if (!running || !isDocumentVisible()) return
        const paintDelta = Math.min(APP_HEALTH_LIMITS.maxDurationMs, Math.max(0, Math.round((now() - start) * 100) / 100))
        if (paintDelaySamplesMs.length < APP_HEALTH_LIMITS.rendererMaxSamplesPerBucket) {
          paintDelaySamplesMs.push(paintDelta)
          scheduleFlush()
        }
      })
    }
  }

  /**
   * 节流调度输入静默检测，避免每次 keydown 反复 clearTimeout/setTimeout 分配闭包。
   *
   * 背景：连续打字时若每次 keydown 都取消并重建定时器，会在高频输入热路径上引入数百次定时器开销。
   * 设计意图：仅在尚无待执行定时器时注册单次检测；到期时比对 `lastKeyDownAtMs`，若仍在输入则按剩余时间续约。
   * 关键约束：绝不读取 event.key / event.code / target.value；保持 `userTyping` 停敲后自动回落为 false。
   */
  const scheduleTypingIdleCheck = (delayMs: number) => {
    typingTimer = setTimeout(() => {
      typingTimer = null
      if (!running || !userTyping) return
      const remaining = typingIdleMs - (now() - lastKeyDownAtMs)
      if (remaining > 50) {
        scheduleTypingIdleCheck(remaining)
        return
      }
      userTyping = false
      scheduleFlush()
    }, delayMs)
  }

  const onKeyDown = () => {
    // 绝不读取 event.key / event.code / target.value，仅标记用户输入活跃态用于避免打断主动提醒
    lastKeyDownAtMs = now()
    if (!userTyping) {
      userTyping = true
      scheduleFlush()
    }
    if (!typingTimer) {
      scheduleTypingIdleCheck(typingIdleMs)
    }
  }

  const onVisibilityChange = () => {
    if (!isDocumentVisible()) {
      userTyping = false
      if (typingTimer) {
        clearTimeout(typingTimer)
        typingTimer = null
      }
      clearScheduledFlush()
      resetBucket(Math.max(0, Math.round(now())))
    } else if (running && !initialHandshakeSent) {
      scheduleFlush()
    }
  }

  const onPageHide = () => {
    stop()
  }

  const attachObservers = () => {
    capabilityAvailable = false
    if (typeof PerformanceObserver === 'undefined') return
    const supported = Array.isArray(PerformanceObserver.supportedEntryTypes)
      ? PerformanceObserver.supportedEntryTypes
      : []

    if (supported.includes('longtask')) {
      try {
        longTaskObserver = new PerformanceObserver((list) => {
          if (!running || !isDocumentVisible()) return
          let recorded = false
          for (const entry of list.getEntries()) {
            const dur = Math.max(0, entry.duration)
            if (dur < APP_HEALTH_LIMITS.longTaskThresholdMs) continue
            longTaskCount += 1
            longTaskTotalMs += dur
            if (dur > longTaskMaxMs) longTaskMaxMs = dur
            recorded = true
          }
          if (recorded) scheduleFlush()
        })
        longTaskObserver.observe({ type: 'longtask', buffered: false } as PerformanceObserverInit)
        capabilityAvailable = true
      } catch {
        longTaskObserver = null
      }
    }

    if (supported.includes('event')) {
      try {
        eventObserver = new PerformanceObserver((list) => {
          if (!running || !isDocumentVisible()) return
          for (const rawEntry of list.getEntries()) {
            const entry = rawEntry as PerformanceEntry & { processingStart?: number }
            const delay = typeof entry.processingStart === 'number'
              ? Math.max(0, entry.processingStart - entry.startTime)
              : Math.max(0, entry.duration)
            const isClick = entry.name === 'pointerdown' || entry.name === 'mousedown' || entry.name === 'click'
            recordInputSample(delay, isClick)
          }
        })
        // 使用 40ms 阈值过滤 60Hz 单帧常规输入噪声，同时由 first-input(buffered) 与 >=40ms 慢交互完整保留真实延迟与卡顿检测
        eventObserver.observe({
          type: 'event',
          buffered: false,
          durationThreshold: EVENT_TIMING_DURATION_THRESHOLD_MS,
        } as PerformanceObserverInit & { durationThreshold?: number })
        capabilityAvailable = true
      } catch {
        eventObserver = null
      }
    }

    if (supported.includes('first-input')) {
      try {
        firstInputObserver = new PerformanceObserver((list) => {
          if (!running || !isDocumentVisible()) return
          for (const rawEntry of list.getEntries()) {
            const entry = rawEntry as PerformanceEntry & { processingStart?: number }
            const delay = typeof entry.processingStart === 'number'
              ? Math.max(0, entry.processingStart - entry.startTime)
              : Math.max(0, entry.duration)
            recordInputSample(delay, true)
          }
        })
        firstInputObserver.observe({ type: 'first-input', buffered: true } as PerformanceObserverInit)
        capabilityAvailable = true
      } catch {
        firstInputObserver = null
      }
    }
  }

  const start = () => {
    if (running) return
    running = true
    initialHandshakeSent = false
    lastSentAtMs = -Infinity
    resetBucket(Math.max(0, Math.round(now())))
    attachObservers()
    if (typeof document !== 'undefined') {
      document.addEventListener('keydown', onKeyDown, { passive: true, capture: true })
      document.addEventListener('visibilitychange', onVisibilityChange, { passive: true })
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', onPageHide, { passive: true })
    }
    // 仅安排一次初始能力握手，后续完全由真实性能事件或输入状态变化按 1 秒窗口合并触发，空闲零定时器开销
    if (isDocumentVisible()) {
      scheduleFlush(intervalMs)
    }
  }

  const stop = () => {
    if (!running) return
    running = false
    clearScheduledFlush()
    if (typingTimer) {
      clearTimeout(typingTimer)
      typingTimer = null
    }
    if (pendingRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pendingRafId)
      pendingRafId = null
    }
    try { longTaskObserver?.disconnect() } catch { /* ignore */ }
    try { eventObserver?.disconnect() } catch { /* ignore */ }
    try { firstInputObserver?.disconnect() } catch { /* ignore */ }
    longTaskObserver = null
    eventObserver = null
    firstInputObserver = null
    if (typeof document !== 'undefined') {
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', onPageHide)
    }
    userTyping = false
    lastKeyDownAtMs = 0
    initialHandshakeSent = false
    lastSentAtMs = -Infinity
    resetBucket(0)
  }

  return {
    start,
    stop,
    isRunning: () => running,
    flushNow,
  }
}

export const appHealthCollector = createAppHealthCollector()

/**
 * 按主进程真实监测开关同步渲染采集器启停。
 *
 * 背景：正式 UI 回流前监测默认关闭，渲染进程不得默认挂载任何 PerformanceObserver 或定时器；
 *       而在隔离基准测试（OPENMIGO_APP_HEALTH_MONITOR=1）或用户显式开启监测时，必须真实挂载采集并上报。
 * 设计意图：仅在存在受信任 `window.electronAPI.health.getSummary` 时查询一次状态；
 *           `monitoringStatus === 'disabled'` 时保持零挂载并立即停止，非关闭态才幂等启动。
 * 关键约束：任何查询异常均按关闭态 fail-closed 处理，绝不影响首屏渲染。
 */
export async function syncAppHealthCollectorWithMain(
  collector: AppHealthCollectorHandle = appHealthCollector,
  getSummary?: () => Promise<{ monitoringStatus?: string } | null | undefined>,
): Promise<boolean> {
  const fetcher = getSummary
    ?? (typeof window !== 'undefined' && window.electronAPI?.health?.getSummary
      ? () => window.electronAPI.health.getSummary('last_2m')
      : null)
  if (!fetcher) {
    collector.stop()
    return false
  }
  try {
    const summary = await fetcher()
    if (summary && summary.monitoringStatus !== 'disabled') {
      collector.start()
      return true
    }
  } catch {
    // 查询失败默认不启用，避免产生额外监听与定时器开销
  }
  collector.stop()
  return false
}
