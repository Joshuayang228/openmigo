/**
 * 模型思考强度能力识别与三协议参数映射（纯函数，无存储或网络依赖）。
 *
 * 背景：各厂商不仅协议字段不同，而且同系列不同代/变体模型的支持档位与参数限制差异极大——
 * - DeepSeek（api-docs.deepseek.com，`api.deepseek.com` OpenAI 兼容接口）：
 *   `deepseek-chat` / `deepseek-reasoner` / `deepseek-flash` / `deepseek-v4` / `deepseek-v4-flash` / `deepseek-v4-pro`
 *   支持 `thinking: { type: 'enabled' | 'disabled' }` 与 `reasoning_effort`（官方四档 `none | low | high | max`，兼容映射 `medium -> high`）。
 *   旧版 `deepseek-r1` 或经第三方中转站代理时不假设支持上述字段，统一回退模型默认。
 * - OpenAI（platform.openai.com，`api.openai.com` Chat Completions）：
 *   - `o1` / `o3` / `o3-mini` / `o4-mini`（不含 `o1-mini` / `o1-preview` / `o3-pro`）：仅 `low | medium | high`，不支持关闭，禁自定义采样参数，必须使用 `max_completion_tokens`。
 *   - `gpt-5` / `gpt-5-mini` / `gpt-5-nano`（初版，不含 `gpt-5-chat-latest` / `gpt-5-pro`）：不支持 `none` 与 `xhigh`，保守提供 `low | medium | high`（不用 `minimal` 冒充关闭），禁自定义采样参数，必须使用 `max_completion_tokens`。
 *   - `gpt-5.1`：支持 `none | low | medium | high`（不支持 `xhigh`），仅 `none` 或默认时允许采样参数，必须使用 `max_completion_tokens`。
 *   - `gpt-5.2`（不含 `gpt-5.2-pro`）：支持 `none | low | medium | high | xhigh`，仅 `none` 或默认时允许采样参数，必须使用 `max_completion_tokens`。
 * - Anthropic（docs.anthropic.com，`api.anthropic.com` Messages API）：
 *   仅对明确支持手动 `thinking: { type: 'enabled', budget_tokens }` 的型号（Claude 3.7 Sonnet、Claude 4 / 4.1 / 4.5 / 4.6 的 Sonnet / Opus 及 Haiku 4.5）启用 5 档独立预算；
 *   Claude 4.7+ 弃用/拒绝手动 `budget_tokens`，未知或新版型号统一回退模型默认。
 * - Google Gemini（ai.google.dev，`generativelanguage.googleapis.com`）：
 *   - `gemini-2.5-flash` / `gemini-2.5-flash-lite`（排除 image/tts/audio 变体）：`thinkingBudget` 支持 `0`（关闭）至 `24576`，5 档独立预算。
 *   - `gemini-2.5-pro`：`thinkingBudget` 不支持 `0`，提供 4 档独立预算（`2048..32768`）。
 *   - `gemini-3-pro` / `gemini-3-pro-preview`：`thinkingLevel` 仅支持 `LOW` / `HIGH`（不支持 `MEDIUM`、`MINIMAL` 或关闭）。
 *   - `gemini-3.1-pro` / `gemini-3.1-pro-preview`：`thinkingLevel` 支持 `LOW` / `MEDIUM` / `HIGH`（不支持关闭或 `max`）。
 *   - `gemini-3-flash` / `gemini-3-flash-preview`：`thinkingLevel` 保守提供 `LOW` / `MEDIUM` / `HIGH`（不用 `MINIMAL` 冒充关闭，不重复映射 `high`/`max`）。
 * - Qwen / Kimi / 中转站 / 未知型号：各变体与网关字段差异大（如 DashScope 用 `enable_thinking`、非思考变体拒收思考字段），一律回退模型默认不发非法字段。
 *
 * 设计意图：坚持保守白名单、协议+主机双重校验、每档严格对应唯一出站参数（零重复档位、零用最小档冒充关闭），
 *           同时将 OpenAI reasoning 模型的 `max_completion_tokens` 与采样参数约束独立解耦，保证关闭自定义思考强度时仍遵守协议。
 * 关键约束：仅面向主对话 `thinkingEffort` 与 OpenAI 请求字段适配；辅助路径 `withAuxThinking` 的 `config.thinking` 逻辑保持独立不受影响。
 */

import type { LLMProvider } from './types'
import { detectProviderFromBaseUrl } from './llm-connection-test'

export type ThinkingEffort = 'off' | 'low' | 'medium' | 'high' | 'max'

export const THINKING_EFFORT_VALUES: readonly ThinkingEffort[] = ['off', 'low', 'medium', 'high', 'max'] as const

export const THINKING_EFFORT_LABELS: Readonly<Record<ThinkingEffort, string>> = {
  off: '关闭思考',
  low: '低',
  medium: '中',
  high: '高',
  max: '极高',
}

export type ThinkingCapabilityFamily =
  | 'deepseek'
  | 'openai-o-series'
  | 'openai-gpt5'
  | 'openai-gpt5-1'
  | 'openai-gpt5-2'
  | 'anthropic-manual'
  | 'gemini-2.5-flash'
  | 'gemini-2.5-pro'
  | 'gemini-3-pro'
  | 'gemini-3.1-pro'
  | 'gemini-3-flash'
  | 'unsupported'

export interface ModelThinkingCapability {
  supported: boolean
  family: ThinkingCapabilityFamily
  supportedEfforts: readonly ThinkingEffort[]
  /** 仅当厂商协议真正支持禁用思考（`disabled` / `none` / `thinkingBudget: 0`）时为 true */
  canDisable: boolean
}

const ALL_EFFORTS: readonly ThinkingEffort[] = ['off', 'low', 'medium', 'high', 'max']
const DEEPSEEK_EFFORTS: readonly ThinkingEffort[] = ['off', 'low', 'high', 'max']
const LOW_MED_HIGH_EFFORTS: readonly ThinkingEffort[] = ['low', 'medium', 'high']
const OFF_LOW_MED_HIGH_EFFORTS: readonly ThinkingEffort[] = ['off', 'low', 'medium', 'high']
const LOW_MED_HIGH_MAX_EFFORTS: readonly ThinkingEffort[] = ['low', 'medium', 'high', 'max']
const LOW_HIGH_EFFORTS: readonly ThinkingEffort[] = ['low', 'high']

const UNSUPPORTED_CAPABILITY: ModelThinkingCapability = {
  supported: false,
  family: 'unsupported',
  supportedEfforts: [],
  canDisable: false,
}

const DEEPSEEK_VERIFIED_MODELS = new Set([
  'deepseek-chat',
  'deepseek-reasoner',
  'deepseek-flash',
  'deepseek-v4',
  'deepseek-v4-flash',
  'deepseek-v4-pro',
])

const OPENAI_O_SERIES_EFFORT_MODELS = new Set([
  'o1',
  'o1-2024-12-17',
  'o3',
  'o3-2025-04-16',
  'o3-mini',
  'o3-mini-2025-01-31',
  'o4-mini',
  'o4-mini-2025-04-16',
])

const OPENAI_GPT5_INITIAL_MODELS = new Set([
  'gpt-5',
  'gpt-5-2025-08-07',
  'gpt-5-mini',
  'gpt-5-mini-2025-08-07',
  'gpt-5-nano',
  'gpt-5-nano-2025-08-07',
])

const OPENAI_GPT5_1_MODELS = new Set([
  'gpt-5.1',
  'gpt-5.1-2025-11-13',
])

const OPENAI_GPT5_2_MODELS = new Set([
  'gpt-5.2',
  'gpt-5.2-2025-12-11',
])

/** OpenAI 早期不支持 reasoning_effort、但仍强制要求 max_completion_tokens 且禁采样参数的推理型号 */
const OPENAI_LEGACY_REASONING_NO_EFFORT_MODELS = new Set([
  'o1-mini',
  'o1-mini-2024-09-12',
  'o1-preview',
  'o1-preview-2024-09-12',
])

const ANTHROPIC_MANUAL_THINKING_MODELS = new Set([
  'claude-3-7-sonnet',
  'claude-3-7-sonnet-latest',
  'claude-3-7-sonnet-20250219',
  'claude-sonnet-4',
  'claude-sonnet-4-0',
  'claude-sonnet-4-20250514',
  'claude-sonnet-4-5',
  'claude-sonnet-4-5-20250929',
  'claude-sonnet-4-6',
  'claude-opus-4',
  'claude-opus-4-0',
  'claude-opus-4-20250514',
  'claude-opus-4-1',
  'claude-opus-4-1-20250805',
  'claude-opus-4-5',
  'claude-opus-4-5-20251101',
  'claude-opus-4-6',
  'claude-haiku-4-5',
  'claude-haiku-4-5-20251001',
])

const GEMINI_25_FLASH_PATTERN = /^gemini-2\.5-flash(?:-lite)?(?:-(?:001|preview-\d{2}-\d{2}))?$/
const GEMINI_25_PRO_PATTERN = /^gemini-2\.5-pro(?:-(?:001|preview-\d{2}-\d{2}))?$/
const GEMINI_3_PRO_MODELS = new Set(['gemini-3-pro', 'gemini-3-pro-preview'])
const GEMINI_31_PRO_MODELS = new Set(['gemini-3.1-pro', 'gemini-3.1-pro-preview'])
const GEMINI_3_FLASH_MODELS = new Set(['gemini-3-flash', 'gemini-3-flash-preview'])

export function isThinkingEffort(value: unknown): value is ThinkingEffort {
  return typeof value === 'string' && (THINKING_EFFORT_VALUES as readonly string[]).includes(value)
}

export function normalizeThinkingEffort(raw: string | undefined | null): ThinkingEffort | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return isThinkingEffort(trimmed) ? trimmed : undefined
}

function extractHostname(baseUrl: string | undefined): string {
  const trimmed = (baseUrl || '').trim()
  if (!trimmed) return ''
  try {
    return new URL(trimmed).hostname.toLowerCase()
  } catch {
    return '__invalid__'
  }
}

function resolveEffectiveProtocol(input: { provider?: LLMProvider; baseUrl?: string }): Exclude<LLMProvider, 'auto'> {
  if (input.provider && input.provider !== 'auto') return input.provider
  return detectProviderFromBaseUrl(input.baseUrl || '')
}

function isOfficialAnthropicHost(host: string): boolean {
  return host === '' || host === 'api.anthropic.com'
}

function isOfficialGeminiHost(host: string): boolean {
  return host === '' || host === 'generativelanguage.googleapis.com'
}

function isOfficialOpenAIHost(host: string): boolean {
  return host === 'api.openai.com'
}

function isOfficialDeepSeekHost(host: string): boolean {
  return host === 'api.deepseek.com'
}

/**
 * 识别当前具体型号与协议端点是否支持思考强度调节及其有效档位。
 * 保守原则：仅匹配已核实官方协议文档的具体型号与官方端点，未知型号、中转站或新版未核实模型一律返回 unsupported 回退模型默认。
 */
export function detectModelThinkingCapability(input?: {
  provider?: LLMProvider
  baseUrl?: string
  model?: string
} | null): ModelThinkingCapability {
  const rawModel = (input?.model || '').trim().toLowerCase()
  if (!rawModel) return UNSUPPORTED_CAPABILITY

  const host = extractHostname(input?.baseUrl)
  const protocol = resolveEffectiveProtocol({ provider: input?.provider, baseUrl: input?.baseUrl })

  // 1. Anthropic Claude Messages API（仅已核实支持手动 budget_tokens 的具体型号；排除 4.7+ 与第三方 Anthropic 兼容端点）
  if (protocol === 'anthropic') {
    if (isOfficialAnthropicHost(host) && ANTHROPIC_MANUAL_THINKING_MODELS.has(rawModel)) {
      return { supported: true, family: 'anthropic-manual', supportedEfforts: ALL_EFFORTS, canDisable: true }
    }
    return UNSUPPORTED_CAPABILITY
  }

  // 2. Google Gemini API（按具体型号区分 2.5 thinkingBudget 与 3.x thinkingLevel；绝不用 MINIMAL 冒充关闭，绝不重复档位）
  if (protocol === 'gemini') {
    if (!isOfficialGeminiHost(host)) return UNSUPPORTED_CAPABILITY
    const geminiModel = rawModel.replace(/^models\//, '')
    if (GEMINI_25_FLASH_PATTERN.test(geminiModel)) {
      return { supported: true, family: 'gemini-2.5-flash', supportedEfforts: ALL_EFFORTS, canDisable: true }
    }
    if (GEMINI_25_PRO_PATTERN.test(geminiModel)) {
      return { supported: true, family: 'gemini-2.5-pro', supportedEfforts: LOW_MED_HIGH_MAX_EFFORTS, canDisable: false }
    }
    if (GEMINI_3_PRO_MODELS.has(geminiModel)) {
      return { supported: true, family: 'gemini-3-pro', supportedEfforts: LOW_HIGH_EFFORTS, canDisable: false }
    }
    if (GEMINI_31_PRO_MODELS.has(geminiModel)) {
      return { supported: true, family: 'gemini-3.1-pro', supportedEfforts: LOW_MED_HIGH_EFFORTS, canDisable: false }
    }
    if (GEMINI_3_FLASH_MODELS.has(geminiModel)) {
      return { supported: true, family: 'gemini-3-flash', supportedEfforts: LOW_MED_HIGH_EFFORTS, canDisable: false }
    }
    return UNSUPPORTED_CAPABILITY
  }

  // 3. DeepSeek 官方 OpenAI 兼容接口（api.deepseek.com）
  if (isOfficialDeepSeekHost(host) && DEEPSEEK_VERIFIED_MODELS.has(rawModel)) {
    return { supported: true, family: 'deepseek', supportedEfforts: DEEPSEEK_EFFORTS, canDisable: true }
  }

  // 4. OpenAI 官方 Chat Completions（api.openai.com）：按代际严格区分支持档位
  if (isOfficialOpenAIHost(host)) {
    if (OPENAI_O_SERIES_EFFORT_MODELS.has(rawModel)) {
      return { supported: true, family: 'openai-o-series', supportedEfforts: LOW_MED_HIGH_EFFORTS, canDisable: false }
    }
    if (OPENAI_GPT5_INITIAL_MODELS.has(rawModel)) {
      return { supported: true, family: 'openai-gpt5', supportedEfforts: LOW_MED_HIGH_EFFORTS, canDisable: false }
    }
    if (OPENAI_GPT5_1_MODELS.has(rawModel)) {
      return { supported: true, family: 'openai-gpt5-1', supportedEfforts: OFF_LOW_MED_HIGH_EFFORTS, canDisable: true }
    }
    if (OPENAI_GPT5_2_MODELS.has(rawModel)) {
      return { supported: true, family: 'openai-gpt5-2', supportedEfforts: ALL_EFFORTS, canDisable: true }
    }
  }

  return UNSUPPORTED_CAPABILITY
}

/** 将用户所选强度收敛到模型实际支持的档位；若模型完全不支持则返回 undefined。 */
export function resolveSupportedEffort(
  capability: ModelThinkingCapability,
  effort: ThinkingEffort | undefined,
): ThinkingEffort | undefined {
  if (!capability.supported || !effort) return undefined
  if (capability.supportedEfforts.includes(effort)) return effort
  if (effort === 'off') return capability.canDisable ? 'off' : capability.supportedEfforts[0]
  if (effort === 'max') return capability.supportedEfforts[capability.supportedEfforts.length - 1]
  if (effort === 'high') {
    if (capability.supportedEfforts.includes('high')) return 'high'
    return capability.supportedEfforts[capability.supportedEfforts.length - 1]
  }
  if (effort === 'low') {
    if (capability.supportedEfforts.includes('low')) return 'low'
    return capability.supportedEfforts.find((item) => item !== 'off') ?? capability.supportedEfforts[0]
  }
  if (effort === 'medium') {
    // DeepSeek 与 Gemini 3 Pro 等不单独提供 medium 的型号按约定映射为 high
    if (capability.supportedEfforts.includes('high')) return 'high'
    return capability.supportedEfforts.find((item) => item !== 'off') ?? capability.supportedEfforts[0]
  }
  return capability.supportedEfforts.find((item) => item !== 'off') ?? capability.supportedEfforts[0]
}

export interface OpenAIRequestConstraints {
  /** OpenAI 推理系列（o1/o3/o4/gpt-5*）在 Chat Completions 必须使用 max_completion_tokens；其余兼容接口保持 max_tokens */
  maxTokensField: 'max_tokens' | 'max_completion_tokens'
  /** 对禁止自定义 temperature/top_p 的 OpenAI 推理模型在未禁用思考时省略采样参数 */
  omitSamplingParams: boolean
}

/**
 * 独立于是否开启自定义思考强度的 OpenAI Chat Completions 协议约束。
 * 背景：即使用户关闭「自定义思考强度」而仅开启「自定义生成参数」，向 OpenAI o1/o3/o4/gpt-5 发送 `max_tokens`
 *       或向非 `none` 推理模型发送 `temperature`/`top_p` 仍会触发 400 错误。
 */
export function resolveOpenAIRequestConstraints(input: {
  provider?: LLMProvider
  baseUrl?: string
  model?: string
  thinkingEffort?: ThinkingEffort
}): OpenAIRequestConstraints {
  const protocol = resolveEffectiveProtocol({ provider: input.provider, baseUrl: input.baseUrl })
  if (protocol !== 'openai') return { maxTokensField: 'max_tokens', omitSamplingParams: false }
  const host = extractHostname(input.baseUrl)
  if (!isOfficialOpenAIHost(host)) return { maxTokensField: 'max_tokens', omitSamplingParams: false }
  const model = (input.model || '').trim().toLowerCase()

  if (
    OPENAI_O_SERIES_EFFORT_MODELS.has(model)
    || OPENAI_GPT5_INITIAL_MODELS.has(model)
    || OPENAI_LEGACY_REASONING_NO_EFFORT_MODELS.has(model)
  ) {
    return { maxTokensField: 'max_completion_tokens', omitSamplingParams: true }
  }

  if (OPENAI_GPT5_1_MODELS.has(model) || OPENAI_GPT5_2_MODELS.has(model)) {
    const capability = detectModelThinkingCapability(input)
    const resolved = resolveSupportedEffort(capability, input.thinkingEffort)
    // GPT-5.1 / 5.2 仅在显式 reasoning_effort='none' 或未开启思考时允许采样参数；其他强度禁用采样参数
    const thinkingActive = resolved !== undefined && resolved !== 'off'
    return { maxTokensField: 'max_completion_tokens', omitSamplingParams: thinkingActive }
  }

  return { maxTokensField: 'max_tokens', omitSamplingParams: false }
}

export interface OpenAIThinkingPatch {
  thinking?: { type: 'enabled' | 'disabled' }
  reasoning_effort?: 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  omitSamplingParams?: boolean
}

/** 为 OpenAI Compatible 协议生成思考控制字段；不支持的模型返回空对象。 */
export function resolveOpenAIThinkingPatch(input: {
  provider?: LLMProvider
  baseUrl?: string
  model?: string
  thinkingEffort?: ThinkingEffort
}): OpenAIThinkingPatch {
  const capability = detectModelThinkingCapability(input)
  const effort = resolveSupportedEffort(capability, input.thinkingEffort)
  if (!effort) return {}

  switch (capability.family) {
    case 'deepseek': {
      // api-docs.deepseek.com：thinking 显式开关 + reasoning_effort（low | high | max，medium 已在 resolveSupportedEffort 映射为 high）
      if (effort === 'off') {
        return { thinking: { type: 'disabled' } }
      }
      const deepseekEffort: 'low' | 'high' | 'max' =
        effort === 'low' ? 'low' : effort === 'max' ? 'max' : 'high'
      return {
        thinking: { type: 'enabled' },
        reasoning_effort: deepseekEffort,
      }
    }
    case 'openai-o-series':
    case 'openai-gpt5': {
      const mapped: 'low' | 'medium' | 'high' =
        effort === 'low' ? 'low' : effort === 'high' ? 'high' : 'medium'
      return { reasoning_effort: mapped, omitSamplingParams: true }
    }
    case 'openai-gpt5-1': {
      if (effort === 'off') return { reasoning_effort: 'none' }
      const mapped: 'low' | 'medium' | 'high' =
        effort === 'low' ? 'low' : effort === 'high' ? 'high' : 'medium'
      return { reasoning_effort: mapped, omitSamplingParams: true }
    }
    case 'openai-gpt5-2': {
      if (effort === 'off') return { reasoning_effort: 'none' }
      const mapped: 'low' | 'medium' | 'high' | 'xhigh' =
        effort === 'low' ? 'low' : effort === 'medium' ? 'medium' : effort === 'max' ? 'xhigh' : 'high'
      return { reasoning_effort: mapped, omitSamplingParams: true }
    }
    default:
      return {}
  }
}

export interface AnthropicThinkingPatch {
  thinking?: { type: 'disabled' } | { type: 'enabled'; budget_tokens: number }
  minMaxTokens?: number
  omitSamplingParams?: boolean
}

const ANTHROPIC_BUDGET_BY_EFFORT: Record<Exclude<ThinkingEffort, 'off'>, number> = {
  low: 2048,
  medium: 8192,
  high: 16384,
  max: 32768,
}

/** 为 Anthropic Messages API 生成思考控制字段；启用时省略 temperature/top_p 并确保 max_tokens > budget_tokens。 */
export function resolveAnthropicThinkingPatch(input: {
  provider?: LLMProvider
  baseUrl?: string
  model?: string
  thinkingEffort?: ThinkingEffort
}): AnthropicThinkingPatch {
  const capability = detectModelThinkingCapability({ ...input, provider: 'anthropic' })
  const effort = resolveSupportedEffort(capability, input.thinkingEffort)
  if (!effort) return {}
  if (effort === 'off') {
    return { thinking: { type: 'disabled' } }
  }
  const budget = ANTHROPIC_BUDGET_BY_EFFORT[effort]
  return {
    thinking: { type: 'enabled', budget_tokens: budget },
    minMaxTokens: budget + 4096,
    omitSamplingParams: true,
  }
}

export interface GeminiThinkingPatch {
  thinkingConfig?: { thinkingBudget: number } | { thinkingLevel: 'LOW' | 'MEDIUM' | 'HIGH' }
}

const GEMINI_25_FLASH_BUDGET_BY_EFFORT: Record<ThinkingEffort, number> = {
  off: 0,
  low: 2048,
  medium: 8192,
  high: 16384,
  max: 24576,
}

const GEMINI_25_PRO_BUDGET_BY_EFFORT: Record<Exclude<ThinkingEffort, 'off'>, number> = {
  low: 2048,
  medium: 8192,
  high: 16384,
  max: 32768,
}

const GEMINI_3_LEVEL_BY_EFFORT: Record<'low' | 'medium' | 'high', 'LOW' | 'MEDIUM' | 'HIGH'> = {
  low: 'LOW',
  medium: 'MEDIUM',
  high: 'HIGH',
}

/** 为 Gemini API 生成 `generationConfig.thinkingConfig`；2.5 用 thinkingBudget，3.x 用 thinkingLevel（绝不混发，绝不用 MINIMAL 冒充关闭）。 */
export function resolveGeminiThinkingPatch(input: {
  provider?: LLMProvider
  baseUrl?: string
  model?: string
  thinkingEffort?: ThinkingEffort
}): GeminiThinkingPatch {
  const capability = detectModelThinkingCapability({ ...input, provider: 'gemini' })
  const effort = resolveSupportedEffort(capability, input.thinkingEffort)
  if (!effort) return {}
  if (capability.family === 'gemini-2.5-flash') {
    return { thinkingConfig: { thinkingBudget: GEMINI_25_FLASH_BUDGET_BY_EFFORT[effort] } }
  }
  if (capability.family === 'gemini-2.5-pro') {
    const proEffort = effort === 'off' ? 'low' : effort
    return { thinkingConfig: { thinkingBudget: GEMINI_25_PRO_BUDGET_BY_EFFORT[proEffort] } }
  }
  if (capability.family === 'gemini-3-pro' || capability.family === 'gemini-3.1-pro' || capability.family === 'gemini-3-flash') {
    const levelEffort: 'low' | 'medium' | 'high' =
      effort === 'low' ? 'low' : effort === 'medium' && capability.family !== 'gemini-3-pro' ? 'medium' : 'high'
    return { thinkingConfig: { thinkingLevel: GEMINI_3_LEVEL_BY_EFFORT[levelEffort] } }
  }
  return {}
}
