/**
 * LLM Provider 路由 — 根据 baseUrl 或显式配置自动路由到不同适配器。
 *
 * 架构设计原则：LLM Adapter 抽象；多模型支持；统一 yield 接口。
 *
 * 路由逻辑：
 * 1. 如果 config.provider 显式指定，直接使用
 * 2. 否则根据 baseUrl 自动检测
 * 3. 默认 fallback 到 OpenAI 兼容格式
 */

import type { LLMConfig, LLMProvider } from '../../../src/shared/types'
import { resolveAnthropicThinkingPatch, resolveGeminiThinkingPatch } from '../../../src/shared/model-thinking'
import { createLogger } from '../utils/logger'
import { PROVIDER_DETECTION_RULES, detectProviderFromBaseUrl } from '../../../src/shared/llm-connection-test'
export { PROVIDER_DETECTION_RULES, detectProviderFromBaseUrl } from '../../../src/shared/llm-connection-test'

const log = createLogger('ProviderRouter')

/**
 * 将协议路径拼到 Base URL；桌面 Agent 实践 清单有时带版本前缀，而本项目旧配置有时不带。
 * 统一在这里消除重复的 /v1 或 /v1beta，避免一键套用预设后请求变成 /v1/v1/*。
 */
export function appendApiPath(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, '')
  const normalizedPath = path.replace(/^\/+/, '')
  const basePath = (base.match(/^https?:\/\/[^/]+(\/.*)?$/)?.[1] ?? '').replace(/\/+$/, '')
  const pathWithoutVersion = normalizedPath.replace(/^(?:v1|v1beta)\//, '')
  if (basePath.endsWith('/v1') && normalizedPath.startsWith('v1/')) return `${base}/${pathWithoutVersion}`
  if (basePath.endsWith('/v1beta') && normalizedPath.startsWith('v1beta/')) return `${base}/${pathWithoutVersion}`
  return `${base}/${normalizedPath}`
}

/**
 * 检测 Provider 类型。
 * 显式 provider 优先；auto / 未指定时才使用 Base URL 规则。
 */
export function detectProvider(config: LLMConfig): Exclude<LLMProvider, 'auto'> {
  if (config.provider && config.provider !== 'auto') return config.provider

  const provider = detectProviderFromBaseUrl(config.baseUrl)
  if (provider === 'openai' && !PROVIDER_DETECTION_RULES.some(({ pattern }) => pattern.test(config.baseUrl))) {
    log.debug('Provider fallback to openai', { baseUrl: config.baseUrl })
  } else {
    log.debug('Provider auto-detected', { baseUrl: config.baseUrl, provider })
  }
  return provider
}

function safeParseToolArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      return {}
    }
  }
  return {}
}

function parseDataUrl(url: string): { mimeType: string; data: string } | null {
  const match = /^data:([^;]+);base64,(.+)$/.exec(url)
  if (!match) return null
  return { mimeType: match[1], data: match[2] }
}

function convertContentForAnthropic(content: unknown): unknown {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content ?? ''
  return content.map(part => {
    if (!part || typeof part !== 'object') return part
    const p = part as Record<string, unknown>
    if (p.type === 'text') {
      return { type: 'text', text: String(p.text ?? '') }
    }
    if (p.type === 'image_url') {
      const imgUrl = (p.image_url as Record<string, unknown> | undefined)?.url
      if (typeof imgUrl === 'string') {
        const parsed = parseDataUrl(imgUrl)
        if (parsed) {
          return {
            type: 'image',
            source: { type: 'base64', media_type: parsed.mimeType, data: parsed.data },
          }
        }
        return {
          type: 'image',
          source: { type: 'url', url: imgUrl },
        }
      }
    }
    return p
  })
}

function convertContentToGeminiParts(content: unknown): Array<Record<string, unknown>> {
  if (typeof content === 'string') {
    return content ? [{ text: content }] : []
  }
  if (!Array.isArray(content)) return []
  const parts: Array<Record<string, unknown>> = []
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    const p = part as Record<string, unknown>
    if (p.type === 'text' && typeof p.text === 'string') {
      parts.push({ text: p.text })
    } else if (p.type === 'image_url') {
      const imgUrl = (p.image_url as Record<string, unknown> | undefined)?.url
      if (typeof imgUrl === 'string') {
        const parsed = parseDataUrl(imgUrl)
        if (parsed) {
          parts.push({ inlineData: { mimeType: parsed.mimeType, data: parsed.data } })
        }
      }
    }
  }
  return parts
}

function toAnthropicBlocks(content: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(content)) return content as Array<Record<string, unknown>>
  if (typeof content === 'string' && content) return [{ type: 'text', text: content }]
  return []
}

function pushAnthropicMessage(
  apiMessages: Array<Record<string, unknown>>,
  role: 'user' | 'assistant',
  content: unknown,
): void {
  const last = apiMessages[apiMessages.length - 1]
  if (last && last.role === role) {
    last.content = [...toAnthropicBlocks(last.content), ...toAnthropicBlocks(content)]
    return
  }
  apiMessages.push({ role, content })
}

/**
 * 构建 Anthropic Messages API 请求体
 */
export function buildAnthropicBody(
  config: LLMConfig,
  messages: Record<string, unknown>[],
  tools?: Record<string, unknown>[],
  options?: { enablePromptCache?: boolean },
): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const enableCache = options?.enablePromptCache ?? false
  const systemMessages = messages.filter(m => m.role === 'system')
  const nonSystemMessages = messages.filter(m => m.role !== 'system')

  // 背景：Anthropic Messages API 要求 user/assistant 严格交替、首条必须为 user，且 tool_result 必须放在 user 消息内。
  // 设计意图：统一合并任意连续同角色消息（含 tool→tool、tool→user、连续 user/assistant），并把 OpenAI image_url 转为 Anthropic image block。
  // 关键约束：tool_use.input 必须是合法 JSON 对象，解析失败时安全降级为 {} 避免整次请求崩溃。
  const apiMessages: Array<Record<string, unknown>> = []

  for (const m of nonSystemMessages) {
    if (m.role === 'assistant' && m.tool_calls) {
      const toolUse = (m.tool_calls as Array<Record<string, unknown>>).map(tc => {
        const fn = tc.function as Record<string, string> | undefined
        return {
          type: 'tool_use',
          id: tc.id,
          name: fn?.name,
          input: safeParseToolArgs(fn?.arguments),
        }
      })
      const content: unknown[] = []
      // Anthropic Extended Thinking 要求 assistant 工具轮次先回传 thinking/redacted_thinking 块，再放 text 与 tool_use
      if (Array.isArray(m._thinkingBlocks)) {
        for (const tb of m._thinkingBlocks as Array<Record<string, unknown>>) {
          if (tb?.type === 'thinking' && typeof tb.thinking === 'string' && typeof tb.signature === 'string' && tb.signature) {
            content.push({ type: 'thinking', thinking: tb.thinking, signature: tb.signature })
          } else if (tb?.type === 'redacted_thinking' && typeof tb.data === 'string' && tb.data) {
            content.push({ type: 'redacted_thinking', data: tb.data })
          }
        }
      }
      if (typeof m.content === 'string' && m.content) {
        content.push({ type: 'text', text: m.content })
      } else if (Array.isArray(m.content)) {
        const converted = convertContentForAnthropic(m.content)
        if (Array.isArray(converted)) content.push(...converted)
      }
      content.push(...toolUse)
      pushAnthropicMessage(apiMessages, 'assistant', content)
      continue
    }

    if (m.role === 'tool') {
      const toolResultBlock = {
        type: 'tool_result',
        tool_use_id: m.tool_call_id,
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''),
      }
      pushAnthropicMessage(apiMessages, 'user', [toolResultBlock])
      continue
    }

    const role = m.role === 'assistant' ? 'assistant' : 'user'
    const converted = convertContentForAnthropic(m.content)
    if (role === 'assistant' && (converted === '' || (Array.isArray(converted) && converted.length === 0))) {
      continue
    }
    pushAnthropicMessage(apiMessages, role, converted)
  }

  if (apiMessages.length > 0 && apiMessages[0].role === 'assistant') {
    const protocolPlaceholder = '.'
    apiMessages.unshift({ role: 'user', content: protocolPlaceholder })
  }

  // Anthropic 经典 3 断点缓存：tools 末尾 + system 末尾 + 历史消息倒数第 2 条末尾，让多轮历史也吃满 90% 缓存折扣。
  if (enableCache && apiMessages.length >= 2) {
    const cacheIdx = apiMessages.length - 2
    const targetMsg = apiMessages[cacheIdx]
    if (typeof targetMsg.content === 'string') {
      targetMsg.content = [{ type: 'text', text: targetMsg.content, cache_control: { type: 'ephemeral' } }]
    } else if (Array.isArray(targetMsg.content) && targetMsg.content.length > 0) {
      const blocks = targetMsg.content.map((block) =>
        block && typeof block === 'object' ? { ...(block as Record<string, unknown>) } : block,
      )
      const lastBlock = blocks[blocks.length - 1]
      if (lastBlock && typeof lastBlock === 'object') {
        (lastBlock as Record<string, unknown>).cache_control = { type: 'ephemeral' }
      }
      targetMsg.content = blocks
    }
  }

  const anthropicThinking = resolveAnthropicThinkingPatch(config)
  const requestedMaxTokens = config.maxTokens || 4096
  const body: Record<string, unknown> = {
    model: config.model,
    messages: apiMessages,
    // Anthropic Messages 要求 max_tokens，且启用 thinking 时必须严格大于 budget_tokens。
    max_tokens: anthropicThinking.minMaxTokens ? Math.max(requestedMaxTokens, anthropicThinking.minMaxTokens) : requestedMaxTokens,
    stream: true,
  }

  if (systemMessages.length > 0) {
    const systemText = systemMessages.map(m => m.content).join('\n\n')
    if (enableCache) {
      body.system = [{ type: 'text', text: systemText, cache_control: { type: 'ephemeral' } }]
    } else {
      body.system = systemText
    }
  }
  if (anthropicThinking.thinking) body.thinking = anthropicThinking.thinking
  if (!anthropicThinking.omitSamplingParams) {
    if (config.temperature !== undefined) body.temperature = config.temperature
    if (config.topP !== undefined) body.top_p = config.topP
  }

  if (tools && tools.length > 0) {
    const mapped = tools.map(t => {
      const fn = (t as Record<string, unknown>).function as Record<string, unknown>
      return {
        name: fn.name,
        description: fn.description,
        input_schema: fn.parameters,
      }
    })
    if (enableCache && mapped.length > 0) {
      (mapped[mapped.length - 1] as Record<string, unknown>).cache_control = { type: 'ephemeral' }
    }
    body.tools = mapped
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-api-key': config.apiKey,
    'anthropic-version': '2023-06-01',
  }
  if (enableCache) {
    headers['anthropic-beta'] = 'prompt-caching-2024-07-31'
  }

  return {
    url: appendApiPath(config.baseUrl, 'v1/messages'),
    headers,
    body,
  }
}

/**
 * 构建 Gemini API 请求体
 */
export function buildGeminiBody(
  config: LLMConfig,
  messages: Record<string, unknown>[],
  tools?: Record<string, unknown>[],
): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const systemInstruction = messages
    .filter(m => m.role === 'system')
    .map(m => m.content as string)
    .join('\n\n')

  // 背景：Gemini API 要求工具调用使用 functionCall/functionResponse parts，图片使用 inlineData，且并行工具响应需合并在同一 user turn。
  // 设计意图：遍历非 system 消息时同步建立 tool_call_id -> function name 映射，正确翻译 assistant.tool_calls、role='tool' 与多模态 image_url。
  // 关键约束：每个 content 的 parts 不能为空数组，否则 Gemini 会返回 400。
  const toolCallNameById = new Map<string, string>()
  const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = []
  const pushGeminiContent = (role: 'user' | 'model', parts: Array<Record<string, unknown>>) => {
    const safeParts = parts.length > 0 ? parts : [{ text: '' }]
    const last = contents[contents.length - 1]
    if (last && last.role === role) {
      last.parts.push(...safeParts)
    } else {
      contents.push({ role, parts: safeParts })
    }
  }

  for (const m of messages) {
    if (m.role === 'system') continue

    if (m.role === 'assistant') {
      const parts = convertContentToGeminiParts(m.content)
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls as Array<Record<string, unknown>>) {
          const fn = tc.function as Record<string, unknown> | undefined
          const name = typeof fn?.name === 'string' ? fn.name : ''
          if (tc.id && name) toolCallNameById.set(String(tc.id), name)
          parts.push({
            functionCall: {
              name,
              args: safeParseToolArgs(fn?.arguments),
            },
          })
        }
      }
      pushGeminiContent('model', parts)
      continue
    }

    if (m.role === 'tool') {
      const toolName =
        (m.tool_call_id ? toolCallNameById.get(String(m.tool_call_id)) : undefined) ||
        (typeof m.name === 'string' && m.name ? m.name : 'tool')
      const responsePart = {
        functionResponse: {
          name: toolName,
          response: {
            result: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''),
          },
        },
      }
      pushGeminiContent('user', [responsePart])
      continue
    }

    const parts = convertContentToGeminiParts(m.content)
    pushGeminiContent('user', parts)
  }

  const geminiThinking = resolveGeminiThinkingPatch(config)
  const generationConfig: Record<string, unknown> = {
    ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
    ...(config.topP !== undefined ? { topP: config.topP } : {}),
    ...(config.maxTokens !== undefined ? { maxOutputTokens: config.maxTokens } : {}),
    ...(geminiThinking.thinkingConfig ? { thinkingConfig: geminiThinking.thinkingConfig } : {}),
  }
  const body: Record<string, unknown> = {
    contents,
    ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
  }

  if (systemInstruction) {
    body.systemInstruction = { parts: [{ text: systemInstruction }] }
  }

  if (tools && tools.length > 0) {
    body.tools = [{
      functionDeclarations: tools.map(t => {
        const fn = (t as Record<string, unknown>).function as Record<string, unknown>
        return {
          name: fn.name,
          description: fn.description,
          parameters: fn.parameters,
        }
      }),
    }]
  }

  const model = config.model || 'gemini-pro'
  return {
    url: `${appendApiPath(config.baseUrl, `v1beta/models/${model}:streamGenerateContent`)}?alt=sse`,
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': config.apiKey,
    },
    body,
  }
}
