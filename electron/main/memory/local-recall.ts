/**
 * 零向量本地记忆检索引擎（BM25 + 中英切词 + 意图门控 + 时间衰减 + 角色隔离）。
 *
 * 背景：过去记忆召回强依赖外部 OpenAI 兼容 /embeddings 端点与 Vectra 向量库，
 * 导致 DeepSeek / Claude / 绝大多数国产模型用户 100% 静默 0 召回，且个人几百条记忆下向量库过重。
 * 设计意图：直接以 SQLite memories 为唯一事实源，采用纯本地 Okapi BM25（支持中文单/双字切词与英文词元）、
 * 意图门控（跳过“嗯/好的/哈哈”等无信息短句）、episode 时间衰减与角色隔离，实现 0 外部依赖、0 延迟、100% 开箱即用。
 * 关键约束：纯函数 searchMemoriesWithBM25 可离线单测；凭据原文永不召回；feedback 与 episode 严格按 roleId 隔离。
 */

import type { MemoryCategory, MemoryEntry } from '../../../src/shared/types'
import { detectSensitiveKinds } from '../../../src/shared/sensitive-memory'
import { listMemories } from '../storage/memory-store'

export const DEFAULT_LOCAL_RECALL_TOP_K = 5
export const DEFAULT_LOCAL_RECALL_MIN_SCORE = 0.35
export const MEMORY_STALE_THRESHOLD_DAYS = 7
const CITATION_SUMMARY_MAX = 48

/** 仅用于按需召回池（L3）的类别；identity/workflow/voice/feedback 常驻 L1 核心画像 */
export const ON_DEMAND_RECALL_CATEGORIES: ReadonlySet<MemoryCategory> = new Set([
  'fact',
  'preference',
  'episode',
])

const CATEGORY_LABELS: Record<MemoryCategory, string> = {
  identity: '身份',
  workflow: '工作方式',
  voice: '沟通风格',
  preference: '偏好',
  fact: '事实',
  feedback: '反馈',
  episode: '共同经历',
}

const STOPWORDS = new Set([
  '的', '了', '和', '是', '就', '都', '而', '及', '与', '着', '或', '一个', '没有', '我们', '你们', '他们',
  '我', '你', '他', '她', '它', '这', '那', '在', '有', '也', '很', '不', '吗', '呢', '啊', '吧', '呀', '哦', '嗯',
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'to', 'of', 'in', 'for', 'on', 'with', 'at', 'by', 'from', 'it', 'this', 'that',
])

const FILLER_QUERY_PATTERN = /^(?:嗯+|哦+|好(?:的|呀|吧|哒)?|行|ok+|okay|收到|谢谢|多谢|哈哈+|呵呵|继续|没事|在吗|你好|嗨|hi|hello|hey|早安|晚安|拜拜|再见|[？?！!。.,，\s]+)$/i

const FILE_PATH_PATTERN = /(?:^|[\s'"`])([/~][\w./\\-]+\.\w+|[\w.-]+\/[\w./\\-]+\.\w+)/

export interface LocalMemorySearchResult {
  id: string
  text: string
  category: MemoryCategory
  score: number
  timestamp: number
  roleId?: string
}

export interface MemoryCitationItem {
  id: string
  category: string
  summary: string
  score?: number
}

/**
 * 中英混合分词器：英文/数字按词元切分，连续汉字同时产出双字 bigram（强精准）与单字 unigram（防短词漏召回）。
 */
export function tokenizeForMemorySearch(raw: string): string[] {
  const text = (raw || '').toLowerCase().trim()
  if (!text) return []
  const tokens: string[] = []

  // 1. 英文与数字词元
  const asciiMatches = text.match(/[a-z0-9_.-]{2,}/g) ?? []
  for (const tok of asciiMatches) {
    if (!STOPWORDS.has(tok)) tokens.push(tok)
  }

  // 2. 连续汉字片段 → bigram + 非停用 unigram
  const hanRuns = text.match(/[\u4e00-\u9fff]+/g) ?? []
  for (const run of hanRuns) {
    if (run.length === 1) {
      if (!STOPWORDS.has(run)) tokens.push(run)
      continue
    }
    for (let i = 0; i < run.length - 1; i++) {
      const bi = run.slice(i, i + 2)
      if (!STOPWORDS.has(bi)) tokens.push(bi)
    }
    for (let i = 0; i < run.length; i++) {
      const ch = run[i]
      if (!STOPWORDS.has(ch)) tokens.push(ch)
    }
  }

  return tokens
}

/**
 * 意图门控：纯寒暄或无实质词元短句跳过自动召回，避免向上下文硬塞无关旧记忆。
 */
export function shouldSkipMemoryRecall(query: string | undefined): boolean {
  const trimmed = (query || '').trim()
  if (!trimmed || trimmed.length < 2) return true
  if (FILLER_QUERY_PATTERN.test(trimmed)) return true
  return tokenizeForMemorySearch(trimmed).length === 0
}

/**
 * 纯函数：基于 Okapi BM25 + 角色隔离 + episode 时间衰减的本地记忆检索。
 */
export function searchMemoriesWithBM25(
  entries: readonly MemoryEntry[],
  query: string,
  options: {
    topK?: number
    minScore?: number
    roleId?: string
    categories?: ReadonlySet<MemoryCategory>
    excludeIds?: ReadonlySet<string>
    now?: number
  } = {},
): LocalMemorySearchResult[] {
  const {
    topK = DEFAULT_LOCAL_RECALL_TOP_K,
    minScore = DEFAULT_LOCAL_RECALL_MIN_SCORE,
    roleId,
    categories,
    excludeIds,
    now = Date.now(),
  } = options

  const queryTokens = tokenizeForMemorySearch(query)
  if (queryTokens.length === 0) return []
  const uniqueQueryTokens = Array.from(new Set(queryTokens))

  const candidates = entries.filter((entry) => {
    if (excludeIds?.has(entry.id)) return false
    if (categories && !categories.has(entry.category)) return false
    if (detectSensitiveKinds(entry.content).includes('credentials')) return false
    // feedback 与 episode 按角色严格隔离；其他用户事实全伙伴共享
    if ((entry.category === 'feedback' || entry.category === 'episode') && roleId) {
      if ((entry.roleId || '') !== roleId) return false
    }
    return true
  })

  if (candidates.length === 0) return []

  const docTokensList = candidates.map((entry) => tokenizeForMemorySearch(entry.content))
  const docCount = candidates.length
  const avgDocLen = Math.max(
    1,
    docTokensList.reduce((sum, toks) => sum + toks.length, 0) / docCount,
  )

  // 计算 DF（文档频次）
  const df = new Map<string, number>()
  for (const toks of docTokensList) {
    const seen = new Set(toks)
    for (const term of seen) {
      df.set(term, (df.get(term) ?? 0) + 1)
    }
  }

  const k1 = 1.2
  const b = 0.75
  const scored: LocalMemorySearchResult[] = []

  for (let i = 0; i < candidates.length; i++) {
    const entry = candidates[i]
    const docTokens = docTokensList[i]
    if (docTokens.length === 0) continue

    const tf = new Map<string, number>()
    for (const tok of docTokens) {
      tf.set(tok, (tf.get(tok) ?? 0) + 1)
    }

    let rawScore = 0
    let matchedBigramOrAscii = 0
    let matchedCount = 0
    for (const qTok of uniqueQueryTokens) {
      const freq = tf.get(qTok) ?? 0
      if (freq === 0) continue
      matchedCount++
      if (qTok.length >= 2) matchedBigramOrAscii++
      const docFreq = df.get(qTok) ?? 0
      const idf = Math.log(1 + (docCount - docFreq + 0.5) / (docFreq + 0.5))
      const weight = qTok.length >= 2 ? 1.5 : 0.45
      rawScore += weight * idf * ((freq * (k1 + 1)) / (freq + k1 * (1 - b + b * (docTokens.length / avgDocLen))))
    }

    if (matchedCount === 0) continue
    // 防止单字巧合误召回：如果查询里存在双字/英文词元，但文档只命中 1 个单字，跳过
    const queryHasStrongToken = uniqueQueryTokens.some((t) => t.length >= 2)
    if (queryHasStrongToken && matchedBigramOrAscii === 0 && matchedCount < 2) continue

    // 归一化到稳定尺度（结合查询覆盖率），并对 episode 叠加轻度时间衰减
    const coverage = matchedCount / uniqueQueryTokens.length
    let finalScore = rawScore * (0.5 + 0.5 * coverage)
    if (entry.category === 'episode') {
      const ageDays = Math.max(0, (now - (entry.updatedAt || entry.createdAt || now)) / (24 * 60 * 60 * 1000))
      finalScore *= 1 + 0.35 * Math.exp(-ageDays / 30)
    }

    if (finalScore >= minScore) {
      scored.push({
        id: entry.id,
        text: entry.content,
        category: entry.category,
        score: Number(finalScore.toFixed(4)),
        timestamp: entry.updatedAt || entry.createdAt || now,
        roleId: entry.roleId,
      })
    }
  }

  return scored
    .sort((a, b) => b.score - a.score || b.timestamp - a.timestamp)
    .slice(0, topK)
}

/**
 * 从 SQLite 长期记忆中执行本地 BM25 召回（供主对话自动召回与 recall 工具共用）。
 */
export async function searchLocalMemories(
  query: string,
  options: {
    topK?: number
    minScore?: number
    roleId?: string
    categories?: ReadonlySet<MemoryCategory>
    excludeIds?: ReadonlySet<string>
    skipIntentGate?: boolean
  } = {},
): Promise<LocalMemorySearchResult[]> {
  if (!options.skipIntentGate && shouldSkipMemoryRecall(query)) {
    return []
  }
  const all = await listMemories()
  return searchMemoriesWithBM25(all, query, options)
}

export function formatMemoryAge(timestamp: number, now: number = Date.now()): string {
  const days = Math.max(0, Math.floor((now - timestamp) / (24 * 60 * 60 * 1000)))
  if (days === 0) return '今天'
  if (days === 1) return '昨天'
  return `${days} 天前`
}

export function extractLocalMemoryCitations(
  results: readonly LocalMemorySearchResult[],
): MemoryCitationItem[] {
  return results
    .filter((r) => !detectSensitiveKinds(r.text || '').includes('credentials'))
    .map((r) => ({
      id: r.id,
      category: r.category || 'memory',
      summary: (r.text || '').replace(/\s+/g, ' ').trim().slice(0, CITATION_SUMMARY_MAX),
      score: typeof r.score === 'number' ? r.score : undefined,
    }))
    .filter((c) => c.id && c.summary)
}

export function formatLocalRecallForInjection(
  results: readonly LocalMemorySearchResult[],
  now: number = Date.now(),
): string | null {
  const safe = results.filter((r) => !detectSensitiveKinds(r.text || '').includes('credentials'))
  if (safe.length === 0) return null

  let hasStale = false
  let hasFileRef = false
  const lines = safe.map((r) => {
    const age = formatMemoryAge(r.timestamp, now)
    const ageDays = Math.floor((now - r.timestamp) / (24 * 60 * 60 * 1000))
    if (ageDays > MEMORY_STALE_THRESHOLD_DAYS) hasStale = true
    if (FILE_PATH_PATTERN.test(r.text)) hasFileRef = true
    const label = CATEGORY_LABELS[r.category] ?? r.category
    return `- [${label}·${age}] ${r.text}`
  })

  let output = lines.join('\n')
  if (hasStale) {
    output += '\n\n（部分记忆记录较早，如与当前对话不符，请以用户当前表述为准。）'
  }
  if (hasFileRef) {
    output += '\n\n（记忆中包含文件路径引用。在依赖这些路径前，请先用 file_read 或 code_search 确认文件仍然存在，避免基于已移动或删除的文件给出错误建议。）'
  }
  return output
}
