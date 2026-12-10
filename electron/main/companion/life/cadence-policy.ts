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
  moments: { maxPerDay: 1, minCooldownHours: 24, autoPhotoCooldownHours: 48 },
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
