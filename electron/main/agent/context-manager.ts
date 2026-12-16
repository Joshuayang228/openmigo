import { compileCompactRequest, compileContextMessage } from '../prompts/registered-request'
import { formatCompactSummary } from '../prompts/compact'
import type { ChatMessage, LLMConfig, ToolDefinition } from '../../../src/shared/types'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createLogger } from '../utils/logger'
import { chatComplete } from '../llm/index'
import { recordAssetUsage } from '../utils/asset-usage'
import { PROVIDER_ASSET_KEYS } from '../llm/provider-asset-keys'
import { getEffectiveContextWindow } from '../llm/model-context-window'
export {
  DEFAULT_MAX_TOKENS,
  MIN_EFFECTIVE_CONTEXT_TOKENS,
  MODEL_CONTEXT_WINDOWS,
  OUTPUT_RESERVE_TOKENS,
  getEffectiveContextWindow,
} from '../llm/model-context-window'
import {
  extractRelationshipMinSet,
  mergeMinSetIntoSummary,
} from './relationship-minset'

const log = createLogger('ContextManager')

export const L1_THRESHOLD = 0.75

/**
 * 将持久化的自动压缩边界应用到会话消息序列（仅用于模型输入，不改写 SQLite 历史消息表）。
 * 背景：压缩恢复系统消息（compileContextMessage）按架构门禁只能由上下文管理器签发。
 * 意图：从 anchorMessageId 之后裁切历史，并在头部挂载已签发的摘要与文件/技能恢复消息，避免长会话每轮重复触发 L3/L4。
 * 关键约束：找不到 anchorMessageId 时安全回退返回原消息列表。
 */
export function applyPersistedCompactBoundary(
  messages: ChatMessage[],
  boundary: { anchorMessageId: string; summaryContent: string; fileRestoreContent?: string } | null | undefined,
): ChatMessage[] {
  if (!boundary) return messages
  const anchorIdx = messages.findIndex(m => m.id === boundary.anchorMessageId)
  if (anchorIdx < 0) return messages
  const summaryMessage = compileContextMessage('summary', boundary.summaryContent)
  const restoreMessage = boundary.fileRestoreContent
    ? compileContextMessage('files', boundary.fileRestoreContent)
    : null
  return [
    summaryMessage,
    ...(restoreMessage ? [restoreMessage] : []),
    ...messages.slice(anchorIdx + 1),
  ]
}
const L2_THRESHOLD = 0.82
const L3_THRESHOLD = 0.88
const L4_THRESHOLD = 0.94
export const AUTOCOMPACT_BUFFER_TOKENS = 13_000
const RECENT_KEEP_COUNT = 6
const HISTORICAL_TOOL_RESULT_MAX_CHARS = 12_000
const EXPIRED_TOOL_RESULT_MIN_CHARS = 600

/**
 * 可过期工具集合（对照 Claude Code microCompact COMPACTABLE_TOOLS）：
 * 早期输出留在上下文会造成 Context Rot，原地替换为轻量占位摘要，保留 assistant+tool 调用骨架。
 */
const COMPACTABLE_TOOL_NAMES = new Set<string>([
  'file_read',
  'shell_exec',
  'code_search',
  'web_search',
  'url_fetch',
  'office_doc',
  'file_edit',
  'file_write',
])

/**
 * 混合窗口压缩触发线（对照 Claude Code effectiveWindow - 13_000）：
 * 兼顾 32K 小窗口与 200K/1M 大窗口，避免大窗口白白浪费 12% 空间或小窗口过晚触发。
 */
export function resolveAutoCompactThreshold(maxTokens: number): number {
  const byRatio = Math.floor(maxTokens * L3_THRESHOLD)
  const byBuffer = maxTokens - AUTOCOMPACT_BUFFER_TOKENS
  const floorByRatio = Math.floor(maxTokens * 0.78)
  return Math.max(floorByRatio, Math.min(byRatio, byBuffer))
}

/**
 * querySource 标记 — 区分调用来源，防止压缩/记忆系统递归触发 LLM 调用。
 * 'main' = 主对话循环, 'compact' = 压缩系统, 'memory' = 记忆提取, 'title' = 标题生成
 */
export type QuerySource = 'main' | 'compact' | 'memory' | 'title' | 'classifier'

const querySourceStorage = new AsyncLocalStorage<{ source: QuerySource | null }>()
let legacyQuerySource: QuerySource | null = null

export function getQuerySource(): QuerySource | null {
  return querySourceStorage.getStore()?.source ?? legacyQuerySource
}

export function setQuerySource(source: QuerySource | null): void {
  const store = querySourceStorage.getStore()
  if (store) store.source = source
  else legacyQuerySource = source
}

export function isCompactGuardActive(): boolean {
  return getQuerySource() === 'compact'
}

export function withQuerySource<T>(source: QuerySource, action: () => Promise<T>): Promise<T> {
  return querySourceStorage.run({ source }, action)
}

export interface CompactCallbackInfo {
  level: 'L2_MicroCompact' | 'L3_Collapse' | 'L4_AutoCompact' | 'L1_Snip'
  preTokens: number
  postTokens: number
  preMessages: number
  postMessages: number
}

export interface ContextManagerOptions {
  maxTokens?: number
  /** 当前请求实际暴露给模型的工具定义，用于把 schema 纳入预算。 */
  tools?: readonly ToolDefinition[]
  /** API 上一轮返回的实际 promptTokens，比启发式估算更准 */
  lastActualPromptTokens?: number
  /** LLM 配置，L3/L4 需要调用 LLM 做摘要 */
  llmConfig?: LLMConfig
  /** 调用来源，非 'main' 时跳过 LLM 摘要避免递归 */
  querySource?: QuerySource
  /** G9：内部压缩观测回调（非用户 Hook） */
  onCompact?: (info: CompactCallbackInfo) => void
  /** 当前会话激活的 Skill 名称（压缩后随状态恢复附件提示，避免失忆） */
  activeSkillName?: string
}

/**
 * 估算消息列表的 token 数量（G13：中英分开启发式）。
 * 中文 ~1.5 chars/token，ASCII ~4 chars/token；图片按占位计入（真实 vision token 由 API usage 覆盖）。
 * 每条消息固定开销 4 tokens。API `lastActualPromptTokens` 优先时本函数仅作回退。
 */
export function estimateTokens(messages: ChatMessage[]): number {
  let total = 0
  for (const msg of messages) {
    total += estimateTextTokens(msg.content) + 4
    if (msg.systemReminder) {
      total += estimateTextTokens(msg.systemReminder) + 6
    }
    if (msg.images?.length) {
      // 粗估：每张图约 1000 tokens（压缩前会先 strip，见 stripImagesForCompression）
      total += msg.images.length * 1000
    }
    if (msg.toolCalls) {
      for (const tc of msg.toolCalls) {
        total += estimateTextTokens(tc.arguments ?? '') + 10
      }
    }
  }
  return total
}

/**
 * 估算完整模型请求的文本预算。
 *
 * 背景：只统计消息会漏掉工具 schema，工具数量较多时本地判断会明显低于 Provider 的真实 prompt。
 * 设计意图：把工具描述和参数 schema 纳入同一估算入口，避免把 schema 预算散落在 Provider 适配器里。
 * 关键约束：这是压缩前的保守估算，不替代 Provider usage；工具顺序和实际暴露集合必须与请求一致。
 */
export function estimateRequestTokens(messages: ChatMessage[], tools: readonly ToolDefinition[] = []): number {
  const messageTokens = estimateTokens(messages)
  if (tools.length === 0) return messageTokens
  const toolSchema = tools.map(tool => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    inputExamples: tool.inputExamples,
  }))
  return messageTokens + estimateTextTokens(JSON.stringify(toolSchema)) + tools.length * 12
}

function estimateTextTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  let other = 0
  for (const ch of text) {
    // CJK Unified Ideographs + 常见全角标点
    if (ch.charCodeAt(0) >= 0x4e00 && ch.charCodeAt(0) <= 0x9fff) cjk++
    else other++
  }
  return Math.ceil(cjk / 1.5) + Math.ceil(other / 4)
}

/**
 * G5：压缩前剥离历史多模态图片载荷，只留占位说明。
 * Vision 大图会严重扭曲 token 预算；压缩管线只关心文本结构。
 * 关键约束：传入 keepRecentCount > 0 时保留最近窗口内的图片，避免压缩触发时删掉用户本轮刚发的图片。
 */
export function stripImagesForCompression(messages: ChatMessage[], keepRecentCount = 0): ChatMessage[] {
  const preserveFrom = keepRecentCount > 0 ? Math.max(0, messages.length - keepRecentCount) : messages.length
  return messages.map((msg, index) => {
    if (index >= preserveFrom || !msg.images?.length) return msg
    const n = msg.images.length
    const placeholder = msg.content
      ? `${msg.content}\n\n[压缩前已移除 ${n} 张图片]`
      : `[压缩前已移除 ${n} 张图片]`
    return { ...msg, content: placeholder, images: undefined }
  })
}

/**
 * 在正式压缩前修剪历史工具结果。
 *
 * 背景：工具结果常常比用户和助手正文大几个数量级，等到 L3 摘要才处理会先浪费大量上下文。
 * 设计意图：只处理非最近窗口的 tool 消息，保留结果头部和明确的修剪标记；最近结果继续完整保留，
 * 让当前回合可以直接观察。放弃“所有历史工具结果都原样保留”的做法。
 * 关键约束：不改变 toolCallId、消息顺序和最近 RECENT_KEEP_COUNT 条消息，不触碰 UI 已展示的原文。
 */
export function pruneHistoricalToolResults(messages: ChatMessage[]): ChatMessage[] {
  const recentStart = Math.max(1, messages.length - RECENT_KEEP_COUNT)
  return messages.map((message, index) => {
    if (index >= recentStart || message.role !== 'tool' || message.content.length <= HISTORICAL_TOOL_RESULT_MAX_CHARS) return message
    return {
      ...message,
      content: `${message.content.slice(0, HISTORICAL_TOOL_RESULT_MAX_CHARS)}\n\n[历史工具结果已修剪，当前回合如需完整内容请重新读取]`,
    }
  })
}

/**
 * 上下文压缩入口 — 四层分级策略。
 *
 * L1 Snip（零成本）→ L2 MicroCompact（零成本）→ L3 Collapse（LLM 摘要）→ L4 AutoCompact（全量重写）
 *
 * 保证：
 * - system prompt（第一条）永远不压缩
 * - 最近 RECENT_KEEP_COUNT 条消息保持完整
 * - 压缩后消息结构仍有效（tool 消息跟对应 assistant 成对）
 * - querySource 非 'main' 时，L3/L4 降级为规则摘要（防递归）
 */
export async function compressContext(
  messages: ChatMessage[],
  options: ContextManagerOptions = {},
): Promise<ChatMessage[]> {
  // C2: maxTokens 优先级 —— 显式传入 > 按模型推断 > 默认。
  // 不同模型窗口差异大，硬编码单一阈值会让大窗口模型过早压缩、小窗口模型压缩不及时。
  const inferredContextWindow = options.maxTokens === undefined
  const maxTokens = options.maxTokens ?? getEffectiveContextWindow(options.llmConfig?.model, options.llmConfig?.modelContextWindow)
  if (inferredContextWindow) {
    void recordAssetUsage({
      assetKey: PROVIDER_ASSET_KEYS.contextWindow,
      relation: 'used',
      usageKind: 'provider-policy',
      status: 'success',
      metadata: { model: options.llmConfig?.model ?? 'unknown', effectiveTokens: maxTokens },
    })
  }
  const querySource = options.querySource ?? 'main'
  // G5: 仅剥离历史旧图，保留最近窗口（含本轮用户刚发的图片）不被误删
  let current = pruneHistoricalToolResults(stripImagesForCompression(messages, RECENT_KEEP_COUNT))
  const estimatedRequestTokens = estimateRequestTokens(current, options.tools)
  let tokens = options.lastActualPromptTokens === undefined
    ? estimatedRequestTokens
    : Math.max(options.lastActualPromptTokens, estimatedRequestTokens)
  const source = options.lastActualPromptTokens === undefined ? 'estimate' : 'api+estimate'

  // A2: 在任何压缩层运行前快照文件读取状态。L1 Snip 会删掉早期 file_read 轮次，
  // 若等到 L3/L4 再提取就晚了——必须从原始消息捕获。对照 CC preCompactReadFileState。
  const preCompactFileReads = extractRecentFileReads(current)

  log.debug('Context check', { tokens, maxTokens, source, messageCount: current.length, querySource })

  // ── L1 Micro-Clear + Snip：先原地清理可过期旧工具结果（保留骨架），仍超限再删最早工具轮次 ──
  if (tokens > maxTokens * L1_THRESHOLD) {
    const preTok = tokens
    const before = current.length
    current = clearExpiredToolResults(current)
    let after = estimateRequestTokens(current, options.tools)
    if (after > maxTokens * L1_THRESHOLD) {
      current = snip(current)
      after = estimateRequestTokens(current, options.tools)
    }
    if (before !== current.length || after < preTok - 200) {
      log.info(`L1 MicroClear/Snip: ${before} → ${current.length} messages, ${preTok} → ${after} tokens`)
      options.onCompact?.({
        level: 'L1_Snip',
        preTokens: preTok,
        postTokens: after,
        preMessages: before,
        postMessages: current.length,
      })
    }
    tokens = after
  }

  // ── L2 MicroCompact：去重相同工具调用（G8：system 首条保持引用稳定以利 prompt cache）──
  if (tokens > maxTokens * L2_THRESHOLD) {
    const before = current.length
    const preTok = tokens
    const systemBefore = current[0]
    current = microCompact(current)
    if (systemBefore?.role === 'system' && current[0] !== systemBefore) {
      current[0] = systemBefore
    }
    const after = estimateRequestTokens(current, options.tools)
    if (before !== current.length) {
      log.info(`L2 MicroCompact: ${before} → ${current.length} messages, ${tokens} → ${after} tokens`)
      options.onCompact?.({
        level: 'L2_MicroCompact',
        preTokens: preTok,
        postTokens: after,
        preMessages: before,
        postMessages: current.length,
      })
    }
    tokens = after
  }

  // ── L3 Collapse：保留首尾，中间替换为 LLM 摘要（混合百分比 + 固定 Buffer 阈值） ──
  const l3ThresholdTokens = resolveAutoCompactThreshold(maxTokens)
  if (tokens > l3ThresholdTokens) {
    const before = current.length
    const preTok = tokens
    const useLLM = querySource === 'main' && !!options.llmConfig
    current = await collapse(current, maxTokens, useLLM ? options.llmConfig : undefined, preCompactFileReads, options.activeSkillName)
    const after = estimateRequestTokens(current, options.tools)
    log.info(`L3 Collapse: ${before} → ${current.length} messages, ${tokens} → ${after} tokens`, { usedLLM: useLLM })
    if (before !== current.length) {
      options.onCompact?.({
        level: 'L3_Collapse',
        preTokens: preTok,
        postTokens: after,
        preMessages: before,
        postMessages: current.length,
      })
    }
    tokens = after
  }

  // ── L4 AutoCompact：紧急全量重写（只在主循环 + 有 LLM 配置时触发） ──
  if (tokens > maxTokens * L4_THRESHOLD && querySource === 'main' && options.llmConfig) {
    const before = current.length
    const preTok = tokens
    current = await autoCompact(current, maxTokens, options.llmConfig, preCompactFileReads, options.activeSkillName)
    const after = estimateRequestTokens(current, options.tools)
    log.info(`L4 AutoCompact: ${before} → ${current.length} messages, ${tokens} → ${after} tokens`)
    options.onCompact?.({
      level: 'L4_AutoCompact',
      preTokens: preTok,
      postTokens: after,
      preMessages: before,
      postMessages: current.length,
    })
    tokens = after
  }

  return current
}

/**
 * 计算 preamble（前导消息）边界，返回最后一条 preamble 消息的索引。
 *
 * Preamble = 第一条 assistant 消息「之前」的所有消息（system + 用户任务说明）。
 * 这些消息包含任务锚点，压缩时必须永久保护。对照 CC groupMessagesByApiRound
 * 的 group 0：第一条 assistant 开启 group 1，此前都是 preamble。
 */
function getPreambleEndIndex(messages: ChatMessage[]): number {
  if (messages.length === 0) return -1

  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === 'assistant') {
      return i - 1 // preamble 到第一条 assistant 之前为止
    }
  }

  // 没有 assistant 消息，全部都是 preamble
  return messages.length - 1
}

const FILE_READ_TOOL_NAMES = new Set(['file_read'])
const MAX_RESTORED_FILES = 5
const MAX_RESTORED_TOKENS_PER_FILE = 5_000
const MAX_RESTORED_TOTAL_TOKENS = 50_000

interface RestoredFile {
  path: string
  content: string
  /** 在原消息序列中的位置，越大越近 */
  order: number
}

/**
 * 从「将被摘要掉」的消息中提取最近读取的文件内容。
 *
 * 压缩会把中段的 file_read 结果摘要成一句话，AI 随后可能重复 Read 同一文件。
 * 这里按路径去重（保留最近一次），取最近 MAX_RESTORED_FILES 个，作为附件
 * 重新注入压缩结果，避免重复工具调用。
 *
 * 对照 CC 的 createPostCompactFileAttachments（compact.ts），但我们没有独立的
 * readFileState 全局状态，改为直接从消息历史提取——纯函数，无副作用。
 */
function extractRecentFileReads(summarizedMessages: ChatMessage[]): RestoredFile[] {
  // toolCallId → 文件路径（从 assistant 的 toolCall arguments 解析）
  const toolCallPaths = new Map<string, string>()

  for (const msg of summarizedMessages) {
    if (msg.role === 'assistant' && msg.toolCalls) {
      for (const tc of msg.toolCalls) {
        if (!FILE_READ_TOOL_NAMES.has(tc.name)) continue
        try {
          const args = JSON.parse(tc.arguments || '{}') as { path?: string }
          if (args.path) toolCallPaths.set(tc.id, args.path)
        } catch {
          // 参数解析失败则跳过该调用
        }
      }
    }
  }

  // path → 最近一次读取结果（后出现的覆盖先出现的）
  const byPath = new Map<string, RestoredFile>()

  for (let i = 0; i < summarizedMessages.length; i++) {
    const msg = summarizedMessages[i]
    if (msg.role !== 'tool' || !msg.toolCallId) continue
    const filePath = toolCallPaths.get(msg.toolCallId)
    if (!filePath) continue
    // 跳过错误结果，避免把 "Error reading file" 当有效内容恢复
    if (msg.content.startsWith('Error')) continue
    byPath.set(filePath, { path: filePath, content: msg.content, order: i })
  }

  // 按 order 降序（最近的在前），取前 N 个
  return Array.from(byPath.values())
    .sort((a, b) => b.order - a.order)
    .slice(0, MAX_RESTORED_FILES)
}

/**
 * 将提取到的文件构造成一条附件消息，注入压缩后的上下文。
 * 严格限制单文件和总 token 上限，防止恢复本身导致上下文膨胀。
 * 返回 null 表示没有可恢复的文件。
 */
function buildFileRestoreMessage(files: RestoredFile[], activeSkillName?: string): { message: ChatMessage; rawBody: string } | null {
  const sections: string[] = []
  let totalTokens = 0

  if (activeSkillName) {
    sections.push(`### 当前激活技能\n- ${activeSkillName}（压缩前正在执行此技能流程，请继续遵循其约束）`)
  }

  for (const file of files) {
    let content = file.content
    let contentTokens = estimateTokens([{ role: 'user', content } as ChatMessage])

    if (contentTokens > MAX_RESTORED_TOKENS_PER_FILE) {
      // 截断到单文件上限（token → chars，用 estimateTokens 的 2.5 反推）
      content = content.slice(0, MAX_RESTORED_TOKENS_PER_FILE * 2.5) + '\n[... 已为压缩而截断]'
      contentTokens = MAX_RESTORED_TOKENS_PER_FILE
    }

    if (totalTokens + contentTokens > MAX_RESTORED_TOTAL_TOKENS) break

    sections.push(`### ${file.path}\n${content}`)
    totalTokens += contentTokens
  }

  if (sections.length === 0) return null

  const rawBody = sections.join('\n\n')
  return { message: compileContextMessage('files', rawBody), rawBody }
}

const MAX_VERBATIM_USER_CHARS = 2_400
const MAX_SINGLE_VERBATIM_USER_CHARS = 400

/**
 * 提取被压缩区间内的用户原话锚点（参考 OpenAI Codex 的 verbatim user message 保留策略）。
 *
 * 背景：多轮连续压缩后，LLM 摘要容易像“电话传话”一样稀释用户最初的诉求、限制条件与说话口吻。
 * 设计意图：按有界字符预算从新到旧抽取真实 user 消息原话（排除内部 recovery 占位与 system-reminder），
 *           按时间顺序附在压缩摘要末尾，零额外模型调用且自动随 compact_boundary 持久化。
 * 关键约束：总字符严格受 maxChars 限制，避免挤占压缩后的上下文恢复预算。
 */
export function appendVerbatimUserAnchors(
  summaryContent: string,
  summarizedMessages: ChatMessage[],
  maxChars = MAX_VERBATIM_USER_CHARS,
): string {
  const userEntries: string[] = []
  let usedChars = 0

  for (let i = summarizedMessages.length - 1; i >= 0; i--) {
    const m = summarizedMessages[i]
    if (m.role !== 'user' || m.id.startsWith('user-recovery-')) continue
    const cleaned = (m.content || '')
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (!cleaned) continue
    const clipped = cleaned.length > MAX_SINGLE_VERBATIM_USER_CHARS
      ? `${cleaned.slice(0, MAX_SINGLE_VERBATIM_USER_CHARS)}…`
      : cleaned
    const line = `- ${clipped}`
    if (usedChars + line.length + 1 > maxChars) {
      if (userEntries.length === 0 && maxChars > 20) {
        userEntries.push(`- ${clipped.slice(0, maxChars - 4)}…`)
      }
      break
    }
    userEntries.push(line)
    usedChars += line.length + 1
  }

  if (userEntries.length === 0) return summaryContent
  userEntries.reverse()
  return `${summaryContent}\n\n[压缩区间用户原话锚点]\n${userEntries.join('\n')}`
}

/**
 * 紧急截断 — 压缩熔断后的降级策略。
 *
 * 当 L1~L4 连续失败触发熔断时，不能什么都不做（下一轮会因超限崩溃）。
 * 这里强制保护 preamble + 保留最近消息，硬截断到目标 token 内。
 * 纯规则、零 LLM 成本、不会失败——是最后的安全兜底。
 *
 * 对照 CC：PTL 重试耗尽后抛 ERROR_MESSAGE_PROMPT_TOO_LONG 引导用户手动干预；
 * 我们是桌面伙伴产品，不适合把错误抛给用户，改为自动截断 + 保留最近上下文。
 */
export function emergencyTruncate(messages: ChatMessage[], targetTokens: number): ChatMessage[] {
  if (messages.length === 0) return messages

  const preambleEnd = getPreambleEndIndex(messages)
  const preamble = messages.slice(0, preambleEnd + 1)
  const rest = messages.slice(preambleEnd + 1)

  let tokens = estimateTokens(preamble)
  const kept: ChatMessage[] = []

  // 从最近往前保留，直到逼近目标
  for (let i = rest.length - 1; i >= 0; i--) {
    const msgTokens = estimateTokens([rest[i]])
    if (tokens + msgTokens > targetTokens && kept.length > 0) break
    kept.unshift(rest[i])
    tokens += msgTokens
  }

  return [...preamble, ...removeOrphanToolMessages(kept)]
}

/**
 * 移除孤儿 tool 消息 —— 仅保留紧跟在包含对应 toolCall.id 的 assistant 之后的 tool 消息，
 * 防止截断把 assistant(toolCalls) 删掉后，因后续轮次复用同名 callId 而在头部留下孤儿 tool 导致 API 400。
 */
function removeOrphanToolMessages(messages: ChatMessage[]): ChatMessage[] {
  const result: ChatMessage[] = []
  let activeCallIds: Set<string> | null = null
  for (const msg of messages) {
    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      activeCallIds = new Set(msg.toolCalls.map((tc) => tc.id))
      result.push(msg)
      continue
    }
    if (msg.role === 'tool') {
      if (msg.toolCallId && activeCallIds?.has(msg.toolCallId)) {
        result.push(msg)
      }
      continue
    }
    activeCallIds = null
    result.push(msg)
  }
  return result
}

/**
 * L1 原地清理可过期旧工具结果（对照 Claude Code microCompact）：
 * 不删 assistant+tool 骨架，只把最近窗口之外的大体积可过期工具输出替换为轻量占位摘要，对抗 Context Rot。
 */
export function clearExpiredToolResults(messages: ChatMessage[]): ChatMessage[] {
  const recentStart = Math.max(1, messages.length - RECENT_KEEP_COUNT)
  const callInfoById = new Map<string, { name: string; hint: string }>()
  for (const msg of messages) {
    if (msg.role === 'assistant' && msg.toolCalls) {
      for (const tc of msg.toolCalls) {
        let hint = ''
        try {
          const parsed = JSON.parse(tc.arguments || '{}') as Record<string, unknown>
          const rawTarget = parsed.path ?? parsed.command ?? parsed.query ?? parsed.url
          if (typeof rawTarget === 'string' && rawTarget.trim()) {
            hint = `(${rawTarget.trim().slice(0, 60)})`
          }
        } catch { /* ignore */ }
        callInfoById.set(tc.id, { name: tc.name, hint })
      }
    }
  }

  return messages.map((msg, index) => {
    if (index >= recentStart || msg.role !== 'tool' || !msg.toolCallId) return msg
    if (msg.content.length <= EXPIRED_TOOL_RESULT_MIN_CHARS) return msg
    if (msg.content.startsWith('[旧工具结果已清理')) return msg
    const info = callInfoById.get(msg.toolCallId)
    if (!info) return msg
    const isCompactable = COMPACTABLE_TOOL_NAMES.has(info.name) || info.name.startsWith('mcp__')
    if (!isCompactable) return msg
    return {
      ...msg,
      content: `[旧工具结果已清理：${info.name}${info.hint}（原 ${msg.content.length} 字）；如需详情请重新调用]`,
    }
  })
}

/**
 * L1 Snip — 删除最早的工具调用轮次（assistant+tool 对）。
 * 保护 preamble（任务说明）和最近消息。
 */
function snip(messages: ChatMessage[]): ChatMessage[] {
  const preambleEnd = getPreambleEndIndex(messages)
  const result: ChatMessage[] = []
  const recentStart = Math.max(preambleEnd + 1, messages.length - RECENT_KEEP_COUNT)
  let snipped = 0
  const MAX_SNIP = 5

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]

    // 保护 preamble、最近消息，以及达到 snip 上限
    if (i <= preambleEnd || i >= recentStart || snipped >= MAX_SNIP) {
      result.push(msg)
      continue
    }

    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      const toolCallIds = new Set(msg.toolCalls.map((tc) => tc.id))
      snipped++

      let j = i + 1
      while (j < messages.length && messages[j].role === 'tool' && messages[j].toolCallId && toolCallIds.has(messages[j].toolCallId!)) {
        j++
      }
      i = j - 1
      continue
    }

    result.push(msg)
  }

  return result
}

/**
 * L2 MicroCompact — 对重复的同名工具调用只保留最后一次结果；
 * G2：折叠中间区连续相同的大段 tool_result 文本。
 */
export function microCompact(messages: ChatMessage[]): ChatMessage[] {
  const toolCallLastSeen = new Map<string, number>()

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.role === 'assistant' && msg.toolCalls) {
      for (const tc of msg.toolCalls) {
        const key = `${tc.name}:${tc.arguments}`
        toolCallLastSeen.set(key, i)
      }
    }
  }

  const result: ChatMessage[] = []
  const recentStart = Math.max(1, messages.length - RECENT_KEEP_COUNT)
  const skipToolIds = new Set<string>()
  let lastToolContent: string | null = null

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]

    // 必须在 recentStart 短路之前跳过已删除 toolCall 对应的 tool 结果，防止跨边界留孤儿 tool 触发 API 400
    if (msg.role === 'tool' && msg.toolCallId && skipToolIds.has(msg.toolCallId)) {
      continue
    }

    if (i === 0 || i >= recentStart) {
      result.push(msg)
      lastToolContent = msg.role === 'tool' ? msg.content : null
      continue
    }

    if (msg.role === 'assistant' && msg.toolCalls) {
      const keptCalls = []
      const removedCalls = []

      for (const tc of msg.toolCalls) {
        const key = `${tc.name}:${tc.arguments}`
        if (toolCallLastSeen.get(key) !== i) {
          removedCalls.push(tc)
          skipToolIds.add(tc.id)
        } else {
          keptCalls.push(tc)
        }
      }

      if (removedCalls.length > 0 && keptCalls.length === 0) {
        result.push({
          ...msg,
          toolCalls: undefined,
          content: `[earlier duplicate tool calls removed: ${removedCalls.map((c) => c.name).join(', ')}]`,
        })
      } else if (removedCalls.length > 0) {
        result.push({ ...msg, toolCalls: keptCalls })
      } else {
        result.push(msg)
      }
      lastToolContent = null
      continue
    }

    if (msg.role === 'tool' && msg.toolCallId && skipToolIds.has(msg.toolCallId)) {
      continue
    }

    // G2：连续重复且较长的 tool 结果折叠
    if (
      msg.role === 'tool' &&
      lastToolContent !== null &&
      msg.content.length > 200 &&
      msg.content === lastToolContent
    ) {
      result.push({
        ...msg,
        content: '[duplicate tool result collapsed]',
      })
      continue
    }

    if (msg.role === 'tool') lastToolContent = msg.content
    else lastToolContent = null

    result.push(msg)
  }

  return result
}

/**
 * L3 Collapse — 保留 system prompt + 近期消息，中间替换为 LLM 生成的摘要。
 * 当 llmConfig 可用且 querySource='main' 时使用 LLM 生成摘要；否则降级为规则占位符。
 */
async function collapse(
  messages: ChatMessage[],
  maxTokens: number,
  llmConfig?: LLMConfig,
  preCompactFileReads: RestoredFile[] = [],
  activeSkillName?: string,
): Promise<ChatMessage[]> {
  const preambleEnd = getPreambleEndIndex(messages)
  const recentKeep = Math.max(RECENT_KEEP_COUNT, 8)
  const recentStart = Math.max(preambleEnd + 1, messages.length - recentKeep)

  // A1: 保护整个 preamble（system + 任务说明 + 首条回复），而非只保护 system
  const preamble = messages.slice(0, preambleEnd + 1)
  const recent = removeOrphanToolMessages(messages.slice(recentStart))
  const middleMessages = messages.slice(preambleEnd + 1, recentStart)

  if (middleMessages.length === 0) return messages

  const preCompactTokens = estimateTokens(messages)
  let summaryContent: string
  let usedLLM = false

  if (llmConfig) {
    try {
      summaryContent = await withQuerySource('compact', () => generateLLMSummary(middleMessages, llmConfig))
      usedLLM = true
    } catch (err) {
      log.warn('L3 LLM summary failed, falling back to rule-based', { error: String(err) })
      summaryContent = buildRuleSummary(middleMessages)
    }
  } else {
    summaryContent = buildRuleSummary(middleMessages)
  }
  summaryContent = appendVerbatimUserAnchors(summaryContent, middleMessages)

  // A2: 恢复压缩前最近读取的文件与活跃技能
  const fileRestore = buildFileRestoreMessage(preCompactFileReads, activeSkillName)
  const boundaryAnchorMessageId = [...middleMessages].reverse().find(m => m.id && m.role !== 'system')?.id

  const summaryMsg: ChatMessage = compileContextMessage('summary', summaryContent)
  Object.assign(summaryMsg, {
    // B3: boundary marker 元数据（postCompactTokens 在组装后回填）
    compactMetadata: {
      level: 'L3_Collapse',
      preCompactTokens,
      postCompactTokens: 0,
      trigger: 'proactive',
      compactedAt: Date.now(),
      usedLLM,
      ...(boundaryAnchorMessageId ? { boundaryAnchorMessageId } : {}),
      ...(fileRestore ? { fileRestoreContent: fileRestore.rawBody } : {}),
    },
  })

  const head = fileRestore ? [...preamble, summaryMsg, fileRestore.message] : [...preamble, summaryMsg]
  const result = [...head, ...recent]
  const finalTokens = estimateTokens(result)
  summaryMsg.compactMetadata!.postCompactTokens = finalTokens

  if (finalTokens > maxTokens) {
    log.warn('Context still over limit after L3 collapse, trimming recent messages', {
      tokens: finalTokens, maxTokens,
    })
    const trimmedRecent: ChatMessage[] = []
    for (let i = recent.length - 1; i >= 0; i--) {
      trimmedRecent.unshift(recent[i])
      if (estimateTokens([...head, ...trimmedRecent]) > maxTokens * 0.85) {
        trimmedRecent.shift()
        break
      }
    }
    return [...head, ...removeOrphanToolMessages(trimmedRecent)]
  }

  return result
}

/**
 * L4 AutoCompact — 紧急全量重写。将全部对话压缩为一条摘要 + 最近几条消息。
 * 只在主循环 (querySource='main') 且 L3 仍不够时触发。
 */
async function autoCompact(
  messages: ChatMessage[],
  maxTokens: number,
  llmConfig: LLMConfig,
  preCompactFileReads: RestoredFile[] = [],
  activeSkillName?: string,
): Promise<ChatMessage[]> {
  const preambleEnd = getPreambleEndIndex(messages)
  const recentKeep = 4
  const recentStart = Math.max(preambleEnd + 1, messages.length - recentKeep)
  // A1: 保护整个 preamble（含任务说明），而非只保护 system
  const preamble = messages.slice(0, preambleEnd + 1)
  const toSummarize = messages.slice(preambleEnd + 1, recentStart)
  const recent = removeOrphanToolMessages(messages.slice(recentStart))

  if (toSummarize.length === 0) return messages

  const preCompactTokens = estimateTokens(messages)
  let summaryContent: string
  let usedLLM = false
  try {
    summaryContent = await withQuerySource('compact', () => generateLLMSummary(toSummarize, llmConfig, true))
    usedLLM = true
  } catch (err) {
    log.warn('L4 AutoCompact LLM summary failed', { error: String(err) })
    summaryContent = buildRuleSummary(toSummarize)
  }
  summaryContent = appendVerbatimUserAnchors(summaryContent, toSummarize)

  // A2: 恢复压缩前最近读取的文件与活跃技能
  const fileRestore = buildFileRestoreMessage(preCompactFileReads, activeSkillName)
  const boundaryAnchorMessageId = [...toSummarize].reverse().find(m => m.id && m.role !== 'system')?.id

  const summaryMsg: ChatMessage = compileContextMessage('auto-summary', summaryContent)
  Object.assign(summaryMsg, {
    compactMetadata: {
      level: 'L4_AutoCompact',
      preCompactTokens,
      postCompactTokens: 0,
      trigger: 'proactive',
      compactedAt: Date.now(),
      usedLLM,
      ...(boundaryAnchorMessageId ? { boundaryAnchorMessageId } : {}),
      ...(fileRestore ? { fileRestoreContent: fileRestore.rawBody } : {}),
    },
  })

  const result = fileRestore
    ? [...preamble, summaryMsg, fileRestore.message, ...recent]
    : [...preamble, summaryMsg, ...recent]
  summaryMsg.compactMetadata!.postCompactTokens = estimateTokens(result)
  return result
}

function isSummaryPtlError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const status = (err as { status?: unknown }).status
  if (status === 413) return true
  const msg = err.message.toLowerCase()
  return msg.includes('prompt is too long') || msg.includes('maximum context length') || msg.includes('context_length_exceeded') || msg.includes('too many tokens')
}

/** 调用 LLM 生成对话摘要；遇 PTL（prompt_too_long）时渐进砍掉最旧 25% 历史重试（最多 3 次，对照 CC truncateHeadForPTLRetry）。 */
async function generateLLMSummary(
  messages: ChatMessage[],
  llmConfig: LLMConfig,
  comprehensive = false,
): Promise<string> {
  let candidate = messages
  let lastErr: unknown
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const raw = await chatComplete({
        config: llmConfig,
        request: compileCompactRequest(candidate, comprehensive),
        temperature: 0.2,
        maxTokens: comprehensive ? 1500 : 900,
        caller: 'summary',
      })
      const cleaned = formatCompactSummary(raw)
      const withMinSet = mergeMinSetIntoSummary(cleaned, extractRelationshipMinSet(messages))
      return `[上下文已压缩——对话摘要]\n${withMinSet}`
    } catch (err) {
      lastErr = err
      if (!isSummaryPtlError(err) || candidate.length <= 4) throw err
      const dropCount = Math.max(1, Math.floor(candidate.length * 0.25))
      log.warn('Summary LLM hit PTL, truncating oldest messages and retrying', { attempt: attempt + 1, before: candidate.length, dropCount })
      candidate = candidate.slice(dropCount)
    }
  }
  throw lastErr
}

/** 规则占位符摘要（不调用 LLM 的降级方案） */
function buildRuleSummary(middleMessages: ChatMessage[]): string {
  const userMsgCount = middleMessages.filter(m => m.role === 'user').length
  const assistantMsgCount = middleMessages.filter(m => m.role === 'assistant').length
  const toolMsgCount = middleMessages.filter(m => m.role === 'tool').length
  const toolNames = new Set<string>()

  for (const m of middleMessages) {
    if (m.toolCalls) {
      for (const tc of m.toolCalls) toolNames.add(tc.name)
    }
  }

  const parts = [
    '[上下文已压缩——早期对话摘要]',
    `此前对话包含 ${userMsgCount} 条用户消息、${assistantMsgCount} 条助手回复和 ${toolMsgCount} 条工具结果。`,
  ]

  if (toolNames.size > 0) {
    parts.push(`使用过的工具：${Array.from(toolNames).join(', ')}。`)
  }

  parts.push('早期消息讨论的关键主题已压缩，以节省上下文空间。')
  parts.push('如果需要引用更早的上下文，请让用户补充说明。')

  // M30-G2：规则摘要也并入关系最小集，避免降级路径丢关系
  return mergeMinSetIntoSummary(parts.join('\n'), extractRelationshipMinSet(middleMessages))
}
