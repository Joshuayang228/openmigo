import type { ToolDefinition } from '../../../src/shared/types'

export interface TurnToolFilterContext {
  /** 当前工作区是否包含 .git 目录 */
  hasGitRepo: boolean
  /** 当前回合是否处于角色共创上下文（已激活 character-system-builder Skill 或用户意图明确要求定制角色） */
  allowCharacterAuthoring: boolean
  /** 当前回合用户是否明确提及应用图标调整 */
  allowAppIconChange: boolean
  /** 当前回合用户是否询问应用卡顿/性能诊断 */
  allowAppDiagnostics?: boolean
  /** 当前激活 Skill 显式声明的 allowed_tools（若存在，对应工具免于默认收敛过滤） */
  skillAllowedTools?: readonly string[]
  /** 当前会话通过 mcp_search_tools 单调解锁的 MCP 工具全名集合 */
  unlockedMcpTools?: ReadonlySet<string>
}

export const MCP_LAZY_TOOL_THRESHOLD = 12

const GIT_TOOLS = new Set(['git_status', 'git_diff', 'git_log', 'git_commit', 'git_branch'])
const DEFAULT_CONVERGED_OUT_TOOLS = new Set(['think', 'apply_patch'])

const CHARACTER_AUTHORING_RE = /捏人|role\s*pack|(?:创建|新建|定制|设计|共创|打造|做个|做一个|捏一个|捏个).*(?:角色|伙伴|人物|人设)/i
const APP_ICON_RE = /应用图标|桌面图标|托盘图标|换.*图标|app\s*icon/i
const APP_DIAGNOSTICS_RE = /卡顿|卡死|卡住|好卡|变慢|掉帧|响应慢|点不动|点不开|延迟|内存占用|内存涨|内存泄漏|性能诊断|诊断报告|app_diagnostics/i

const MAX_TRACKED_SESSIONS = 200
const sessionUnlockedTools = new Map<string, Set<string>>()
const sessionUnlockedMcpTools = new Map<string, Set<string>>()

export function shouldAllowCharacterAuthoring(userText: string, activeSkillName?: string): boolean {
  if (activeSkillName === 'character-system-builder') return true
  return CHARACTER_AUTHORING_RE.test(userText)
}

export function shouldAllowAppIconChange(userText: string): boolean {
  return APP_ICON_RE.test(userText)
}

export function shouldAllowAppDiagnostics(userText: string): boolean {
  return APP_DIAGNOSTICS_RE.test(userText)
}

/**
 * 会话级单调解锁低频工具（只增不减），避免按单句正则来回开关工具导致 KV-Cache 前缀每轮全量击穿。
 */
export function resolveSessionToolUnlocks(
  sessionId: string | undefined,
  turnFlags: { allowCharacterAuthoring: boolean; allowAppIconChange: boolean; allowAppDiagnostics?: boolean },
): { allowCharacterAuthoring: boolean; allowAppIconChange: boolean; allowAppDiagnostics: boolean } {
  if (!sessionId) {
    return {
      allowCharacterAuthoring: turnFlags.allowCharacterAuthoring,
      allowAppIconChange: turnFlags.allowAppIconChange,
      allowAppDiagnostics: Boolean(turnFlags.allowAppDiagnostics),
    }
  }
  let unlocked = sessionUnlockedTools.get(sessionId)
  if (!unlocked) {
    if (sessionUnlockedTools.size >= MAX_TRACKED_SESSIONS) {
      const oldest = sessionUnlockedTools.keys().next().value
      if (oldest) sessionUnlockedTools.delete(oldest)
    }
    unlocked = new Set<string>()
    sessionUnlockedTools.set(sessionId, unlocked)
  }
  if (turnFlags.allowCharacterAuthoring) unlocked.add('companion_character_draft')
  if (turnFlags.allowAppIconChange) unlocked.add('companion_set_app_icon')
  if (turnFlags.allowAppDiagnostics) unlocked.add('app_diagnostics')
  return {
    allowCharacterAuthoring: unlocked.has('companion_character_draft'),
    allowAppIconChange: unlocked.has('companion_set_app_icon'),
    allowAppDiagnostics: unlocked.has('app_diagnostics'),
  }
}

export function unlockSessionMcpTools(sessionId: string | undefined, toolNames: readonly string[]): void {
  if (!sessionId || toolNames.length === 0) return
  let unlocked = sessionUnlockedMcpTools.get(sessionId)
  if (!unlocked) {
    if (sessionUnlockedMcpTools.size >= MAX_TRACKED_SESSIONS) {
      const oldest = sessionUnlockedMcpTools.keys().next().value
      if (oldest) sessionUnlockedMcpTools.delete(oldest)
    }
    unlocked = new Set<string>()
    sessionUnlockedMcpTools.set(sessionId, unlocked)
  }
  for (const name of toolNames) {
    if (name) unlocked.add(name)
  }
}

export function getSessionUnlockedMcpTools(sessionId: string | undefined): ReadonlySet<string> | undefined {
  return sessionId ? sessionUnlockedMcpTools.get(sessionId) : undefined
}

export function clearSessionToolUnlocks(sessionId: string): void {
  sessionUnlockedTools.delete(sessionId)
  sessionUnlockedMcpTools.delete(sessionId)
}

/**
 * 按当前回合上下文动态收敛暴露给主模型的工具集，避免 35+ 工具每轮全量下发造成 Tool Bloat。
 *
 * 背景：此前主循环每轮固定发送全部内置工具（~5,500+ Token），非 Git 工作区、空知识库与普通聊天仍背负大量无关工具 schema，
 *       既增加费用又降低模型工具选择准确率。
 * 设计意图：不删除底层注册表能力，仅在回合过滤阶段按真实环境（.git、知识库非空、角色共创意图、图标意图）按需挂载；
 *           同时将已过时的 think 与和 file_edit 重叠的 apply_patch 从默认常驻列表收口。
 * 关键约束：若激活的 Skill 在 allowed_tools 中显式点名某工具，则保留该工具，绝不破坏 Skill 声明契约。
 */
export function filterToolsForTurn(
  tools: readonly ToolDefinition[],
  ctx: TurnToolFilterContext,
): ToolDefinition[] {
  const explicitAllowed = new Set(ctx.skillAllowedTools ?? [])
  const mcpToolCount = tools.reduce((count, tool) => (
    tool.name.startsWith('mcp__') ? count + 1 : count
  ), 0)
  const useLazyMcp = mcpToolCount > MCP_LAZY_TOOL_THRESHOLD
  return tools.filter((tool) => {
    if (!ctx.allowAppDiagnostics && tool.name === 'app_diagnostics') return false
    if (explicitAllowed.has(tool.name)) return true
    if (DEFAULT_CONVERGED_OUT_TOOLS.has(tool.name)) return false
    if (!ctx.hasGitRepo && GIT_TOOLS.has(tool.name)) return false
    if (!ctx.allowCharacterAuthoring && tool.name === 'companion_character_draft') return false
    if (!ctx.allowAppIconChange && tool.name === 'companion_set_app_icon') return false
    if (tool.name === 'mcp_search_tools') return useLazyMcp
    if (useLazyMcp && tool.name.startsWith('mcp__')) {
      return Boolean(ctx.unlockedMcpTools?.has(tool.name))
    }
    return true
  })
}
