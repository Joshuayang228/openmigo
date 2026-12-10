import { describe, expect, it } from 'vitest'
import {
  COMPANION_CADENCE_DEFAULTS,
  canSpendDailyAuxBudget,
  evaluateDiaryTrigger,
  evaluateWorldCadence,
} from '../../electron/main/companion/life/cadence-policy'

const HOUR = 3600 * 1000
const BASE = Date.UTC(2026, 11, 10, 12, 0, 0)

describe('companion-cadence-policy (v0.1.1)', () => {
  it('enforces conservative 8-dimension defaults', () => {
    expect(COMPANION_CADENCE_DEFAULTS.moments.maxPerDay).toBe(1)
    expect(COMPANION_CADENCE_DEFAULTS.diary.minCooldownHours).toBe(48)
    expect(COMPANION_CADENCE_DEFAULTS.culture.minCooldownHours).toBe(48)
    expect(COMPANION_CADENCE_DEFAULTS.wardrobe.newItemCooldownHours).toBe(120)
    expect(COMPANION_CADENCE_DEFAULTS.home.changeCooldownHours).toBe(120)
    expect(COMPANION_CADENCE_DEFAULTS.footprints.stepCooldownHours).toBe(72)
    expect(COMPANION_CADENCE_DEFAULTS.cast.maxStatusRefreshPerDay).toBe(2)
    expect(COMPANION_CADENCE_DEFAULTS.gifts.minCooldownHours).toBe(168)
    expect(COMPANION_CADENCE_DEFAULTS.dailyAuxBudget).toBe(5)
  })

  it('blocks dimensions when daily BYOK aux budget is exhausted', () => {
    expect(canSpendDailyAuxBudget(4, 5)).toBe(true)
    expect(canSpendDailyAuxBudget(5, 5)).toBe(false)
    const res = evaluateWorldCadence('moments', { now: BASE, dailyAuxUsed: 5, dailyAuxBudget: 5 })
    expect(res).toEqual({ allowed: false, reason: 'daily_aux_budget' })
  })

  it('enforces daily cap and cooldowns across moments, culture, wardrobe, home, footprints, and gifts', () => {
    expect(evaluateWorldCadence('moments', { now: BASE, todayCount: 1 })).toEqual({ allowed: false, reason: 'daily_cap' })
    expect(evaluateWorldCadence('moments', { now: BASE, lastAt: BASE - 12 * HOUR }).allowed).toBe(false)
    expect(evaluateWorldCadence('moments', { now: BASE, lastAt: BASE - 25 * HOUR }).allowed).toBe(true)

    expect(evaluateWorldCadence('culture', { now: BASE, lastAt: BASE - 24 * HOUR }).reason).toBe('cooldown')
    expect(evaluateWorldCadence('culture', { now: BASE, lastAt: BASE - 49 * HOUR }).allowed).toBe(true)

    expect(evaluateWorldCadence('wardrobeNewItem', { now: BASE, lastAt: BASE - 96 * HOUR }).reason).toBe('cooldown')
    expect(evaluateWorldCadence('wardrobeNewItem', { now: BASE, lastAt: BASE - 121 * HOUR }).allowed).toBe(true)

    expect(evaluateWorldCadence('gifts', { now: BASE, lastAt: BASE - 72 * HOUR }).reason).toBe('cooldown')
    expect(evaluateWorldCadence('gifts', { now: BASE, lastAt: BASE - 72 * HOUR, isMilestone: true }).allowed).toBe(true)
  })

  it('skips diary on quiet days with no user messages or significant events unless forced', () => {
    const quiet = evaluateDiaryTrigger({
      now: BASE,
      lastDiaryAt: BASE - 72 * HOUR,
      recentUserMessageCount: 0,
      significantEventCount: 0,
    })
    expect(quiet).toEqual({ allowed: false, reason: 'quiet_day' })

    const active = evaluateDiaryTrigger({
      now: BASE,
      lastDiaryAt: BASE - 72 * HOUR,
      recentUserMessageCount: 2,
      significantEventCount: 0,
    })
    expect(active.allowed).toBe(true)

    const forced = evaluateDiaryTrigger({
      now: BASE,
      lastDiaryAt: BASE - 5 * HOUR,
      recentUserMessageCount: 0,
      significantEventCount: 0,
      force: true,
    })
    expect(forced.allowed).toBe(true)
  })
})
