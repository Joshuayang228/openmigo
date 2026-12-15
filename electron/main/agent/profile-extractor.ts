/**
 * 用户画像自动提取器
 *
 * 每次 Agent Loop 结束后，分析最近的对话，
 * 自动提取关于用户的 identity / workflow / voice 信息，
 * 写入记忆系统。
 *
 * 使用独立的 LLM 调用（不影响主对话流），
 * 只在用户消息包含足够线索时触发。
 */

import { compileProfileRequest } from '../prompts/registered-request'
import type { ChatMessage, LLMConfig } from '../../../src/shared/types'
import { createLogger } from '../utils/logger'
import { chatComplete } from '../llm/index'
import { addMemory, deleteMemory, listMemories, updateMemory, type MemoryCategory } from '../storage/memory-store'
import { recordAssetUsage } from '../utils/asset-usage'
import { MEMORY_STRATEGY_ASSET_KEYS } from '../memory/asset-keys'
import { detectSensitiveKinds } from '../../../src/shared/sensitive-memory'

export { EXTRACTION_PROMPT } from '../prompts/texts'

const log = createLogger('ProfileExtractor')

export const PROFILE_EXTRACTION_MIN_USER_MESSAGES = 2
export const PROFILE_EXTRACTION_MAX_RECENT_MESSAGES = 20
export const PROFILE_EXTRACTION_INTERVAL_MS = 2 * 60 * 1000
export const PROFILE_EXTRACTION_CATEGORIES = ['identity', 'workflow', 'voice', 'preference', 'fact', 'feedback', 'episode'] as const
export const PROFILE_EXTRACTION_REQUIRE_USER_QUOTE = true
export const PROFILE_EXTRACTION_MAX_ITEMS = 20
export const PROFILE_EXTRACTION_MAX_CONTENT_LENGTH = 2_000

/** 按会话记录已提取的消息数游标，避免每次重复重扫旧对话 */
const sessionExtractionCursors = new Map<string, number>()

export function resetProfileExtractionCursors(): void {
  sessionExtractionCursors.clear()
  lastExtractTime = 0
}

export function isSafeExtractedProfileItem(value: unknown): value is { category: MemoryCategory; content: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as Record<string, unknown>
  return typeof item.category === 'string'
    && PROFILE_EXTRACTION_CATEGORIES.includes(item.category as typeof PROFILE_EXTRACTION_CATEGORIES[number])
    && typeof item.content === 'string'
    && item.content.length > 0
    && item.content.length <= PROFILE_EXTRACTION_MAX_CONTENT_LENGTH
    && detectSensitiveKinds(item.content).length === 0
}

/** 自动提炼不能把助手或引用角色写成用户事实；只核对当前输入中的用户原话，证据不另存日志或数据库。 */
export function hasUserSourceEvidence(value: unknown, messages: ChatMessage[]): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as Record<string, unknown>
  if (item.subject !== 'user' || typeof item.sourceQuote !== 'string') return false
  const quote = item.sourceQuote.trim()
  return quote.length >= 4 && messages.some(message => message.role === 'user' && message.content.slice(0, 500).includes(quote))
}

let lastExtractTime = 0

export async function maybeExtractProfile(
  messages: ChatMessage[],
  config: LLMConfig,
  latestAssistantContent?: string,
  opts?: { roleId?: string; sessionId?: string },
): Promise<void> {
  const now = Date.now()
  const sessionKey = opts?.sessionId?.trim() || ''
  const allMessages = latestAssistantContent
    ? [...messages, { id: 'latest', role: 'assistant' as const, content: latestAssistantContent, timestamp: now }]
    : messages

  // 按会话游标做增量切分：只扫描上次提取之后的新消息，绝不重复扫旧对话。
  const prevCursor = sessionKey ? (sessionExtractionCursors.get(sessionKey) ?? 0) : 0
  const safeCursor = prevCursor <= allMessages.length ? prevCursor : 0
  const deltaMessages = sessionKey ? allMessages.slice(safeCursor) : allMessages
  const newUserMessages = deltaMessages.filter((m) => m.role === 'user')

  if (sessionKey) {
    const hasRichSingleMessage = newUserMessages.length === 1 && (newUserMessages[0].content || '').trim().length >= 25
    if (newUserMessages.length < PROFILE_EXTRACTION_MIN_USER_MESSAGES && !hasRichSingleMessage) return
  } else {
    if (now - lastExtractTime < PROFILE_EXTRACTION_INTERVAL_MS) return
    if (newUserMessages.length < PROFILE_EXTRACTION_MIN_USER_MESSAGES) return
  }

  log.info('Starting profile extraction', { newUserMessageCount: newUserMessages.length, sessionId: sessionKey || undefined })
  void recordAssetUsage({
    assetKey: MEMORY_STRATEGY_ASSET_KEYS.profileExtraction,
    relation: 'triggered', usageKind: 'memory-operation', sessionId: opts?.sessionId,
    status: 'running', metadata: { userMessageCount: newUserMessages.length },
  })

  try {
    const recentMessages = deltaMessages.slice(-PROFILE_EXTRACTION_MAX_RECENT_MESSAGES)
    const targetRoleId = opts?.roleId?.trim() || ''
    const allExistingMemories = await listMemories()
    // feedback 与 episode 按 roleId 独立分桶：既不把其他角色的专属记忆泄露给提取 Prompt，也不跨角色误判重复。
    const existingMemories = allExistingMemories.filter((memory) => (
      (memory.category !== 'feedback' && memory.category !== 'episode') || (memory.roleId || '') === targetRoleId
    ))
    const existingById = new Map(existingMemories.map((m) => [m.id, m]))
    const currentDate = new Date(now).toLocaleDateString('sv-SE')
    const existingFacts = [
      `当前日期：${currentDate}`,
      ...existingMemories
        .filter((memory) => !detectSensitiveKinds(memory.content).includes('credentials'))
        .slice(0, 80)
        .map((memory) => `[${memory.id}] [${memory.category}] ${memory.content}`),
    ].join('\n')

    // 走统一路由层（chatComplete）而非直接 fetch —— 自动获得多 Provider 支持 + failover
    let text: string
    try {
      text = await chatComplete({
        config,
        request: compileProfileRequest(recentMessages, existingFacts),
        temperature: 0.1,
        maxTokens: 600,
        caller: 'profile',
        sessionId: opts?.sessionId,
      })
    } catch (apiErr) {
      const errorMessage = apiErr instanceof Error ? apiErr.message : String(apiErr)
      log.warn('Profile extraction API failed', { errorType: apiErr instanceof Error ? apiErr.name : 'unknown', errorLength: errorMessage.length })
      void recordAssetUsage({
        assetKey: MEMORY_STRATEGY_ASSET_KEYS.profileExtraction,
        relation: 'used', usageKind: 'memory-operation', sessionId: opts?.sessionId,
        status: 'error', metadata: { candidateCount: 0, writtenCount: 0 },
      })
      return
    }

    // 成功完成一次提取调用后推进游标，避免重复扫同一批消息
    if (sessionKey) {
      if (sessionExtractionCursors.size >= 200 && !sessionExtractionCursors.has(sessionKey)) {
        const oldest = sessionExtractionCursors.keys().next().value
        if (oldest) sessionExtractionCursors.delete(oldest)
      }
      sessionExtractionCursors.set(sessionKey, allMessages.length)
    }

    const jsonMatch = /\[[\s\S]*\]/.exec(text)
    if (!jsonMatch) {
      void recordAssetUsage({
        assetKey: MEMORY_STRATEGY_ASSET_KEYS.profileExtraction,
        relation: 'used', usageKind: 'memory-operation', sessionId: opts?.sessionId,
        status: 'success', metadata: { candidateCount: 0, writtenCount: 0 },
      })
      return
    }

    const parsedItems: unknown = JSON.parse(jsonMatch[0])

    if (!Array.isArray(parsedItems) || parsedItems.length === 0) {
      log.info('No new profile items extracted')
      void recordAssetUsage({
        assetKey: MEMORY_STRATEGY_ASSET_KEYS.profileExtraction,
        relation: 'used', usageKind: 'memory-operation', sessionId: opts?.sessionId,
        status: 'success', metadata: { candidateCount: 0, writtenCount: 0 },
      })
      return
    }

    const items = parsedItems.slice(0, PROFILE_EXTRACTION_MAX_ITEMS)
    let added = 0
    let updated = 0
    let deleted = 0
    let sensitiveSkipped = 0
    let episodeWritten = false
    const provenance = opts?.sessionId
      ? { origin: 'derived' as const, sourceType: 'profile-extraction', sourceId: opts.sessionId, traceId: opts.sessionId, occurredAt: now }
      : undefined

    for (const rawItem of items) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue
      const candidate = rawItem as Record<string, unknown>
      const action = candidate.action === 'update' || candidate.action === 'delete' ? candidate.action : 'add'
      const targetId = typeof candidate.targetId === 'string' ? candidate.targetId.trim() : ''

      if (action === 'delete') {
        if (targetId && existingById.has(targetId) && (!PROFILE_EXTRACTION_REQUIRE_USER_QUOTE || hasUserSourceEvidence(rawItem, recentMessages))) {
          await deleteMemory(targetId)
          deleted++
        }
        continue
      }

      if (typeof candidate.content === 'string' && detectSensitiveKinds(candidate.content).length > 0) {
        sensitiveSkipped++
        continue
      }
      if (!isSafeExtractedProfileItem(rawItem) || (PROFILE_EXTRACTION_REQUIRE_USER_QUOTE && !hasUserSourceEvidence(rawItem, recentMessages))) continue
      const item = rawItem

      if (action === 'update' && targetId && existingById.has(targetId)) {
        await updateMemory(targetId, item.content, provenance)
        updated++
        continue
      }

      // episode（共同经历摘要）每次最多 1 条，且同一会话覆盖更新而非重复堆砌
      if (item.category === 'episode') {
        if (episodeWritten) continue
        episodeWritten = true
        const existingEpisode = sessionKey
          ? existingMemories.find((m) => m.category === 'episode' && m.provenance?.sourceId === sessionKey)
          : undefined
        if (existingEpisode) {
          await updateMemory(existingEpisode.id, item.content, provenance)
          updated++
          continue
        }
      }

      const isDuplicate = existingMemories.some(
        (m) => m.content.toLowerCase() === item.content.toLowerCase(),
      )
      if (isDuplicate) continue

      const roleScoped = item.category === 'feedback' || item.category === 'episode'
      await addMemory(item.category as MemoryCategory, item.content, {
        roleId: roleScoped ? (opts?.roleId || undefined) : undefined,
        ...(provenance ? { provenance } : {}),
      })
      added++
      log.info('Profile item added', { category: item.category, contentLength: item.content.length })
    }

    lastExtractTime = Date.now()

    if (added > 0 || updated > 0 || deleted > 0) {
      log.info(`Profile extraction complete: +${added} ~${updated} -${deleted}`)
    }
    void recordAssetUsage({
      assetKey: MEMORY_STRATEGY_ASSET_KEYS.profileExtraction,
      relation: 'used', usageKind: 'memory-operation', sessionId: opts?.sessionId,
      status: 'success', metadata: { candidateCount: items.length, writtenCount: added + updated, deletedCount: deleted, sensitiveSkipped },
    })
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err)
    log.warn('Profile extraction error', { errorType: err instanceof Error ? err.name : 'unknown', errorLength: errorMessage.length })
    void recordAssetUsage({
      assetKey: MEMORY_STRATEGY_ASSET_KEYS.profileExtraction,
      relation: 'used', usageKind: 'memory-operation', sessionId: opts?.sessionId,
      status: 'error', metadata: { candidateCount: 0, writtenCount: 0 },
    })
  }
}
