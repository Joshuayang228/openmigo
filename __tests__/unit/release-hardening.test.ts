import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getOsSandboxCapability } from '../../electron/main/sandbox/os-sandbox'
import { openNativeSqliteDatabase } from '../../electron/main/storage/native-sqlite-adapter'

const fixture = vi.hoisted(() => ({ dir: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.dir },
}))

import { closeDatabase } from '../../electron/main/storage/database'
import { createSession, getSessionMessagesPage, saveMessage } from '../../electron/main/storage/session-store'
import {
  acknowledgeRecoverableTurn,
  formatRecoverableTurnNotice,
  getRecoverableTurnSummary,
  recordAgentTurnStep,
  shouldAcknowledgeRecoveryOnCompletion,
  startAgentTurn,
  updateAgentTurn,
} from '../../electron/main/storage/agent-turn-ledger'

describe('Release hardening invariants', () => {
  beforeEach(() => {
    fixture.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openmigo-hardening-'))
  })

  afterEach(() => {
    closeDatabase()
    fs.rmSync(fixture.dir, { recursive: true, force: true })
  })

  it('getOsSandboxCapability 诚实区分 macOS / Linux / Windows 隔离等级', () => {
    const mac = getOsSandboxCapability('darwin', (p) => p === '/usr/bin/sandbox-exec')
    expect(mac.available).toBe(true)
    expect(mac.backend).toBe('macos-sandbox-exec')

    const linuxWithBwrap = getOsSandboxCapability('linux', (p) => p === '/usr/bin/bwrap')
    expect(linuxWithBwrap.available).toBe(true)
    expect(linuxWithBwrap.backend).toBe('linux-bwrap')

    const linuxNoBwrap = getOsSandboxCapability('linux', () => false)
    expect(linuxNoBwrap.available).toBe(false)
    expect(linuxNoBwrap.backend).toBe('app-guard-only')

    const win = getOsSandboxCapability('win32', () => true)
    expect(win.available).toBe(false)
    expect(win.backend).toBe('app-guard-only')
  })

  it('NativeStatementAdapter 通过流式游标逐行迭代并在 free 后正确释放', () => {
    const dbFile = path.join(fixture.dir, 'cursor.db')
    const db = openNativeSqliteDatabase(dbFile)
    try {
      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT)')
      for (let i = 1; i <= 5; i++) {
        db.run('INSERT INTO items (id, label) VALUES (?, ?)', [i, `item-${i}`])
      }
      const stmt = db.prepare('SELECT id, label FROM items ORDER BY id ASC')
      const seen: number[] = []
      while (stmt.step()) {
        const row = stmt.getAsObject()
        seen.push(Number(row.id))
        if (seen.length === 2) break // 提前中断游标，验证 free() 不会锁库
      }
      stmt.free()
      expect(seen).toEqual([1, 2])
      // 提前中断后仍可正常写入
      db.run('INSERT INTO items (id, label) VALUES (?, ?)', [6, 'item-6'])
      const count = db.exec('SELECT COUNT(*) FROM items')[0]?.values[0]?.[0]
      expect(count).toBe(6)
    } finally {
      db.close()
    }
  })

  it('getSessionMessagesPage 按 sort_order 倒序分页并返回正序切片与 hasMore 标记', async () => {
    const session = await createSession('分页测试', 'luffy')
    for (let i = 1; i <= 7; i++) {
      await saveMessage(session.id, {
        id: `m-${i}`,
        role: i % 2 === 1 ? 'user' : 'assistant',
        content: `消息 ${i}`,
        timestamp: 1000 + i,
      })
    }

    const p1 = await getSessionMessagesPage(session.id, { limit: 3 })
    expect(p1.messages.map((m) => m.id)).toEqual(['m-5', 'm-6', 'm-7'])
    expect(p1.hasMore).toBe(true)
    expect(p1.oldestSortOrder).not.toBeNull()

    const p2 = await getSessionMessagesPage(session.id, { limit: 3, beforeSortOrder: p1.oldestSortOrder! })
    expect(p2.messages.map((m) => m.id)).toEqual(['m-2', 'm-3', 'm-4'])
    expect(p2.hasMore).toBe(true)

    const p3 = await getSessionMessagesPage(session.id, { limit: 3, beforeSortOrder: p2.oldestSortOrder! })
    expect(p3.messages.map((m) => m.id)).toEqual(['m-1'])
    expect(p3.hasMore).toBe(false)
  })

  it('写入成功但 Step 结果落账失败（Turn=needs_recovery + Step=executing）仍被恢复摘要捕获', async () => {
    const session = await createSession('恢复一致测试', 'luffy')
    await startAgentTurn({ turnId: 'turn-write-gap', sessionId: session.id, model: 'test-model', requestFingerprint: 'u-1' })
    await recordAgentTurnStep({
      stepId: 'step-write-1',
      turnId: 'turn-write-gap',
      sessionId: session.id,
      stepIndex: 1,
      toolCallId: 'tc-1',
      toolName: 'file_write',
      isReadOnly: false,
      status: 'executing',
    })
    // 模拟工具执行完但 updateAgentTurnStep 落账失败，Runtime 将 Turn 标记为 needs_recovery
    await updateAgentTurn('turn-write-gap', { status: 'needs_recovery', terminalReason: 'completed' })

    const summary = await getRecoverableTurnSummary(session.id)
    expect(summary).not.toBeNull()
    expect(summary!.needsVerificationSteps.map((s) => s.toolName)).toEqual(['file_write'])
    expect(formatRecoverableTurnNotice(summary!)).toContain('file_write')
  })

  it('未决写入恢复：读无关文件或闲聊不关闭，回复落盘失败不关闭，仅明确放弃/核实后才关闭', async () => {
    const session = await createSession('恢复核销边界测试', 'luffy')
    await startAgentTurn({ turnId: 'turn-unverified', sessionId: session.id, model: 'test-model', requestFingerprint: 'u-2' })
    await recordAgentTurnStep({
      stepId: 'step-write-2',
      turnId: 'turn-unverified',
      sessionId: session.id,
      stepIndex: 1,
      toolCallId: 'tc-2',
      toolName: 'file_edit',
      isReadOnly: false,
      status: 'executing',
    })
    await updateAgentTurn('turn-unverified', { status: 'needs_recovery', terminalReason: 'aborted' })

    // 1. 用户读取无关文件或闲聊（即使回复已落盘）也不允许关闭
    expect(shouldAcknowledgeRecoveryOnCompletion({
      hasUnverifiedWrites: true,
      userMessageContent: '帮我读一下 B.md 的内容',
      replyPersisted: true,
      hasUnconfirmedWriteSideEffect: false,
    })).toBe(false)
    expect(shouldAcknowledgeRecoveryOnCompletion({
      hasUnverifiedWrites: true,
      userMessageContent: '算了，今天不出门了',
      replyPersisted: true,
      hasUnconfirmedWriteSideEffect: false,
    })).toBe(false)

    // 2. 回复持久化失败时（即使明确放弃）也不允许关闭
    expect(shouldAcknowledgeRecoveryOnCompletion({
      hasUnverifiedWrites: true,
      userMessageContent: '放弃恢复吧',
      replyPersisted: false,
      hasUnconfirmedWriteSideEffect: false,
    })).toBe(false)

    // 3. 用户明确放弃恢复且回复已落盘 -> 允许关闭并实际核销
    expect(shouldAcknowledgeRecoveryOnCompletion({
      hasUnverifiedWrites: true,
      userMessageContent: '已核实恢复，继续后面的任务',
      replyPersisted: true,
      hasUnconfirmedWriteSideEffect: false,
    })).toBe(true)

    await acknowledgeRecoverableTurn('turn-unverified')
    expect(await getRecoverableTurnSummary(session.id)).toBeNull()
  })
})
