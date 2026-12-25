import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { publishCharacterDraft, saveCharacterDraft } from '../../electron/main/companion/authoring/draft-store'
import { getCompanionAssetCatalog } from '../../electron/main/companion/asset-registry'
import { loadRolePack, resolveRoleUniverseId } from '../../electron/main/companion/identity/loader'
import { formatRoleProfileForPrompt, formatRoleWorldDefaultsForPrompt } from '../../electron/main/companion/identity/profile'
import { ensureStarterAssets, listAssets } from '../../electron/main/companion/life/assets'
import { _resetDatabaseForTests, getDatabase } from '../../electron/main/storage/database'
import { getAllSettings, getAllSettingsReadOnly, getSetting, setSetting } from '../../electron/main/storage/settings-store'

const fixture = vi.hoisted(() => ({ directory: '' }))
const switchWorld = `switch-world-${process.pid}-${Date.now()}`

vi.mock('electron', () => ({
  app: { getPath: () => fixture.directory },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: { isEncryptionAvailable: () => false },
}))
vi.mock('../../electron/main/companion/streaming-gate', () => ({ isStreamingActive: () => false }))

const {
  getActiveRole,
  getActiveRoleId,
  getActiveRoster,
  loadActiveAssembleInput,
  loadActiveRolePack,
  loadRoleAssembleInput,
  listActiveUniverseProtagonists,
  requestSwitch,
  requestUniverseSwitch,
} = await import('../../electron/main/companion/orchestrator')
const { resolveActiveLifeScope, tickActiveRole } = await import('../../electron/main/companion/life/engine')
const { recoverActiveCatchup } = await import('../../electron/main/companion/life/catchup')
const { triggerSpontaneousImpulse } = await import('../../electron/main/companion/life/spontaneous-impulse')
const { getCompanionRuntimeReadModel } = await import('../../electron/main/companion/core/read-models/runtime-read-model')
const { updateCompanionRuntimeLifecycle } = await import('../../electron/main/companion/core/state/runtime-state')

describe('用户世界观切换', () => {
  beforeEach(async () => {
    fixture.directory = await mkdtemp(path.join(tmpdir(), 'universe-switch-test-'))
    await setSetting('universeId', 'default')
    await setSetting('activeRoleId', 'luffy')
  })
  afterEach(async () => {
    _resetDatabaseForTests()
    await rm(fixture.directory, { recursive: true, force: true })
  })

  it('切换到已发布用户世界并绑定其默认主角', async () => {
    const draft = await saveCharacterDraft({ action: 'create', universeId: switchWorld, title: '切换测试世界', roleId: 'hero', roleName: '测试主角', section: 'identity', content: '测试身份。' })
    await saveCharacterDraft({ action: 'submit_for_review', draftId: draft.id })
    await publishCharacterDraft(draft.id)
    const [result, duplicate] = await Promise.all([requestUniverseSwitch(switchWorld), requestUniverseSwitch(switchWorld)])
    expect(result).toMatchObject({ ok: true, universeId: switchWorld, roleId: `${switchWorld}-hero`, name: '测试主角' })
    expect(duplicate).toEqual({ ok: false, code: 'ALREADY_ACTIVE' })
    expect(await getSetting('universeId')).toBe(switchWorld)
    const roleId = await getSetting('activeRoleId')
    expect(roleId).toBe(`${switchWorld}-hero`)
    expect(resolveRoleUniverseId(roleId)).toBe(switchWorld)
    expect(loadRolePack(roleId).name).toBe('测试主角')
  })

  it('未知世界不改变当前组合', async () => {
    const result = await requestUniverseSwitch('missing-world')
    expect(result).toEqual({ ok: false, code: 'UNKNOWN_UNIVERSE' })
    expect(await getSetting('universeId')).toBe('default')
    expect(await getSetting('activeRoleId')).toBe('luffy')
  })

  it('切换用户世界与恢复默认世界时，伙伴资产目录按当前 universeId 隔离聚合', async () => {
    const draft = await saveCharacterDraft({ action: 'create', universeId: switchWorld, title: '切换测试世界', roleId: 'hero', roleName: '测试主角', section: 'identity', content: '测试身份。' })
    await saveCharacterDraft({ action: 'submit_for_review', draftId: draft.id })
    await publishCharacterDraft(draft.id)

    await requestUniverseSwitch(switchWorld)
    const switchedCatalog = getCompanionAssetCatalog(await getSetting('universeId'))
    expect(switchedCatalog.some(asset => asset.key.includes(`${switchWorld}-hero`))).toBe(true)
    expect(switchedCatalog.some(asset => asset.key.includes('luffy'))).toBe(false)

    await requestUniverseSwitch('default')
    const defaultCatalog = getCompanionAssetCatalog(await getSetting('universeId'))
    expect(defaultCatalog.some(asset => asset.key.includes('luffy'))).toBe(true)
    expect(defaultCatalog.some(asset => asset.key.includes(`${switchWorld}-hero`))).toBe(false)
  })

  it('目标主角写入失败时不提交任何半切换状态', async () => {
    const draft = await saveCharacterDraft({ action: 'create', universeId: switchWorld, title: '切换测试世界', roleId: 'hero', roleName: '测试主角', section: 'identity', content: '测试身份。' })
    await saveCharacterDraft({ action: 'submit_for_review', draftId: draft.id })
    await publishCharacterDraft(draft.id)
    const db = await getDatabase()
    db.run(`CREATE TRIGGER reject_target_role BEFORE UPDATE ON settings
      WHEN NEW.key = 'activeRoleId' AND NEW.value <> 'luffy'
      BEGIN SELECT RAISE(ABORT, 'fixture-target-role-write'); END`)
    await setSetting('activeRoleId', 'luffy')
    const filename = path.join(fixture.directory, 'my-agent.db')
    const saved = await readFile(filename)

    await expect(requestUniverseSwitch(switchWorld)).rejects.toThrow('fixture-target-role-write')
    expect(await getSetting('universeId')).toBe('default')
    expect(await getSetting('activeRoleId')).toBe('luffy')
    expect((await readFile(filename)).equals(saved)).toBe(true)
  })

  it('跨世界角色 ID 冲突时拒绝隐式绑定，允许用户显式选择默认世界恢复', async () => {
    const world = path.join(fixture.directory, 'universes', 'other')
    const role = path.join(world, 'roles', 'luffy')
    await mkdir(role, { recursive: true })
    await writeFile(path.join(world, 'manifest.json'), '{}')
    await writeFile(path.join(role, 'manifest.json'), '{}')
    const db = await getDatabase()
    await setSetting('activeRoleId', 'luffy')
    db.run("UPDATE settings SET value = '   ' WHERE key = 'universeId'")
    db.run("UPDATE settings SET value = '' WHERE key = 'activeRoleId'")
    expect((await getActiveRole()).universeId).toBe('default')
    expect(await getSetting('activeRoleId')).toBe('')
    db.run("UPDATE settings SET value = 'luffy' WHERE key = 'activeRoleId'")
    expect(() => resolveRoleUniverseId('luffy')).toThrow('世界观冲突')
    await expect(getActiveRoleId()).rejects.toThrow('世界观冲突')
    expect(await requestUniverseSwitch('default')).toMatchObject({ ok: true, roleId: 'luffy' })
    expect((await loadRoleAssembleInput('luffy', 'default')).pack.name).toBe('路飞')
    expect((await getActiveRole()).universeId).toBe('default')
    expect(await getActiveRoleId()).toBe('luffy')
    expect(await getSetting('universeId')).toBe('default')
  })

  it('世界观为空且存在字母序早于 default 的自定义世界时，仍回退默认世界观与默认主角', async () => {
    const alphaWorld = `aaa-world-${process.pid}-${Date.now()}`
    const draft = await saveCharacterDraft({
      action: 'create',
      universeId: alphaWorld,
      title: '字母序靠前世界',
      roleId: 'hero',
      roleName: '靠前主角',
      section: 'identity',
      content: '测试身份。',
    })
    await saveCharacterDraft({ action: 'submit_for_review', draftId: draft.id })
    await publishCharacterDraft(draft.id)

    expect(listActiveUniverseProtagonists('').map(item => item.id)).toContain('luffy')
    expect(listActiveUniverseProtagonists('   ').map(item => item.id)).toContain('luffy')
    expect(listActiveUniverseProtagonists(undefined).map(item => item.id)).toContain('luffy')

    const db = await getDatabase()
    db.run("UPDATE settings SET value = '   ' WHERE key = 'universeId'")
    db.run("UPDATE settings SET value = '' WHERE key = 'activeRoleId'")

    expect(await resolveActiveLifeScope()).toEqual({ universeId: 'default', roleId: 'luffy' })
    expect(await getActiveRoleId()).toBe('luffy')
    expect((await getActiveRole()).universeId).toBe('default')

    // 若已选中自定义世界主角但 universeId 为空白，按角色反查其所属世界观而非报错或错选
    db.run("UPDATE settings SET value = '   ' WHERE key = 'universeId'")
    db.run('UPDATE settings SET value = ? WHERE key = ?', [`${alphaWorld}-hero`, 'activeRoleId'])
    expect(await resolveActiveLifeScope()).toEqual({ universeId: alphaWorld, roleId: `${alphaWorld}-hero` })
    expect(await getActiveRoleId()).toBe(`${alphaWorld}-hero`)
    expect((await getActiveRole()).universeId).toBe(alphaWorld)
  })

  it('settings 缺省行返回默认值，显式落盘空串对 activeRoleId/universeId 原样保留', async () => {
    const db = await getDatabase()
    db.run("DELETE FROM settings WHERE key IN ('activeRoleId', 'universeId')")
    expect(await getSetting('activeRoleId')).toBe('luffy')
    expect(await getSetting('universeId')).toBe('default')
    expect((await getAllSettings()).activeRoleId).toBe('luffy')
    expect(getAllSettingsReadOnly().universeId).toBe('default')

    await setSetting('activeRoleId', '')
    await setSetting('universeId', '')
    expect(await getSetting('activeRoleId')).toBe('')
    expect(await getSetting('universeId')).toBe('')
    expect((await getAllSettings()).activeRoleId).toBe('')
    expect((await getAllSettings()).universeId).toBe('')
    expect(getAllSettingsReadOnly().activeRoleId).toBe('')
    expect(getAllSettingsReadOnly().universeId).toBe('')
  })

  it('只读路径在空 universeId + 空/无效 activeRoleId + 重名默认主角场景下零回写且不自毒化', async () => {
    const world = path.join(fixture.directory, 'universes', 'other')
    const role = path.join(world, 'roles', 'luffy')
    await mkdir(role, { recursive: true })
    await writeFile(path.join(world, 'manifest.json'), '{}')
    await writeFile(path.join(role, 'manifest.json'), '{}')

    const db = await getDatabase()
    db.run("UPDATE settings SET value = '   ' WHERE key = 'universeId'")
    db.run("UPDATE settings SET value = '' WHERE key = 'activeRoleId'")

    expect(await getActiveRoleId()).toBe('luffy')
    expect((await getActiveRole()).universeId).toBe('default')
    expect((await loadActiveRolePack()).id).toBe('luffy')
    expect((await loadActiveAssembleInput()).pack.name).toBe('路飞')
    expect((await getActiveRoster()).roleId).toBe('luffy')
    // 确认只读路径没有偷偷写回 activeRoleId='luffy' 导致二次读取立刻冲突自爆
    expect(await getSetting('activeRoleId')).toBe('')
    expect(await getSetting('universeId')).toBe('   ')
    expect((await getActiveRole()).universeId).toBe('default')

    // 未知旧角色 + 空世界观同样保持纯只读，不回写 activeRoleId 污染配置
    db.run("UPDATE settings SET value = 'legacy-missing-role' WHERE key = 'activeRoleId'")
    expect(await getActiveRoleId()).toBe('luffy')
    expect((await getActiveRole()).universeId).toBe('default')
    expect(await getSetting('activeRoleId')).toBe('legacy-missing-role')
  })

  it('显式选定 default 后，重名角色在对话组装、同世界切角、补叙恢复、生活推进与主动找聊全链路均不冲突', async () => {
    // 制造跨世界同名角色 luffy
    const conflictWorld = path.join(fixture.directory, 'universes', 'other')
    const conflictLuffy = path.join(conflictWorld, 'roles', 'luffy')
    await mkdir(conflictLuffy, { recursive: true })
    await writeFile(path.join(conflictWorld, 'manifest.json'), JSON.stringify({ id: 'other', title: '其他世界', version: 1, defaultProtagonistId: 'luffy', protagonistIds: ['luffy'] }))
    await writeFile(path.join(conflictLuffy, 'manifest.json'), JSON.stringify({ id: 'luffy', name: '异界路飞', description: '冲突测试', canBeProtagonist: true }))

    // 在 default 用户目录增加第二个可切换主角，验证同世界切角与切回
    const altRoleDir = path.join(fixture.directory, 'universes', 'default', 'roles', 'alt-hero')
    await mkdir(altRoleDir, { recursive: true })
    await writeFile(path.join(altRoleDir, 'manifest.json'), JSON.stringify({ id: 'alt-hero', name: '备用主角', description: '切角测试', canBeProtagonist: true }))
    await writeFile(path.join(altRoleDir, 'protected.md'), '你是备用主角。')
    await writeFile(path.join(altRoleDir, 'mutable.default.md'), '保持自然简洁的对话风格。')

    const db = await getDatabase()
    db.run("UPDATE settings SET value = '   ' WHERE key = 'universeId'")
    db.run("UPDATE settings SET value = 'luffy' WHERE key = 'activeRoleId'")

    // 显式选择 default 恢复
    expect(await requestUniverseSwitch('default')).toMatchObject({ ok: true, universeId: 'default', roleId: 'luffy' })

    // 1. 主对话组装
    const assemble = await loadActiveAssembleInput()
    expect(assemble.pack.id).toBe('luffy')
    expect(assemble.pack.name).toBe('路飞')

    // 2. 同世界切到另一主角再切回 luffy（切回时触发暂停恢复补叙）
    expect(await requestSwitch('alt-hero')).toMatchObject({ ok: true })
    expect(await getActiveRoleId()).toBe('alt-hero')
    expect(await requestSwitch('luffy')).toMatchObject({ ok: true, catchupQueued: true })
    expect((await getCompanionRuntimeReadModel('luffy'))?.pausedAt).toBeNull()

    // 3. 模拟 luffy 处于暂停态后再次显式恢复补叙，确保 pausedAt 正常清零
    const pausedAt = Date.now() - 60_000
    await updateCompanionRuntimeLifecycle({ roleId: 'luffy', universeId: 'default', pausedAt, updatedAt: pausedAt })
    await recoverActiveCatchup()
    expect((await getCompanionRuntimeReadModel('luffy'))?.pausedAt).toBeNull()

    // 4. 生活引擎推进（tickActiveRole）
    const tick = await tickActiveRole(Date.now())
    expect(tick.roleId).toBe('luffy')
    expect(tick.paused).toBe(false)

    // 5. 主动找聊（triggerSpontaneousImpulse）
    const impulse = await triggerSpontaneousImpulse('luffy', Date.now(), {
      force: true,
      mockResponse: { impulseText: '显式绑定后的主动问候', contextHint: '回归测试' },
    })
    expect(impulse.triggered).toBe(true)
    expect(impulse.event?.toastMessage).toContain('路飞')
  })

  it('首次切换至缺少 initialState / routines 的共创或历史落盘世界观不崩溃且完整可用', async () => {
    // 1. 复现 v0.1.11 历史落盘：world.default.json 含 schemaVersion=1 但缺 initialState/routines/standingFacts，possessions 缺 kind
    const legacyWorldId = `legacy-advisor-${process.pid}-${Date.now()}`
    const legacyRoleId = `${legacyWorldId}-advisor`
    const legacyRoleDir = path.join(fixture.directory, 'universes', legacyWorldId, 'roles', legacyRoleId)
    await mkdir(legacyRoleDir, { recursive: true })
    await writeFile(path.join(fixture.directory, 'universes', legacyWorldId, 'manifest.json'), JSON.stringify({
      id: legacyWorldId,
      title: '清醒参谋',
      version: 1,
      protagonistIds: [legacyRoleId],
      castIds: [],
      defaultProtagonistId: legacyRoleId,
    }))
    await writeFile(path.join(legacyRoleDir, 'manifest.json'), JSON.stringify({
      id: legacyRoleId,
      name: '清醒参谋',
      description: '冷静务实的决策伙伴',
      canBeProtagonist: true,
    }))
    await writeFile(path.join(legacyRoleDir, 'protected.md'), '你是清醒参谋。')
    await writeFile(path.join(legacyRoleDir, 'mutable.default.md'), '保持客观清晰。')
    await writeFile(path.join(legacyRoleDir, 'profile.json'), JSON.stringify({
      schemaVersion: 1,
      origin: '上海 · 静安',
      occupation: '策略顾问',
      appearance: { overall: '利落沉稳', artStyle: '清透写实插画' },
    }))
    await writeFile(path.join(legacyRoleDir, 'world.default.json'), JSON.stringify({
      schemaVersion: 1,
      city: { id: 'shanghai', name: '上海', fictional: false, description: '现代都市', climate: '四季分明' },
      timezone: 'Asia/Shanghai',
      district: '静安',
      districtDescription: '安静街区',
      home: { shortName: '书房公寓', residence: '书房公寓', surroundings: '街区', interior: '书房', layout: '开间', view: '街景', sensoryDetails: [] },
      initialLocation: '书房公寓',
      mobility: { primary: '步行', alternatives: ['地铁'] },
      favoritePlaces: [{ id: 'place-1', name: '巷口咖啡馆', kind: 'cafe', distanceMinutes: 5, description: '安静' }],
      possessions: [{ id: 'item-1', name: '笔记本', category: 'tool', description: '随身笔记' }],
    }))

    const firstSwitch = await requestUniverseSwitch(legacyWorldId)
    expect(firstSwitch).toEqual({ ok: true, universeId: legacyWorldId, roleId: legacyRoleId, name: '清醒参谋' })
    expect(await getSetting('universeId')).toBe(legacyWorldId)
    expect(await getSetting('activeRoleId')).toBe(legacyRoleId)

    const runtime = await getCompanionRuntimeReadModel(legacyRoleId)
    expect(runtime).toMatchObject({ roleId: legacyRoleId, universeId: legacyWorldId, home: '书房公寓', currentLocation: '书房公寓', pausedAt: null })
    expect(runtime!.mood).toBeGreaterThan(0)
    expect(runtime!.energy).toBeGreaterThan(0)

    const active = await getActiveRole()
    expect(active.id).toBe(legacyRoleId)
    const assemble = await loadActiveAssembleInput()
    expect(assemble.pack.profile).toBeDefined()
    expect(formatRoleProfileForPrompt(assemble.pack.profile!)).toContain('策略顾问')
    expect(formatRoleWorldDefaultsForPrompt(assemble.pack.worldDefaults!)).toContain('书房公寓')
    expect(formatRoleWorldDefaultsForPrompt(assemble.pack.worldDefaults!)).toContain('约 5 分钟')
    await ensureStarterAssets(legacyRoleId, legacyWorldId)
    expect((await listAssets(legacyRoleId)).some(a => a.name === '笔记本')).toBe(true)

    // 2. 通过 publishCharacterDraft 新发布的草稿（按 SKILL.md 省略 initialState）自动补齐契约并可首次切换
    const publishedWorldId = `draft-advisor-${process.pid}-${Date.now()}`
    const draft = await saveCharacterDraft({
      action: 'create',
      universeId: publishedWorldId,
      title: '共创清醒参谋',
      roleId: 'advisor',
      roleName: '参谋',
      sections: {
        identity: '直指核心的策略伙伴。',
        worldDefaultsJson: JSON.stringify({
          city: { id: 'hangzhou', name: '杭州', fictional: false, description: '城市', climate: '湿润' },
          home: { shortName: '顶楼书房', residence: '顶楼书房' },
          favoritePlaces: [{ id: 'p1', name: '茶室', kind: 'cafe', distanceMinutes: 8, description: '喝茶' }],
          possessions: [{ id: 'k1', name: '钢笔', category: 'tool', description: '手写笔' }],
        }),
      },
    })
    await saveCharacterDraft({ action: 'submit_for_review', draftId: draft.id })
    const published = await publishCharacterDraft(draft.id)
    const secondSwitch = await requestUniverseSwitch(published.universeId)
    expect(secondSwitch).toMatchObject({ ok: true, universeId: published.universeId, roleId: published.roleId, name: '参谋' })
    const publishedWorld = loadRolePack(published.roleId, published.universeId).worldDefaults
    expect(publishedWorld?.initialState?.mood).toBeGreaterThan(0)
    expect(publishedWorld?.favoritePlaces?.[0]?.travelMinutes).toBe(8)
    expect(publishedWorld?.possessions?.[0]?.kind).toBe('symbolic-item')
  })
})
