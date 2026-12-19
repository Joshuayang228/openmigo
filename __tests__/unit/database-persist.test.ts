/**
 * 原生 SQLite 提交与 schema 迁移单元测试
 *
 * 覆盖：跨连接可见性、重开恢复、幂等加列、schema_version 迁移。
 * 不启动 Electron（不测 getDatabase 单例路径）。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import initSqlJs from 'sql.js'
import { openNativeSqliteDatabase } from '../../electron/main/storage/native-sqlite-adapter'

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
}))

vi.mock('../../electron/main/utils/logger', () => ({
  createLogger: () => ({
    info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(),
  }),
}))

const {
  SCHEMA_VERSION,
  addColumnIfMissing,
  getSchemaVersion,
  hasColumn,
  runMigrations,
} = await import('../../electron/main/storage/database')

describe('原生 SQLite 持久化', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-db-'))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  for (const finish of ['COMMIT', 'ROLLBACK'] as const) {
    it.each([
      { change: 'INSERT INTO probe VALUES (2)', expected: [[1], [2]] },
      { change: 'UPDATE probe SET value=2', expected: [[2]] },
      { change: 'DELETE FROM probe', expected: [] },
    ])(finish + ' 后独立读连接与重开结果一致 $change', ({ change, expected }) => {
      const filePath = path.join(tmpDir, 'test.db')
      const writer = openNativeSqliteDatabase(filePath)
      const readRows = () => {
        const reader = openNativeSqliteDatabase(filePath, { readOnly: true })
        try {
          return reader.exec('SELECT value FROM probe ORDER BY value')[0]?.values ?? []
        } finally { reader.close() }
      }
      const finalRows = finish === 'COMMIT' ? expected : [[1]]
      try {
        writer.run('CREATE TABLE probe(value INTEGER PRIMARY KEY)')
        writer.run('INSERT INTO probe VALUES (1)')
        writer.run('BEGIN')
        writer.run(change)
        expect(readRows()).toEqual([[1]])
        writer.run(finish)
        expect(readRows()).toEqual(finalRows)
      } finally { writer.close() }
      expect(readRows()).toEqual(finalRows)
    })
  }
})

describe('schema migration', () => {
  let db: import('sql.js').Database

  beforeEach(async () => {
    const SQL = await initSqlJs()
    db = new SQL.Database()
    db.run(`
      CREATE TABLE meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `)
    // 模拟旧库：sessions 无 token 列
    db.run(`
      CREATE TABLE sessions (
        id          TEXT PRIMARY KEY,
        title       TEXT NOT NULL DEFAULT '新对话',
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      )
    `)
  })

  it('旧库 v0 迁移后到达 SCHEMA_VERSION，并补上 token 列', () => {
    expect(getSchemaVersion(db)).toBe(0)
    expect(hasColumn(db, 'sessions', 'total_prompt_tokens')).toBe(false)

    runMigrations(db)

    expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION)
    expect(hasColumn(db, 'sessions', 'total_prompt_tokens')).toBe(true)
    expect(hasColumn(db, 'sessions', 'total_completion_tokens')).toBe(true)
    const tables = db.exec(
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND name IN ('agent_asset_usage', 'llm_debug_logs', 'llm_debug_subagent_sessions', 'persona_eval_human_reviews')
       ORDER BY name`,
    )[0]?.values.map((row) => row[0])
    expect(tables).toEqual(['agent_asset_usage', 'llm_debug_logs', 'llm_debug_subagent_sessions', 'persona_eval_human_reviews'])
  })

  it('重复跑 migration 幂等', () => {
    runMigrations(db)
    runMigrations(db)
    expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION)
  })

  it('addColumnIfMissing 对已存在列不报错', () => {
    addColumnIfMissing(db, 'sessions', 'total_prompt_tokens', 'INTEGER NOT NULL DEFAULT 0')
    addColumnIfMissing(db, 'sessions', 'total_prompt_tokens', 'INTEGER NOT NULL DEFAULT 0')
    expect(hasColumn(db, 'sessions', 'total_prompt_tokens')).toBe(true)
  })
})
