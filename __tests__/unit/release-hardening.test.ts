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
})
