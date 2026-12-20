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
import { loadImageGenerationConfig } from '../../llm/aux-config'
import { requestGeneratedImage } from '../../llm/image-generation'
import { compileImageGenerationRequest } from '../../prompts/registered-request'
import { normalizeGeneratedImage } from '../../utils/generated-image-codec'
import { getExecutionSignal } from '../../utils/execution-cancellation'
import { createLogger } from '../../utils/logger'
import { loadRoleLifePresets } from '../identity/life-presets'
import { loadRolePack, loadRoleWorldDefaults, loadUniverseManifest } from '../identity/loader'
import { resolveUniverseIdForRole } from '../core/scope'
import { listDailyImageAttempts, recordMomentMediaAttempt } from '../adapters/moment-media-store'
import { saveManagedCompanionImageBytes } from '../adapters/starter-visual-media'
import { addAsset, advanceActiveBookIfDue, listAssets, updateAsset } from './assets'
import { recordCastGift } from './gifting'
import { prepareCompanionImageGen, type CompanionImageCategory } from './image-gen-prep'
import {
  canSpendSharedAutoImageBudget,
  COMPANION_CADENCE_DEFAULTS,
  evaluateUserIdleThrottle,
  evaluateWorldCadence,
  shouldTriggerImperfectDay,
} from './cadence-policy'
import type { CompanionAsset, CompanionEvent, DayScriptProjection } from '../types'

const log = createLogger('WorldEvolution')
const CARE_ECHO_TTL_MS = 48 * 3600 * 1000
const CARE_ECHO_SETTING_KEY = 'companionUserCareEchoes'

interface UserCareEcho {
  roleId: string
  topic: string
  createdAt: number
  consumedAt: number | null
}

export interface WorldEvolutionStepResult {
  evolved: boolean
  dimension?: 'footprints' | 'culture' | 'home' | 'wardrobeNewItem' | 'gifts'
  summary?: string
  initiatorCastId?: string
  initiatorCastName?: string
  imperfectDay?: boolean
  imageAttached?: boolean
  skippedReason?: 'user_idle' | 'daily_aux_budget' | 'all_on_cooldown' | 'no_candidates'
}

/**
 * Batch 4：为跨 Tab 新推进的资产（足迹/家居/衣柜）尝试共享每日 1 张、48h 冷却的自动生图配额。
 * 严格受 canReserveSharedAutoImage 与 loadImageGenerationConfig 双重门控，零额外费用超支。
 */
/**
 * 为日剧本事件投影出来的视觉资产自动配图（受 72h 离线静默 + 全局 8 张/天安全阀保护）。
 */
async function maybeAttachSharedAutoImageToAsset(
  roleId: string,
  asset: CompanionAsset,
  description: string,
  now: number,
  category?: CompanionImageCategory,
): Promise<boolean> {
  const gate = await canReserveSharedAutoImage(roleId, now)
  if (!gate.allowed) return false
  const config = await loadImageGenerationConfig().catch(() => null)
  if (!config) return false
  const eventId = `world-evo:${asset.id}`
  // 先落盘 started 占位，防止并发自动生图同时通过每日 1 张配额检查造成双倍生图费用。
  await recordMomentMediaAttempt({
    roleId,
    eventId,
    momentId: null,
    status: 'started',
    reason: `world-evolution:${asset.kind}`,
    imageId: null,
    attemptedAt: now,
    completedAt: null,
  })
  try {
    const signal = getExecutionSignal()
    const prepared = await prepareCompanionImageGen({ roleId, description, category })
    const response = await requestGeneratedImage(
      config,
      compileImageGenerationRequest(prepared.prompt, prepared.visualAnchor),
      signal,
      { referenceImages: prepared.referenceImages, aspectRatio: prepared.aspectRatio },
    )
    const image = await normalizeGeneratedImage(response.bytes)
    const ref = saveManagedCompanionImageBytes(image.bytes, image.width, image.height)
    await updateAsset(asset.id, {
      payload: {
        ...asset.payload,
        image: ref,
      },
    }, { expectedRoleId: roleId })
    await recordSharedAutoImageUsage({
      roleId,
      eventId,
      imageId: ref.id,
      status: 'stored',
      reason: `world-evolution:${asset.kind}`,
      now,
    })
    return true
  } catch (err) {
    await recordSharedAutoImageUsage({
      roleId,
      eventId,
      imageId: null,
      status: 'failed',
      reason: err instanceof Error ? err.message.slice(0, 100) : 'world-evo-image-failed',
      now,
    }).catch(() => undefined)
    return false
  }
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
  const universeId = await resolveUniverseIdForRole(roleId, opts?.universeId)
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
      const created = await addAsset({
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
      const imageAttached = await maybeAttachSharedAutoImageToAsset(roleId, created, `${name}：${story}`, now, 'outing')
      log.info('World evolution advanced footprint', { roleId, name, initiator: initiator?.id, imageAttached })
      return {
        evolved: true,
        dimension: 'footprints',
        summary: story,
        initiatorCastId: initiator?.id,
        initiatorCastName: initiator?.name,
        imperfectDay,
        imageAttached,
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

  // 3. 家居新小物（120h 冷却；优先取材角色自身 worldDefaults.possessions，再回退通用自然摆件）
  const lastHomeAt = latestCreatedAt(assets, (a) => a.kind === 'furniture' && a.payload.evolvedBy === 'world-evolution')
  const homeGate = evaluateWorldCadence('home', { now, lastAt: lastHomeAt, dailyAuxUsed, force: opts?.force })
  if (homeGate.allowed) {
    const existingHomeNames = new Set(assets.filter((a) => a.kind === 'furniture' || a.kind === 'home').map((a) => a.name))
    const worldDefaults = loadRoleWorldDefaults(roleId, universeId)
    const rolePossessions = (worldDefaults?.possessions ?? [])
      .filter((p) => p.name && !existingHomeNames.has(p.name))
      .map((p) => ({ name: p.name, description: p.description || `${p.name}，一直留在日常起居空间里。` }))
    const fallbackPool = [
      { name: '手绘小风铃', description: '有风吹过时会轻轻响一声的小物件。' },
      { name: '旧木盒杂物匣', description: '装着最近收集到的小玩意和便签纸。' },
      { name: '手工陶杯', description: '握着顺手、平时常拿来喝热饮的杯子。' },
    ].filter((item) => !existingHomeNames.has(item.name))
    const pool = rolePossessions.length > 0 ? rolePossessions : fallbackPool
    const picked = pool[stableHash(`home|${roleId}|${dayKey}`) % Math.max(1, pool.length)]
    if (picked) {
      const desc = initiator ? `${initiator.name}顺手带过来的${picked.name}：${picked.description}` : picked.description
      const created = await addAsset({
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
      const imageAttached = await maybeAttachSharedAutoImageToAsset(roleId, created, `${picked.name}：${desc}`, now)
      return {
        evolved: true,
        dimension: 'home',
        summary: desc,
        initiatorCastId: initiator?.id,
        initiatorCastName: initiator?.name,
        imperfectDay,
        imageAttached,
      }
    }
  }

  // 4. 衣柜新单品（120h 冷却；优先匹配角色世界观语境）
  const lastWardrobeAt = latestCreatedAt(assets, (a) => a.kind === 'wardrobe' && a.payload.evolvedBy === 'world-evolution')
  const wardrobeGate = evaluateWorldCadence('wardrobeNewItem', { now, lastAt: lastWardrobeAt, dailyAuxUsed, force: opts?.force })
  if (wardrobeGate.allowed) {
    const existingWardrobe = new Set(assets.filter((a) => a.kind === 'wardrobe').map((a) => a.name))
    const homeName = loadRoleWorldDefaults(roleId, universeId)?.home?.shortName || '日常'
    const pool = [
      { name: '防风轻便外搭', style: `适合${homeName}早晚起风时随手披上`, category: 'outerwear' },
      { name: '耐穿日常便服', style: '轻快不束缚，出门和日常都顺手', category: 'top' },
    ].filter((item) => !existingWardrobe.has(item.name))
    const picked = pool[stableHash(`wardrobe|${roleId}|${dayKey}`) % Math.max(1, pool.length)]
    if (picked) {
      const desc = initiator ? `${initiator.name}推荐的${picked.name}，穿起来很合身。` : `添置了一件${picked.name}（${picked.style}）。`
      const created = await addAsset({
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
      const imageAttached = await maybeAttachSharedAutoImageToAsset(roleId, created, `${picked.name}：${desc}`, now)
      return {
        evolved: true,
        dimension: 'wardrobeNewItem',
        summary: desc,
        initiatorCastId: initiator?.id,
        initiatorCastName: initiator?.name,
        imperfectDay,
        imageAttached,
      }
    }
  }

  // 5. 配角互动赠礼（168h / 7 天冷却，由同世界观配角顺手送出一件小礼）
  if (initiator) {
    const giftPool = [
      { name: '手作小点心包', note: '顺路带回来分你一半。', reaction: `${initiator.name}居然记着带了这个，先留着晚点一起吃。` },
      { name: '旅途纪念徽章', note: '逛街角摊子一眼就觉得挺配你。', reaction: `${initiator.name}挑东西还挺准，收进礼物柜了。` },
      { name: '手写明信片', note: '路上随手写了几个字，回头给你看。', reaction: `${initiator.name}这字还是老样子，不过收着挺开心。` },
    ]
    const picked = giftPool[stableHash(`cast-gift|${roleId}|${dayKey}`) % giftPool.length]
    const gift = await recordCastGift({
      roleId,
      giftName: picked.name,
      category: 'emotional',
      fromCastId: initiator.id,
      fromCastName: initiator.name,
      note: picked.note,
      reaction: picked.reaction,
      now,
      force: opts?.force,
    })
    if (gift) {
      return {
        evolved: true,
        dimension: 'gifts',
        summary: `${initiator.name}送来了「${picked.name}」`,
        initiatorCastId: initiator.id,
        initiatorCastName: initiator.name,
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
 * 统一事件驱动的世界 Tab 投影器：
 * 背景：此前各 Tab 由独立机械轮转硬塞写死素材，与日剧本剧情割裂。
 * 设计意图：当核心主线事件发布时，将其携带的 projections 幂等投影到足迹/家居/衣柜/文化角/伙伴赠礼，
 *          视觉 Tab 新增必自动配图（受 72h 离线静默与全局 8 张/天安全阀保护），保证所有 Tab 与主线 100% 因果一致。
 */
export async function projectDayScriptEventToWorldTabs(
  roleId: string,
  event: CompanionEvent,
  now = Date.now(),
  universeId?: string,
): Promise<{ projected: number; imagesAttached: number }> {
  const raw = event.payload.projections
  if (!Array.isArray(raw) || raw.length === 0) return { projected: 0, imagesAttached: 0 }

  const projections = raw.filter(
    (item): item is DayScriptProjection =>
      Boolean(item && typeof item === 'object' && typeof (item as DayScriptProjection).kind === 'string' && typeof (item as DayScriptProjection).name === 'string'),
  )
  if (projections.length === 0) return { projected: 0, imagesAttached: 0 }

  const resolvedUniverse = await resolveUniverseIdForRole(roleId, universeId)
  const existingAssets = await listAssets(roleId)
  const alreadyFromEvent = existingAssets.some((a) => a.payload.sourceEventId === event.id)
  if (alreadyFromEvent) return { projected: 0, imagesAttached: 0 }

  const activity = typeof event.payload.activity === 'string' ? event.payload.activity : ''
  const location = typeof event.payload.location === 'string' ? event.payload.location : ''
  let projected = 0
  let imagesAttached = 0

  for (const proj of projections) {
    const name = proj.name.trim()
    if (!name) continue
    const summary = (proj.summary?.trim() || activity || `${name}`).slice(0, 160)

    if (proj.kind === 'footprint') {
      if (existingAssets.some((a) => a.kind === 'footprint' && a.name === name)) continue
      const created = await addAsset({
        roleId,
        kind: 'footprint',
        name,
        acquiredAt: now,
        payload: {
          recordType: 'place',
          destination: location || name,
          story: summary,
          mood: typeof event.payload.mood === 'string' ? event.payload.mood : '好奇',
          evolvedBy: 'day-script-projection',
          evolvedAt: now,
          sourceEventId: event.id,
        },
      })
      projected += 1
      if (await maybeAttachSharedAutoImageToAsset(roleId, created, `${name}：${summary}`, now, 'outing')) {
        imagesAttached += 1
      }
      continue
    }

    if (proj.kind === 'home') {
      if (existingAssets.some((a) => (a.kind === 'furniture' || a.kind === 'home') && a.name === name)) continue
      const created = await addAsset({
        roleId,
        kind: 'furniture',
        name,
        acquiredAt: now,
        payload: {
          displayInHome: true,
          description: summary,
          evolvedBy: 'day-script-projection',
          evolvedAt: now,
          sourceEventId: event.id,
        },
      })
      projected += 1
      if (await maybeAttachSharedAutoImageToAsset(roleId, created, `静物特写：家居物件「${name}」，${summary}，画面干净自然，无人物，无文字水印。`, now, 'mood')) {
        imagesAttached += 1
      }
      continue
    }

    if (proj.kind === 'wardrobe') {
      if (existingAssets.some((a) => a.kind === 'wardrobe' && a.name === name)) continue
      const category = proj.subKind && ['outerwear', 'top', 'bottom', 'shoes', 'accessory'].includes(proj.subKind)
        ? proj.subKind
        : 'top'
      const created = await addAsset({
        roleId,
        kind: 'wardrobe',
        name,
        acquiredAt: now,
        payload: {
          recordType: 'garment',
          category,
          style: summary,
          description: summary,
          evolvedBy: 'day-script-projection',
          evolvedAt: now,
          sourceEventId: event.id,
        },
      })
      projected += 1
      if (await maybeAttachSharedAutoImageToAsset(roleId, created, `纯白底服装单品展示图：「${name}」，${summary}，平铺或正面展示，干净纯白背景，无人物，无文字水印。`, now, 'mood')) {
        imagesAttached += 1
      }
      continue
    }

    if (proj.kind === 'culture') {
      const existingSame = existingAssets.find((a) => a.kind === 'culture' && a.name === name)
      if (existingSame) {
        const progressed = await advanceActiveBookIfDue(roleId, now, { force: true })
        if (progressed.advanced) projected += 1
        continue
      }
      const cultureType = proj.subKind && ['book', 'film', 'music', 'photo'].includes(proj.subKind)
        ? proj.subKind
        : 'book'
      const created = await addAsset({
        roleId,
        kind: 'culture',
        name,
        acquiredAt: now,
        payload: {
          cultureType,
          status: cultureType === 'book' ? 'reading' : 'experienced',
          summary,
          evolvedBy: 'day-script-projection',
          evolvedAt: now,
          sourceEventId: event.id,
        },
      })
      projected += 1
      if (await maybeAttachSharedAutoImageToAsset(roleId, created, `静物封面特写：${cultureType === 'film' ? '电影/影像' : cultureType === 'music' ? '唱片/音乐' : '书籍'}「${name}」，${summary}，无人物，无文字水印。`, now, 'mood')) {
        imagesAttached += 1
      }
      continue
    }

    if (proj.kind === 'gift') {
      const manifest = (() => { try { return loadUniverseManifest(resolvedUniverse) } catch { return null } })()
      const castIds = manifest?.castIds ?? []
      let fromCastId = castIds[0] || 'companion-friend'
      let fromCastName = proj.fromCast?.trim() || '伙伴'
      for (const cid of castIds) {
        try {
          const pack = loadRolePack(cid, resolvedUniverse)
          if (pack.name === fromCastName || cid === fromCastName) {
            fromCastId = cid
            fromCastName = pack.name
            break
          }
        } catch { /* ignore */ }
      }
      const gift = await recordCastGift({
        roleId,
        giftName: name,
        category: 'emotional',
        fromCastId,
        fromCastName,
        note: summary,
        reaction: `${fromCastName}顺手塞给我一件「${name}」，${summary}`,
        now,
        force: true,
      })
      if (gift) {
        projected += 1
        imagesAttached += 1
      }
    }
  }

  if (projected > 0) {
    log.info('DayScript event projected to world tabs', { roleId, eventId: event.id, projected, imagesAttached })
  }
  return { projected, imagesAttached }
}

/**
 * 后台自动生图全局安全阀检查（72h 离线静默 + 每日上限 8 张，不再拆 Tab 冷却）。
 */
export async function canReserveSharedAutoImage(
  roleId: string,
  now = Date.now(),
): Promise<{ allowed: boolean; reason?: string }> {
  const maxPerDay = COMPANION_CADENCE_DEFAULTS.dailyAutoImageBudget
  const lastUserMessageAt = await getLastUserInteractionAt(roleId)
  const idle = evaluateUserIdleThrottle({ now, lastUserMessageAt })
  const attempts = await listDailyImageAttempts(roleId, now)
  return canSpendSharedAutoImageBudget({
    now,
    maxPerDay,
    autoPhotoCooldownHours: 0,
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
