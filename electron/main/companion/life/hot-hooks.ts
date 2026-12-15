/**
 * 人物世界统一热钩子聚合器（Ring 1 Progressive Disclosure）。
 *
 * 背景：人物世界包含衣柜、家居、书架/文化角、足迹、朋友圈、私密日记、礼物等切面；
 * 全部灌入 Prompt 会臃肿且导致「报菜名」，全部藏在工具后又会让伙伴在日常闲聊时「失忆」或频繁查库出戏。
 * 设计意图：统一对人物世界所有切面做轻量索引聚合——只提取当前穿着（1 行）与时效窗口内（72h / 礼物与在读书目 7d）
 * 最鲜活的最多 5 条短线索（每条 ≤ 24 字、总长 ≤ 260 字），超期自动沉降回 Ring 2 由 companion_read_world 按需翻阅。
 * 关键约束：纯函数 buildCompanionHotHooks 与 DB 收集器 collectCompanionHotHooks 分离；
 * 不泄露完整正文、文件路径或原始分数；所有切面一视同仁，不对日记等切面做例外豁免。
 */

import { listAssets } from './assets'
import { listReceivedGifts } from './gifting'
import { listInnerThoughts } from './inner-thoughts'
import { listKeepsakes } from '../growth/relationship-keepsake'
import { listMoments } from '../core/persistence/life-repository'
import { listMomentUserInteractionsForRole } from './moments'
import { parseCastInteractions } from '../../../../src/shared/moment-user-interactions'

export const HOT_HOOK_DEFAULT_WINDOW_MS = 72 * 60 * 60 * 1000
export const HOT_HOOK_EXTENDED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
export const HOT_HOOK_MAX_ITEMS = 5
export const HOT_HOOK_MAX_TOTAL_CHARS = 260

export interface CompanionHotHookCandidate {
  slice: 'moment' | 'journal' | 'gift' | 'culture' | 'asset'
  label: string
  snippet: string
  timestamp: number
  /** 为 true 时使用 7 天窗口（如在读书籍、近期礼物），否则使用 72 小时窗口 */
  extendedWindow?: boolean
}

export interface CompanionHotHooksInput {
  now: number
  currentOutfit?: string
  candidates: readonly CompanionHotHookCandidate[]
}

function compactText(raw: string, maxChars: number): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim()
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`
}

function formatRelativeAge(now: number, timestamp: number): string {
  const diffMs = Math.max(0, now - timestamp)
  const hours = diffMs / (60 * 60 * 1000)
  if (hours < 6) return '刚才'
  if (hours < 24) return '今天'
  if (hours < 48) return '昨天'
  const days = Math.floor(hours / 24)
  return `${days}天前`
}

/**
 * 纯函数：按统一时效与预算裁剪人物世界热钩子。
 */
export function buildCompanionHotHooks(input: CompanionHotHooksInput): string | undefined {
  const lines: string[] = []
  const outfit = input.currentOutfit?.trim()
  if (outfit) {
    lines.push(`当前穿着：${compactText(outfit, 32)}`)
  }

  const eligible = input.candidates
    .filter((item) => {
      if (!item.snippet.trim()) return false
      if (!Number.isFinite(item.timestamp) || item.timestamp <= 0) return false
      const windowMs = item.extendedWindow ? HOT_HOOK_EXTENDED_WINDOW_MS : HOT_HOOK_DEFAULT_WINDOW_MS
      return input.now - item.timestamp <= windowMs
    })
    .sort((a, b) => b.timestamp - a.timestamp)

  // 同切面去重：每个切面最多保留最新 1 条，保证多维生活面均衡覆盖
  const seenSlices = new Set<CompanionHotHookCandidate['slice']>()
  const picked: CompanionHotHookCandidate[] = []
  for (const item of eligible) {
    if (seenSlices.has(item.slice)) continue
    seenSlices.add(item.slice)
    picked.push(item)
    if (picked.length >= HOT_HOOK_MAX_ITEMS) break
  }

  for (const item of picked) {
    const age = formatRelativeAge(input.now, item.timestamp)
    const line = `${item.label}（${age}）：${compactText(item.snippet, 24)}`
    const next = [...lines, line].join('\n')
    if (next.length > HOT_HOOK_MAX_TOTAL_CHARS) break
    lines.push(line)
  }

  return lines.length > 0 ? lines.join('\n') : undefined
}

/**
 * 从当前人物世界统一采集各切面最近热线索（朋友圈 / 日记 / 礼物 / 书架文化角 / 家居足迹 / 当前穿着）。
 */
export async function collectCompanionHotHooks(
  roleId: string,
  now = Date.now(),
): Promise<string | undefined> {
  const [assets, moments, interactions, journals, gifts, keepsakes] = await Promise.all([
    listAssets(roleId).catch(() => []),
    listMoments(roleId, { limit: 3 }).catch(() => []),
    listMomentUserInteractionsForRole(roleId).catch(() => []),
    listInnerThoughts(roleId, 3).catch(() => []),
    listReceivedGifts(roleId).catch(() => []),
    listKeepsakes(roleId).catch(() => []),
  ])

  const assetStatus = (item: { payload: Record<string, unknown> }) =>
    typeof item.payload.status === 'string' ? item.payload.status : ''
  const assetTimestamp = (item: { payload: Record<string, unknown>; acquiredAt: number }) =>
    typeof item.payload.updatedAt === 'number' && Number.isFinite(item.payload.updatedAt)
      ? item.payload.updatedAt
      : item.acquiredAt

  const equippedOutfit = assets.find((item) => item.kind === 'wardrobe' && (item.payload.wearing === true || assetStatus(item) === 'wearing'))
    ?? assets.find((item) => item.kind === 'wardrobe')
  const currentOutfit = equippedOutfit?.name?.trim() || undefined

  const candidates: CompanionHotHookCandidate[] = []

  // 1. 朋友圈（72h）：优先带互动提示
  const latestMoment = moments[0]
  if (latestMoment) {
    const userComments = interactions.filter((i) => i.momentId === latestMoment.id && i.kind === 'comment')
    const castComments = parseCastInteractions(latestMoment.meta || {}).filter((i) => i.kind === 'comment')
    const commentCount = userComments.length + castComments.length
    const suffix = commentCount > 0 ? `（${commentCount}条留言）` : ''
    candidates.push({
      slice: 'moment',
      label: '朋友圈',
      snippet: `${compactText(latestMoment.text, 18)}${suffix}`,
      timestamp: latestMoment.publishedAt,
    })
  }

  // 2. 私密日记与反思（72h，统一纳入）
  const latestJournal = journals[0]
  if (latestJournal) {
    const summary = latestJournal.title?.trim() || latestJournal.content
    candidates.push({
      slice: 'journal',
      label: '日记',
      snippet: summary,
      timestamp: latestJournal.createdAt,
    })
  }

  // 3. 礼物与信物（7d）
  const latestGift = gifts[0]
  const latestKeepsake = keepsakes[0]
  const giftTime = latestGift?.createdAt ?? 0
  const keepsakeTime = latestKeepsake?.acquiredAt ?? 0
  if (giftTime >= keepsakeTime && latestGift) {
    candidates.push({
      slice: 'gift',
      label: '礼物',
      snippet: `收到${latestGift.giftName}`,
      timestamp: latestGift.createdAt,
      extendedWindow: true,
    })
  } else if (latestKeepsake) {
    candidates.push({
      slice: 'gift',
      label: '信物',
      snippet: latestKeepsake.name,
      timestamp: latestKeepsake.acquiredAt,
      extendedWindow: true,
    })
  }

  // 4. 书架 / 文化角（在读或 7d 内）
  const activeCulture = assets
    .filter((item) => item.kind === 'bookshelf' || item.kind === 'culture')
    .sort((a, b) => {
      const aActive = assetStatus(a) === 'active' || assetStatus(a) === 'reading' ? 1 : 0
      const bActive = assetStatus(b) === 'active' || assetStatus(b) === 'reading' ? 1 : 0
      if (aActive !== bActive) return bActive - aActive
      return assetTimestamp(b) - assetTimestamp(a)
    })[0]
  if (activeCulture) {
    candidates.push({
      slice: 'culture',
      label: activeCulture.kind === 'bookshelf' ? '在读' : '文化角',
      snippet: activeCulture.name,
      timestamp: assetTimestamp(activeCulture) || now,
      extendedWindow: true,
    })
  }

  // 5. 家居 / 足迹 / 新添物件（72h）
  const recentSpaceAsset = assets
    .filter((item) => item.kind === 'home' || item.kind === 'furniture' || item.kind === 'footprint')
    .sort((a, b) => assetTimestamp(b) - assetTimestamp(a))[0]
  if (recentSpaceAsset) {
    candidates.push({
      slice: 'asset',
      label: recentSpaceAsset.kind === 'footprint' ? '足迹' : '新添物件',
      snippet: recentSpaceAsset.name,
      timestamp: assetTimestamp(recentSpaceAsset),
    })
  }

  return buildCompanionHotHooks({
    now,
    currentOutfit,
    candidates,
  })
}
