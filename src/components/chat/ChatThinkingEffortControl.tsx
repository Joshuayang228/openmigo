/**
 * 聊天输入栏会话级思考强度快捷覆盖控件。
 *
 * 背景：用户开启「显示思考强度快捷入口」且当前主模型支持强度调节时，需在不进入设置页的前提下
 *       按会话临时指定本次对话思考强度，优先于模型默认配置。
 * 设计意图：抽离为纯 UI 控件供 ChatComposer 工具条挂载，不触达 IPC 或 localStorage；
 *           不支持调节的模型或关闭快捷入口时返回 null，同时由调用方保留会话选择状态。
 * 关键约束：复用 Foundation SelectField，仅展示当前模型能力支持的有效档位与「跟随设置」。
 */

import { SelectField } from '../foundation/SelectField'
import {
  detectModelThinkingCapability,
  resolveSupportedEffort,
  THINKING_EFFORT_LABELS,
  type ThinkingEffort,
} from '../../shared/model-thinking'
import type { LLMProvider } from '../../shared/types'

export interface ChatThinkingEffortControlProps {
  visible: boolean
  modelMeta?: { baseUrl?: string; model?: string; provider?: LLMProvider } | null
  value: ThinkingEffort | ''
  onChange: (next: ThinkingEffort | '') => void
}

export function ChatThinkingEffortControl({
  visible,
  modelMeta,
  value,
  onChange,
}: ChatThinkingEffortControlProps) {
  const capability = detectModelThinkingCapability(modelMeta)
  if (!visible || !capability.supported) return null
  const selected = value ? (resolveSupportedEffort(capability, value) ?? '') : ''
  return (
    <SelectField
      aria-label="本次对话思考强度"
      data-testid="chat-thinking-effort-select"
      value={selected}
      onChange={(event) => onChange(event.target.value as ThinkingEffort | '')}
      className="theme-input !h-7 !w-auto max-w-28 shrink-0 !rounded-[var(--radius-control)] border !py-0.5 !pl-2 !pr-6 text-[12px]"
    >
      <option value="">跟随设置</option>
      {capability.supportedEfforts.map((level) => (
        <option key={level} value={level}>{THINKING_EFFORT_LABELS[level]}</option>
      ))}
    </SelectField>
  )
}
