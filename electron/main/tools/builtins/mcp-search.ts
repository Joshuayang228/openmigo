/**
 * MCP 工具按需搜索与会话单调解锁工具（防 Tool Bloat，对照 Claude Code Tool Search）。
 *
 * 背景：用户接入多个外部 MCP 服务后，工具总数可达 40–100 个，每轮全量下发完整 JSON Schema
 *       会吃掉数万 Token 并降低工具选择准确率。
 * 设计意图：当已连接 MCP 工具数超过阈值（默认 12）时，主模型只看到此轻量搜索工具；
 *           搜索命中后自动为本会话单调解锁对应 MCP 工具（只增不减，保护 KV-Cache）。
 * 关键约束：严格遵守 mcpManager.isToolAllowed 白名单，绝不解锁用户已禁用的 MCP 工具；只读无副作用。
 */

import { buildTool } from '../builder'
import { mcpManager } from '../../mcp/client'
import { mcpToolFullName } from '../../mcp/bridge'
import { unlockSessionMcpTools } from '../context-filter'

function scoreMatch(haystack: string, terms: string[]): number {
  const lower = haystack.toLowerCase()
  let score = 0
  for (const term of terms) {
    if (!term) continue
    if (lower.includes(term)) score += term.length >= 3 ? 3 : 1
  }
  return score
}

export const mcpSearchToolsTool = buildTool({
  name: 'mcp_search_tools',
  description: '当已连接的外部 MCP 工具较多时，按关键词搜索并解锁当前会话需要使用的 MCP 工具（如查 GitHub、Notion、日历、数据库等）。命中后对应工具会在下一步自动可用，也可传空 query 查看所有已连接 MCP 服务概览。',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: '搜索关键词（服务名、工具名或功能描述，支持中英文空格分隔；留空则返回各服务摘要）',
      },
      limit: {
        type: 'number',
        description: '最多解锁并返回的工具数量，默认 8，上限 15',
      },
    },
  },
  metadata: {
    isReadOnly: true,
    isDestructive: false,
    isConcurrencySafe: true,
  },
  execute: async (args, context) => {
    const query = typeof args.query === 'string' ? args.query.trim() : ''
    const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 8
    const limit = Math.max(1, Math.min(15, rawLimit))

    const allowedTools = mcpManager.getAllTools().filter(t => mcpManager.isToolAllowed(t.serverId, t.name))
    if (allowedTools.length === 0) {
      return '当前没有已连接且启用的外部 MCP 工具。'
    }

    if (!query) {
      const byServer = new Map<string, string[]>()
      for (const tool of allowedTools) {
        const list = byServer.get(tool.serverName) ?? []
        list.push(tool.name)
        byServer.set(tool.serverName, list)
      }
      const lines = Array.from(byServer.entries()).map(([server, names]) =>
        `- ${server}（${names.length} 个工具）：${names.slice(0, 8).join(', ')}${names.length > 8 ? ' ...' : ''}`,
      )
      return `已连接外部 MCP 工具概览（共 ${allowedTools.length} 个，请传 query 关键词解锁具体工具）：\n${lines.join('\n')}`
    }

    const terms = query.toLowerCase().split(/[\s,，、/]+/).filter(Boolean)
    const ranked = allowedTools
      .map(tool => {
        const fullName = mcpToolFullName(tool.serverId, tool.name)
        const nameScore = scoreMatch(`${tool.serverName} ${tool.name} ${fullName}`, terms) * 2
        const descScore = scoreMatch(tool.description, terms)
        return { tool, fullName, score: nameScore + descScore }
      })
      .filter(item => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)

    if (ranked.length === 0) {
      return `未找到与「${query}」匹配的 MCP 工具（共 ${allowedTools.length} 个已连接工具）。可换用更短的英文/服务名关键词或留空 query 查看全部服务概览。`
    }

    if (context?.sessionId) {
      unlockSessionMcpTools(context.sessionId, ranked.map(item => item.fullName))
    }

    const lines = ranked.map(item => {
      const desc = item.tool.description.replace(/\s+/g, ' ').trim().slice(0, 120)
      return `- ${item.fullName}（${item.tool.serverName}）：${desc || '无描述'}`
    })
    return `已为本会话解锁 ${ranked.length} 个 MCP 工具（下一步可直接调用）：\n${lines.join('\n')}`
  },
})
