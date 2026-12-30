import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { getDatabase, withDatabaseTransaction } from './database'
import { createLogger } from '../utils/logger'
import { resolveActiveCompanionScope } from '../companion/core/scope'
import { llmDebugStore } from './llm-debug-store'
import type { ChatMessage, ChatSession, SessionKind, SessionMessagesPage } from '../../../src/shared/types'

const log = createLogger('SessionStore')

export interface SessionSummary {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  messageCount: number
  roleId: string
  sessionKind: SessionKind
  parentSessionId?: string
}

function readSessionKind(raw: unknown): SessionKind {
  if (raw === 'summon' || raw === 'workspace') return raw
  return 'main'
}

/**
 * 保证旧数据库和轻量测试数据库具备会话层新增字段。
 *
 * 背景：工作区侧聊和召唤会话新增了父会话归属，旧用户库以及只创建最小 sessions 表的恢复路径可能还没有该列。
 * 设计意图：在会话写入入口做幂等补列，避免把迁移时序要求泄漏给每个调用方，也不回退为丢失父子关系的旧 INSERT。
 * 关键约束：只允许补充 nullable / 有默认值的结构字段，不能删除或重写已有会话数据。
 */
async function ensureSessionColumns(): Promise<void> {
  const db = await getDatabase()
  db.run(`
    CREATE TABLE IF NOT EXISTS sessions (
      id                       TEXT PRIMARY KEY,
      title                    TEXT NOT NULL DEFAULT '新对话',
      created_at               INTEGER NOT NULL,
      updated_at               INTEGER NOT NULL,
      total_prompt_tokens      INTEGER NOT NULL DEFAULT 0,
      total_completion_tokens  INTEGER NOT NULL DEFAULT 0,
      role_id                  TEXT NOT NULL DEFAULT '',
      session_kind             TEXT NOT NULL DEFAULT 'main',
      parent_session_id        TEXT
    );
    CREATE TABLE IF NOT EXISTS messages (
      id               TEXT PRIMARY KEY,
      session_id       TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      role             TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'system', 'tool')),
      content          TEXT NOT NULL,
      tool_calls       TEXT,
      tool_call_id     TEXT,
      images           TEXT,
      generated_images TEXT,
      created_at       INTEGER NOT NULL,
      sort_order       INTEGER NOT NULL
    );
  `)
  const stmt = db.prepare('PRAGMA table_info(sessions)')
  const columns = new Set<string>()
  try {
    while (stmt.step()) {
      const row = stmt.getAsObject() as { name?: unknown }
      if (typeof row.name === 'string') columns.add(row.name)
    }
  } finally {
    stmt.free()
  }
  if (!columns.has('parent_session_id')) db.run('ALTER TABLE sessions ADD COLUMN parent_session_id TEXT')
  if (!columns.has('session_kind')) db.run("ALTER TABLE sessions ADD COLUMN session_kind TEXT NOT NULL DEFAULT 'main'")
  if (!columns.has('turn_context_snapshot')) db.run('ALTER TABLE sessions ADD COLUMN turn_context_snapshot TEXT')
  if (!columns.has('compact_boundary')) db.run('ALTER TABLE sessions ADD COLUMN compact_boundary TEXT')

  const msgInfoStmt = db.prepare('PRAGMA table_info(messages)')
  const msgColumns = new Set<string>()
  try {
    while (msgInfoStmt.step()) {
      const row = msgInfoStmt.getAsObject() as { name?: unknown }
      if (typeof row.name === 'string') msgColumns.add(row.name)
    }
  } finally {
    msgInfoStmt.free()
  }
  if (!msgColumns.has('images')) db.run('ALTER TABLE messages ADD COLUMN images TEXT')
  if (!msgColumns.has('generated_images')) db.run('ALTER TABLE messages ADD COLUMN generated_images TEXT')
  if (!msgColumns.has('system_reminder')) db.run('ALTER TABLE messages ADD COLUMN system_reminder TEXT')
  if (!msgColumns.has('display_meta')) db.run('ALTER TABLE messages ADD COLUMN display_meta TEXT')
}

// ── 会话 CRUD ──

export async function createSession(
  roleId?: string,
  opts?: { title?: string; sessionKind?: SessionKind; parentSessionId?: string },
): Promise<ChatSession> {
  const db = await getDatabase()
  await ensureSessionColumns()
  const id = randomUUID()
  const now = Date.now()
  const explicitRoleId = roleId?.trim()
  const resolvedRoleId = explicitRoleId || (await resolveActiveCompanionScope()).roleId
  const sessionKind: SessionKind = opts?.sessionKind === 'summon' || opts?.sessionKind === 'workspace'
    ? opts.sessionKind
    : 'main'
  const title = (opts?.title?.trim() || '新对话')
  const parentSessionId = opts?.parentSessionId || null

  db.run(
    `INSERT INTO sessions (id, title, created_at, updated_at, role_id, session_kind, parent_session_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [id, title, now, now, resolvedRoleId, sessionKind, parentSessionId],
  )

  log.info('Session created', { id, roleId: resolvedRoleId, sessionKind, parentSessionId })
  return { id, messages: [], createdAt: now, roleId: resolvedRoleId, sessionKind, parentSessionId: parentSessionId || undefined }
}

/**
 * 获取或创建特定主会话绑定的工作区侧聊会话
 * 1. 同一主会话下的工作区讨论持久留存，关闭/折叠或切换时不销毁；
 * 2. 若已有历史消息直接复用返回；
 * 3. 若无历史则自动创建并建立 parentSessionId 绑定。
 */
export async function getOrCreateWorkspaceSession(
  parentSessionId?: string,
  roleId?: string,
): Promise<ChatSession> {
  const db = await getDatabase()
  if (parentSessionId) {
    const stmt = db.prepare(`
      SELECT id FROM sessions
      WHERE session_kind = 'workspace' AND parent_session_id = ?
      ORDER BY updated_at DESC LIMIT 1
    `)
    let existingId: string | null = null
    try {
      stmt.bind([parentSessionId])
      if (stmt.step()) {
        const row = stmt.getAsObject()
        existingId = (row && typeof row.id === 'string') ? row.id : null
      }
    } finally {
      stmt.free()
    }

    if (existingId) {
      const session = await getSession(existingId)
      if (session) return session
    }
  }

  return createSession(roleId, {
    title: '工作区对话',
    sessionKind: 'workspace',
    parentSessionId: parentSessionId || undefined,
  })
}

/** 列出绑定到指定主会话的工作区会话 ID，供 IPC 先中止活跃流再删除 */
export async function listWorkspaceSessionIds(parentSessionId: string): Promise<string[]> {
  const db = await getDatabase()
  const stmt = db.prepare(`
    SELECT id FROM sessions
    WHERE session_kind = 'workspace' AND parent_session_id = ?
  `)
  const sessionIds: string[] = []
  try {
    stmt.bind([parentSessionId])
    while (stmt.step()) {
      const row = stmt.getAsObject()
      if (row && typeof row.id === 'string') sessionIds.push(row.id)
    }
  } finally {
    stmt.free()
  }
  return sessionIds
}

/** 查询单条消息所属的 session_id（用于删除前校验会话是否正在流式写入） */
export async function getMessageSessionId(messageId: string): Promise<string | null> {
  const db = await getDatabase()
  const stmt = db.prepare('SELECT session_id FROM messages WHERE id = ? LIMIT 1')
  try {
    stmt.bind([messageId])
    if (!stmt.step()) return null
    const row = stmt.getAsObject()
    return typeof row.session_id === 'string' ? row.session_id : null
  } finally {
    stmt.free()
  }
}

/** 清空并重建特定主会话绑定的工作区会话 */
export async function clearWorkspaceSession(parentSessionId: string): Promise<ChatSession> {
  const sessionIds = await listWorkspaceSessionIds(parentSessionId)

  for (const id of sessionIds) {
    await deleteSession(id)
  }

  return createSession(undefined, {
    title: '工作区对话',
    sessionKind: 'workspace',
    parentSessionId,
  })
}

export async function listSessions(): Promise<SessionSummary[]> {
  const db = await getDatabase()
  // 背景：历史会话列表只应展示真正发过消息的对话，避免未发言的草稿会话或历史遗留空「新对话」污染侧栏。
  // 设计意图：用 EXISTS 子查询在只读查询层排除 0 消息会话，不改变 session:get 对新建会话的直读能力。
  // 关键约束：保持排除 workspace 会话，且仅过滤 0 消息记录，不得按标题过滤以免误伤用户手动重命名的会话。
  const stmt = db.prepare(`
    SELECT s.id, s.title, s.created_at, s.updated_at, s.role_id, s.session_kind, s.parent_session_id,
           (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) as message_count
    FROM sessions s
    WHERE s.session_kind != 'workspace'
      AND EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id)
    ORDER BY s.updated_at DESC
  `)

  const results: SessionSummary[] = []
  while (stmt.step()) {
    const row = stmt.getAsObject() as Record<string, unknown>
    results.push({
      id: row.id as string,
      title: row.title as string,
      createdAt: row.created_at as number,
      updatedAt: row.updated_at as number,
      messageCount: row.message_count as number,
      roleId: (row.role_id as string) || '',
      sessionKind: readSessionKind(row.session_kind),
      parentSessionId: (row.parent_session_id as string) || undefined,
    })
  }
  stmt.free()
  return results
}

/**
 * 清理历史遗留的 0 消息空会话（排除 workspace 会话与刚创建的活跃草稿）。
 *
 * 背景：旧版点击「+ 新对话」会立即落盘空记录，升级后需把存量空「新对话」一并清出数据库。
 * 设计意图：仅删除创建时间早于 `now - minAgeMs` 且无任何消息的非 workspace 会话，避免误删正在首条消息写盘过程中的会话。
 * 关键约束：使用 SAVEPOINT 保证原子性，删除前再次核对消息状态。
 */
export async function pruneEmptyDraftSessions(minAgeMs = 60_000): Promise<number> {
  const db = await getDatabase()
  const cutoff = Date.now() - Math.max(0, minAgeMs)
  const countRows = db.exec(
    `SELECT COUNT(*) FROM sessions s
     WHERE s.session_kind != 'workspace'
       AND s.updated_at <= ?
       AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id)`,
    [cutoff],
  )
  const toDelete = Number(countRows[0]?.values[0]?.[0] ?? 0)
  if (toDelete <= 0) return 0

  db.run('SAVEPOINT prune_empty_sessions')
  try {
    db.run(
      `DELETE FROM sessions
       WHERE session_kind != 'workspace'
         AND updated_at <= ?
         AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.session_id = sessions.id)`,
      [cutoff],
    )
    db.run('RELEASE SAVEPOINT prune_empty_sessions')
  } catch (error) {
    db.run('ROLLBACK TO SAVEPOINT prune_empty_sessions')
    db.run('RELEASE SAVEPOINT prune_empty_sessions')
    throw error
  }
  log.info('Pruned empty draft sessions', { count: toDelete })
  return toDelete
}

const toolCallsSchema = z.array(z.object({ id: z.string(), name: z.string(), arguments: z.string() }))
const imagesSchema = z.array(z.object({ dataUrl: z.string(), mimeType: z.string(), fileName: z.string().optional() }))
const generatedImagesSchema = z.array(z.object({
  id: z.string(), path: z.string(), mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  width: z.number(), height: z.number(), byteLength: z.number(),
}))

// 历史消息还会回放给模型。损坏的调用或附件不能当成空列表继续回放，也不能把解析器截取的原文带出存储层。
function readMessageField<T>(value: unknown, schema: z.ZodType<T>): T {
  try {
    if (typeof value === 'string') return schema.parse(JSON.parse(value))
  } catch {
    throw new Error('会话消息数据损坏。')
  }
  throw new Error('会话消息数据损坏。')
}

const displayMetaSchema = z.object({
  model: z.string().max(256).optional(),
  elapsedMs: z.number().finite().nonnegative().optional(),
  reasoning: z.string().max(100_000).optional(),
  usage: z.object({
    promptTokens: z.number().finite().nonnegative(),
    completionTokens: z.number().finite().nonnegative(),
  }).optional(),
})

function readOptionalDisplayMeta(value: unknown): ChatMessage['displayMeta'] | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  try {
    const parsed = displayMetaSchema.safeParse(JSON.parse(value))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

function mapMessageRow(r: Record<string, unknown>): ChatMessage {
  const displayMeta = readOptionalDisplayMeta(r.display_meta)
  return {
    id: r.id as string,
    role: r.role as ChatMessage['role'],
    content: r.content as string,
    timestamp: r.created_at as number,
    ...(r.tool_calls != null ? { toolCalls: readMessageField(r.tool_calls, toolCallsSchema) } : {}),
    ...(r.tool_call_id ? { toolCallId: r.tool_call_id as string } : {}),
    ...(r.images != null ? { images: readMessageField(r.images, imagesSchema) } : {}),
    ...(r.generated_images != null ? { generatedImages: readMessageField(r.generated_images, generatedImagesSchema) } : {}),
    ...(typeof r.system_reminder === 'string' && r.system_reminder ? { systemReminder: r.system_reminder } : {}),
    ...(displayMeta ? { displayMeta } : {}),
  }
}

export type { SessionMessagesPage } from '../../../src/shared/types'

/**
 * 按 sort_order 倒序分页读取会话消息（默认返回最近 100 条，结果按正序排列），
 * 供长会话按需向上翻页加载，避免万级历史消息一次性全量加载。
 */
export async function getSessionMessagesPage(
  sessionId: string,
  options: { limit?: number; beforeSortOrder?: number } = {},
): Promise<SessionMessagesPage> {
  const db = await getDatabase()
  const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 100)))
  const hasBefore = typeof options.beforeSortOrder === 'number' && Number.isFinite(options.beforeSortOrder)
  const stmt = db.prepare(
    hasBefore
      ? 'SELECT * FROM messages WHERE session_id = ? AND sort_order < ? ORDER BY sort_order DESC LIMIT ?'
      : 'SELECT * FROM messages WHERE session_id = ? ORDER BY sort_order DESC LIMIT ?',
  )
  const page: Array<{ sortOrder: number; message: ChatMessage }> = []
  let hasMore = false
  try {
    stmt.bind(hasBefore ? [sessionId, options.beforeSortOrder!, limit + 1] : [sessionId, limit + 1])
    while (stmt.step()) {
      const r = stmt.getAsObject() as Record<string, unknown>
      if (page.length === limit) {
        hasMore = true
        break
      }
      page.push({ sortOrder: Number(r.sort_order ?? 0), message: mapMessageRow(r) })
    }
  } finally {
    stmt.free()
  }
  page.reverse()
  return {
    messages: page.map((item) => item.message),
    hasMore,
    oldestSortOrder: page.length > 0 ? page[0].sortOrder : null,
  }
}

export async function getSession(sessionId: string): Promise<ChatSession | null> {
  const db = await getDatabase()

  const sessionStmt = db.prepare('SELECT * FROM sessions WHERE id = ?')
  sessionStmt.bind([sessionId])
  if (!sessionStmt.step()) {
    sessionStmt.free()
    return null
  }
  const session = sessionStmt.getAsObject() as Record<string, unknown>
  sessionStmt.free()

  const msgStmt = db.prepare(
    'SELECT * FROM messages WHERE session_id = ? ORDER BY sort_order ASC',
  )
  msgStmt.bind([sessionId])

  const messages: ChatMessage[] = []
  try {
    while (msgStmt.step()) {
      messages.push(mapMessageRow(msgStmt.getAsObject() as Record<string, unknown>))
    }
  } finally {
    msgStmt.free()
  }

  return {
    id: session.id as string,
    messages,
    createdAt: session.created_at as number,
    roleId: (session.role_id as string) || '',
    sessionKind: readSessionKind(session.session_kind),
    parentSessionId: (session.parent_session_id as string) || undefined,
  }
}

export async function deleteSession(sessionId: string): Promise<void> {
  const db = await getDatabase()
  db.run('SAVEPOINT delete_session')
  try {
    // 只删除现存会话的账本，保留历史孤立记录。步骤与轮次必须在删除会话前同事务清理，
    // 否则会话删除失败时无法恢复未决写入提醒。
    db.run('DELETE FROM agent_turn_steps WHERE session_id = ? AND EXISTS (SELECT 1 FROM sessions WHERE id = ?)', [sessionId, sessionId])
    db.run('DELETE FROM agent_turns WHERE session_id = ? AND EXISTS (SELECT 1 FROM sessions WHERE id = ?)', [sessionId, sessionId])
    db.run('DELETE FROM messages WHERE session_id = ?', [sessionId])
    db.run('UPDATE sessions SET compact_boundary = NULL WHERE id = ?', [sessionId])
    db.run('DELETE FROM sessions WHERE id = ?', [sessionId])
    db.run('RELEASE SAVEPOINT delete_session')
  } catch (error) {
    db.run('ROLLBACK TO SAVEPOINT delete_session')
    db.run('RELEASE SAVEPOINT delete_session')
    throw error
  }
  await llmDebugStore.clear(sessionId)
  log.info('Session deleted', { id: sessionId })
}

export async function updateSessionTitle(sessionId: string, title: string): Promise<void> {
  const db = await getDatabase()
  db.run('UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?',
    [title, Date.now(), sessionId])
}

export async function getSessionTitle(sessionId: string): Promise<string | null> {
  const database = await getDatabase()
  const row = database.exec('SELECT title FROM sessions WHERE id = ?', [sessionId])[0]?.values[0]
  return row ? String(row[0]) : null
}

// ── 消息持久化 ──

export async function saveMessage(sessionId: string, message: ChatMessage): Promise<void> {
  await appendSessionMessages(sessionId, [message])
}

/** 插话可能紧跟已输出的半轮回复。按调用方顺序同步写入同一保存点，
 * 避免中途失败只留下前半段。读取尾序号后到释放保存点之间不能 await。 */
export async function appendSessionMessages(sessionId: string, messages: readonly ChatMessage[]): Promise<void> {
  if (!messages.length) return
  const db = await getDatabase()
  await ensureSessionColumns()

  const stmt = db.prepare(
    'SELECT COALESCE(MAX(sort_order), -1) as max_order FROM messages WHERE session_id = ?',
  )
  stmt.bind([sessionId])
  stmt.step()
  const maxOrder = (stmt.getAsObject() as Record<string, unknown>).max_order as number
  stmt.free()

  db.run('SAVEPOINT save_message')
  try {
    messages.forEach((message, index) => {
      db.run(`
        INSERT INTO messages (id, session_id, role, content, tool_calls, tool_call_id, images, created_at, sort_order, generated_images, system_reminder, display_meta)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        message.id,
        sessionId,
        message.role,
        message.content,
        message.toolCalls ? JSON.stringify(message.toolCalls) : null,
        message.toolCallId || null,
        message.images?.length ? JSON.stringify(message.images) : null,
        message.timestamp,
        maxOrder + index + 1,
        message.role === 'tool' && message.generatedImages?.length ? JSON.stringify(message.generatedImages) : null,
        message.role === 'user' && message.systemReminder ? message.systemReminder : null,
        message.role === 'assistant' && message.displayMeta ? JSON.stringify(message.displayMeta) : null,
      ])
    })
    db.run('UPDATE sessions SET updated_at = ? WHERE id = ?', [Date.now(), sessionId])
    db.run('RELEASE SAVEPOINT save_message')
  } catch (error) {
    db.run('ROLLBACK TO SAVEPOINT save_message')
    db.run('RELEASE SAVEPOINT save_message')
    throw error
  }
}

export async function updateMessageSystemReminder(messageId: string, systemReminder: string): Promise<void> {
  if (!messageId || !systemReminder.trim()) return
  const db = await getDatabase()
  await ensureSessionColumns()
  db.run('UPDATE messages SET system_reminder = ? WHERE id = ?', [systemReminder, messageId])
}

export async function saveMessageIfAbsent(sessionId: string, message: ChatMessage): Promise<void> {
  const db = await getDatabase()
  const existing = db.exec('SELECT 1 FROM messages WHERE id = ? LIMIT 1', [message.id])[0]?.values[0]
  if (existing) return
  await saveMessage(sessionId, message)
}

/**
 * 以单事务原子替换指定会话的全部消息（供手动 `/compact` 压缩后落盘使用）。
 * 背景：压缩后的上下文消息集合替换历史明细时不能出现半删半写状态。
 * 设计意图：复用嵌套安全 `SAVEPOINT` 原子删除旧消息并按顺序重插新消息，随后刷新会话时间戳并落盘。
 * 关键约束：仅在会话非流式状态下调用；所有字段保持参数化写入。
 */
export async function replaceSessionMessages(sessionId: string, messages: ChatMessage[]): Promise<void> {
  const db = await getDatabase()
  await ensureSessionColumns()
  db.run('SAVEPOINT replace_session_messages')
  try {
    db.run('DELETE FROM messages WHERE session_id = ?', [sessionId])
    db.run('UPDATE sessions SET compact_boundary = NULL WHERE id = ?', [sessionId])
    messages.forEach((message, idx) => {
      db.run(`
        INSERT INTO messages (id, session_id, role, content, tool_calls, tool_call_id, images, created_at, sort_order, generated_images, system_reminder, display_meta)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        message.id,
        sessionId,
        message.role,
        message.content,
        message.toolCalls ? JSON.stringify(message.toolCalls) : null,
        message.toolCallId || null,
        message.images?.length ? JSON.stringify(message.images) : null,
        message.timestamp,
        idx,
        message.role === 'tool' && message.generatedImages?.length ? JSON.stringify(message.generatedImages) : null,
        message.role === 'user' && message.systemReminder ? message.systemReminder : null,
        message.role === 'assistant' && message.displayMeta ? JSON.stringify(message.displayMeta) : null,
      ])
    })
    db.run('UPDATE sessions SET updated_at = ? WHERE id = ?', [Date.now(), sessionId])
    db.run('RELEASE SAVEPOINT replace_session_messages')
  } catch (error) {
    db.run('ROLLBACK TO SAVEPOINT replace_session_messages')
    db.run('RELEASE SAVEPOINT replace_session_messages')
    throw error
  }
}

/** 读取会话最近一轮的动态上下文 Delta 快照 JSON（用于重启 App 后免全量重发）。 */
export async function getSessionTurnContextSnapshot(sessionId: string): Promise<string | null> {
  const db = await getDatabase()
  await ensureSessionColumns()
  const stmt = db.prepare('SELECT turn_context_snapshot FROM sessions WHERE id = ?')
  stmt.bind([sessionId])
  try {
    if (!stmt.step()) return null
    const row = stmt.getAsObject() as { turn_context_snapshot?: unknown }
    return typeof row.turn_context_snapshot === 'string' && row.turn_context_snapshot.trim()
      ? row.turn_context_snapshot
      : null
  } finally {
    stmt.free()
  }
}

/** 持久化会话最近一轮的动态上下文 Delta 快照 JSON；传入 null 时清空（如 /compact 后重置）。 */
export async function updateSessionTurnContextSnapshot(
  sessionId: string,
  snapshotJson: string | null,
): Promise<void> {
  const db = await getDatabase()
  await ensureSessionColumns()
  db.run('UPDATE sessions SET turn_context_snapshot = ? WHERE id = ?', [snapshotJson, sessionId])
}

export interface PersistedCompactBoundary {
  anchorMessageId: string
  summaryContent: string
  fileRestoreContent?: string
  level: 'L3_Collapse' | 'L4_AutoCompact'
  compactedAt: number
}

/** 读取会话持久化的自动压缩边界；UI 仍展示完整消息表，仅模型请求从此锚点之后组装。 */
export async function getSessionCompactBoundary(sessionId: string): Promise<PersistedCompactBoundary | null> {
  const db = await getDatabase()
  await ensureSessionColumns()
  const stmt = db.prepare('SELECT compact_boundary FROM sessions WHERE id = ?')
  stmt.bind([sessionId])
  try {
    if (!stmt.step()) return null
    const row = stmt.getAsObject() as { compact_boundary?: unknown }
    if (typeof row.compact_boundary !== 'string' || !row.compact_boundary.trim()) return null
    try {
      const parsed = JSON.parse(row.compact_boundary) as Partial<PersistedCompactBoundary>
      if (
        typeof parsed?.anchorMessageId === 'string' && parsed.anchorMessageId
        && typeof parsed?.summaryContent === 'string' && parsed.summaryContent
        && (parsed.level === 'L3_Collapse' || parsed.level === 'L4_AutoCompact')
      ) {
        return {
          anchorMessageId: parsed.anchorMessageId,
          summaryContent: parsed.summaryContent,
          ...(typeof parsed.fileRestoreContent === 'string' && parsed.fileRestoreContent ? { fileRestoreContent: parsed.fileRestoreContent } : {}),
          level: parsed.level,
          compactedAt: typeof parsed.compactedAt === 'number' ? parsed.compactedAt : Date.now(),
        }
      }
      return null
    } catch {
      return null
    }
  } finally {
    stmt.free()
  }
}

/** 写入或清空会话持久自动压缩边界。 */
export async function setSessionCompactBoundary(sessionId: string, boundary: PersistedCompactBoundary | null): Promise<void> {
  const db = await getDatabase()
  await ensureSessionColumns()
  db.run('UPDATE sessions SET compact_boundary = ? WHERE id = ?', [boundary ? JSON.stringify(boundary) : null, sessionId])
}

export async function forkSession(sourceSessionId: string, upToMessageId: string): Promise<ChatSession> {
  await ensureSessionColumns()
  // 分支锚点可能已被删除或压缩。先校验归属，再在同一事务内复制，任何一行失败都不能留下部分历史。
  const fork = await withDatabaseTransaction(async db => {
    const source = db.exec(
      `SELECT s.title, s.role_id, s.session_kind, m.sort_order
       FROM sessions s JOIN messages m ON m.session_id = s.id
       WHERE s.id = ? AND m.id = ?`,
      [sourceSessionId, upToMessageId],
    )[0]?.values[0]
    if (!source) throw new Error('分支起点不存在，请刷新会话后重试。')
    const newId = randomUUID()
    const now = Date.now()
    const title = String(source[0]) + ' (分支)'
    const sourceRoleId = typeof source[1] === 'string' ? source[1].trim() : ''
    const roleId = sourceRoleId || (await resolveActiveCompanionScope()).roleId
    const sessionKind = readSessionKind(source[2])
    const maxOrder = source[3] as number
    db.run(
      `INSERT INTO sessions (id, title, created_at, updated_at, role_id, session_kind)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [newId, title, now, now, roleId, sessionKind],
    )

    const msgStmt = db.prepare(
      'SELECT * FROM messages WHERE session_id = ? AND sort_order <= ? ORDER BY sort_order ASC',
    )
    const messages: ChatMessage[] = []
    try {
      msgStmt.bind([sourceSessionId, maxOrder])
      let order = 0
      while (msgStmt.step()) {
        const r = msgStmt.getAsObject() as Record<string, unknown>
        // 保留受控压缩摘要的 ID 前缀，避免 fork 后的会话因 UUID 覆写导致下轮 rehydratePersistedContextMessage 无法识别
        const origId = typeof r.id === 'string' ? r.id : ''
        const compactPrefix = r.role === 'system'
          ? (['context-summary', 'auto-compact-summary', 'context-file-restore'].find(
              prefix => origId === prefix || origId.startsWith(`${prefix}-`),
            ) ?? null)
          : null
        const msgId = compactPrefix ? `${compactPrefix}-${randomUUID()}` : randomUUID()
        const message = mapMessageRow(r)
        db.run(`
          INSERT INTO messages (id, session_id, role, content, tool_calls, tool_call_id, images, created_at, sort_order, generated_images, system_reminder, display_meta)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [msgId, newId, r.role as string, r.content as string, r.tool_calls as string | null, r.tool_call_id as string | null, typeof r.images === 'string' ? r.images : null, r.created_at as number, order, typeof r.generated_images === 'string' ? r.generated_images : null, typeof r.system_reminder === 'string' ? r.system_reminder : null, typeof r.display_meta === 'string' ? r.display_meta : null])
        messages.push({ ...message, id: msgId })
        order++
      }
    } finally {
      msgStmt.free()
    }
    return { id: newId, messages, createdAt: now, roleId, sessionKind }
  })
  log.info('Session forked', { sourceId: sourceSessionId, newId: fork.id, messageCount: fork.messages.length, roleId: fork.roleId })
  return fork
}

/**
 * 统计某角色会话中、自 sinceMs 起的用户消息数（不含召唤会话）。
 * 供成长反思门闸使用。
 */
export async function countUserMessagesForRoleSince(
  roleId: string,
  sinceMs: number,
): Promise<number> {
  const db = await getDatabase()
  const stmt = db.prepare(`
    SELECT COUNT(*) AS c
    FROM messages m
    JOIN sessions s ON s.id = m.session_id
    WHERE s.role_id = ?
      AND COALESCE(s.session_kind, 'main') NOT IN ('summon', 'workspace')
      AND m.role = 'user'
      AND m.created_at >= ?
  `)
  stmt.bind([roleId, sinceMs])
  stmt.step()
  const c = (stmt.getAsObject() as { c: number }).c || 0
  stmt.free()
  return c
}

/** 近 lookback 内该角色用户消息正文（截断），供反思 runner */
export async function listRecentUserMessagesForRole(
  roleId: string,
  sinceMs: number,
  limit = 40,
): Promise<string[]> {
  const db = await getDatabase()
  const stmt = db.prepare(`
    SELECT m.content AS content
    FROM messages m
    JOIN sessions s ON s.id = m.session_id
    WHERE s.role_id = ?
      AND COALESCE(s.session_kind, 'main') NOT IN ('summon', 'workspace')
      AND m.role = 'user'
      AND m.created_at >= ?
    ORDER BY m.created_at DESC
    LIMIT ?
  `)
  stmt.bind([roleId, sinceMs, limit])
  const out: string[] = []
  while (stmt.step()) {
    const content = String((stmt.getAsObject() as { content: string }).content || '').trim()
    if (content) out.push(content.slice(0, 200))
  }
  stmt.free()
  return out.reverse()
}

/**
 * 获取角色最近一个主会话（非 summon / 非 workspace）。
 */
export async function getLatestMainSessionForRole(roleId: string): Promise<ChatSession | null> {
  await ensureSessionColumns()
  const db = await getDatabase()
  const stmt = db.prepare(`
    SELECT id FROM sessions
    WHERE role_id = ?
      AND COALESCE(session_kind, 'main') != 'summon'
      AND COALESCE(session_kind, 'main') != 'workspace'
    ORDER BY updated_at DESC
    LIMIT 1
  `)
  stmt.bind([roleId])
  let sessionId: string | null = null
  if (stmt.step()) {
    sessionId = String((stmt.getAsObject() as Record<string, unknown>).id || '')
  }
  stmt.free()
  if (!sessionId) return null
  return getSession(sessionId)
}

/**
 * 确保角色拥有主会话；若不存在则自动创建一个。
 */
export async function ensureMainSessionForRole(roleId: string): Promise<ChatSession> {
  const existing = await getLatestMainSessionForRole(roleId)
  if (existing) return existing
  return createSession(roleId, { title: '日常对话', sessionKind: 'main' })
}

export async function deleteMessage(messageId: string): Promise<void> {
  const db = await getDatabase()
  db.run('DELETE FROM messages WHERE id = ?', [messageId])
  log.info('Message deleted', { messageId })
}

export async function addTokenUsage(sessionId: string, promptTokens: number, completionTokens: number): Promise<void> {
  const db = await getDatabase()
  db.run(
    'UPDATE sessions SET total_prompt_tokens = total_prompt_tokens + ?, total_completion_tokens = total_completion_tokens + ? WHERE id = ?',
    [promptTokens, completionTokens, sessionId],
  )
}

export async function getTokenUsage(sessionId: string): Promise<{ promptTokens: number; completionTokens: number }> {
  const db = await getDatabase()
  const stmt = db.prepare('SELECT total_prompt_tokens, total_completion_tokens FROM sessions WHERE id = ?')
  stmt.bind([sessionId])
  if (stmt.step()) {
    const row = stmt.getAsObject() as Record<string, unknown>
    stmt.free()
    return {
      promptTokens: (row.total_prompt_tokens as number) || 0,
      completionTokens: (row.total_completion_tokens as number) || 0,
    }
  }
  stmt.free()
  return { promptTokens: 0, completionTokens: 0 }
}

export async function autoTitle(sessionId: string): Promise<void> {
  const db = await getDatabase()
  const check = db.prepare('SELECT title FROM sessions WHERE id = ?')
  check.bind([sessionId])
  if (check.step()) {
    const row = check.getAsObject() as Record<string, unknown>
    if (row.title !== '新对话' && row.title !== 'New Chat') {
      check.free()
      return
    }
  }
  check.free()

  const stmt = db.prepare(
    "SELECT content FROM messages WHERE session_id = ? AND role = 'user' ORDER BY sort_order ASC LIMIT 1",
  )
  stmt.bind([sessionId])

  if (stmt.step()) {
    const row = stmt.getAsObject() as Record<string, unknown>
    const content = row.content as string
    const title = content.slice(0, 30) + (content.length > 30 ? '...' : '')
    stmt.free()
    await updateSessionTitle(sessionId, title)
  } else {
    stmt.free()
  }
}
