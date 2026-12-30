import { beforeEach, describe, expect, it, vi } from 'vitest'
import initSqlJs, { type Database } from 'sql.js'

let testDb: Database

vi.mock('../../electron/main/storage/database', () => ({
  getDatabase: async () => testDb,
  withDatabaseTransaction: async <T>(fn: (db: Database) => T | Promise<T>) => fn(testDb),
}))

vi.mock('../../electron/main/companion/core/scope', () => ({
  resolveActiveCompanionScope: () => ({ roleId: 'lin', universeId: 'default' }),
}))

vi.mock('../../electron/main/storage/llm-debug-store', () => ({
  llmDebugStore: { deleteBySession: vi.fn() },
}))

import {
  appendSessionMessages,
  createSession,
  forkSession,
  getSession,
} from '../../electron/main/storage/session-store'

describe('session-store display_meta SQLite 持久化与旧库兼容', () => {
  beforeEach(async () => {
    const SQL = await initSqlJs()
    testDb = new SQL.Database()
    // 模拟旧数据库：messages 表尚无 display_meta 列
    testDb.run(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '新对话',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        total_prompt_tokens INTEGER NOT NULL DEFAULT 0,
        total_completion_tokens INTEGER NOT NULL DEFAULT 0,
        role_id TEXT NOT NULL DEFAULT '',
        session_kind TEXT NOT NULL DEFAULT 'main',
        parent_session_id TEXT
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        tool_calls TEXT,
        tool_call_id TEXT,
        images TEXT,
        generated_images TEXT,
        created_at INTEGER NOT NULL,
        sort_order INTEGER NOT NULL
      );
    `)
  })

  it('旧库自动补列并完整持久化/读取/分支复制 displayMeta，旧消息缺省为 undefined 且坏 JSON 不崩溃', async () => {
    const session = await createSession('lin')
    const now = Date.now()

    await appendSessionMessages(session.id, [
      {
        id: 'u-1',
        role: 'user',
        content: '整理周报',
        timestamp: now,
      },
      {
        id: 'a-legacy',
        role: 'assistant',
        content: '旧版历史回复',
        timestamp: now + 1,
      },
      {
        id: 'a-meta',
        role: 'assistant',
        content: '新版带实际用量回复',
        timestamp: now + 2,
        displayMeta: {
          model: 'deepseek-reasoner',
          elapsedMs: 4200,
          usage: { promptTokens: 1280, completionTokens: 320 },
          reasoning: '先读取本周笔记，再整理周报。',
        },
      },
    ])

    // 注入一条坏 JSON 的 display_meta 验证读取降级安全
    testDb.run(
      `INSERT INTO messages (id, session_id, role, content, created_at, sort_order, display_meta)
       VALUES (?, ?, 'assistant', ?, ?, 99, '{bad-json')`,
      ['a-corrupt', session.id, '坏元数据回复', now + 3],
    )

    const reloaded = await getSession(session.id)
    expect(reloaded).not.toBeNull()
    expect(reloaded!.messages).toHaveLength(4)
    expect(reloaded!.messages[1].displayMeta).toBeUndefined()
    expect(reloaded!.messages[2].displayMeta).toEqual({
      model: 'deepseek-reasoner',
      elapsedMs: 4200,
      usage: { promptTokens: 1280, completionTokens: 320 },
      reasoning: '先读取本周笔记，再整理周报。',
    })
    expect(reloaded!.messages[3].displayMeta).toBeUndefined()

    const forked = await forkSession(session.id, 'a-meta')
    expect(forked).not.toBeNull()
    const forkedLoaded = await getSession(forked!.id)
    expect(forkedLoaded!.messages[2].displayMeta).toEqual({
      model: 'deepseek-reasoner',
      elapsedMs: 4200,
      usage: { promptTokens: 1280, completionTokens: 320 },
      reasoning: '先读取本周笔记，再整理周报。',
    })
  })
})
