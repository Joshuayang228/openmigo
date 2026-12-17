import fs from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import initSqlJs from 'sql.js'
import { runLocalTransaction } from '../helpers/local-transaction'

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getAppPath: () => process.cwd() },
  BrowserWindow: { getAllWindows: () => [] },
}))

vi.mock('../../electron/main/utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}))

const SQL = await initSqlJs()
let memDb: InstanceType<typeof SQL.Database>
const settingMap: Record<string, string> = {}

vi.mock('../../electron/main/storage/database', () => ({
  withDatabaseTransaction: async (work: (db: typeof memDb) => Promise<unknown>) => runLocalTransaction(memDb, work),
  getDatabase: vi.fn(async () => memDb),
  persist: vi.fn(),
}))

vi.mock('../../electron/main/storage/settings-store', () => ({
  getSetting: vi.fn(async (key: string) => settingMap[key] ?? ''),
  setSetting: vi.fn(async (key: string, value: string) => { settingMap[key] = value }),
}))

const {
  COMPANION_CADENCE_DEFAULTS,
  canSpendSharedAutoImageBudget,
  computeNaturalJitterMinutes,
  evaluateUserIdleThrottle,
  shouldTriggerImperfectDay,
} = await import('../../electron/main/companion/life/cadence-policy')

const { advanceBookReadingProgress } = await import('../../electron/main/companion/life/book-progression')

const {
  runWorldEvolutionStep,
  pickAssetContinuityAnchor,
  recordUserCareEcho,
  consumeUserCareEcho,
  canReserveSharedAutoImage,
  recordSharedAutoImageUsage,
} = await import('../../electron/main/companion/life/world-evolution')

const { ensureStarterAssets, listAssets } = await import('../../electron/main/companion/life/assets')

describe('companion world living cadence v2 (Batch 1-5)', () => {
  beforeEach(() => {
    memDb = new SQL.Database()
    for (const k of Object.keys(settingMap)) delete settingMap[k]
    settingMap.companionMomentImagePolicy = 'generated'
    settingMap.companionMomentImageMaxPerDay = '1'
  })

  it('Batch 1: aligns single source of truth defaults (1 moment/day, 12h cooldown, 48h auto-photo cooldown)', () => {
    expect(COMPANION_CADENCE_DEFAULTS.moments.maxPerDay).toBe(1)
    expect(COMPANION_CADENCE_DEFAULTS.moments.minCooldownHours).toBe(12)
    expect(COMPANION_CADENCE_DEFAULTS.moments.autoPhotoCooldownHours).toBe(48)

    const now = Date.UTC(2026, 11, 13, 12, 0, 0)
    // 24h 前刚存过 1 张图 -> 受 48h 冷却拦截
    expect(canSpendSharedAutoImageBudget({
      now,
      maxPerDay: 1,
      priorAttempts: [{ attemptedAt: now - 24 * 3600_000, status: 'stored' }],
    })).toEqual({ allowed: false, reason: 'cooldown' })

    // 49h 前存过 -> 放行
    expect(canSpendSharedAutoImageBudget({
      now,
      maxPerDay: 1,
      priorAttempts: [{ attemptedAt: now - 49 * 3600_000, status: 'stored' }],
    })).toEqual({ allowed: true })
  })

  it('Batch 2: enforces 72h user idle throttle and natural chronotype jitter', () => {
    const now = Date.UTC(2026, 11, 13, 12, 0, 0)
    const active = evaluateUserIdleThrottle({ now, lastUserMessageAt: now - 10 * 3600_000 })
    expect(active.isIdle).toBe(false)
    expect(active.allowAutoPhoto).toBe(true)
    expect(active.momentCooldownHours).toBe(12)

    const idle = evaluateUserIdleThrottle({ now, lastUserMessageAt: now - 73 * 3600_000 })
    expect(idle.isIdle).toBe(true)
    expect(idle.allowAutoPhoto).toBe(false)
    expect(idle.allowLowPriorityRotation).toBe(false)
    expect(idle.momentCooldownHours).toBe(72)

    // 离线态阻断共享生图
    expect(canSpendSharedAutoImageBudget({ now, priorAttempts: [], isIdle: true })).toEqual({
      allowed: false,
      reason: 'user_idle',
    })

    // 自然抖动：夜猫子 + 周末晚于早起型
    const early = computeNaturalJitterMinutes({ seed: 'same-day', chronotype: 'early', isWeekend: false })
    const owl = computeNaturalJitterMinutes({ seed: 'same-day', chronotype: 'night_owl', isWeekend: true })
    expect(owl - early).toBe(165)
  })

  it('Batch 5: imperfect-day book reading advances 5-8 pages monotonically and care echo is strictly one-shot', async () => {
    const now = Date.UTC(2026, 11, 13, 22, 0, 0)
    const res = advanceBookReadingProgress('伟大航路图鉴', {}, { now, imperfectDay: true })
    expect(res.imperfectDay).toBe(true)
    expect(res.advancedPages).toBeGreaterThanOrEqual(5)
    expect(res.advancedPages).toBeLessThanOrEqual(8)
    expect(res.note?.text).toContain('犯困')

    // 确定性犯懒比例落在合理区间（100 天约 10–30 天）
    let lazyDays = 0
    for (let d = 0; d < 100; d++) {
      if (shouldTriggerImperfectDay({ seed: `day-${d}` })) lazyDays++
    }
    expect(lazyDays).toBeGreaterThanOrEqual(8)
    expect(lazyDays).toBeLessThanOrEqual(30)

    // 48h 一次性延迟惦记：写入 -> 首次消费成功 -> 二次消费返回 null
    expect(await recordUserCareEcho('luffy', '周五下午要做季度汇报有点紧张', now)).toBe(true)
    expect(await consumeUserCareEcho('luffy', now + 12 * 3600_000)).toContain('季度汇报')
    expect(await consumeUserCareEcho('luffy', now + 13 * 3600_000)).toBeNull()

    // 超过 48h 自动过期不回响
    expect(await recordUserCareEcho('luffy', '过期挂念', now)).toBe(true)
    expect(await consumeUserCareEcho('luffy', now + 49 * 3600_000)).toBeNull()
  })

  it('Batch 3 & 4: 14-day simulation evolves footprints, culture, home, wardrobe with continuity anchor & idle stop', async () => {
    await ensureStarterAssets('luffy')
    const baseNow = Date.now() + 72 * 3600_000
    const evolvedDimensions = new Set<string>()
    let castInitiatedCount = 0

    for (let day = 0; day < 14; day++) {
      const now = baseNow + day * 24 * 3600_000
      const step = await runWorldEvolutionStep('luffy', now, {
        universeId: 'default',
        dailyAuxUsed: 0,
        lastUserMessageAt: now - 4 * 3600_000,
      })
      if (step.evolved && step.dimension) {
        evolvedDimensions.add(step.dimension)
        if (step.initiatorCastId) castInitiatedCount++
      }
    }

    // 14 天内至少推进了足迹、文化角、家居、衣柜中的 3 个以上维度
    expect(evolvedDimensions.size).toBeGreaterThanOrEqual(3)
    expect(evolvedDimensions.has('footprints')).toBe(true)
    expect(evolvedDimensions.has('culture')).toBe(true)
    expect(castInitiatedCount).toBeGreaterThanOrEqual(1)

    // 旧物连续性回调有真实素材
    const anchor = await pickAssetContinuityAnchor('luffy', baseNow + 14 * 24 * 3600_000)
    expect(anchor).toBeTruthy()

    // 72h 离线后立即停止轮转
    const idleStep = await runWorldEvolutionStep('luffy', baseNow + 20 * 24 * 3600_000, {
      universeId: 'default',
      lastUserMessageAt: baseNow + 15 * 24 * 3600_000,
    })
    expect(idleStep).toEqual({ evolved: false, skippedReason: 'user_idle' })

    // 共享自动生图配额在政策开启且未超限时可用
    const imgGate = await canReserveSharedAutoImage('luffy', baseNow + 14 * 24 * 3600_000, 'footprint')
    expect(imgGate.allowed).toBe(true)

    // 分 Tab 独立配额：footprint 消耗当日生图后，仅拦截 footprint 自身，不阻断 home / wardrobe / 朋友圈
    const tQuota = baseNow + 15 * 24 * 3600_000
    await recordSharedAutoImageUsage({
      roleId: 'luffy',
      eventId: 'world-evo:footprint-demo-1',
      imageId: 'a'.repeat(64),
      status: 'stored',
      reason: 'world-evolution:footprint',
      now: tQuota,
    })
    expect((await canReserveSharedAutoImage('luffy', tQuota + 1000, 'footprint')).allowed).toBe(false)
    expect((await canReserveSharedAutoImage('luffy', tQuota + 1000, 'home')).allowed).toBe(true)
    expect((await canReserveSharedAutoImage('luffy', tQuota + 1000, 'wardrobe')).allowed).toBe(true)

    const allAssets = await listAssets('luffy')
    expect(allAssets.some((a) => a.payload.evolvedBy === 'world-evolution')).toBe(true)
  })

  it('production-caller gate: core living-world functions must have real callers in electron/main (no dead test-only code)', () => {
    const mainRoot = path.resolve(process.cwd(), 'electron/main')
    const walk = (dir: string, out: string[] = []): string[] => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(full, out)
        else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) out.push(full)
      }
      return out
    }
    const files = walk(mainRoot).map((f) => ({ file: f, text: fs.readFileSync(f, 'utf8') }))
    const requiredCapabilities = [
      'runWorldEvolutionStep',
      'computeNaturalJitterMinutes',
      'evaluateUserIdleThrottle',
      'recordUserCareEcho',
      'consumeUserCareEcho',
      'pickAssetContinuityAnchor',
      'recordCastGift',
      'canReserveSharedAutoImage',
      'recordSharedAutoImageUsage',
      'shouldTriggerImperfectDay',
    ]
    const unwired: string[] = []
    for (const sym of requiredCapabilities) {
      const re = new RegExp(`\\b${sym}\\b`, 'g')
      let totalRefs = 0
      for (const item of files) {
        const matches = item.text.match(re)
        if (matches) totalRefs += matches.length
      }
      // 声明本身占 1 次，至少要有 1 处真实调用（>= 2）
      if (totalRefs < 2) unwired.push(sym)
    }
    expect(unwired).toEqual([])
  })
})
