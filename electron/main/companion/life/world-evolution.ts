/**
 * 人物世界跨 Tab 因果推进器、旧物连续性回调与克制延迟惦记（v2）。
 *
 * 背景：此前仅朋友圈/日记/读书有后台推进，足迹/家居/衣柜新增呈静态展柜态，且各切片缺乏因果联动与 72h 离线降频。
 * 设计意图：
 * - 按 cadence-policy.ts 统一冷却轮转推进（足迹 72h → 文化角 48h → 家居 120h → 衣柜新单品 120h），每次 tick 最多推 1 维；
 * - 约 30% 概率由同世界观配角发起事件，顺带产生群像感且零额外后台循环；
 * - 提供旧物回调锚点（pickAssetContinuityAnchor）与 48h 一次性延迟惦记（recordUserCareEcho / consumeUserCareEcho）；
 * - 共享每日 1 张自动生图预算（canSpendSharedAutoImageBudget），总生图费用零增加。
 * 关键约束：零新增 SQLite 表；所有写库走 withCompanionUnitOfWork；72h 离线态自动静默零消耗。
 */

import { getDatabase } from '../../storage/database'
import { getSetting, setSetting } from '../../storage/settings-store'
import { createLogger } from '../../utils/logger'
import { loadRoleLifePresets } from '../identity/life-presets'
import { loadRolePack, loadRoleWorldDefaults, loadUniverseManifest, resolveRoleUniverseId } from '../identity/loader'
import { listMomentMediaAttempts, recordMomentMediaAttempt } from '../adapters/moment-media-store'
import { addAsset, advanceActiveBookIfDue, listAssets } from './assets'
import {
  canSpendSharedAutoImageBudget,
  COMPANION_CADENCE_DEFAULTS,
  evaluateUserIdleThrottle,
  evaluateWorldCadence,
  shouldTriggerImperfectDay,
} from './cadence-policy'
import type { CompanionAsset } from '../types'

const log = createLogger('WorldEvolution')
const CARE_ECHO_TTL_MS = 48 * 3600 * 1000
const CARE_ECHO_SETTING_KEY = 'companionUserCareEchoes'

export interface UserCareEcho {
  roleId: string
  topic: string
  createdAt: number
  consumedAt: number | null
}

export interface WorldEvolutionStepResult {
  evolved: boolean
  dimension?: 'footprints' | 'culture' | 'home' | 'wardrobeNewItem'
  summary?: string
  initiatorCastId?: string
  initiatorCastName?: string
  imperfectDay?: boolean
  skippedReason?: 'user_idle' | 'daily_aux_budget' | 'all_on_cooldown' | 'no_candidates'
}

function stableHash(input: string): number {
  let h = 2166136261
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return Math.abs(h >>> 0)
}

/** 读取当前角色最近一次用户发消息时间戳（供 72h 离线静默降频判定；空库返回 null）。 */
export async function getLastUserInteractionAt(roleId: string): Promise<number | null> {
  try {
    const db = await getDatabase()
    const hasMessages = db.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'")
    const hasSessions = db.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
    if (!hasMessages.length || !hasSessions.length) return null
    const res = db.exec(
      `SELECT MAX(m.created_at) FROM messages m
       JOIN sessions s ON s.id = m.session_id
       WHERE s.role_id = ? AND m.role = 'user'`,
      [roleId],
    )
    const raw = res[0]?.values[0]?.[0]
    const ts = typeof raw === 'number' ? raw : Number(raw)
    return Number.isFinite(ts) && ts > 0 ? ts : null
  } catch {
    return null
  }
}

/** 30% 概率从同世界观卡司中选一位作为本次生活小事的发起人。 */
function maybePickInitiatorCast(roleId: string, universeId: string, seed: string): { id: string; name: string } | null {
  try {
    const manifest = loadUniverseManifest(universeId)
    const castIds = (manifest.castIds ?? []).filter((id) => id !== roleId)
    if (!castIds.length) return null
    const hash = stableHash(seed)
    if ((hash % 100) >= 30) return null
    const pickedId = castIds[hash % castIds.length]
    const pack = loadRolePack(pickedId, universeId)
    return { id: pickedId, name: pack.name || pickedId }
  } catch {
    return null
  }
}

function latestCreatedAt(assets: readonly CompanionAsset[], filter: (a: CompanionAsset) => boolean): number | null {
  let latest = 0
  for (const a of assets) {
    if (!filter(a)) continue
    const ts = typeof a.payload.evolvedAt === 'number' ? a.payload.evolvedAt : a.acquiredAt
    if (ts > latest) latest = ts
  }
  return latest > 0 ? latest : null
}

/**
 * 人物世界低频轮转推进（单次 tick 最多推进 1 个到期维度，受 72h 离线降频与每日预算保护）。
 * 优先级：足迹（72h）→ 文化角连载读书（48h）→ 家居新小物（120h）→ 衣柜新单品（120h）。
 */
export async function runWorldEvolutionStep(
  roleId: string,
  now = Date.now(),
  opts?: { universeId?: string; dailyAuxUsed?: number; lastUserMessageAt?: number | null; force?: boolean },
): Promise<WorldEvolutionStepResult> {
  const universeId = opts?.universeId || resolveRoleUniverseId(roleId)
  const lastUserMessageAt = opts?.lastUserMessageAt !== undefined
    ? opts.lastUserMessageAt
    : await getLastUserInteractionAt(roleId)
  const idle = evaluateUserIdleThrottle({ now, lastUserMessageAt })
  if (!opts?.force && !idle.allowLowPriorityRotation) {
    return { evolved: false, skippedReason: 'user_idle' }
  }

  const dailyAuxUsed = opts?.dailyAuxUsed ?? 0
  const assets = await listAssets(roleId)
  const dayKey = new Date(now).toLocaleDateString('sv-SE')
  const imperfectDay = shouldTriggerImperfectDay({ seed: `world-evo|${roleId}|${dayKey}` })
  const initiator = maybePickInitiatorCast(roleId, universeId, `cast-init|${roleId}|${dayKey}`)

  // 1. 足迹推进（72h 冷却）
  const lastFootprintAt = latestCreatedAt(assets, (a) => a.kind === 'footprint' && a.payload.evolvedBy === 'world-evolution')
  const footprintGate = evaluateWorldCadence('footprints', { now, lastAt: lastFootprintAt, dailyAuxUsed, force: opts?.force })
  if (footprintGate.allowed) {
    const presets = loadRoleLifePresets(roleId, universeId)
    const worldDefaults = loadRoleWorldDefaults(roleId, universeId)
    const existingNames = new Set(assets.filter((a) => a.kind === 'footprint').map((a) => a.name))
    const candidateAdventures = (presets.travelAdventures ?? []).filter((t) => t.name && !existingNames.has(t.name))
    const candidatePlaces = (worldDefaults?.favoritePlaces ?? []).filter((p) => p.name && !existingNames.has(p.name))
    const nextAdventure = candidateAdventures[0]
    const nextPlace = candidatePlaces[0]
    if (nextAdventure || nextPlace) {
      const name = nextAdventure ? nextAdventure.name : nextPlace!.name
      const baseNote = nextAdventure ? nextAdventure.story : (nextPlace!.description || `去${name}转了一圈。`)
      const story = initiator
        ? `${initiator.name}拉着一起去了${name}：${baseNote}`
        : imperfectDay
          ? `本来打算在${name}多待会儿，结果中途偷了会儿懒先回来了。`
          : baseNote
      await addAsset({
        roleId,
        kind: 'footprint',
        name,
        acquiredAt: now,
        payload: {
          recordType: 'place',
          destination: name,
          story,
          mood: imperfectDay ? '犯懒' : '好奇',
          evolvedBy: 'world-evolution',
          evolvedAt: now,
          ...(initiator ? { initiatorCastId: initiator.id, initiatorCastName: initiator.name } : {}),
        },
      })
      log.info('World evolution advanced footprint', { roleId, name, initiator: initiator?.id })
      return {
        evolved: true,
        dimension: 'footprints',
        summary: story,
        initiatorCastId: initiator?.id,
        initiatorCastName: initiator?.name,
        imperfectDay,
      }
    }
  } else if (footprintGate.reason === 'daily_aux_budget') {
    return { evolved: false, skippedReason: 'daily_aux_budget' }
  }

  // 2. 文化角连载读书（48h 冷却）
  const bookResult = await advanceActiveBookIfDue(roleId, now, { force: opts?.force })
  if (bookResult.advanced) {
    return {
      evolved: true,
      dimension: 'culture',
      summary: `推进阅读至 p.${bookResult.currentPage ?? '?'}/${bookResult.totalPages ?? '?'}`,
      imperfectDay,
    }
  }

  // 3. 家居新小物（120h 冷却；遵循 world-records.ts 使用 kind='furniture' + displayInHome=true）
  const lastHomeAt = latestCreatedAt(assets, (a) => a.kind === 'furniture' && a.payload.evolvedBy === 'world-evolution')
  const homeGate = evaluateWorldCadence('home', { now, lastAt: lastHomeAt, dailyAuxUsed, force: opts?.force })
  if (homeGate.allowed) {
    const existingHomeNames = new Set(assets.filter((a) => a.kind === 'furniture' || a.kind === 'home').map((a) => a.name))
    const pool = [
      { name: '窗台风铃', description: '海风或晚风吹过会轻轻响一声的小风铃。' },
      { name: '手写便签夹', description: '夹着最近几张随手记下的灵感小纸片。' },
      { name: '粗陶马克杯', description: '有点笨重但握着很暖手的日常杯子。' },
    ].filter((item) => !existingHomeNames.has(item.name))
    const picked = pool[stableHash(`home|${roleId}|${dayKey}`) % Math.max(1, pool.length)]
    if (picked) {
      const desc = initiator ? `${initiator.name}顺手带过来的${picked.name}：${picked.description}` : picked.description
      await addAsset({
        roleId,
        kind: 'furniture',
        name: picked.name,
        acquiredAt: now,
        payload: {
          displayInHome: true,
          description: desc,
          evolvedBy: 'world-evolution',
          evolvedAt: now,
          ...(initiator ? { initiatorCastId: initiator.id, initiatorCastName: initiator.name } : {}),
        },
      })
      return {
        evolved: true,
        dimension: 'home',
        summary: desc,
        initiatorCastId: initiator?.id,
        initiatorCastName: initiator?.name,
        imperfectDay,
      }
    }
  }

  // 4. 衣柜新单品（120h 冷却）
  const lastWardrobeAt = latestCreatedAt(assets, (a) => a.kind === 'wardrobe' && a.payload.evolvedBy === 'world-evolution')
  const wardrobeGate = evaluateWorldCadence('wardrobeNewItem', { now, lastAt: lastWardrobeAt, dailyAuxUsed, force: opts?.force })
  if (wardrobeGate.allowed) {
    const existingWardrobe = new Set(assets.filter((a) => a.kind === 'wardrobe').map((a) => a.name))
    const pool = [
      { name: '水洗帆布外套', style: '轻便耐造、早晚挡风', category: 'outerwear' },
      { name: '浅灰棉质卫衣', style: '居家和出门都顺手', category: 'top' },
    ].filter((item) => !existingWardrobe.has(item.name))
    const picked = pool[stableHash(`wardrobe|${roleId}|${dayKey}`) % Math.max(1, pool.length)]
    if (picked) {
      const desc = initiator ? `${initiator.name}推荐的${picked.name}，穿起来很合身。` : `添置了一件${picked.name}（${picked.style}）。`
      await addAsset({
        roleId,
        kind: 'wardrobe',
        name: picked.name,
        acquiredAt: now,
        payload: {
          recordType: 'garment',
          category: picked.category,
          style: picked.style,
          description: desc,
          evolvedBy: 'world-evolution',
          evolvedAt: now,
          ...(initiator ? { initiatorCastId: initiator.id, initiatorCastName: initiator.name } : {}),
        },
      })
      return {
        evolved: true,
        dimension: 'wardrobeNewItem',
        summary: desc,
        initiatorCastId: initiator?.id,
        initiatorCastName: initiator?.name,
        imperfectDay,
      }
    }
  }

  return { evolved: false, skippedReason: 'all_on_cooldown' }
}

/**
 * 旧物连续性回调（0 额外 LLM 成本）：
 * 从角色已有家居摆件、衣物、文化角作品中随机抽 1 件作为朋友圈/日记的可选自然素材。
 */
export async function pickAssetContinuityAnchor(roleId: string, now = Date.now()): Promise<string | null> {
  const assets = await listAssets(roleId)
  const candidates = assets.filter((a) =>
    (a.kind === 'home' || a.kind === 'wardrobe' || a.kind === 'culture' || a.kind === 'footprint')
    && a.payload.visibility !== 'archived'
    && Boolean(a.name?.trim()),
  )
  if (!candidates.length) return null
  const daySeed = Math.floor(now / 86_400_000)
  const picked = candidates[stableHash(`continuity|${roleId}|${daySeed}`) % candidates.length]
  const kindLabel = picked.kind === 'home' ? '屋里物件' : picked.kind === 'wardrobe' ? '常穿衣物' : picked.kind === 'footprint' ? '去过的地方' : '在看的作品'
  const detail = typeof picked.payload.description === 'string'
    ? picked.payload.description.slice(0, 60)
    : typeof picked.payload.summary === 'string'
      ? picked.payload.summary.slice(0, 60)
      : ''
  return `${kindLabel}「${picked.name}」${detail ? `（${detail}）` : ''}`
}

async function loadCareEchoMap(): Promise<Record<string, UserCareEcho>> {
  try {
    const raw = await getSetting(CARE_ECHO_SETTING_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, UserCareEcho>
      : {}
  } catch {
    return {}
  }
}

/** 记录一条 48h 有效、一次性消费的「用户近期挂念小事」（供日记/问候克制回响最多 1 次）。 */
export async function recordUserCareEcho(roleId: string, topic: string, now = Date.now()): Promise<boolean> {
  const cleaned = topic.trim().replace(/\s+/g, ' ').slice(0, 80)
  if (cleaned.length < 4) return false
  const map = await loadCareEchoMap()
  map[roleId] = { roleId, topic: cleaned, createdAt: now, consumedAt: null }
  await setSetting(CARE_ECHO_SETTING_KEY, JSON.stringify(map))
  return true
}

/** 消费并返回 48h 内未回响过的用户挂念小事（消费后即标为已用，避免反复提起产生监控感）。 */
export async function consumeUserCareEcho(roleId: string, now = Date.now()): Promise<string | null> {
  const map = await loadCareEchoMap()
  const entry = map[roleId]
  if (!entry || entry.consumedAt !== null) return null
  if (now - entry.createdAt > CARE_ECHO_TTL_MS) return null
  map[roleId] = { ...entry, consumedAt: now }
  await setSetting(CARE_ECHO_SETTING_KEY, JSON.stringify(map))
  return entry.topic
}

/**
 * 共享自动生图预算检查与记账（Batch 4）：
 * 当朋友圈未消耗每日 1 张配额且满足 48h 冷却与非离线态时，允许其他视觉 Tab 复用同一配额。
 */
export async function canReserveSharedAutoImage(roleId: string, now = Date.now()): Promise<{ allowed: boolean; reason?: string }> {
  const policy = await getSetting('companionMomentImagePolicy')
  if (policy !== 'generated') return { allowed: false, reason: 'policy-not-generated' }
  const maxPerDay = Math.max(1, Math.min(3, Number.parseInt(await getSetting('companionMomentImageMaxPerDay'), 10) || COMPANION_CADENCE_DEFAULTS.dailyAutoImageBudget))
  const lastUserMessageAt = await getLastUserInteractionAt(roleId)
  const idle = evaluateUserIdleThrottle({ now, lastUserMessageAt })
  const attempts = await listMomentMediaAttempts(roleId, 100)
  return canSpendSharedAutoImageBudget({
    now,
    maxPerDay,
    autoPhotoCooldownHours: COMPANION_CADENCE_DEFAULTS.moments.autoPhotoCooldownHours,
    priorAttempts: attempts,
    isIdle: idle.isIdle,
  })
}

export async function recordSharedAutoImageUsage(input: {
  roleId: string
  eventId: string
  imageId: string | null
  status: 'stored' | 'failed' | 'skipped'
  reason: string
  now?: number
}): Promise<void> {
  const ts = input.now ?? Date.now()
  await recordMomentMediaAttempt({
    roleId: input.roleId,
    eventId: input.eventId,
    momentId: null,
    status: input.status,
    reason: input.reason,
    imageId: input.imageId,
    attemptedAt: ts,
    completedAt: ts,
  })
}
