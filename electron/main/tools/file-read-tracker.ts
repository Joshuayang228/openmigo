/**
 * 会话级文件读取快照追踪器（防过期覆盖 / Stale-File Conflict Guard）。
 *
 * 背景：用户或外部进程可能在 Agent 读完文件后修改了磁盘文件，若 Agent 仍按旧内容执行
 *       file_edit / file_write / apply_patch，会静默覆盖用户的最新改动。
 * 设计意图：按 sessionId 记录已读/已写文件的 (mtimeMs, size) 快照（有界 LRU），
 *           在写操作前比对当前磁盘 stat；仅当本会话曾读取过该文件且磁盘已发生变化时拒绝写入，
 *           引导模型先用 file_read 刷新再改。
 * 关键约束：不依赖 agent/ 或 ipc/；sessionId 缺失时优雅跳过以兼容无会话单测。
 */

import path from 'node:path'

export interface FileReadSnapshot {
  mtimeMs: number
  size: number
}

const MAX_SESSIONS = 64
const MAX_FILES_PER_SESSION = 256

const snapshotsBySession = new Map<string, Map<string, FileReadSnapshot>>()

function normalizeKey(filePath: string): string {
  const resolved = path.resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function recordFileReadSnapshot(
  sessionId: string | undefined,
  filePath: string,
  stat: FileReadSnapshot,
): void {
  if (!sessionId) return
  let sessionMap = snapshotsBySession.get(sessionId)
  if (!sessionMap) {
    if (snapshotsBySession.size >= MAX_SESSIONS) {
      const oldest = snapshotsBySession.keys().next().value
      if (oldest !== undefined) snapshotsBySession.delete(oldest)
    }
    sessionMap = new Map()
    snapshotsBySession.set(sessionId, sessionMap)
  }
  const key = normalizeKey(filePath)
  if (sessionMap.has(key)) sessionMap.delete(key)
  if (sessionMap.size >= MAX_FILES_PER_SESSION) {
    const oldestKey = sessionMap.keys().next().value
    if (oldestKey !== undefined) sessionMap.delete(oldestKey)
  }
  sessionMap.set(key, { mtimeMs: stat.mtimeMs, size: stat.size })
}

export function checkFileStaleConflict(
  sessionId: string | undefined,
  filePath: string,
  currentStat: FileReadSnapshot,
): string | null {
  if (!sessionId) return null
  const sessionMap = snapshotsBySession.get(sessionId)
  if (!sessionMap) return null
  const snap = sessionMap.get(normalizeKey(filePath))
  if (!snap) return null
  if (Math.abs(currentStat.mtimeMs - snap.mtimeMs) > 1 || currentStat.size !== snap.size) {
    return `错误：文件自本会话上次读取后已被外部修改（磁盘大小/修改时间已变化），为防止覆盖最新改动已拒绝写入。请先调用 file_read 重新读取 ${filePath} 后再编辑。`
  }
  return null
}

export function clearSessionFileReadSnapshots(sessionId: string): void {
  snapshotsBySession.delete(sessionId)
}
