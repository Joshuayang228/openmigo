/**
 * 辅助 / 主模型配置工厂（唯一装配入口）
 *
 * 背景：历史上 IPC、Playground、memory、delegate 等各自拼 settings，
 *       导致 thinking / auxModel 等策略漏挂（如右键「重新生成标题」仍开 thinking）。
 * 设计意图：所有需要 LLMConfig 的调用只走本文件的用途 loader；
 *           聊天统一经 streamChat / chatComplete，生图由独立协议适配器发起。
 *           放弃「每个调用点自己记得关 thinking」——那必然漏网。
 * 关键约束：
 * - 主对话用 loadMainLLMConfig（保留厂商默认 thinking）
 * - 辅助任务（title/profile/生活脚本/子 Agent 等）用 loadAuxLLMConfig
 * - 禁止在 ipc/ / storage/ / tools/ 里手拼 apiKey + baseUrl + model
 * - 无 apiKey 时返回空字符串，由调用方决定报错或降级，本文件不抛
 */

import type { LLMConfig, ModelConnectionProfile, ModelRoutePurpose, OfficialDeepSeekRejectReason, SpeechConfigStatus } from '../../../src/shared/types'
import { resolveRoutedConfigs } from '../../../src/shared/model-routing'
import { readModelParameter } from '../../../src/shared/model-parameters'
import { normalizeThinkingEffort } from '../../../src/shared/model-thinking'

import {
  checkOfficialDeepSeekSpeechConnection,
  DEEPSEEK_ASR_URL,
  DEEPSEEK_SPEECH_ORIGIN,
  DEEPSEEK_TTS_URL,
  DEFAULT_DEEPSEEK_SPEECH_VOICE,
  DEFAULT_SPEECH_INPUT_MODE,
  isValidDeepSeekSpeechVoice,
  isValidSpeechInputMode,
  isValidSpeechTtsMode,
  listOfficialDeepSeekSpeechConnections,
  parseSpeechVoiceOverrides,
} from '../../../src/shared/speech'
import * as settings from '../storage/settings-store'
import { withAuxThinking } from './thinking'

export async function loadMainLLMConfig(overrides?: Partial<LLMConfig>, options?: { readOnly?: boolean }): Promise<LLMConfig> {
  const s = options?.readOnly ? settings.getAllSettingsReadOnly() : await settings.getAllSettings()
  const chain = resolveRoutedConfigs(s.modelConnections, s.modelRoutes, 'primary')
  const routed = chain[0]
  const customGenerationEnabled = s.llmGenerationParamsEnabled === 'true'
  const customThinkingEnabled = s.llmThinkingEffortEnabled === 'true'
  const defaultThinkingEffort = customThinkingEnabled ? normalizeThinkingEffort(s.llmThinkingEffort) : undefined
  return {
    // 背景：清空连接必须真正停止旧配置生效；意图：只读取用途路由；约束：空态不借用全局或环境身份，显式测试覆盖仍由调用方传入。
    apiKey: routed?.apiKey || '',
    baseUrl: routed?.baseUrl || '',
    model: routed?.model || '',
    provider: routed?.provider || 'auto',
    temperature: customGenerationEnabled ? readModelParameter('llmTemperature', s.llmTemperature) : undefined,
    topP: customGenerationEnabled ? readModelParameter('llmTopP', s.llmTopP) : undefined,
    maxTokens: customGenerationEnabled ? readModelParameter('llmMaxTokens', s.llmMaxTokens) : undefined,
    ...(defaultThinkingEffort ? { thinkingEffort: defaultThinkingEffort } : {}),
    ...modelCapabilityConfig(routed),
    fallbackModels: chain.length > 1 ? chain.slice(1).map(connectionConfig) : undefined,
    ...overrides,
    ...(overrides?.baseUrl !== undefined ? {
      apiKey: overrides.apiKey || '',
      provider: overrides.provider || 'auto',
    } : {}),
    ...(overrides && ['baseUrl', 'apiKey', 'provider', 'model'].some(key => key in overrides)
      ? { fallbackModels: overrides.fallbackModels } : {}),
  }
}

export async function loadAuxLLMConfig(): Promise<LLMConfig> {
  const main = await loadMainLLMConfig()
  const all = await settings.getAllSettings()
  const chain = resolveRoutedConfigs(all.modelConnections, all.modelRoutes, 'auxiliary')
  const routed = chain[0]
  // 背景：主对话的自定义思考强度、会话覆盖和生成参数只服务聊天体验，不能污染标题/画像/压缩/生活脚本等辅助调用。
  // 设计意图：剥离主对话自定义参数后再按 auxiliary 路由装配，并独立执行 withAuxThinking。
  // 关键约束：辅助路径绝不携带主对话 thinkingEffort 或 custom generation params；调用方传给 chatComplete 的显式 temperature/maxTokens 仍生效。
  const mainIdentity: LLMConfig = {
    apiKey: main.apiKey,
    baseUrl: main.baseUrl,
    model: main.model,
    provider: main.provider,
    ...(main.modelContextWindow !== undefined ? { modelContextWindow: main.modelContextWindow } : {}),
    ...(main.modelMaxOutputTokens !== undefined ? { modelMaxOutputTokens: main.modelMaxOutputTokens } : {}),
    ...(main.fallbackModels?.length ? { fallbackModels: main.fallbackModels } : {}),
  }
  const base = routed
    ? { ...mainIdentity, ...connectionConfig(routed), fallbackModels: chain.length > 1 ? chain.slice(1).map(connectionConfig) : undefined }
    : mainIdentity
  // 标题/画像等：按探测缓存或启发式关闭 thinking，避免 max_tokens 被 reasoning 吃光
  const configured = await withAuxThinking(base)
  if (!base.fallbackModels?.length) return configured
  // 背景：备用端点可能不支持首模型的 thinking 策略；意图：逐目标装配；约束：显式清空首模型的策略与资产证据。
  configured.fallbackModels = await Promise.all(base.fallbackModels.map(async target => {
    const result = await withAuxThinking({ ...base, ...target, fallbackModels: undefined })
    return { ...target, thinking: result.thinking, runtimeAssetKeys: result.runtimeAssetKeys }
  }))
  return configured
}

/**
 * 背景：生成模型与聊天模型使用不同协议，缺少生成安排时借用主模型会发送错误请求。
 * 意图：只读取 image 用途的首个有效连接，保留完整身份，不继承聊天参数或备用重试。
 * 约束：本工厂不发请求；空安排返回 null，由生图入口解释配置缺失，不能自动回退聊天。
 */
export async function loadImageGenerationConfig(): Promise<LLMConfig | null> {
  const all = await settings.getAllSettings()
  const connection = resolveRoutedConfigs(all.modelConnections, all.modelRoutes, 'image')[0]
  return connection ? connectionConfig(connection) : null
}

/**
 * 背景：辅助 / 图片用途可能选择与主模型不同的连接。
 * 设计意图：整体替换连接身份，不按字段借用主连接凭据或协议。
 * 关键约束：空密钥保持为空；未指定协议时按目标地址检测，不能继承主连接的显式协议。
 */
function modelCapabilityConfig(connection?: ModelConnectionProfile): Pick<LLMConfig, 'modelContextWindow' | 'modelMaxOutputTokens'> {
  if (!connection) return {}
  const selected = connection.models?.find(item => item.id === connection.model)
  return {
    ...(selected?.contextWindow !== undefined ? { modelContextWindow: selected.contextWindow } : {}),
    ...(selected?.maxOutputTokens !== undefined ? { modelMaxOutputTokens: selected.maxOutputTokens } : {}),
  }
}

function connectionConfig(connection: ModelConnectionProfile): Pick<LLMConfig, 'apiKey' | 'baseUrl' | 'model' | 'provider' | 'modelContextWindow' | 'modelMaxOutputTokens'> {
  return {
    apiKey: connection.apiKey || '',
    baseUrl: connection.baseUrl,
    model: connection.model,
    provider: connection.provider || 'auto',
    ...modelCapabilityConfig(connection),
  }
}

function resolveRoutedConfig(connectionsRaw: string, routesRaw: string, purpose: ModelRoutePurpose): ModelConnectionProfile | null {
  return resolveRoutedConfigs(connectionsRaw, routesRaw, purpose)[0] ?? null
}

export interface DeepSeekSpeechCredentialConfig {
  connectionId: string
  connectionName: string
  apiKey: string
  origin: typeof DEEPSEEK_SPEECH_ORIGIN
  asrUrl: typeof DEEPSEEK_ASR_URL
  ttsUrl: typeof DEEPSEEK_TTS_URL
}

export type DeepSeekSpeechCredentialResolution =
  | { ok: true; config: DeepSeekSpeechCredentialConfig }
  | { ok: false; reason: OfficialDeepSeekRejectReason | 'unselected'; error: string }

function parseStoredConnections(raw: string): ModelConnectionProfile[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as ModelConnectionProfile[]) : []
  } catch {
    return []
  }
}

function rejectReasonMessage(reason: OfficialDeepSeekRejectReason | 'unselected'): string {
  switch (reason) {
    case 'unselected':
      return '尚未选择 DeepSeek 官方语音连接，请先在设置中绑定官方连接。'
    case 'not-found':
      return '所选 DeepSeek 语音连接不存在，请重新选择官方连接。'
    case 'disabled':
      return '所选 DeepSeek 语音连接已停用，请启用或重新选择官方连接。'
    case 'missing-api-key':
      return '所选 DeepSeek 官方连接缺少 API Key，请补齐凭据后再试。'
    default:
      return '语音功能仅支持绑定 DeepSeek 官方连接（https://api.deepseek.com），不支持中转、代理或非官方端点。'
  }
}

/**
 * 装配 DeepSeek 语音服务凭据（唯一语音凭据装配入口）。
 *
 * 背景：用户可能在主对话切换到其他厂商模型，但仍希望独立复用已保存的 DeepSeek 官方连接。
 * 设计意图：仅按显式 connectionId（或设置中的 speechConnectionId）查找已保存连接，
 *           严格校验官方 provider 与精确端点（https://api.deepseek.com），返回固定官方 ASR/TTS 地址；
 *           放弃「回退主对话连接 / 按域名猜配代理商 Key / 借用旧全局 llmApiKey」。
 * 关键约束：
 * - 不发网络请求，不向渲染层返回 apiKey；
 * - 任何非官方、停用、缺 Key 或未选择状态一律 fail-closed 返回 ok: false。
 */
export async function loadDeepSeekSpeechConfig(options?: {
  connectionId?: string
  readOnly?: boolean
}): Promise<DeepSeekSpeechCredentialResolution> {
  const stored = options?.readOnly ? settings.getAllSettingsReadOnly() : await settings.getAllSettings()
  const targetId = (options?.connectionId ?? stored.speechConnectionId ?? '').trim()
  if (!targetId) {
    return { ok: false, reason: 'unselected', error: rejectReasonMessage('unselected') }
  }
  const connections = parseStoredConnections(stored.modelConnections)
  const match = connections.find((item) => item && typeof item === 'object' && item.id === targetId)
  const checked = checkOfficialDeepSeekSpeechConnection(match, { requirePlainApiKey: true })
  if (!checked.ok || !match) {
    const reason = checked.reason ?? 'not-found'
    return { ok: false, reason, error: rejectReasonMessage(reason) }
  }
  return {
    ok: true,
    config: {
      connectionId: match.id,
      connectionName: match.name || 'DeepSeek 官方连接',
      apiKey: match.apiKey!.trim(),
      origin: DEEPSEEK_SPEECH_ORIGIN,
      asrUrl: DEEPSEEK_ASR_URL,
      ttsUrl: DEEPSEEK_TTS_URL,
    },
  }
}

/**
 * 返回面向渲染层的脱敏语音配置就绪状态（绝不含 API Key 原文）。
 */
export async function loadDeepSeekSpeechStatus(options?: { readOnly?: boolean }): Promise<SpeechConfigStatus> {
  const stored = options?.readOnly ? settings.getAllSettingsReadOnly() : await settings.getAllSettings()
  const connections = parseStoredConnections(stored.modelConnections)
  const officialConnections = listOfficialDeepSeekSpeechConnections(connections, { requirePlainApiKey: true }).map((item) => ({
    id: item.id,
    name: item.name || 'DeepSeek 官方连接',
    baseUrl: item.baseUrl,
    hasApiKey: true,
  }))
  const resolved = await loadDeepSeekSpeechConfig(options)
  const ttsMode = isValidSpeechTtsMode(stored.speechTtsMode) ? stored.speechTtsMode : 'system'
  const inputMode = isValidSpeechInputMode(stored.speechInputMode) ? stored.speechInputMode : DEFAULT_SPEECH_INPUT_MODE
  const defaultVoice = isValidDeepSeekSpeechVoice(stored.speechDefaultVoice)
    ? stored.speechDefaultVoice
    : DEFAULT_DEEPSEEK_SPEECH_VOICE
  return {
    ready: resolved.ok,
    connectionId: stored.speechConnectionId.trim(),
    connectionName: resolved.ok ? resolved.config.connectionName : '',
    officialConnections,
    ...(resolved.ok ? {} : { reason: resolved.reason }),
    inputEnabled: stored.speechInputEnabled === 'true',
    inputMode,
    inputCloudConsent: stored.speechInputCloudConsent === 'true',
    inputSegmentedConsent: stored.speechInputSegmentedConsent === 'true',
    ttsMode,
    ttsCloudConsent: stored.speechTtsCloudConsent === 'true',
    autoReadEnabled: stored.speechAutoReadEnabled === 'true',
    autoReadConsent: stored.speechAutoReadConsent === 'true',
    defaultVoice,
    voiceByRole: parseSpeechVoiceOverrides(stored.speechVoiceByRole),
  }
}

export const __test = { resolveRoutedConfig }
