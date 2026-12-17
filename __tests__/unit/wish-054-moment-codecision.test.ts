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

vi.mock('../../electron/main/storage/database', () => ({
  withDatabaseTransaction: async (work: (db: typeof memDb) => Promise<unknown>) => runLocalTransaction(memDb, work),
  getDatabase: vi.fn(async () => memDb),
  persist: vi.fn(),
}))

const mockListMomentsForRole = vi.fn()
vi.mock('../../electron/main/companion/life/moments', () => ({
  listMomentsForRole: (...args: unknown[]) => mockListMomentsForRole(...args),
}))
vi.mock('../../electron/main/storage/settings-store', () => ({
  getSetting: vi.fn(async (key: string) => (key === 'activeRoleId' ? 'test-custom-role' : null)),
  setSetting: vi.fn(async () => {}),
  isActiveRole: vi.fn(async () => true),
}))

const { auditReplyMomentConsistency } = await import('../../electron/main/companion/life/moment-consistency')
const {
  CO_DECISION_AUTO_COOLDOWN_MS,
  checkAndTriggerScheduledCoDecision,
  createCoDecision,
  ensureCoDecisionTable,
  resolveCoDecision,
} = await import('../../electron/main/companion/life/co-decision')

describe('WISH-054: moment consistency audit & scheduled co-decision trigger', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    memDb = new SQL.Database()
  })

  it('auditReplyMomentConsistency returns location-clash warning when reply contradicts latest moment', async () => {
    mockListMomentsForRole.mockResolvedValue([
      {
        id: 'm-1',
        roleId: 'luffy',
        text: '刚回到家摊在沙发上',
        publishedAt: Date.now(),
        meta: { location: '家' },
      },
    ])

    const res = await auditReplyMomentConsistency('luffy', '我现在在工位上赶稿呢')
    expect(res.ok).toBe(false)
    expect(res.warnings).toHaveLength(1)
    expect(res.warnings[0].code).toBe('location-clash')
  })

  it('auditReplyMomentConsistency stays ok when reply matches or listMomentsForRole throws', async () => {
    mockListMomentsForRole.mockResolvedValue([
      {
        id: 'm-1',
        roleId: 'luffy',
        text: '在咖啡馆看书',
        publishedAt: Date.now(),
        meta: { location: '咖啡馆' },
      },
    ])
    const okRes = await auditReplyMomentConsistency('luffy', '这会儿在咖啡馆发呆呢')
    expect(okRes.ok).toBe(true)

    mockListMomentsForRole.mockRejectedValue(new Error('db unavailable'))
    const safeRes = await auditReplyMomentConsistency('luffy', '我现在在工位上')
    expect(safeRes.ok).toBe(true)
    expect(safeRes.warnings).toEqual([])
  })

  it('checkAndTriggerScheduledCoDecision respects quiet hours, pending guard, and cooldown', async () => {
    const roleId = 'test-custom-role'
    await ensureCoDecisionTable(roleId)

    // Quiet hour (02:00 local) should skip
    const quietNow = new Date(2026, 11, 13, 2, 0, 0).getTime()
    expect(await checkAndTriggerScheduledCoDecision(roleId, quietNow)).toBeNull()

    // Daytime (14:00 local) with no history should create a pending decision
    const nowDate = new Date()
    nowDate.setHours(14, 0, 0, 0)
    const dayNow = nowDate.getTime()
    const created = await checkAndTriggerScheduledCoDecision(roleId, dayNow)
    expect(created).not.toBeNull()
    expect(created?.status).toBe('pending')

    // Calling again while pending should return null
    expect(await checkAndTriggerScheduledCoDecision(roleId, dayNow + 60_000)).toBeNull()

    // Resolve it, then verify cooldown blocks immediate re-trigger
    const resolved = await resolveCoDecision(created!.id, created!.options[0].id)
    expect(resolved?.status).toBe('resolved')
    expect(await checkAndTriggerScheduledCoDecision(roleId, dayNow + 2 * 24 * 3600 * 1000)).toBeNull()

    // After 14+ days (generic template repeats after 14d), it can trigger again in daytime
    const laterHour = new Date(Date.now() + CO_DECISION_AUTO_COOLDOWN_MS * 3)
    laterHour.setHours(15, 0, 0, 0)
    const next = await checkAndTriggerScheduledCoDecision(roleId, laterHour.getTime())
    expect(next).not.toBeNull()
    expect(next?.id).not.toBe(created?.id)
    expect(typeof createCoDecision).toBe('function')
  })
})
