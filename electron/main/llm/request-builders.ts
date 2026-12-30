/**
 * Provider 请求构造纯函数。
 *
 * 背景：OpenAI 请求体曾藏在 streamChatSingle 闭包中，Debug 无法验证真实字段而只能复制说明。
 * 设计意图：三协议适配器都通过可测试的纯构造器形成请求；网络发送仍由 llm/index.ts 负责。
 * 关键约束：构造器会携带传入的 API Key，调用方不得把返回 headers / URL 原样写入日志或资产目录。
 */

import type {
  ChatMessage,
  LLMConfig,
  ResponseFormat,
  ToolDefinition,
} from '../../../src/shared/types'
import { resolveOpenAIRequestConstraints, resolveOpenAIThinkingPatch } from '../../../src/shared/model-thinking'

/** 将 ChatMessage[] 转为 OpenAI 兼容消息格式，供三家适配器继续转换。 */
export function buildOpenAICompatibleMessages(
  messages: ChatMessage[],
  opts?: { stripImages?: boolean; includeAnthropicThinking?: boolean },
): Record<string, unknown>[] {
  const result: Record<string, unknown>[] = []
  const stripImages = opts?.stripImages ?? false
  const includeAnthropicThinking = opts?.includeAnthropicThinking ?? false

  const pendingToolPreviewImages: Array<{ dataUrl: string; fileName?: string }> = []
  const flushToolPreviewImages = (): void => {
    if (pendingToolPreviewImages.length === 0) return
    const batch = pendingToolPreviewImages.splice(0, pendingToolPreviewImages.length)
    if (stripImages) return
    // 背景：OpenAI Chat Completions 要求 role=tool 的 content 为纯文本，不能内嵌 image_url，
    // 而 Anthropic/Gemini 会把紧随其后的 user 消息自动合并到同一 user 回合（tool_result/functionResponse + image）。
    // 设计意图：在连续 tool 结果批次结束后统一追加一条紧凑视觉自检消息，兼顾三家协议合规性与 Vision 自动降级。
    // 关键约束：绝不能插在两条相邻 role=tool 之间破坏 assistant(tool_calls) → tool* 邻接协议。
    const labels = batch.map(img => img.fileName || 'generated.png').join('、')
    const contentParts: Record<string, unknown>[] = [
      { type: 'text', text: `[工具生成图片预览: ${labels}]` },
    ]
    for (const img of batch) {
      contentParts.push({
        type: 'image_url',
        image_url: { url: img.dataUrl, detail: 'auto' },
      })
    }
    result.push({ role: 'user', content: contentParts })
  }

  for (const msg of messages) {
    if (msg.role !== 'tool') {
      flushToolPreviewImages()
    }
    if (msg.role === 'user' || msg.role === 'system') {
      if (msg.images && msg.images.length > 0) {
        if (stripImages) {
          const placeholders = msg.images.map(img => `[图片: ${img.fileName || '附件'}（当前模型不支持视觉识别，无法直接查看图片内容）]`).join(' ')
          const text = [msg.content, placeholders].filter(Boolean).join('\n')
          result.push({ role: msg.role, content: text })
        } else {
          const contentParts: Record<string, unknown>[] = []
          if (msg.content) contentParts.push({ type: 'text', text: msg.content })
          for (const img of msg.images) {
            contentParts.push({
              type: 'image_url',
              image_url: { url: img.dataUrl, detail: 'auto' },
            })
          }
          result.push({ role: msg.role, content: contentParts })
        }
      } else {
        result.push({ role: msg.role, content: msg.content })
      }
    } else if (msg.role === 'assistant') {
      // 空 assistant 且没有工具调用不是合法的对话消息。它通常来自模型在
      // max_tokens 截断时只产生 reasoning 的异常响应，不能把这个坏状态继续
      // 发送给 Provider，否则错误会在下一轮变成无关的请求失败。
      if (!msg.content && (!msg.toolCalls || msg.toolCalls.length === 0)) continue
      const apiMsg: Record<string, unknown> = { role: 'assistant' }
      if (msg.content) apiMsg.content = msg.content
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        // DeepSeek Reasoner 等推理模型要求工具调用后的多轮续推回传 reasoning_content
        if (msg.reasoning) apiMsg.reasoning_content = msg.reasoning
        if (includeAnthropicThinking && msg.thinkingBlocks && msg.thinkingBlocks.length > 0) {
          apiMsg._thinkingBlocks = msg.thinkingBlocks
        }
        apiMsg.tool_calls = msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: tc.arguments || '{}' },
        }))
      }
      result.push(apiMsg)
    } else if (msg.role === 'tool') {
      // 背景：当当前模型不支持视觉识别或触发去图重试（stripImages=true）时，工具返回的 previewImages 不会发往模型。
      // 设计意图：在对应 role='tool' 原位追加纯事实占位说明而非静默丢弃，确保 OpenAI/Anthropic/Gemini 三协议
      //           都能准确表达工具图片已移除，且不内联行为指令、不破坏连续 tool 消息的邻接协议。
      // 关键约束：绝不能在此处插入额外 role='user' 消息或内联行为指令；行为约束统一由已注册的 Prompt 资产定义。
      let toolContent = msg.content
      if (msg.images && msg.images.length > 0) {
        if (stripImages) {
          const labels = msg.images.map(img => img.fileName || '预览图').join('、')
          const degradeNotice = `[工具图片已移除: ${labels}（共 ${msg.images.length} 张，当前模型不支持视觉识别或已去图，未附带画面内容）]`
          toolContent = toolContent ? `${toolContent}\n\n${degradeNotice}` : degradeNotice
        } else {
          for (const img of msg.images) {
            pendingToolPreviewImages.push({ dataUrl: img.dataUrl, fileName: img.fileName })
          }
        }
      }
      result.push({
        role: 'tool',
        tool_call_id: msg.toolCallId,
        content: toolContent,
      })
    }
  }
  flushToolPreviewImages()

  return result
}

/** 将 inputExamples 拼到工具描述末尾，三家 Provider 共用同一文本。 */
export function appendExamplesToDescription(tool: ToolDefinition): string {
  if (!tool.inputExamples || tool.inputExamples.length === 0) return tool.description
  const examples = tool.inputExamples
    .map((example, index) => `示例 ${index + 1}：${JSON.stringify(example)}`)
    .join('\n')
  return `${tool.description}\n\n输入示例：\n${examples}`
}

/** 将 ToolDefinition 转为 OpenAI tools 格式，Anthropic / Gemini 再从该中间形态映射。 */
export function toOpenAITool(tool: ToolDefinition): Record<string, unknown> {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: appendExamplesToDescription(tool),
      parameters: tool.parameters,
    },
  }
}

/**
 * 构造 OpenAI Compatible Chat Completions 请求。
 *
 * 背景：运行时需要在 Vision 首次失败后用同一参数去图重试。
 * 设计意图：把 URL、认证方式和 body 放进同一纯函数，首次请求与降级请求只改变 stripImages。
 * 关键约束：有密钥才带 Authorization；只允许交给 fetch，Debug 资产必须自行脱敏摘要。
 */
export function buildOpenAIRequest(input: {
  config: LLMConfig
  messages: ChatMessage[]
  tools?: ToolDefinition[]
  responseFormat?: ResponseFormat
  stripImages?: boolean
}): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const { config, messages, tools, responseFormat } = input
  const body: Record<string, unknown> = {
    model: config.model,
    messages: buildOpenAICompatibleMessages(messages, { stripImages: input.stripImages }),
    stream: true,
    stream_options: { include_usage: true },
  }
  const thinkingPatch = config.thinking ? {} : resolveOpenAIThinkingPatch(config)
  const requestConstraints = resolveOpenAIRequestConstraints(config)
  const omitSamplingParams = Boolean(thinkingPatch.omitSamplingParams || requestConstraints.omitSamplingParams)
  if (!omitSamplingParams) {
    if (config.temperature !== undefined) body.temperature = config.temperature
    if (config.topP !== undefined) body.top_p = config.topP
  }
  if (config.maxTokens !== undefined) {
    body[requestConstraints.maxTokensField] = config.maxTokens
  }
  if (config.thinking) {
    body.thinking = config.thinking
  } else {
    if (thinkingPatch.thinking) body.thinking = thinkingPatch.thinking
    if (thinkingPatch.reasoning_effort) body.reasoning_effort = thinkingPatch.reasoning_effort
  }
  if (responseFormat && responseFormat.type !== 'text') body.response_format = responseFormat
  if (tools && tools.length > 0) body.tools = tools.map(toOpenAITool)

  return {
    url: `${config.baseUrl}/chat/completions`,
    headers: {
      'Content-Type': 'application/json',
      ...(config.apiKey.trim() ? { Authorization: `Bearer ${config.apiKey}` } : {}),
    },
    body,
  }
}
