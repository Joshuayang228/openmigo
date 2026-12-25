import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _resetDatabaseForTests, getDatabase } from '../../electron/main/storage/database'
import { getSetting, setSetting } from '../../electron/main/storage/settings-store'
import { createSession, forkSession, getSession, saveMessage } from '../../electron/main/storage/session-store'
import { appendCompanionDomainEvent } from '../../electron/main/companion/core/events/domain-events'
import { enqueueCompanionOutbox } from '../../electron/main/companion/core/outbox/outbox'
import { COMPANION_FOLLOWUP } from '../../electron/main/companion/core/outbox/followup-kinds'
import { ToolRegistry } from '../../electron/main/tools/registry'
import type { AgentStreamEvent } from '../../src/shared/types'

const fixture = vi.hoisted(() => ({
  directory: '',
  ipcHandlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  saveDialogPath: '',
}))

vi.mock('electron', () => ({
  app: { getPath: () => fixture.directory },
  BrowserWindow: {
    getAllWindows: () => [],
    fromWebContents: () => null,
    getFocusedWindow: () => null,
  },
  dialog: {
    showSaveDialog: vi.fn(async () => ({ canceled: false, filePath: fixture.saveDialogPath })),
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
  },
  shell: { showItemInFolder: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
}))

vi.mock('../../electron/main/ipc/ipc-security', () => ({
  registerSecureIpcHandler: (channel: string, handler: (event: unknown, ...args: unknown[]) => Promise<unknown>) => {
    fixture.ipcHandlers.set(channel, handler)
  },
}))

vi.mock('../../electron/main/companion/streaming-gate', () => ({
  isStreamingActive: () => false,
  registerStreamingProbe: () => {},
}))

const {
  getRoleVisuals,
  requestUniverseSwitch,
} = await import('../../electron/main/companion/orchestrator')
const { registerCompanionIPC } = await import('../../electron/main/ipc/companion')
const { recoverCompanionFollowups } = await import('../../electron/main/companion/application/companion-followups')
const { publishCompanionMoment } = await import('../../electron/main/companion/application/publish-moment')
const { createPersonaDomain } = await import('../../electron/main/agent-host/builtin-domains')
const { companionReadWorldTool } = await import('../../electron/main/tools/builtins/companion-life')
const { broadcastCompanionVisualsUpdated } = await import('../../electron/main/companion/adapters/media-broadcast')
const { replanRemainingSlots } = await import('../../electron/main/companion/life/replan')
const { triggerGiftKeepsake, listKeepsakes } = await import('../../electron/main/companion/growth/relationship-keepsake')
const { sendGiftToCompanion, recordGiftFromChat, listReceivedGifts } = await import('../../electron/main/companion/life/gifting')
const { triggerInnerThought } = await import('../../electron/main/companion/life/inner-thoughts')
const { triggerNightlyReflection } = await import('../../electron/main/companion/life/nightly-reflection')
const { checkAndTriggerHostCare, getRecentHostCareContext } = await import('../../electron/main/companion/life/host-presence')
const { insertMoment, insertMomentUserInteraction, listMomentUserInteractions } = await import('../../electron/main/companion/core/persistence/life-repository')
const { recoverDelayedMomentReplies, addMomentCommentForRole } = await import('../../electron/main/companion/life/moments')
const { runtime } = await import('../../electron/main/agent/runtime')
const loop = await import('../../electron/main/agent/loop')
const budget = await import('../../electron/main/agent/token-budget')
const llmModule = await import('../../electron/main/llm/index')
const auxConfigModule = await import('../../electron/main/llm/aux-config')

async function createConflictingOtherWorld(): Promise<void> {
  const world = path.join(fixture.directory, 'universes', 'other')
  const role = path.join(world, 'roles', 'luffy')
  await mkdir(role, { recursive: true })
  await writeFile(
    path.join(world, 'manifest.json'),
    JSON.stringify({
      id: 'other',
      title: '异界冲突测试',
      version: 1,
      defaultProtagonistId: 'luffy',
      protagonistIds: ['luffy'],
    }),
  )
  await writeFile(
    path.join(role, 'manifest.json'),
    JSON.stringify({
      id: 'luffy',
      name: '异界路飞',
      description: '冲突测试用同名角色',
      canBeProtagonist: true,
    }),
  )
  await writeFile(path.join(role, 'protected.md'), '你是异界路飞。')
  await writeFile(path.join(role, 'mutable.default.md'), '异界测试。')
}

describe('settings 空字符串与同名角色跨世界作用域回归', () => {
  beforeEach(async () => {
    _resetDatabaseForTests()
    fixture.directory = await mkdtemp(path.join(tmpdir(), 'universe-scope-reg-'))
    fixture.ipcHandlers.clear()
    fixture.saveDialogPath = path.join(fixture.directory, 'exported-luffy.zip')
    registerCompanionIPC()
    await setSetting('universeId', 'default')
    await setSetting('activeRoleId', 'luffy')
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    _resetDatabaseForTests()
    await rm(fixture.directory, { recursive: true, force: true })
  })

  it('回归 1：settings 显式空串时，createSession / forkSession 写入非空默认主角且不污染 settings，Outbox 恢复正常投递', async () => {
    const db = await getDatabase()
    await setSetting('activeRoleId', '')
    await setSetting('universeId', '')

    // 1a. createSession 不得写入空 role_id
    const created = await createSession()
    expect(created.roleId).toBe('luffy')
    const loaded = await getSession(created.id)
    expect(loaded?.roleId).toBe('luffy')
    // 只读解析不回写 settings 表
    expect(await getSetting('activeRoleId')).toBe('')
    expect(await getSetting('universeId')).toBe('')

    // 1b. forkSession 遇到空 role_id 源会话时，落库非空默认主角
    db.run("UPDATE sessions SET role_id = '' WHERE id = ?", [created.id])
    await saveMessage(created.id, { id: 'msg-1', role: 'user', content: '你好', timestamp: Date.now() })
    const forked = await forkSession(created.id, 'msg-1')
    expect(forked.roleId).toBe('luffy')
    expect((await getSession(forked.id))?.roleId).toBe('luffy')

    // 1c. recoverCompanionFollowups 与 recoverDelayedMomentReplies 在空串 / 空白 settings 下能正常领取并投递
    db.run("UPDATE settings SET value = '   ' WHERE key = 'universeId'")
    const now = Date.now()
    const moment = await insertMoment({
      id: 'moment-empty-settings-1',
      roleId: 'luffy',
      eventId: 'event-empty-settings-1',
      publishedAt: now - 10_000,
      text: '刚晒完太阳。',
    })
    const parentComment = await insertMomentUserInteraction({
      momentId: moment!.id,
      roleId: 'luffy',
      kind: 'comment',
      actorId: 'user',
      actorType: 'user',
      actorName: '我',
      text: '听起来真惬意',
      createdAt: now - 5_000,
    })
    const delayedEvent = await appendCompanionDomainEvent({
      roleId: 'luffy',
      universeId: 'default',
      type: 'moment_comment_reply_scheduled',
      sourceType: 'moment_comment',
      sourceId: parentComment.id,
      causationId: parentComment.id,
      correlationId: parentComment.id,
      idempotencyKey: `delayed-empty-test:${parentComment.id}`,
      occurredAt: now - 4_000,
      payload: { momentId: moment!.id },
      schemaVersion: 1,
    })
    await enqueueCompanionOutbox({
      roleId: 'luffy',
      eventId: delayedEvent.id,
      kind: COMPANION_FOLLOWUP.momentDelayedReply,
      dedupeKey: `${COMPANION_FOLLOWUP.momentDelayedReply}:${delayedEvent.id}`,
      payload: {
        momentId: moment!.id,
        roleId: 'luffy',
        responderId: 'luffy',
        responderName: '路飞',
        actorType: 'protagonist',
        parentInteractionId: parentComment.id,
        reply: '是啊！海风特别舒服！',
        occurredAt: now - 1_000,
      },
      availableAt: now - 1_000,
    })

    const cultureEvent = await appendCompanionDomainEvent({
      roleId: 'luffy',
      universeId: 'default',
      type: 'culture_experience_completed',
      sourceType: 'chat_resonance',
      sourceId: 'res-empty-1',
      causationId: 'res-empty-1',
      correlationId: 'res-empty-1',
      idempotencyKey: 'culture-empty-test:res-empty-1',
      occurredAt: now - 2_000,
      payload: { targetName: '航海日志' },
      schemaVersion: 1,
    })
    await enqueueCompanionOutbox({
      roleId: 'luffy',
      eventId: cultureEvent.id,
      kind: COMPANION_FOLLOWUP.cultureKeepsake,
      dedupeKey: `${COMPANION_FOLLOWUP.cultureKeepsake}:${cultureEvent.id}`,
      payload: { keepsakeKey: 'straw-hat-ribbon' },
      availableAt: now - 1_000,
    })

    const reflectionEvent = await appendCompanionDomainEvent({
      roleId: 'luffy',
      universeId: 'default',
      type: 'conversation_turn_completed',
      sourceType: 'chat_message',
      sourceId: 'assistant-msg-empty-1',
      causationId: 'assistant-msg-empty-1',
      correlationId: 'assistant-msg-empty-1',
      idempotencyKey: 'reflection-empty-test:assistant-msg-empty-1',
      occurredAt: now - 2_000,
      payload: { sessionId: created.id },
      schemaVersion: 1,
    })
    await enqueueCompanionOutbox({
      roleId: 'luffy',
      eventId: reflectionEvent.id,
      kind: COMPANION_FOLLOWUP.personaReflection,
      dedupeKey: `${COMPANION_FOLLOWUP.personaReflection}:${reflectionEvent.id}`,
      payload: {},
      availableAt: now - 1_000,
    })

    await recoverDelayedMomentReplies()
    const interactionsAfterDelay = await listMomentUserInteractions('luffy')
    expect(interactionsAfterDelay.some(item => item.parentInteractionId === parentComment.id && item.actorType === 'protagonist')).toBe(true)

    await recoverCompanionFollowups()
    const outboxStatuses = db.exec(
      'SELECT kind, status FROM companion_outbox WHERE kind IN (?, ?, ?)',
      [COMPANION_FOLLOWUP.momentDelayedReply, COMPANION_FOLLOWUP.cultureKeepsake, COMPANION_FOLLOWUP.personaReflection],
    )[0]?.values ?? []
    expect(outboxStatuses).toEqual(expect.arrayContaining([
      [COMPANION_FOLLOWUP.momentDelayedReply, 'delivered'],
      [COMPANION_FOLLOWUP.cultureKeepsake, 'delivered'],
      [COMPANION_FOLLOWUP.personaReflection, 'delivered'],
    ]))
  })

  it('回归 3：空 universeId + 空/无效 activeRoleId + 重名默认主角时，runtime.chat 与带 roleId 的只读/导出 IPC 稳定解析到 default 且零回写', async () => {
    await createConflictingOtherWorld()
    const db = await getDatabase()
    db.run("UPDATE settings SET value = '   ' WHERE key = 'universeId'")
    db.run("UPDATE settings SET value = '' WHERE key = 'activeRoleId'")

    // 3a. 带显式 roleId='luffy' 的只读与导出 IPC
    const getVisuals = fixture.ipcHandlers.get('companion:get-role-visuals')!
    const getMutable = fixture.ipcHandlers.get('companion:get-mutable')!
    const exportPack = fixture.ipcHandlers.get('companion:export-role-pack')!

    expect((await getRoleVisuals('luffy')).roleName).toBe('路飞')
    expect((await getVisuals({}, 'luffy') as { roleName: string }).roleName).toBe('路飞')
    expect((await getMutable({}, 'luffy') as { roleId: string; body: string }).roleId).toBe('luffy')
    expect(await exportPack({ sender: {} }, 'luffy')).toMatchObject({ ok: true })

    // 3b. 真实非 headless runtime.chat()
    vi.spyOn(runtime, 'getLLMConfig').mockResolvedValue({ apiKey: 'test', baseUrl: 'https://example.test/v1', model: 'fixture' })
    vi.spyOn(budget, 'checkBudget').mockResolvedValue({ allowed: true })
    vi.spyOn(loop, 'agentLoop').mockImplementation(async function* () {
      yield { type: 'text', content: '嗨！' }
      yield { type: 'done', reason: 'stop' }
    })

    const session = await createSession()
    expect(session.roleId).toBe('luffy')
    const events: AgentStreamEvent[] = []
    for await (const event of runtime.chat(
      session.id,
      { id: 'u-1', role: 'user', content: '你好呀', timestamp: Date.now() },
      new ToolRegistry(),
    )) {
      events.push(event)
    }
    expect(events.some(e => e.type === 'error')).toBe(false)
    expect(events.some(e => e.type === 'done' && e.reason === 'stop')).toBe(true)

    // 零回写校验
    expect(await getSetting('activeRoleId')).toBe('')
    expect(await getSetting('universeId')).toBe('   ')

    // 3c. 无效旧角色 + 空世界观同样稳定解析到 default
    db.run("UPDATE settings SET value = 'legacy-missing-role' WHERE key = 'activeRoleId'")
    expect((await getVisuals({}, 'luffy') as { roleName: string }).roleName).toBe('路飞')
    expect((await getMutable({}, 'luffy') as { roleId: string }).roleId).toBe('luffy')
    expect(await exportPack({ sender: {} }, 'luffy')).toMatchObject({ ok: true })
    expect(await getSetting('activeRoleId')).toBe('legacy-missing-role')

    // 3d. 负例：activeRoleId='luffy' 且 universeId='   ' 时仍严格抛出 UniverseConflictError
    db.run("UPDATE settings SET value = 'luffy' WHERE key = 'activeRoleId'")
    await expect(getVisuals({}, 'luffy')).rejects.toThrow('世界观冲突')
    await expect(getMutable({}, 'luffy')).rejects.toThrow('世界观冲突')
  // 本用例包含两次完整 luffy 角色包 ZIP 导出（空闲态即耗时 ~4.3s），并发全量单测下需放宽超时避免 5s 默认阈值误报。
  }, 15_000)

  it('回归 2：显式选定 default 后，重名角色在工具、IPC 评论回复、信物、赠礼与生活子模块全链路不抛 UniverseConflictError', async () => {
    await createConflictingOtherWorld()
    const db = await getDatabase()
    db.run("UPDATE settings SET value = '   ' WHERE key = 'universeId'")
    db.run("UPDATE settings SET value = 'luffy' WHERE key = 'activeRoleId'")
    expect(await requestUniverseSwitch('default')).toMatchObject({ ok: true, universeId: 'default', roleId: 'luffy' })

    // 2a. publishCompanionMoment（companion_post_moment 工具路径）
    const momentOut = await publishCompanionMoment(
      { text: '今天甲板上阳光很好！', activity: '晒太阳', participantIds: ['zoro'] },
      { roleId: 'luffy' },
    )
    expect(momentOut).toContain('已发布朋友圈')

    // 2b. companion_read_world(contacts)
    const contactsRaw = await companionReadWorldTool.execute(
      { view: 'contacts' },
      { roleId: 'luffy' },
    )
    expect(typeof contactsRaw === 'string' ? JSON.parse(contactsRaw).roleId : JSON.parse(contactsRaw.content).roleId).toBe('luffy')

    // 2b2. broadcastCompanionVisualsUpdated 透传 universeId
    expect(broadcastCompanionVisualsUpdated('luffy', 'default')).toBe(0)

    // 2c. persona.read capability
    const personaDomain = createPersonaDomain()
    const personaRead = personaDomain.capabilities.find(c => c.key === 'persona.read')!
    const personaResult = await personaRead.invoke({}, { roleId: 'luffy', traceId: 't1', runId: 'r1' }) as { name: string }
    expect(personaResult.name).toBe('路飞')

    // 2d. companion:add-moment-comment 自主回复路径不再吞掉 UniverseConflictError
    const moments = db.exec("SELECT id FROM companion_moments WHERE role_id = 'luffy' LIMIT 1")[0]?.values
    const momentId = String(moments?.[0]?.[0])
    vi.spyOn(llmModule, 'chatComplete').mockResolvedValue(JSON.stringify({
      shouldReply: true,
      actorType: 'protagonist',
      responderId: 'luffy',
      responderName: '路飞',
      reply: '哈哈一起晒太阳！',
      delaySeconds: 0,
    }))
    vi.spyOn(auxConfigModule, 'loadAuxLLMConfig').mockResolvedValue({
      apiKey: 'test-key',
      baseUrl: 'https://example.test/v1',
      model: 'fixture-aux',
    })
    const addCommentHandler = fixture.ipcHandlers.get('companion:add-moment-comment')!
    const commentRes = await addCommentHandler({}, momentId, '我也想晒太阳！') as { ok: boolean }
    expect(commentRes.ok).toBe(true)
    const afterComment = await listMomentUserInteractions('luffy')
    expect(afterComment.some(i => i.actorType === 'protagonist' && i.text.includes('一起晒太阳'))).toBe(true)

    // 2e. 信物与赠礼
    const keepsake = await triggerGiftKeepsake('luffy', undefined, '测试纪念', Date.now(), {
      mockResponse: { giftSpeech: '这个送你！', celebrationTitle: '纪念信物' },
    })
    expect(keepsake).not.toBeNull()
    expect((await listKeepsakes('luffy')).length).toBeGreaterThan(0)

    const sentGift = await sendGiftToCompanion('luffy', 'bone-meat', '吃顿好的', {
      mockResponse: { reactionText: '太棒了是肉！' },
    })
    expect(sentGift.roleId).toBe('luffy')
    const chatGift = await recordGiftFromChat({ roleId: 'luffy', giftName: '小贝壳' })
    expect(chatGift.roleId).toBe('luffy')
    expect((await listReceivedGifts('luffy')).length).toBeGreaterThan(0)

    // 2f. 生活子模块：inner-thoughts / nightly-reflection / host-presence
    const thought = await triggerInnerThought('luffy', '测试独白', Date.now(), {
      mockResponse: { title: '甲板夜景', content: '星星真亮。' },
    })
    expect(thought).not.toBeNull()

    const nightly = await triggerNightlyReflection('luffy', Date.now(), { force: true })
    expect(nightly).not.toBeNull()

    const care = await checkAndTriggerHostCare('luffy', Date.now(), 'fatigue_break')
    expect(care).not.toBeNull()
    expect(await getRecentHostCareContext('luffy')).toBeNull()

    const replan = await replanRemainingSlots('luffy', { trigger: 'manual', reason: '回归测试', now: Date.now(), preferLlm: true })
    expect(replan.ok).toBe(true)
  })
})
