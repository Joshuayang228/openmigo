/**
 * 记忆做梦整理引擎（Dream Consolidation）。
 *
 * 背景：平时对话中的增量提取只负责快速记录新事实，长期积累仍会产生近义重复、相对日期老化与状态矛盾。
 * 设计意图：借鉴昼夜双节奏设计，设置三道低成本门控（24h 时间门控 → 新增记忆量/总量门控 → 互斥锁），
 * 达标时在后台对现有 SQLite 记忆执行一次整合（合并重复、相对日期转绝对日期、清理过时/矛盾项）。
 * 关键约束：不编造新记忆（只允许 update / delete 已有真实 ID）；凭据原文硬拦截；失败静默降级不损源库。
 */

import type { MemoryEntry } from '../../../src/shared/types'
import { listMemories, updateMemory, deleteMemory, MAX_CORE_PROFILE_MEMORIES } from '../storage/memory-store'
import { getSetting, setSetting } from '../storage/settings-store'
import { loadAuxLLMConfig } from '../llm/aux-config'
import { chatComplete } from '../llm/index'
import { compileMemoryDreamRequest } from '../prompts/registered-request'
import { hasLLMAuthentication } from '../../../src/shared/llm-connection-test'
import { detectSensitiveKinds } from '../../../src/shared/sensitive-memory'
import { createLogger } from '../utils/logger'

const log = createLogger('MemoryDream')

export const DREAM_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000
export const DREAM_MIN_NEW_MEMORIES = 5
export const DREAM_SETTING_KEY = 'memoryDreamLastConsolidatedAt'

export interface DreamOperation {
  action: 'update' | 'delete'
  id: string
  content?: string
}

let consolidating = false

/**
 * 纯函数：评估是否满足「做梦整理」门控条件（最便宜检查在前）。
 */
export function shouldRunMemoryDream(input: {
  now: number
  lastConsolidatedAt: number
  memories: readonly MemoryEntry[]
}): boolean {
  if (input.memories.length < 2) return false
  if (input.now - input.lastConsolidatedAt < DREAM_MIN_INTERVAL_MS) return false
  const touchedSinceLast = input.memories.filter((m) => (m.updatedAt || m.createdAt) > input.lastConsolidatedAt).length
  if (touchedSinceLast >= DREAM_MIN_NEW_MEMORIES) return true
  const coreCount = input.memories.filter((m) => (
    m.category === 'identity' || m.category === 'workflow' || m.category === 'voice' || m.category === 'feedback'
  )).length
  return coreCount > MAX_CORE_PROFILE_MEMORIES
}

/**
 * 纯函数：解析并校验做梦整理模型输出的 JSON 操作清单，只放行真实存在的 ID 与安全正文。
 */
export function parseDreamOperations(
  rawText: string,
  existingById: ReadonlyMap<string, MemoryEntry>,
): DreamOperation[] {
  const match = /\{[\s\S]*\}/.exec(rawText)
  if (!match) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(match[0])
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as Record<string, unknown>).operations)) {
    return []
  }
  const ops: DreamOperation[] = []
  const seenIds = new Set<string>()
  for (const item of (parsed as { operations: unknown[] }).operations) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const id = typeof rec.id === 'string' ? rec.id.trim() : ''
    if (!id || seenIds.has(id) || !existingById.has(id)) continue
    if (rec.action === 'delete') {
      seenIds.add(id)
      ops.push({ action: 'delete', id })
    } else if (rec.action === 'update') {
      const content = typeof rec.content === 'string' ? rec.content.trim() : ''
      if (content.length < 2 || content.length > 2000) continue
      if (detectSensitiveKinds(content).length > 0) continue
      seenIds.add(id)
      ops.push({ action: 'update', id, content })
    }
  }
  return ops
}

/**
 * 后台执行一次「做梦整理」（供 companion-life-ticker 低频调用）。
 */
export async function maybeRunMemoryDreamConsolidation(
  now = Date.now(),
): Promise<{ ran: boolean; updated: number; deleted: number }> {
  if (consolidating) return { ran: false, updated: 0, deleted: 0 }
  consolidating = true
  try {
    const rawLast = await getSetting(DREAM_SETTING_KEY).catch(() => '')
    const lastConsolidatedAt = Number.parseInt(rawLast || '0', 10) || 0
    const memories = await listMemories()
    if (!shouldRunMemoryDream({ now, lastConsolidatedAt, memories })) {
      return { ran: false, updated: 0, deleted: 0 }
    }

    const config = await loadAuxLLMConfig('companion')
    if (!hasLLMAuthentication(config)) {
      return { ran: false, updated: 0, deleted: 0 }
    }

    const safeMemories = memories
      .filter((m) => !detectSensitiveKinds(m.content).includes('credentials'))
      .slice(0, 120)
    const existingById = new Map(safeMemories.map((m) => [m.id, m]))
    const currentDate = new Date(now).toLocaleDateString('sv-SE')
    const memoriesText = safeMemories
      .map((m) => {
        const d = new Date(m.updatedAt || m.createdAt || now).toLocaleDateString('sv-SE')
        const roleTag = m.roleId ? ` role=${m.roleId}` : ''
        return `[${m.id}] [${m.category}${roleTag}] [${d}] ${m.content}`
      })
      .join('\n')

    const text = await chatComplete({
      config,
      request: compileMemoryDreamRequest(memoriesText, currentDate),
      temperature: 0.1,
      maxTokens: 800,
      caller: 'memory-dream',
    })

    const ops = parseDreamOperations(text, existingById)
    let updated = 0
    let deleted = 0
    for (const op of ops) {
      if (op.action === 'update' && op.content) {
        await updateMemory(op.id, op.content, {
          origin: 'derived',
          sourceType: 'memory-dream',
          occurredAt: now,
        })
        updated++
      } else if (op.action === 'delete') {
        await deleteMemory(op.id)
        deleted++
      }
    }

    await setSetting(DREAM_SETTING_KEY, String(now)).catch(() => undefined)
    log.info('Memory dream consolidation completed', { total: safeMemories.length, updated, deleted })
    return { ran: true, updated, deleted }
  } catch (err) {
    log.warn('Memory dream consolidation skipped', { error: err instanceof Error ? err.message : String(err) })
    return { ran: false, updated: 0, deleted: 0 }
  } finally {
    consolidating = false
  }
}
