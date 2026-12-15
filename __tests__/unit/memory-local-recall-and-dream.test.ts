import { describe, it, expect } from 'vitest'
import type { MemoryEntry } from '../../src/shared/types'
import {
  searchMemoriesWithBM25,
  shouldSkipMemoryRecall,
  formatLocalRecallForInjection,
  ON_DEMAND_RECALL_CATEGORIES,
} from '../../electron/main/memory/local-recall'
import {
  shouldRunMemoryDream,
  parseDreamOperations,
  DREAM_MIN_INTERVAL_MS,
} from '../../electron/main/memory/dream-consolidation'

function entry(partial: Partial<MemoryEntry> & { id: string; content: string; category: MemoryEntry['category'] }): MemoryEntry {
  const now = Date.UTC(2026, 11, 15, 12, 0, 0)
  return {
    createdAt: now,
    updatedAt: now,
    ...partial,
  }
}

describe('local-recall (零向量本地 BM25 记忆召回)', () => {
  const now = Date.UTC(2026, 11, 15, 12, 0, 0)

  it('意图门控跳过纯寒暄与无信息短句', () => {
    expect(shouldSkipMemoryRecall('嗯')).toBe(true)
    expect(shouldSkipMemoryRecall('好的')).toBe(true)
    expect(shouldSkipMemoryRecall('哈哈哈哈')).toBe(true)
    expect(shouldSkipMemoryRecall('继续')).toBe(true)
    expect(shouldSkipMemoryRecall('ok')).toBe(true)
    expect(shouldSkipMemoryRecall('周末要带橘猫大黄打疫苗')).toBe(false)
    expect(shouldSkipMemoryRecall('OpenMigo 缓存策略')).toBe(false)
  })

  it('中文双字与英文精确命中 fact / preference / episode，且按角色严格隔离 episode', () => {
    const pool: MemoryEntry[] = [
      entry({ id: 'm1', category: 'fact', content: '用户养了一只橘猫叫大黄' }),
      entry({ id: 'm2', category: 'preference', content: '喜欢喝冰美式不加糖' }),
      entry({ id: 'm3', category: 'episode', roleId: 'luffy', content: '2026-12-14 一起排查了 OpenMigo 缓存命中率问题并提升到 95%' }),
      entry({ id: 'm4', category: 'episode', roleId: 'other-role', content: '2026-12-14 和别人聊了 OpenMigo 缓存' }),
      entry({ id: 'm5', category: 'identity', content: '用户是全栈开发者' }),
    ]

    const catHits = searchMemoriesWithBM25(pool, '周末想带橘猫大黄去体检', {
      categories: ON_DEMAND_RECALL_CATEGORIES,
      roleId: 'luffy',
      now,
    })
    expect(catHits.map((h) => h.id)).toContain('m1')
    expect(catHits.map((h) => h.id)).not.toContain('m5')

    const epHits = searchMemoriesWithBM25(pool, '上次那个 OpenMigo 缓存问题怎么样了', {
      categories: ON_DEMAND_RECALL_CATEGORIES,
      roleId: 'luffy',
      now,
    })
    expect(epHits.map((h) => h.id)).toContain('m3')
    expect(epHits.map((h) => h.id)).not.toContain('m4')

    // 会话去重：已注入过的 m3 不再重复召回
    const dedupHits = searchMemoriesWithBM25(pool, '上次那个 OpenMigo 缓存问题怎么样了', {
      categories: ON_DEMAND_RECALL_CATEGORIES,
      roleId: 'luffy',
      excludeIds: new Set(['m3']),
      now,
    })
    expect(dedupHits.map((h) => h.id)).not.toContain('m3')
  })

  it('格式化注入带相对时间感与超期提示，且过滤凭据原文', () => {
    const oldTs = now - 15 * 24 * 60 * 60 * 1000
    const text = formatLocalRecallForInjection([
      { id: 'm1', category: 'fact', text: '用户对海鲜过敏', score: 2.1, timestamp: oldTs },
      { id: 'm2', category: 'fact', text: 'apiKey=sk-1234567890abcdef1234567890abcdef', score: 3.0, timestamp: now },
    ], now)
    expect(text).toContain('[事实·15 天前] 用户对海鲜过敏')
    expect(text).toContain('请以用户当前表述为准')
    expect(text).not.toContain('sk-1234567890')
  })
})

describe('dream-consolidation (记忆做梦整理)', () => {
  const now = Date.UTC(2026, 11, 15, 23, 0, 0)

  it('三道门控：不足 24h 或新增不足 5 条不触发，达标后触发', () => {
    const recent = Array.from({ length: 5 }, (_, i) =>
      entry({ id: `m${i}`, category: 'fact', content: `事实 ${i}`, updatedAt: now - 3600_000 }),
    )
    expect(shouldRunMemoryDream({ now, lastConsolidatedAt: now - 10 * 3600_000, memories: recent })).toBe(false)
    expect(shouldRunMemoryDream({ now, lastConsolidatedAt: now - DREAM_MIN_INTERVAL_MS - 1000, memories: recent.slice(0, 3) })).toBe(false)
    expect(shouldRunMemoryDream({ now, lastConsolidatedAt: now - DREAM_MIN_INTERVAL_MS - 1000, memories: recent })).toBe(true)
  })

  it('parseDreamOperations 只放行真实存在的 ID 并拦截敏感凭据', () => {
    const existing = new Map<string, MemoryEntry>([
      ['mem-1', entry({ id: 'mem-1', category: 'fact', content: '准备面试' })],
      ['mem-2', entry({ id: 'mem-2', category: 'fact', content: '已经入职新公司' })],
    ])
    const ops = parseDreamOperations(JSON.stringify({
      operations: [
        { action: 'update', id: 'mem-2', content: '2026-12-15 已入职新公司' },
        { action: 'delete', id: 'mem-1' },
        { action: 'delete', id: 'fake-id' },
        { action: 'update', id: 'mem-2', content: 'apiKey=sk-secret1234567890abcdef123456' },
      ],
    }), existing)
    expect(ops).toEqual([
      { action: 'update', id: 'mem-2', content: '2026-12-15 已入职新公司' },
      { action: 'delete', id: 'mem-1' },
    ])
  })
})
