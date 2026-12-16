/**
 * MCP OAuth 令牌安全持久化存储。
 *
 * 背景：此前 MCP OAuth 令牌仅保存在进程内存中，每次重启应用都需要重新打开浏览器登录。
 * 设计意图：复用 settings-store 的 Electron safeStorage 加密通道（`mcpOAuthTokens` 键，
 *           对 Renderer 完全不可读不可写且不进入 JSON 备份），按 serverId 串行安全存取令牌与 refresh_token。
 * 关键约束：
 *   - 令牌与端点身份（id + url + clientId）强绑定，配置变更时自动作废；
 *   - 存储不可用（如无 safeStorage 的单测环境）时安全降级为内存态，不阻断连接。
 */

import type { OAuthClientInformationMixed } from '@modelcontextprotocol/sdk/shared/auth.js'
import * as settings from '../storage/settings-store'
import { createLogger } from '../utils/logger'

const log = createLogger('McpOAuthTokenStore')

export interface PersistedMcpOAuthRecord {
  /** 与配置强绑定的身份指纹（id + url + clientId） */
  key: string
  accessToken: string
  tokenType: string
  /** 毫秒时间戳；null 表示服务端未提供过期时间 */
  expiresAt: number | null
  refreshToken?: string
  scope?: string
  clientInfo?: OAuthClientInformationMixed
}

export interface McpOAuthTokenStore {
  get: (serverId: string) => Promise<PersistedMcpOAuthRecord | null>
  set: (serverId: string, record: PersistedMcpOAuthRecord) => Promise<void>
  delete: (serverId: string) => Promise<void>
}

let pendingLock: Promise<void> = Promise.resolve()

function withTokenLock<T>(task: () => Promise<T>): Promise<T> {
  const run = pendingLock.then(task, task)
  pendingLock = run.then(() => undefined, () => undefined)
  return run
}

function parseTokenMap(raw: string): Record<string, PersistedMcpOAuthRecord> {
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const result: Record<string, PersistedMcpOAuthRecord> = {}
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue
      const rec = value as Record<string, unknown>
      if (
        typeof rec.key === 'string' && rec.key.length > 0
        && typeof rec.accessToken === 'string' && rec.accessToken.length > 0 && rec.accessToken.length <= 16_384
        && typeof rec.tokenType === 'string' && rec.tokenType.toLowerCase() === 'bearer'
        && (rec.expiresAt === null || (typeof rec.expiresAt === 'number' && Number.isFinite(rec.expiresAt)))
      ) {
        result[id] = {
          key: rec.key,
          accessToken: rec.accessToken,
          tokenType: rec.tokenType,
          expiresAt: rec.expiresAt,
          ...(typeof rec.refreshToken === 'string' && rec.refreshToken.length > 0 && rec.refreshToken.length <= 16_384
            ? { refreshToken: rec.refreshToken }
            : {}),
          ...(typeof rec.scope === 'string' ? { scope: rec.scope } : {}),
          ...(rec.clientInfo && typeof rec.clientInfo === 'object' && !Array.isArray(rec.clientInfo)
            ? { clientInfo: rec.clientInfo as OAuthClientInformationMixed }
            : {}),
        }
      }
    }
    return result
  } catch {
    return {}
  }
}

export function createSettingsMcpOAuthTokenStore(): McpOAuthTokenStore {
  return {
    get: async (serverId: string) => withTokenLock(async () => {
      try {
        const raw = await settings.getSetting('mcpOAuthTokens')
        const map = parseTokenMap(raw)
        return map[serverId] ?? null
      } catch (err) {
        log.warn('Failed to read persisted MCP OAuth token', { serverId, errorType: err instanceof Error ? err.name : 'unknown' })
        return null
      }
    }),
    set: async (serverId: string, record: PersistedMcpOAuthRecord) => withTokenLock(async () => {
      try {
        const raw = await settings.getSetting('mcpOAuthTokens')
        const map = parseTokenMap(raw)
        map[serverId] = record
        await settings.setSetting('mcpOAuthTokens', JSON.stringify(map))
      } catch (err) {
        log.warn('Failed to persist MCP OAuth token', { serverId, errorType: err instanceof Error ? err.name : 'unknown' })
      }
    }),
    delete: async (serverId: string) => withTokenLock(async () => {
      try {
        const raw = await settings.getSetting('mcpOAuthTokens')
        const map = parseTokenMap(raw)
        if (!(serverId in map)) return
        delete map[serverId]
        await settings.setSetting('mcpOAuthTokens', JSON.stringify(map))
      } catch (err) {
        log.warn('Failed to delete persisted MCP OAuth token', { serverId, errorType: err instanceof Error ? err.name : 'unknown' })
      }
    }),
  }
}
