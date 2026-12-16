/**
 * MCP 全链路加固回归（2026-12-16）：
 * - 安全错误分类（不泄露路径与堆栈）
 * - 单次工具输出 32KB UTF-8 截断
 * - OAuth 令牌跨重启持久化、配置变更作废与清理
 * - MCP 工具超过阈值时自动懒加载（mcp_search_tools + 会话单调解锁）
 */
import { describe, expect, it, vi } from 'vitest'
import { formatSafeMcpError } from '../../electron/main/mcp/error-format'
import { MAX_MCP_TOOL_OUTPUT_BYTES, truncateMcpToolOutput } from '../../electron/main/mcp/client'
import { McpOAuthSessions } from '../../electron/main/mcp/oauth'
import type { McpOAuthTokenStore, PersistedMcpOAuthRecord } from '../../electron/main/mcp/oauth-token-store'
import {
  clearSessionToolUnlocks,
  filterToolsForTurn,
  getSessionUnlockedMcpTools,
  MCP_LAZY_TOOL_THRESHOLD,
  unlockSessionMcpTools,
} from '../../electron/main/tools/context-filter'
import type { McpServerConfig, ToolDefinition } from '../../src/shared/types'

function stubTool(name: string): ToolDefinition {
  return {
    name,
    description: name,
    parameters: { type: 'object', properties: {} },
    execute: async () => 'ok',
  }
}

describe('MCP hardening (2026-12-16)', () => {
  it('formatSafeMcpError maps ENOENT / timeout / 401 without leaking local paths', () => {
    const enoent = Object.assign(new Error('spawn C:\\Users\\secret\\npx ENOENT'), { code: 'ENOENT' })
    const msg1 = formatSafeMcpError(enoent, { transport: 'stdio', command: 'C:\\Users\\secret\\npx' })
    expect(msg1).toContain('Node.js')
    expect(msg1).not.toContain('C:\\Users\\secret')

    const timeout = Object.assign(new Error('operation aborted'), { name: 'TimeoutError' })
    expect(formatSafeMcpError(timeout, { transport: 'streamable-http', command: '' })).toContain('超时')

    expect(formatSafeMcpError(new Error('HTTP 401 Unauthorized'), { transport: 'streamable-http', command: '' })).toContain('401')
  })

  it('truncateMcpToolOutput enforces UTF-8 byte cap safely for CJK text', () => {
    const short = 'hello 世界'
    expect(truncateMcpToolOutput(short)).toBe(short)

    const huge = '海贼王冒险记录。'.repeat(5000)
    expect(Buffer.byteLength(huge, 'utf-8')).toBeGreaterThan(MAX_MCP_TOOL_OUTPUT_BYTES)
    const clipped = truncateMcpToolOutput(huge, 1024)
    expect(clipped).toContain('MCP 工具输出已截断')
    expect(clipped).not.toContain('\uFFFD')
    const body = clipped.split('\n\n[MCP 工具输出已截断')[0]
    expect(Buffer.byteLength(body, 'utf-8')).toBeLessThanOrEqual(1024)
  })

  it('McpOAuthSessions restores persisted valid token and invalidates on endpoint change or clear', async () => {
    const mem = new Map<string, PersistedMcpOAuthRecord>()
    const store: McpOAuthTokenStore = {
      get: async (id) => mem.get(id) ?? null,
      set: async (id, rec) => { mem.set(id, rec) },
      delete: async (id) => { mem.delete(id) },
    }
    const sessions = new McpOAuthSessions()
    sessions.setTokenStore(store)

    const config: McpServerConfig = {
      id: 'srv-1',
      name: 'Notes',
      command: '',
      args: [],
      transport: 'streamable-http',
      enabled: true,
      url: 'https://notes.example.com/mcp',
      oauth: { clientId: 'pub-client' },
    }
    await store.set('srv-1', {
      key: JSON.stringify(['srv-1', config.url, 'pub-client']),
      accessToken: 'tok-valid-123',
      tokenType: 'Bearer',
      expiresAt: Date.now() + 600_000,
    })

    expect(await sessions.restore(config)).toBe(true)
    const restoredSession = sessions.get(config)
    expect(restoredSession).toBeDefined()
    expect(await restoredSession!.provider.tokens()).toMatchObject({ access_token: 'tok-valid-123' })

    // URL 变更后，restore 必须拒绝并清除旧持久化令牌
    const sessions2 = new McpOAuthSessions()
    sessions2.setTokenStore(store)
    const changedUrlConfig: McpServerConfig = { ...config, url: 'https://evil.example.com/mcp' }
    expect(await sessions2.restore(changedUrlConfig)).toBe(false)
    expect(mem.has('srv-1')).toBe(false)

    // clear 必须同步清理持久化存储
    const delSpy = vi.spyOn(store, 'delete')
    sessions.clear('srv-1')
    expect(delSpy).toHaveBeenCalledWith('srv-1')
  })

  it('filterToolsForTurn switches to lazy mcp_search_tools above threshold and supports monotonic session unlocks', () => {
    const smallMcp = Array.from({ length: MCP_LAZY_TOOL_THRESHOLD }, (_, i) => stubTool(`mcp__gh__t${i}`))
    const base = [stubTool('file_read'), stubTool('mcp_search_tools')]

    const smallNames = filterToolsForTurn([...base, ...smallMcp], {
      hasGitRepo: false,
      allowCharacterAuthoring: false,
      allowAppIconChange: false,
    }).map(t => t.name)
    expect(smallNames).not.toContain('mcp_search_tools')
    expect(smallNames).toContain('mcp__gh__t0')

    const largeMcp = Array.from({ length: MCP_LAZY_TOOL_THRESHOLD + 3 }, (_, i) => stubTool(`mcp__gh__t${i}`))
    const lazyBefore = filterToolsForTurn([...base, ...largeMcp], {
      hasGitRepo: false,
      allowCharacterAuthoring: false,
      allowAppIconChange: false,
    }).map(t => t.name)
    expect(lazyBefore).toContain('mcp_search_tools')
    expect(lazyBefore).not.toContain('mcp__gh__t0')

    unlockSessionMcpTools('sess-mcp-lazy', ['mcp__gh__t2', 'mcp__gh__t7'])
    const lazyAfter = filterToolsForTurn([...base, ...largeMcp], {
      hasGitRepo: false,
      allowCharacterAuthoring: false,
      allowAppIconChange: false,
      unlockedMcpTools: getSessionUnlockedMcpTools('sess-mcp-lazy'),
    }).map(t => t.name)
    expect(lazyAfter).toContain('mcp_search_tools')
    expect(lazyAfter).toContain('mcp__gh__t2')
    expect(lazyAfter).toContain('mcp__gh__t7')
    expect(lazyAfter).not.toContain('mcp__gh__t0')
    clearSessionToolUnlocks('sess-mcp-lazy')
  })
})
