/**
 * 对话显示偏好与实际用量展示单一事实源。
 *
 * 背景：聊天页过去同时挂载右上计时胶囊、顶部过程折叠与底部尾标，普通用户不需要每轮都看调用细节，
 *       且历史消息缺少用量时曾面临估算漂移风险。
 * 设计意图：集中定义沉浸 / 标准 / 专业三预设与七项独立开关、双向预设推导、严格 IPC 校验、
 *           以及实际用量与耗时格式化纯函数，供正式设置、正式聊天、主进程校验与 Playground 共用。
 * 关键约束：预设与开关只影响展示，绝不改写模型或会话参数；实际用量缺失时不推算，
 *           缺少可靠单价时隐藏费用估算。
 */

export type ChatDisplayFlag =
  | 'reasoning'
  | 'elapsed'
  | 'tools'
  | 'usage'
  | 'cost'
  | 'model'
  | 'shortcut'

export type ChatDisplayPresetId = 'immersive' | 'standard' | 'pro'

export type ChatDisplayPreferences = Record<ChatDisplayFlag, boolean>

export interface ChatDisplayFlagMeta {
  label: string
  description: string
}

export const CHAT_DISPLAY_FLAGS: readonly ChatDisplayFlag[] = [
  'reasoning',
  'elapsed',
  'tools',
  'usage',
  'cost',
  'model',
  'shortcut',
] as const

export const CHAT_DISPLAY_FLAG_META: Readonly<Record<ChatDisplayFlag, ChatDisplayFlagMeta>> = {
  reasoning: { label: '显示思考过程', description: '' },
  elapsed: { label: '显示工作耗时', description: '' },
  tools: { label: '显示工具调用详情', description: '审批、错误和生成的文件始终可见。' },
  usage: { label: '显示 Token 用量', description: '' },
  cost: { label: '显示费用估算', description: '' },
  model: { label: '显示模型名称', description: '' },
  shortcut: { label: '显示思考强度快捷入口', description: '仅支持调节的模型可用，隐藏后保留本次选择。' },
}

export interface ChatDisplayPresetMeta {
  id: ChatDisplayPresetId
  label: string
  flags: readonly ChatDisplayFlag[]
}

export const CHAT_DISPLAY_PRESETS: readonly ChatDisplayPresetMeta[] = [
  { id: 'immersive', label: '沉浸', flags: [] },
  { id: 'standard', label: '标准', flags: ['reasoning', 'elapsed'] },
  { id: 'pro', label: '专业', flags: CHAT_DISPLAY_FLAGS },
] as const

export function applyChatDisplayPreset(preset: ChatDisplayPresetId): ChatDisplayPreferences {
  const matched = CHAT_DISPLAY_PRESETS.find((item) => item.id === preset) ?? CHAT_DISPLAY_PRESETS[1]
  const enabled = new Set<ChatDisplayFlag>(matched.flags)
  return {
    reasoning: enabled.has('reasoning'),
    elapsed: enabled.has('elapsed'),
    tools: enabled.has('tools'),
    usage: enabled.has('usage'),
    cost: enabled.has('cost'),
    model: enabled.has('model'),
    shortcut: enabled.has('shortcut'),
  }
}

export const DEFAULT_CHAT_DISPLAY_PREFERENCES: ChatDisplayPreferences = applyChatDisplayPreset('standard')

export const DEFAULT_CHAT_DISPLAY_PREFERENCES_JSON = JSON.stringify(DEFAULT_CHAT_DISPLAY_PREFERENCES)

/** 从七项布尔开关反向推导当前是否完全匹配某一预设；不匹配时返回 null（自定义）。 */
export function resolveChatDisplayPreset(prefs: ChatDisplayPreferences): ChatDisplayPresetId | null {
  for (const preset of CHAT_DISPLAY_PRESETS) {
    const expected = applyChatDisplayPreset(preset.id)
    if (CHAT_DISPLAY_FLAGS.every((flag) => prefs[flag] === expected[flag])) {
      return preset.id
    }
  }
  return null
}

/** 宽松解析设置中的对话显示 JSON；缺失或损坏时回退默认「标准」配置。 */
export function parseChatDisplayPreferences(raw: string | undefined | null): ChatDisplayPreferences {
  if (typeof raw !== 'string' || !raw.trim()) return { ...DEFAULT_CHAT_DISPLAY_PREFERENCES }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_CHAT_DISPLAY_PREFERENCES }
    }
    const obj = parsed as Record<string, unknown>
    return {
      reasoning: typeof obj.reasoning === 'boolean' ? obj.reasoning : DEFAULT_CHAT_DISPLAY_PREFERENCES.reasoning,
      elapsed: typeof obj.elapsed === 'boolean' ? obj.elapsed : DEFAULT_CHAT_DISPLAY_PREFERENCES.elapsed,
      tools: typeof obj.tools === 'boolean' ? obj.tools : DEFAULT_CHAT_DISPLAY_PREFERENCES.tools,
      usage: typeof obj.usage === 'boolean' ? obj.usage : DEFAULT_CHAT_DISPLAY_PREFERENCES.usage,
      cost: typeof obj.cost === 'boolean' ? obj.cost : DEFAULT_CHAT_DISPLAY_PREFERENCES.cost,
      model: typeof obj.model === 'boolean' ? obj.model : DEFAULT_CHAT_DISPLAY_PREFERENCES.model,
      shortcut: typeof obj.shortcut === 'boolean' ? obj.shortcut : DEFAULT_CHAT_DISPLAY_PREFERENCES.shortcut,
    }
  } catch {
    return { ...DEFAULT_CHAT_DISPLAY_PREFERENCES }
  }
}

/** 严格校验 `settings:set('chatDisplayPreferences', raw)` 载荷，拒绝非法 JSON、未知字段或非布尔值。 */
export function validateChatDisplayPreferencesJson(raw: string): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return '对话显示配置无效。'
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return '对话显示配置格式无效。'
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return '对话显示配置必须为对象。'
  }
  const obj = parsed as Record<string, unknown>
  const allowed = new Set<string>(CHAT_DISPLAY_FLAGS)
  for (const [key, value] of Object.entries(obj)) {
    if (!allowed.has(key) || typeof value !== 'boolean') {
      return '对话显示配置包含无效项。'
    }
  }
  return null
}

/** 格式化过程行中文耗时（如 38秒、1分12秒、2分）。 */
export function formatProcessElapsedZh(seconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0))
  if (safe < 60) return `${safe}秒`
  const mins = Math.floor(safe / 60)
  const rem = safe % 60
  return rem === 0 ? `${mins}分` : `${mins}分${rem}秒`
}

export interface ActualTurnUsage {
  promptTokens: number
  completionTokens: number
}

export interface ReliableModelUnitPricing {
  inputPerMillion: number
  outputPerMillion: number
  currency?: 'CNY' | 'USD'
}

/**
 * 格式化实际 Token 用量；实际用量缺失或全零时返回 null，绝不根据字数推算。
 */
export function formatActualUsageSummary(usage: ActualTurnUsage | null | undefined): string | null {
  if (!usage) return null
  const prompt = usage.promptTokens
  const completion = usage.completionTokens
  if (!Number.isFinite(prompt) || !Number.isFinite(completion) || prompt < 0 || completion < 0) return null
  if (prompt === 0 && completion === 0) return null
  return `输入 ${Math.round(prompt).toLocaleString()} · 输出 ${Math.round(completion).toLocaleString()} Token`
}

/**
 * 格式化基于实际用量与可靠单价的费用估算。
 * 合同约束：实际用量缺失时不推算，缺少可靠单价时返回 null 隐藏展示，不内置可能过时的静态厂商价目表。
 */
export function estimateActualCostDisplay(input: {
  usage?: ActualTurnUsage | null
  unitPricing?: ReliableModelUnitPricing | null
}): string | null {
  const { usage, unitPricing } = input
  if (!usage || !unitPricing) return null
  if (!formatActualUsageSummary(usage)) return null
  const { inputPerMillion, outputPerMillion, currency = 'CNY' } = unitPricing
  if (
    !Number.isFinite(inputPerMillion) || !Number.isFinite(outputPerMillion)
    || inputPerMillion < 0 || outputPerMillion < 0
  ) {
    return null
  }
  const cost = (usage.promptTokens * inputPerMillion + usage.completionTokens * outputPerMillion) / 1_000_000
  if (!Number.isFinite(cost) || cost <= 0) return null
  const symbol = currency === 'USD' ? '$' : '¥'
  const formatted = cost < 0.001 ? '<0.001' : cost < 0.1 ? cost.toFixed(3) : cost.toFixed(2)
  return `预估 ${symbol}${formatted}`
}
