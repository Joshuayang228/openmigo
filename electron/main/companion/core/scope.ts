import * as dbModule from '../../storage/database'
import { getSetting } from '../../storage/settings-store'
import * as identity from '../identity/loader'

async function readRuntimeSnapshotUniverseId(roleId: string): Promise<string | null> {
  if ('getInitializedDatabase' in dbModule && typeof dbModule.getInitializedDatabase === 'function' && !dbModule.getInitializedDatabase()) {
    return null
  }
  const db = await dbModule.getDatabase()
  if (!db.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'companion_runtime_state'").length) {
    return null
  }
  const stmt = db.prepare('SELECT universe_id FROM companion_runtime_state WHERE role_id = ?')
  try {
    stmt.bind([roleId])
    if (!stmt.step()) return null
    const row = stmt.getAsObject() as { universe_id?: unknown }
    return typeof row.universe_id === 'string' && row.universe_id.trim() ? row.universe_id.trim() : null
  } finally {
    stmt.free()
  }
}

/**
 * 原子解析当前活跃人物与世界观作用域（纯只读，禁止隐式回写数据库）。
 *
 * 背景：`settings` 对显式空串的 `activeRoleId` / `universeId` 原样保留后，若各下游分别直接读取
 * `getSetting`，会把空串当作真实 `roleId` 写入会话或 Outbox，或在跨世界同名角色场景触发伪冲突。
 * 设计意图：在 Core 叶子层统一提供只读作用域解析，产出一致的 `{ roleId, universeId }`，
 * 供存储、编排、生活引擎、Outbox 恢复与 IPC 共用，避免循环依赖与口径漂移。
 * 关键约束：`configuredUniverseId` 为空且 `activeRoleId` 存在跨世界重名冲突时仍抛出 `UniverseConflictError`，
 * 不做隐式猜测，也不修改 `settings` 表。
 */
export async function resolveActiveCompanionScope(): Promise<{ roleId: string; universeId: string }> {
  const configuredUniverseId = (await getSetting('universeId')).trim()
  const active = (await getSetting('activeRoleId')).trim()
  const universeId = configuredUniverseId
    || (active ? identity.resolveRoleUniverseId(active) : identity.resolveDefaultUniverseId())
  const roleId = active && identity.isKnownProtagonist(active, universeId)
    ? active
    : identity.getDefaultProtagonistId(universeId)
  return { roleId, universeId }
}

/**
 * 解析指定角色或当前作用域对应的世界观标识。
 *
 * 背景：移除 `resolveRoleUniverseId` 的默认世界短路后，若调用方只持有 `roleId` 且未优先采用已配置的
 * `settings.universeId` 或已解析的默认作用域，即使用户已显式选定 `default` 或处于空配置默认回退态，
 * 也会在跨世界重名角色场景误抛 `UniverseConflictError`。
 * 设计意图：严格按「显式入参 universeId → 已配置 settings.universeId（目标角色存在时）→ 运行态快照 →
 * 空配置下与当前默认作用域一致的 activeScope → 最后回退 resolveRoleUniverseId」顺序解析。
 * 关键约束：
 * - 当 `settings.universeId` 已显式选定且目标角色存在于该世界时，绝不回退隐式 `resolveRoleUniverseId` 覆盖；
 * - 当 `settings.universeId` 为空且 `settings.activeRoleId` 本身就是跨世界冲突角色时，仍严格抛出 `UniverseConflictError`。
 */
async function tryReadSetting(key: 'universeId' | 'activeRoleId'): Promise<string | null> {
  try {
    return (await getSetting(key)).trim()
  } catch {
    return null
  }
}

export async function resolveUniverseIdForRole(
  roleId?: string,
  explicitUniverseId?: string,
): Promise<string> {
  const explicit = explicitUniverseId?.trim()
  if (explicit) return explicit

  const targetRoleId = roleId?.trim() || ''
  const configuredUniverseId = await tryReadSetting('universeId')
  if (configuredUniverseId === null) {
    return identity.resolveRoleUniverseId(targetRoleId)
  }
  const hasPackCheck = 'hasRolePack' in identity && typeof identity.hasRolePack === 'function'

  if (configuredUniverseId) {
    if (!targetRoleId || !hasPackCheck || identity.hasRolePack(targetRoleId, configuredUniverseId)) {
      return configuredUniverseId
    }
    const runtimeUniverse = await readRuntimeSnapshotUniverseId(targetRoleId)
    if (runtimeUniverse && identity.hasRolePack(targetRoleId, runtimeUniverse)) {
      return runtimeUniverse
    }
    if ('listUniversesForRole' in identity && typeof identity.listUniversesForRole === 'function') {
      const matches = identity.listUniversesForRole(targetRoleId)
      if (matches.length === 1) return matches[0]
      if (matches.length > 1) return identity.resolveRoleUniverseId(targetRoleId)
    }
    return configuredUniverseId
  }

  if (!targetRoleId) {
    return (await resolveActiveCompanionScope()).universeId
  }

  const active = (await getSetting('activeRoleId')).trim()
  if (active !== targetRoleId && 'isKnownProtagonist' in identity && typeof identity.isKnownProtagonist === 'function') {
    try {
      const scope = await resolveActiveCompanionScope()
      if (targetRoleId === scope.roleId) return scope.universeId
    } catch (error) {
      const isConflict = 'UniverseConflictError' in identity
        && typeof identity.UniverseConflictError === 'function'
        && error instanceof identity.UniverseConflictError
      if (!isConflict) throw error
    }
  }
  return identity.resolveRoleUniverseId(targetRoleId)
}
