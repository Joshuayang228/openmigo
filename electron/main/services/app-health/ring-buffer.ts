/**
 * 固定容量内存环形缓冲（最多 1 MiB 或 10 分钟，先到即淘汰）。
 *
 * 背景：性能采样高频持续产出，不能无界增长，也不能落盘建表产生 I/O 干扰或隐私残留。
 * 设计意图：以纯内存队列按字节与时间双边界执行 FIFO 淘汰；进程退出即清空，关闭监测时立即 clear()。
 * 关键约束：
 * - 单条样本本身超过 maxBytes 时直接丢弃，绝不突破容量上限。
 * - 仅用于应用内相对时间窗口查询，不执行任何文件读写或数据库操作。
 */

import { APP_HEALTH_LIMITS } from '../../../../src/shared/app-health'

export interface RingBufferEntry<T> {
  tsMs: number
  bytes: number
  value: T
}

export interface RingBufferStats {
  usedBytes: number
  maxBytes: number
  sampleCount: number
  evictedCount: number
}

export class BoundedTimeRingBuffer<T> {
  private readonly maxBytes: number
  private readonly maxRetentionMs: number
  private items: RingBufferEntry<T>[] = []
  private usedBytes = 0
  private evictedCount = 0

  constructor(opts?: { maxBytes?: number; maxRetentionMs?: number }) {
    this.maxBytes = Math.min(
      APP_HEALTH_LIMITS.maxRingBufferBytes,
      Math.max(1_024, Math.floor(opts?.maxBytes ?? APP_HEALTH_LIMITS.maxRingBufferBytes)),
    )
    this.maxRetentionMs = Math.min(
      APP_HEALTH_LIMITS.maxRetentionMs,
      Math.max(1_000, Math.floor(opts?.maxRetentionMs ?? APP_HEALTH_LIMITS.maxRetentionMs)),
    )
  }

  /** 按当前相对时间戳写入一条有界样本，先淘汰过期项，再按字节上限 FIFO 淘汰。 */
  push(tsMs: number, value: T, estimatedBytes: number): boolean {
    const safeBytes = Math.max(16, Math.ceil(estimatedBytes))
    if (safeBytes > this.maxBytes) {
      this.evictedCount += 1
      return false
    }
    this.pruneExpired(tsMs)
    while (this.items.length > 0 && this.usedBytes + safeBytes > this.maxBytes) {
      const removed = this.items.shift()
      if (removed) {
        this.usedBytes = Math.max(0, this.usedBytes - removed.bytes)
        this.evictedCount += 1
      }
    }
    this.items.push({ tsMs, bytes: safeBytes, value })
    this.usedBytes += safeBytes
    return true
  }

  pruneExpired(nowMs: number): void {
    const cutoff = nowMs - this.maxRetentionMs
    let removeCount = 0
    while (removeCount < this.items.length && this.items[removeCount].tsMs < cutoff) {
      this.usedBytes = Math.max(0, this.usedBytes - this.items[removeCount].bytes)
      removeCount += 1
    }
    if (removeCount > 0) {
      this.items.splice(0, removeCount)
      this.evictedCount += removeCount
    }
  }

  querySince(sinceMs: number, nowMs?: number): T[] {
    if (nowMs !== undefined) this.pruneExpired(nowMs)
    const out: T[] = []
    for (const item of this.items) {
      if (item.tsMs >= sinceMs) out.push(item.value)
    }
    return out
  }

  all(nowMs?: number): T[] {
    if (nowMs !== undefined) this.pruneExpired(nowMs)
    return this.items.map((item) => item.value)
  }

  clear(): void {
    this.items = []
    this.usedBytes = 0
    this.evictedCount = 0
  }

  getStats(nowMs?: number): RingBufferStats {
    if (nowMs !== undefined) this.pruneExpired(nowMs)
    return {
      usedBytes: Math.min(this.maxBytes, this.usedBytes),
      maxBytes: this.maxBytes,
      sampleCount: this.items.length,
      evictedCount: this.evictedCount,
    }
  }
}
