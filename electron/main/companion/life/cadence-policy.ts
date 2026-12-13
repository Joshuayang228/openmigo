/**
 * 人物世界 8 维统一节奏策略与 BYOK 每日后台预算门控（v0.1.1）。
 *
 * 背景：此前朋友圈/日记更新偏密，而文化角读书、衣柜、家居、足迹、通讯录与礼物缺乏统一的节制节奏与成本上限。
 * 设计意图：以纯函数集中定义 8 个维度的最小冷却周期、事件驱动条件与每日辅助模型预算，供 LifeEngine / 深夜反思 / 读书推进 / 礼物共用。
 * 关键约束：所有函数无 IO、无副作用，便于单元测试与后续配置化扩展；用户手动触发与里程碑事件可通过 force / isMilestone 放行。
 */

export type CompanionWorldDimension =
  | 'moments'
  | 'momentAutoPhoto'
  | 'diary'
  | 'culture'
  | 'wardrobeNewItem'
  | 'home'
  | 'footprints'
  | 'castRefresh'
  | 'gifts'

export interface CompanionCadencePolicy {
  moments: { maxPerDay: number; minCooldownHours: number; autoPhotoCooldownHours: number }
  diary: { minCooldownHours: number; requireSignificantEvent: boolean }
  culture: {
    minCooldownHours: number
    pagesPerStepMin: number
    pagesPerStepMax: number
    minChapters: number
    maxChapters: number
    minTotalPages: number
    maxTotalPages: number
  }
  wardrobe: { dressUpPerDay: number; newItemCooldownHours: number }
  home: { changeCooldownHours: number }
  footprints: { stepCooldownHours: number }
  cast: { maxStatusRefreshPerDay: number }
  gifts: { minCooldownHours: number }
  dailyAuxBudget: number
  dailyAutoImageBudget: number
}

export const COMPANION_CADENCE_DEFAULTS: CompanionCadencePolicy = {
  moments: { maxPerDay: 1, minCooldownHours: 12, autoPhotoCooldownHours: 48 },
  diary: { minCooldownHours: 48, requireSignificantEvent: true },
  culture: {
    minCooldownHours: 48,
    pagesPerStepMin: 10,
    pagesPerStepMax: 40,
    minChapters: 8,
    maxChapters: 12,
    minTotalPages: 120,
    maxTotalPages: 360,
  },
  wardrobe: { dressUpPerDay: 1, newItemCooldownHours: 120 },
  home: { changeCooldownHours: 120 },
  footprints: { stepCooldownHours: 72 },
  cast: { maxStatusRefreshPerDay: 2 },
  gifts: { minCooldownHours: 168 },
  dailyAuxBudget: 5,
  dailyAutoImageBudget: 1,
}

export type RoleChronotype = 'early' | 'regular' | 'night_owl'

export interface UserIdleThrottleResult {
  isIdle: boolean
  idleHours: number
  allowAutoPhoto: boolean
  momentCooldownHours: number
  allowLowPriorityRotation: boolean
}

function stablePolicyHash(seed: string): number {
  let h = 2166136261
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return Math.abs(h >>> 0)
}

/**
 * 72 小时用户离线静默降频判定（v2）。
 *
 * 背景：用户连续多日未互动时，若后台仍按常规频率发帖与生图，既浪费 BYOK 额度又像 AI 在演独角戏。
 * 设计意图：超过 idleThresholdHours（默认 72h）无用户对话时，暂停全部自动生图与低频轮转，并将朋友圈冷却拉长至 72h；
 *           未记录过对话（首次冷启）时不触发离线降频，保证首日活人感。
 * 关键约束：纯函数无 IO；用户发来新消息更新 lastUserMessageAt 后立即可恢复常规活力。
 */
export function evaluateUserIdleThrottle(input: {
  now: number
  lastUserMessageAt?: number | null
  idleThresholdHours?: number
}, policy = COMPANION_CADENCE_DEFAULTS): UserIdleThrottleResult {
  const threshold = Math.max(1, input.idleThresholdHours ?? 72)
  if (typeof input.lastUserMessageAt !== 'number' || !Number.isFinite(input.lastUserMessageAt) || input.lastUserMessageAt <= 0) {
    return {
      isIdle: false,
      idleHours: 0,
      allowAutoPhoto: true,
      momentCooldownHours: policy.moments.minCooldownHours,
      allowLowPriorityRotation: true,
    }
  }
  const idleHours = Math.max(0, (input.now - input.lastUserMessageAt) / HOUR_MS)
  const isIdle = idleHours >= threshold
  return {
    isIdle,
    idleHours,
    allowAutoPhoto: !isIdle,
    momentCooldownHours: isIdle ? Math.max(72, policy.moments.minCooldownHours) : policy.moments.minCooldownHours,
    allowLowPriorityRotation: !isIdle,
  }
}

/**
 * 自然时间抖动与角色生物钟偏移（分钟），消除整点定时任务味。
 *
 * 背景：固定 08:00 / 14:00 / 20:00 整点发帖容易让用户出戏。
 * 设计意图：基于稳定 seed 产出 [-75, +75] 分钟的自然偏移，叠加角色作息（早起/常规/夜猫子）与周末晚起偏移。
 * 关键约束：确定性输出便于单测复现；调用方仍需在叠加抖动后遵守夜间勿扰时段。
 */
export function computeNaturalJitterMinutes(input: {
  seed: string
  chronotype?: RoleChronotype
  isWeekend?: boolean
}): number {
  const hash = stablePolicyHash(input.seed)
  const randomOffset = (hash % 151) - 75 // [-75, +75] 分钟
  const chronoOffset = input.chronotype === 'early' ? -45 : input.chronotype === 'night_owl' ? 90 : 0
  const weekendOffset = input.isWeekend ? 30 : 0
  return randomOffset + chronoOffset + weekendOffset
}

/**
 * 15%–20% 犯懒 / 小插曲毛边判定（避免 AI 日常永远精致打卡）。
 */
export function shouldTriggerImperfectDay(input: { seed: string; rate?: number }): boolean {
  const rate = Math.max(0, Math.min(0.5, input.rate ?? 0.18))
  if (rate <= 0) return false
  const bucket = (stablePolicyHash(input.seed) % 1000) / 1000
  return bucket < rate
}

/**
 * 共享每日自动生图预算 + 48 小时冷却 + 离线静默统一判定（朋友圈与跨 Tab 视觉共享同一配额）。
 */
export function canSpendSharedAutoImageBudget(input: {
  now: number
  maxPerDay?: number
  autoPhotoCooldownHours?: number
  priorAttempts: ReadonlyArray<{ attemptedAt: number; status: string }>
  staleStartedMs?: number
  isIdle?: boolean
}, policy = COMPANION_CADENCE_DEFAULTS): { allowed: boolean; reason?: 'user_idle' | 'daily_cap' | 'cooldown' } {
  if (input.isIdle) return { allowed: false, reason: 'user_idle' }
  const maxPerDay = Math.max(0, input.maxPerDay ?? policy.dailyAutoImageBudget)
  if (maxPerDay <= 0) return { allowed: false, reason: 'daily_cap' }
  const staleMs = input.staleStartedMs ?? 10 * 60 * 1000
  const day = new Date(input.now).toLocaleDateString('sv-SE')
  let usedToday = 0
  let lastStoredAt = 0
  for (const item of input.priorAttempts) {
    if (item.status === 'stored' && item.attemptedAt > lastStoredAt) {
      lastStoredAt = item.attemptedAt
    }
    if (new Date(item.attemptedAt).toLocaleDateString('sv-SE') !== day) continue
    if (item.status === 'stored') usedToday += 1
    else if (item.status === 'started' && input.now - item.attemptedAt < staleMs) usedToday += 1
  }
  if (usedToday >= maxPerDay) return { allowed: false, reason: 'daily_cap' }
  const cooldownHours = input.autoPhotoCooldownHours ?? policy.moments.autoPhotoCooldownHours
  if (cooldownHours > 0 && lastStoredAt > 0 && input.now - lastStoredAt < cooldownHours * HOUR_MS) {
    return { allowed: false, reason: 'cooldown' }
  }
  return { allowed: true }
}

const HOUR_MS = 3600 * 1000

export interface CadenceCheckInput {
  now: number
  lastAt?: number | null
  todayCount?: number
  dailyAuxUsed?: number
  dailyAuxBudget?: number
  force?: boolean
  isMilestone?: boolean
}

export interface CadenceCheckResult {
  allowed: boolean
  reason?: 'daily_aux_budget' | 'daily_cap' | 'cooldown' | 'quiet_day'
  nextEligibleAt?: number
}

export function canSpendDailyAuxBudget(usedToday: number, maxPerDay = COMPANION_CADENCE_DEFAULTS.dailyAuxBudget): boolean {
  if (maxPerDay <= 0) return false
  return usedToday < maxPerDay
}

export function cooldownHoursForDimension(dimension: CompanionWorldDimension, policy = COMPANION_CADENCE_DEFAULTS): number {
  switch (dimension) {
    case 'moments': return policy.moments.minCooldownHours
    case 'momentAutoPhoto': return policy.moments.autoPhotoCooldownHours
    case 'diary': return policy.diary.minCooldownHours
    case 'culture': return policy.culture.minCooldownHours
    case 'wardrobeNewItem': return policy.wardrobe.newItemCooldownHours
    case 'home': return policy.home.changeCooldownHours
    case 'footprints': return policy.footprints.stepCooldownHours
    case 'castRefresh': return 0
    case 'gifts': return policy.gifts.minCooldownHours
  }
}

export function dailyCapForDimension(dimension: CompanionWorldDimension, policy = COMPANION_CADENCE_DEFAULTS): number | null {
  switch (dimension) {
    case 'moments': return policy.moments.maxPerDay
    case 'momentAutoPhoto': return policy.dailyAutoImageBudget
    case 'castRefresh': return policy.cast.maxStatusRefreshPerDay
    default: return null
  }
}

export function evaluateWorldCadence(
  dimension: CompanionWorldDimension,
  input: CadenceCheckInput,
  policy = COMPANION_CADENCE_DEFAULTS,
): CadenceCheckResult {
  if (input.force || (dimension === 'gifts' && input.isMilestone)) {
    return { allowed: true }
  }

  const auxBudget = input.dailyAuxBudget ?? policy.dailyAuxBudget
  if (typeof input.dailyAuxUsed === 'number' && !canSpendDailyAuxBudget(input.dailyAuxUsed, auxBudget)) {
    return { allowed: false, reason: 'daily_aux_budget' }
  }

  const cap = dailyCapForDimension(dimension, policy)
  if (cap !== null && typeof input.todayCount === 'number' && input.todayCount >= cap) {
    return { allowed: false, reason: 'daily_cap' }
  }

  const cooldownMs = cooldownHoursForDimension(dimension, policy) * HOUR_MS
  if (cooldownMs > 0 && typeof input.lastAt === 'number' && Number.isFinite(input.lastAt)) {
    const nextEligibleAt = input.lastAt + cooldownMs
    if (input.now < nextEligibleAt) {
      return { allowed: false, reason: 'cooldown', nextEligibleAt }
    }
  }

  return { allowed: true }
}

export function evaluateDiaryTrigger(input: {
  now: number
  lastDiaryAt?: number | null
  recentUserMessageCount: number
  significantEventCount: number
  dailyAuxUsed?: number
  dailyAuxBudget?: number
  force?: boolean
}, policy = COMPANION_CADENCE_DEFAULTS): CadenceCheckResult {
  if (input.force) return { allowed: true }
  const base = evaluateWorldCadence('diary', {
    now: input.now,
    lastAt: input.lastDiaryAt,
    dailyAuxUsed: input.dailyAuxUsed,
    dailyAuxBudget: input.dailyAuxBudget,
  }, policy)
  if (!base.allowed) return base
  if (policy.diary.requireSignificantEvent && input.recentUserMessageCount <= 0 && input.significantEventCount <= 0) {
    return { allowed: false, reason: 'quiet_day' }
  }
  return { allowed: true }
}
