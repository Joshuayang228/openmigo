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
  projectDayScriptEventToWorldTabs,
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

  it('Batch 1: aligns single source of truth defaults (1 moment/day, 12h cooldown, 0h photo cooldown & 8/day global auto-image cap)', () => {
    expect(COMPANION_CADENCE_DEFAULTS.moments.maxPerDay).toBe(1)
    expect(COMPANION_CADENCE_DEFAULTS.moments.minCooldownHours).toBe(12)
    expect(COMPANION_CADENCE_DEFAULTS.moments.autoPhotoCooldownHours).toBe(0)
    expect(COMPANION_CADENCE_DEFAULTS.dailyAutoImageBudget).toBe(8)

    const now = Date.UTC(2026, 11, 13, 12, 0, 0)
    // 未达每日 8 张上限时放行，不再受 48h 冷却拦截
    expect(canSpendSharedAutoImageBudget({
      now,
      maxPerDay: 8,
      priorAttempts: [{ attemptedAt: now - 2 * 3600_000, status: 'stored' }],
    })).toEqual({ allowed: true })

    // 达到每日 8 张全局安全阀时拦截
    const eightToday = Array.from({ length: 8 }, (_, i) => ({
      attemptedAt: now - (i + 1) * 60_000,
      status: 'stored',
    }))
    expect(canSpendSharedAutoImageBudget({
      now,
      maxPerDay: 8,
      priorAttempts: eightToday,
    })).toEqual({ allowed: false, reason: 'daily_cap' })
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

    // 全局自动生图安全阀（8 张/天）在未超限时可用，同一事件投影幂等落库
    const imgGate = await canReserveSharedAutoImage('luffy', baseNow + 14 * 24 * 3600_000)
    expect(imgGate.allowed).toBe(true)

    const projRes = await projectDayScriptEventToWorldTabs('luffy', {
      id: 'evt-storyline-1',
      roleId: 'luffy',
      scheduledAt: baseNow + 15 * 24 * 3600_000,
      status: 'published',
      type: 'moment',
      dayScriptId: 'ds-1',
      payload: {
        activity: '逛浮岛温泉集市淘了一只温泉石小杯',
        mood: '开心',
        location: '浮岛温泉集市',
        projections: [
          { kind: 'footprint', name: '浮岛温泉集市', summary: '顺着瀑布雾气逛到集市' },
          { kind: 'home', name: '温泉石小杯', summary: '在集市淘回来的粗陶热饮杯' },
        ],
      },
    }, baseNow + 15 * 24 * 3600_000, 'default')
    expect(projRes.projected).toBe(2)
    // 同一 eventId 重复投影幂等跳过
    const projDup = await projectDayScriptEventToWorldTabs('luffy', {
      id: 'evt-storyline-1',
      roleId: 'luffy',
      scheduledAt: baseNow + 15 * 24 * 3600_000,
      status: 'published',
      type: 'moment',
      dayScriptId: 'ds-1',
      payload: {
        activity: '逛浮岛温泉集市淘了一只温泉石小杯',
        projections: [{ kind: 'footprint', name: '浮岛温泉集市' }],
      },
    }, baseNow + 15 * 24 * 3600_000, 'default')
    expect(projDup.projected).toBe(0)

    const allAssets = await listAssets('luffy')
    expect(allAssets.some((a) => a.name === '浮岛温泉集市')).toBe(true)
    expect(allAssets.some((a) => a.name === '温泉石小杯' && a.kind === 'furniture')).toBe(true)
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
      'projectDayScriptEventToWorldTabs',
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
