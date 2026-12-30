import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyChatDisplayPreset,
  CHAT_DISPLAY_FLAGS,
  DEFAULT_CHAT_DISPLAY_PREFERENCES,
  estimateActualCostDisplay,
  formatActualUsageSummary,
  formatProcessElapsedZh,
  parseChatDisplayPreferences,
  resolveChatDisplayPreset,
  validateChatDisplayPreferencesJson,
} from '../../src/shared/chat-display'
import {
  detectModelThinkingCapability,
  isThinkingEffort,
  resolveAnthropicThinkingPatch,
  resolveGeminiThinkingPatch,
  resolveOpenAIRequestConstraints,
  resolveOpenAIThinkingPatch,
  resolveSupportedEffort,
  type ThinkingEffort,
} from '../../src/shared/model-thinking'
import { buildOpenAIRequest } from '../../electron/main/llm/request-builders'
import { buildAnthropicBody, buildGeminiBody } from '../../electron/main/llm/provider-router'
import { buildFallbackConfig } from '../../electron/main/llm/failover'
import { createInitialChatTurnData, reduceAgentStreamEvent } from '../../src/stores/chat-turn-store'

const { getAllSettings, getSetting } = vi.hoisted(() => ({
  getAllSettings: vi.fn(),
  getSetting: vi.fn(),
}))

vi.mock('../../electron/main/storage/settings-store', () => ({
  getAllSettings,
  getSetting,
}))

const { loadAuxLLMConfig, loadMainLLMConfig } = await import('../../electron/main/llm/aux-config')

describe('对话显示三预设与七开关', () => {
  it('默认标准模式启用思考与耗时，三预设与自定义态可双向推导', () => {
    expect(DEFAULT_CHAT_DISPLAY_PREFERENCES).toEqual({
      reasoning: true,
      elapsed: true,
      tools: false,
      usage: false,
      cost: false,
      model: false,
      shortcut: false,
    })
    expect(resolveChatDisplayPreset(DEFAULT_CHAT_DISPLAY_PREFERENCES)).toBe('standard')
    expect(resolveChatDisplayPreset(applyChatDisplayPreset('immersive'))).toBe('immersive')
    expect(resolveChatDisplayPreset(applyChatDisplayPreset('pro'))).toBe('pro')

    const custom = { ...applyChatDisplayPreset('pro'), cost: false }
    expect(resolveChatDisplayPreset(custom)).toBeNull()
    expect(resolveChatDisplayPreset({ ...custom, cost: true })).toBe('pro')

    const backToImmersive = { ...DEFAULT_CHAT_DISPLAY_PREFERENCES, reasoning: false, elapsed: false }
    expect(resolveChatDisplayPreset(backToImmersive)).toBe('immersive')
    expect(CHAT_DISPLAY_FLAGS).toHaveLength(7)
  })

  it('严格校验 IPC 载荷并容错解析历史损坏值', () => {
    expect(validateChatDisplayPreferencesJson(JSON.stringify(DEFAULT_CHAT_DISPLAY_PREFERENCES))).toBeNull()
    expect(validateChatDisplayPreferencesJson('{')).not.toBeNull()
    expect(validateChatDisplayPreferencesJson('[]')).not.toBeNull()
    expect(validateChatDisplayPreferencesJson('{"unknown":true}')).not.toBeNull()
    expect(validateChatDisplayPreferencesJson('{"reasoning":"yes"}')).not.toBeNull()

    expect(parseChatDisplayPreferences('{bad')).toEqual(DEFAULT_CHAT_DISPLAY_PREFERENCES)
    expect(parseChatDisplayPreferences('{"reasoning":false,"model":true}')).toMatchObject({
      reasoning: false,
      elapsed: true,
      model: true,
    })
  })

  it('实际用量缺失时不推算，缺少可靠单价时隐藏费用估算', () => {
    expect(formatActualUsageSummary(null)).toBeNull()
    expect(formatActualUsageSummary(undefined)).toBeNull()
    expect(formatActualUsageSummary({ promptTokens: 0, completionTokens: 0 })).toBeNull()
    expect(formatActualUsageSummary({ promptTokens: 1280, completionTokens: 320 })).toBe('输入 1,280 · 输出 320 Token')

    expect(estimateActualCostDisplay({ usage: { promptTokens: 1280, completionTokens: 320 } })).toBeNull()
    expect(estimateActualCostDisplay({ usage: null, unitPricing: { inputPerMillion: 2, outputPerMillion: 8 } })).toBeNull()
    expect(
      estimateActualCostDisplay({
        usage: { promptTokens: 1000, completionTokens: 500 },
        unitPricing: { inputPerMillion: 2, outputPerMillion: 8, currency: 'CNY' },
      }),
    ).toBe('预估 ¥0.006')

    expect(formatProcessElapsedZh(0)).toBe('0秒')
    expect(formatProcessElapsedZh(38)).toBe('38秒')
    expect(formatProcessElapsedZh(60)).toBe('1分')
    expect(formatProcessElapsedZh(72)).toBe('1分12秒')
  })
})

describe('模型思考强度能力与三协议请求构造（保守白名单、零重复档位与协议约束）', () => {
  it('所有白名单支持型号的每一可选档位均映射到唯一出站参数，且不支持关闭时不含 off', () => {
    const cases: Array<{
      protocol: 'openai' | 'anthropic' | 'gemini'
      baseUrl: string
      model: string
      expectedEfforts: readonly ThinkingEffort[]
      canDisable: boolean
    }> = [
      { protocol: 'openai', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', expectedEfforts: ['off', 'low', 'high', 'max'], canDisable: true },
      { protocol: 'openai', baseUrl: 'https://api.deepseek.com', model: 'deepseek-reasoner', expectedEfforts: ['off', 'low', 'high', 'max'], canDisable: true },
      { protocol: 'openai', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', expectedEfforts: ['off', 'low', 'high', 'max'], canDisable: true },
      { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'o3-mini', expectedEfforts: ['low', 'medium', 'high'], canDisable: false },
      { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5', expectedEfforts: ['low', 'medium', 'high'], canDisable: false },
      { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.1', expectedEfforts: ['off', 'low', 'medium', 'high'], canDisable: true },
      { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.2', expectedEfforts: ['off', 'low', 'medium', 'high', 'max'], canDisable: true },
      { protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-6', expectedEfforts: ['off', 'low', 'medium', 'high', 'max'], canDisable: true },
      { protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-flash', expectedEfforts: ['off', 'low', 'medium', 'high', 'max'], canDisable: true },
      { protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-pro', expectedEfforts: ['low', 'medium', 'high', 'max'], canDisable: false },
      { protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-3-pro', expectedEfforts: ['low', 'high'], canDisable: false },
      { protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-3.1-pro', expectedEfforts: ['low', 'medium', 'high'], canDisable: false },
      { protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-3-flash', expectedEfforts: ['low', 'medium', 'high'], canDisable: false },
    ]

    for (const c of cases) {
      const cap = detectModelThinkingCapability({ provider: c.protocol, baseUrl: c.baseUrl, model: c.model })
      expect(cap.supported, c.model).toBe(true)
      expect(cap.supportedEfforts, c.model).toEqual(c.expectedEfforts)
      expect(cap.canDisable, c.model).toBe(c.canDisable)
      if (!c.canDisable) expect(cap.supportedEfforts, c.model).not.toContain('off')

      const payloads = cap.supportedEfforts.map((effort) => {
        if (c.protocol === 'openai') {
          return JSON.stringify(resolveOpenAIThinkingPatch({ provider: 'openai', baseUrl: c.baseUrl, model: c.model, thinkingEffort: effort }))
        }
        if (c.protocol === 'anthropic') {
          return JSON.stringify(resolveAnthropicThinkingPatch({ provider: 'anthropic', baseUrl: c.baseUrl, model: c.model, thinkingEffort: effort }))
        }
        return JSON.stringify(resolveGeminiThinkingPatch({ provider: 'gemini', baseUrl: c.baseUrl, model: c.model, thinkingEffort: effort }))
      })
      // 严禁任何两档映射到相同出站参数
      expect(new Set(payloads).size, `${c.model} 存在重复档位映射: ${payloads.join(' | ')}`).toBe(cap.supportedEfforts.length)
    }
  })

  it('DeepSeek 官方模型按 api-docs.deepseek.com 构造四档，旧 R1 与第三方中转回退默认', () => {
    expect(isThinkingEffort('max')).toBe(true)
    expect(isThinkingEffort('ultra')).toBe(false)

    const cap = detectModelThinkingCapability({ baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-pro' })
    expect(cap).toEqual({
      supported: true,
      family: 'deepseek',
      supportedEfforts: ['off', 'low', 'high', 'max'],
      canDisable: true,
    })
    expect(resolveSupportedEffort(cap, 'medium')).toBe('high')

    // 旧 deepseek-r1 与中转站 DeepSeek 不假设支持 reasoning_effort，统一回退默认
    expect(detectModelThinkingCapability({ baseUrl: 'https://api.deepseek.com', model: 'deepseek-r1' }).supported).toBe(false)
    expect(detectModelThinkingCapability({ baseUrl: 'https://openrouter.ai/api/v1', model: 'deepseek/deepseek-reasoner' }).supported).toBe(false)

    const offReq = buildOpenAIRequest({
      config: { apiKey: 'k', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', maxTokens: 4096, thinkingEffort: 'off' },
      messages: [{ id: '1', role: 'user', content: 'hi', timestamp: 1 }],
    })
    expect(offReq.body.thinking).toEqual({ type: 'disabled' })
    expect(offReq.body).not.toHaveProperty('reasoning_effort')
    expect(offReq.body.max_tokens).toBe(4096)
    expect(offReq.body).not.toHaveProperty('max_completion_tokens')

    const lowReq = buildOpenAIRequest({
      config: { apiKey: 'k', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', thinkingEffort: 'low' },
      messages: [{ id: '1', role: 'user', content: 'hi', timestamp: 1 }],
    })
    expect(lowReq.body.thinking).toEqual({ type: 'enabled' })
    expect(lowReq.body.reasoning_effort).toBe('low')

    const mediumReq = buildOpenAIRequest({
      config: { apiKey: 'k', baseUrl: 'https://api.deepseek.com', model: 'deepseek-reasoner', thinkingEffort: 'medium' },
      messages: [{ id: '1', role: 'user', content: 'hi', timestamp: 1 }],
    })
    expect(mediumReq.body.thinking).toEqual({ type: 'enabled' })
    expect(mediumReq.body.reasoning_effort).toBe('high')

    const maxReq = buildOpenAIRequest({
      config: { apiKey: 'k', baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-pro', thinkingEffort: 'max' },
      messages: [{ id: '1', role: 'user', content: 'hi', timestamp: 1 }],
    })
    expect(maxReq.body.thinking).toEqual({ type: 'enabled' })
    expect(maxReq.body.reasoning_effort).toBe('max')
  })

  it('OpenAI 推理型号与 GPT-5 代际按官方档位区分，且自定义输出上限始终使用 max_completion_tokens', () => {
    // o3-mini 开启思考强度 + 自定义 maxTokens/temperature
    const o3Req = buildOpenAIRequest({
      config: {
        apiKey: 'k',
        baseUrl: 'https://api.openai.com/v1',
        model: 'o3-mini',
        temperature: 0.7,
        topP: 0.9,
        maxTokens: 2048,
        thinkingEffort: 'high',
      },
      messages: [{ id: '1', role: 'user', content: 'hi', timestamp: 1 }],
    })
    expect(o3Req.body.reasoning_effort).toBe('high')
    expect(o3Req.body.max_completion_tokens).toBe(2048)
    expect(o3Req.body).not.toHaveProperty('max_tokens')
    expect(o3Req.body).not.toHaveProperty('temperature')
    expect(o3Req.body).not.toHaveProperty('top_p')

    // o3-mini 关闭自定义思考强度，仅开启自定义生成参数时，仍必须用 max_completion_tokens 且省略 temperature/top_p
    const o3DefaultEffortReq = buildOpenAIRequest({
      config: {
        apiKey: 'k',
        baseUrl: 'https://api.openai.com/v1',
        model: 'o3-mini',
        temperature: 0.5,
        topP: 0.8,
        maxTokens: 3000,
      },
      messages: [{ id: '1', role: 'user', content: 'hi', timestamp: 1 }],
    })
    expect(o3DefaultEffortReq.body.max_completion_tokens).toBe(3000)
    expect(o3DefaultEffortReq.body).not.toHaveProperty('max_tokens')
    expect(o3DefaultEffortReq.body).not.toHaveProperty('reasoning_effort')
    expect(o3DefaultEffortReq.body).not.toHaveProperty('temperature')
    expect(o3DefaultEffortReq.body).not.toHaveProperty('top_p')

    // o1-mini 不支持 reasoning_effort，但仍必须使用 max_completion_tokens 且省略采样参数
    expect(detectModelThinkingCapability({ baseUrl: 'https://api.openai.com/v1', model: 'o1-mini' }).supported).toBe(false)
    expect(resolveOpenAIRequestConstraints({ baseUrl: 'https://api.openai.com/v1', model: 'o1-mini' })).toEqual({
      maxTokensField: 'max_completion_tokens',
      omitSamplingParams: true,
    })

    // GPT-5 初版不支持 none 与 xhigh：off 映射 low、max 映射 high，绝不发送 none/xhigh 或 max_tokens
    const gpt5Off = buildOpenAIRequest({
      config: { apiKey: 'k', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5', maxTokens: 1500, thinkingEffort: 'off' },
      messages: [{ id: '1', role: 'user', content: 'hi', timestamp: 1 }],
    })
    expect(gpt5Off.body.reasoning_effort).toBe('low')
    expect(gpt5Off.body.max_completion_tokens).toBe(1500)
    expect(gpt5Off.body).not.toHaveProperty('max_tokens')

    const gpt5Max = buildOpenAIRequest({
      config: { apiKey: 'k', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5', thinkingEffort: 'max' },
      messages: [{ id: '1', role: 'user', content: 'hi', timestamp: 1 }],
    })
    expect(gpt5Max.body.reasoning_effort).toBe('high')

    // GPT-5.1 支持 none（允许采样参数）但不支持 xhigh（max 映射 high）
    const gpt51Off = buildOpenAIRequest({
      config: { apiKey: 'k', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.1', temperature: 0.4, maxTokens: 1024, thinkingEffort: 'off' },
      messages: [{ id: '1', role: 'user', content: 'hi', timestamp: 1 }],
    })
    expect(gpt51Off.body.reasoning_effort).toBe('none')
    expect(gpt51Off.body.temperature).toBe(0.4)
    expect(gpt51Off.body.max_completion_tokens).toBe(1024)
    expect(gpt51Off.body).not.toHaveProperty('max_tokens')

    const gpt51Max = buildOpenAIRequest({
      config: { apiKey: 'k', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.1', temperature: 0.4, thinkingEffort: 'max' },
      messages: [{ id: '1', role: 'user', content: 'hi', timestamp: 1 }],
    })
    expect(gpt51Max.body.reasoning_effort).toBe('high')
    expect(gpt51Max.body).not.toHaveProperty('temperature')

    // GPT-5.2 支持 none 与 xhigh
    const gpt52Max = buildOpenAIRequest({
      config: { apiKey: 'k', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.2', maxTokens: 4096, thinkingEffort: 'max' },
      messages: [{ id: '1', role: 'user', content: 'hi', timestamp: 1 }],
    })
    expect(gpt52Max.body.reasoning_effort).toBe('xhigh')
    expect(gpt52Max.body.max_completion_tokens).toBe(4096)

    // 非推理 gpt-4o、gpt-5-chat-latest、o3-pro 与 Failover 回退不发送非法字段
    const gpt4oReq = buildOpenAIRequest({
      config: {
        apiKey: 'k',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o',
        temperature: 0.5,
        maxTokens: 2048,
        thinkingEffort: 'high',
      },
      messages: [{ id: '1', role: 'user', content: 'hi', timestamp: 1 }],
    })
    expect(gpt4oReq.body).not.toHaveProperty('reasoning_effort')
    expect(gpt4oReq.body).not.toHaveProperty('thinking')
    expect(gpt4oReq.body.temperature).toBe(0.5)
    expect(gpt4oReq.body.max_tokens).toBe(2048)
    expect(gpt4oReq.body).not.toHaveProperty('max_completion_tokens')

    expect(detectModelThinkingCapability({ baseUrl: 'https://api.openai.com/v1', model: 'gpt-5-chat-latest' }).supported).toBe(false)
    expect(detectModelThinkingCapability({ baseUrl: 'https://api.openai.com/v1', model: 'o3-pro' }).supported).toBe(false)

    // Failover 到不支持思考强度的备用模型时，请求体不发送非法字段
    const fbConfig = buildFallbackConfig(
      { apiKey: 'k1', baseUrl: 'https://api.deepseek.com', model: 'deepseek-reasoner', thinkingEffort: 'high' },
      { apiKey: 'k2', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' },
    )
    const fbReq = buildOpenAIRequest({ config: fbConfig, messages: [{ id: '1', role: 'user', content: 'hi', timestamp: 1 }] })
    expect(fbReq.body).not.toHaveProperty('reasoning_effort')
    expect(fbReq.body).not.toHaveProperty('thinking')
  })

  it('Anthropic、Gemini 与 Qwen/Kimi 严格按官方型号白名单与协议约束构造，杜绝非法参数与冒充关闭', () => {
    const claudeReq = buildAnthropicBody(
      {
        apiKey: 'k',
        baseUrl: 'https://api.anthropic.com',
        model: 'claude-sonnet-4',
        provider: 'anthropic',
        temperature: 0.6,
        topP: 0.9,
        maxTokens: 4096,
        thinkingEffort: 'medium',
      },
      [{ role: 'user', content: 'hi' }],
    )
    expect(claudeReq.body.thinking).toEqual({ type: 'enabled', budget_tokens: 8192 })
    expect(claudeReq.body.max_tokens).toBeGreaterThan(8192)
    expect(claudeReq.body).not.toHaveProperty('temperature')
    expect(claudeReq.body).not.toHaveProperty('top_p')

    // Claude 4.7+ 弃用手动 budget_tokens、老版 3.5 及第三方 Anthropic 兼容端点统一回退默认
    const claude47Req = buildAnthropicBody(
      { apiKey: 'k', baseUrl: 'https://api.anthropic.com', model: 'claude-opus-4-7', provider: 'anthropic', thinkingEffort: 'high' },
      [{ role: 'user', content: 'hi' }],
    )
    expect(claude47Req.body).not.toHaveProperty('thinking')

    const claudeLegacyReq = buildAnthropicBody(
      { apiKey: 'k', baseUrl: 'https://api.anthropic.com', model: 'claude-3-5-sonnet', provider: 'anthropic', thinkingEffort: 'high' },
      [{ role: 'user', content: 'hi' }],
    )
    expect(claudeLegacyReq.body).not.toHaveProperty('thinking')

    const thirdPartyAnthropic = buildAnthropicBody(
      { apiKey: 'k', baseUrl: 'https://api.minimaxi.com/anthropic/v1', model: 'claude-sonnet-4', provider: 'anthropic', thinkingEffort: 'high' },
      [{ role: 'user', content: 'hi' }],
    )
    expect(thirdPartyAnthropic.body).not.toHaveProperty('thinking')
    expect(detectModelThinkingCapability({ provider: 'anthropic', baseUrl: 'not-a-valid-url', model: 'claude-sonnet-4' }).supported).toBe(false)

    // Gemini 2.5 Flash 支持 thinkingBudget: 0；2.5 Pro 禁止 0（off 回落 2048）
    const gemini25FlashOff = buildGeminiBody(
      { apiKey: 'k', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-flash', provider: 'gemini', thinkingEffort: 'off' },
      [{ role: 'user', content: 'hi' }],
    )
    expect((gemini25FlashOff.body.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({ thinkingBudget: 0 })

    const gemini25ProOff = buildGeminiBody(
      { apiKey: 'k', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-pro', provider: 'gemini', thinkingEffort: 'off' },
      [{ role: 'user', content: 'hi' }],
    )
    expect((gemini25ProOff.body.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({ thinkingBudget: 2048 })

    // Gemini 3 Pro 仅支持 LOW / HIGH（不支持 MEDIUM，也不支持 MINIMAL/off）
    const gemini3ProMed = buildGeminiBody(
      { apiKey: 'k', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-3-pro', provider: 'gemini', thinkingEffort: 'medium' },
      [{ role: 'user', content: 'hi' }],
    )
    expect((gemini3ProMed.body.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({ thinkingLevel: 'HIGH' })

    // Gemini 3.1 Pro 与 Gemini 3 Flash 支持 LOW / MEDIUM / HIGH，绝不用 MINIMAL 冒充关闭
    const gemini31ProMed = buildGeminiBody(
      { apiKey: 'k', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-3.1-pro-preview', provider: 'gemini', thinkingEffort: 'medium' },
      [{ role: 'user', content: 'hi' }],
    )
    expect((gemini31ProMed.body.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({ thinkingLevel: 'MEDIUM' })

    const gemini3FlashOff = buildGeminiBody(
      { apiKey: 'k', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-3-flash', provider: 'gemini', thinkingEffort: 'off' },
      [{ role: 'user', content: 'hi' }],
    )
    expect((gemini3FlashOff.body.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({ thinkingLevel: 'LOW' })

    // Gemini 图像/旧版/未知型号回退默认
    const geminiImage = buildGeminiBody(
      { apiKey: 'k', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-3-pro-image-preview', provider: 'gemini', thinkingEffort: 'high' },
      [{ role: 'user', content: 'hi' }],
    )
    expect(geminiImage.body.generationConfig).toBeUndefined()

    // Qwen（DashScope 用 enable_thinking 且变体混杂）与 Kimi（instruct/thinking/K3 混杂）保守回退默认，绝不发非法字段
    for (const [baseUrl, model] of [
      ['https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen3-32b'],
      ['https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen3-coder-plus'],
      ['https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwq-plus'],
      ['https://api.moonshot.cn/v1', 'kimi-k2-0905-preview'],
      ['https://api.moonshot.cn/v1', 'kimi-k2-thinking'],
      ['https://api.moonshot.cn/v1', 'kimi-k2.5'],
    ]) {
      const req = buildOpenAIRequest({
        config: { apiKey: 'k', baseUrl, model, thinkingEffort: 'high' },
        messages: [{ id: '1', role: 'user', content: 'hi', timestamp: 1 }],
      })
      expect(detectModelThinkingCapability({ baseUrl, model }).supported, model).toBe(false)
      expect(req.body, model).not.toHaveProperty('thinking')
      expect(req.body, model).not.toHaveProperty('reasoning_effort')
    }

    expect(resolveOpenAIThinkingPatch({ baseUrl: 'https://x.test/v1', model: 'plain-model', thinkingEffort: 'high' })).toEqual({})
    expect(resolveAnthropicThinkingPatch({ model: 'claude-3-haiku', thinkingEffort: 'high' })).toEqual({})
    expect(resolveGeminiThinkingPatch({ model: 'gemini-2.0-flash', thinkingEffort: 'high' })).toEqual({})
  })
})

describe('统一模型配置工厂：自定义开关、会话覆盖优先与辅助路径隔离', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getSetting.mockResolvedValue('')
  })

  it('关闭自定义开关时沿用模型默认，开启后才发送参数，且会话覆盖优先于模型默认', async () => {
    const baseSettings = {
      modelConnections: JSON.stringify([
        { id: 'ds', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-reasoner', apiKey: 'ds-key', enabled: true },
      ]),
      modelRoutes: JSON.stringify([
        { purpose: 'primary', connectionId: 'ds', model: 'deepseek-reasoner', enabled: true },
      ]),
      llmTemperature: '0.2',
      llmTopP: '0.8',
      llmMaxTokens: '2048',
      llmGenerationParamsEnabled: 'false',
      llmThinkingEffortEnabled: 'false',
      llmThinkingEffort: 'low',
    }
    getAllSettings.mockResolvedValue(baseSettings)

    // 关闭状态：保留草稿数值，但不下发到请求配置
    const defaultMain = await loadMainLLMConfig()
    expect(defaultMain.temperature).toBeUndefined()
    expect(defaultMain.topP).toBeUndefined()
    expect(defaultMain.maxTokens).toBeUndefined()
    expect(defaultMain.thinkingEffort).toBeUndefined()

    // 会话快捷覆盖优先，即使默认自定义思考开关关闭
    const sessionOverrideMain = await loadMainLLMConfig({ thinkingEffort: 'high' })
    expect(sessionOverrideMain.thinkingEffort).toBe('high')

    // 开启两个自定义开关
    getAllSettings.mockResolvedValue({
      ...baseSettings,
      llmGenerationParamsEnabled: 'true',
      llmThinkingEffortEnabled: 'true',
      llmThinkingEffort: 'low',
    })
    const customMain = await loadMainLLMConfig()
    expect(customMain).toMatchObject({
      temperature: 0.2,
      topP: 0.8,
      maxTokens: 2048,
      thinkingEffort: 'low',
    })

    // 会话快捷覆盖依然优先于已开启的模型默认强度
    const customWithSessionOverride = await loadMainLLMConfig({ thinkingEffort: 'max' })
    expect(customWithSessionOverride.thinkingEffort).toBe('max')

    // 辅助路径完全独立：不继承主对话自定义思考强度与生成参数，仍保留 withAuxThinking 关闭思考
    const aux = await loadAuxLLMConfig()
    expect(aux.thinkingEffort).toBeUndefined()
    expect(aux.temperature).toBeUndefined()
    expect(aux.topP).toBeUndefined()
    expect(aux.maxTokens).toBeUndefined()
    expect(aux.thinking).toEqual({ type: 'disabled' })
  })
})

describe('Chat 回合状态机：累计实际用量与 displayMeta 回填', () => {
  it('多步调用累计实际用量并在 done 时落到最后一条助手消息，无用量时不编造', () => {
    let state = {
      ...createInitialChatTurnData(),
      isStreaming: true,
      turnStartedAt: 1000,
      turnModel: 'deepseek-reasoner',
    }
    let idSeq = 0
    const deps = { genId: () => `m-${++idSeq}`, now: () => 5000 }

    state = reduceAgentStreamEvent(state, { type: 'thinking', content: '先看目录' }, deps)
    state = reduceAgentStreamEvent(state, { type: 'usage', promptTokens: 400, completionTokens: 100, model: 'deepseek-reasoner' }, deps)
    state = reduceAgentStreamEvent(state, { type: 'text', content: '整理好了。' }, deps)
    state = reduceAgentStreamEvent(state, { type: 'usage', promptTokens: 600, completionTokens: 200, model: 'deepseek-reasoner' }, deps)
    state = reduceAgentStreamEvent(state, { type: 'done', reason: 'completed' }, deps)

    const assistant = state.messages.find((m) => m.role === 'assistant')!
    expect(assistant.displayMeta).toEqual({
      model: 'deepseek-reasoner',
      elapsedMs: 4000,
      usage: { promptTokens: 1000, completionTokens: 300 },
      reasoning: '先看目录',
    })

    // 无 usage 事件时不编造 usage 字段
    let noUsageState = {
      ...createInitialChatTurnData(),
      isStreaming: true,
      turnStartedAt: 1000,
      turnModel: 'plain-model',
    }
    noUsageState = reduceAgentStreamEvent(noUsageState, { type: 'text', content: '你好' }, deps)
    noUsageState = reduceAgentStreamEvent(noUsageState, { type: 'done', reason: 'completed' }, deps)
    const noUsageAssistant = noUsageState.messages.find((m) => m.role === 'assistant')!
    expect(noUsageAssistant.displayMeta?.usage).toBeUndefined()
    expect(noUsageAssistant.displayMeta?.elapsedMs).toBe(4000)
  })
})
