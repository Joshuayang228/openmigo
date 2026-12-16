import type { ChatMessage } from '../../../src/shared/types'

/**
 * 压缩摘要唯一生产模板（对齐 Claude Code 9 章节防漂移结构 + OpenMigo 关系最小集）。
 *
 * 背景：旧 5 节短模板缺少「全部用户消息原文」「踩过的坑与修法」与「下一步原话锚点」，
 *       多轮长会话压缩后容易遗忘用户纠偏或重复踩坑。
 * 设计意图：强制纯文本输出，先在 <analysis> 草稿区梳理时间线再输出 <summary> 正式摘要；
 *           formatCompactSummary() 会在注入上下文前剥离 <analysis>，兼顾高质量推理与零额外 Token 浪费。
 * 关键约束：调用方提供字数预算和关系白名单，目录使用同一函数展开占位符。
 */
export function buildCompactPrompt(wordLimit: number | string, minSetSection: string): string {
  return `重要约束：只输出纯文本，严禁调用任何工具。你已拥有上方全部对话上下文；任何工具调用都会被拒绝并导致本次压缩失败。

请先在 <analysis> 标签内按时间顺序梳理整段对话（确认用户原始意图、关键改口、涉及文件、踩过的坑与最后状态），然后在 <summary> 标签内输出正式的结构化摘要（<analysis> 仅作思考草稿，不会进入后续上下文）。

<summary> 内必须严格按以下结构化章节输出（每节简明准确，缺失写「无」）：

## 1. 核心目标与原始意图
[用 1–2 句话说明用户的核心诉求与最终目标]

## 2. 关键技术概念与约束
[讨论确认的架构、规范、技术选型或硬约束，无则写「无」]

## 3. 涉及文件与代码变更
[列出读过、改过或新建的文件路径、关键符号及变更要点，无则写「无」]

## 4. 踩过的坑与修法
[列出遇到过的报错、根因与已验证的修复方式，避免后续重复踩坑，无则写「无」]

## 5. 已完成进展
[按顺序列出已完成的关键步骤与验证结论，无则写「无」]

## 6. 全部用户消息要点
[按顺序列出用户提出的关键需求、反馈、纠正与偏好变化，严禁省略用户改口，无则写「无」]

## 7. 待办任务
[明确尚未完成但用户已确认要做的事项，无则写「无」]

## 8. 压缩前最后状态
[紧接压缩前正在做的具体工作与卡点，无则写「无」]

## 9. 下一步与原话锚点
[如当前任务未结束，写出紧接的下一步，并直接引用最近一条相关用户原话防止任务漂移；已结束则写「无」]

${minSetSection}

用中文回答，<summary> 正文控制在 ${wordLimit} 字以内。输出格式必须为：<analysis>...</analysis> 后紧跟 <summary>...</summary>。`
}

/**
 * 剥离 <analysis> 草稿区并提取 <summary> 正式摘要正文。
 * 若模型未按标签包裹，则安全清理残留标签后原样返回，永不丢内容。
 */
export function formatCompactSummary(raw: string): string {
  const withoutAnalysis = raw.replace(/<analysis>[\s\S]*?<\/analysis>/gi, '').trim()
  const summaryMatch = withoutAnalysis.match(/<summary>([\s\S]*?)<\/summary>/i)
  if (summaryMatch && summaryMatch[1].trim()) {
    return summaryMatch[1].trim()
  }
  return withoutAnalysis.replace(/<\/?summary>/gi, '').trim() || raw.trim()
}

export const RELATIONSHIP_MINSET_WHITELIST = [
  '称呼与沟通偏好',
  '进行中的共同约定',
  '未完成的情感锚点（用户要求先别提/别问的事）',
] as const

/** 写入压缩 instruction 的白名单说明（给摘要 LLM） */
export function formatMinSetWhitelistForCompactPrompt(): string {
  const bullets = RELATIONSHIP_MINSET_WHITELIST.map((w) => `- ${w}`).join('\n')
  return `## 10. 关系最小集（必须保留）
以下类别若在对话中出现，必须写入本节，禁止省略或改写成「无」：
${bullets}
若原文没有则写「无」。不要编造未出现的关系事实。`
}

export function buildFileRestorePrompt(content: string): string {
  return `[压缩后关键状态与文件恢复 — 以下是压缩前最近读取的文件与活跃状态，避免重复读取]\n\n${content}`
}

export function buildCompactSummaryPrompt(content: string): string {
  return `[自动压缩——完整对话摘要]\n${content}`
}

const MAX_COMPACT_HISTORY_CHARS = 24_000
const COMPACT_HISTORY_HEAD_CHARS = 4_800
const COMPACT_HISTORY_TAIL_CHARS = 19_200

export function buildCompactHistoryPrompt(messages: ChatMessage[]): string {
  const joined = messages
    .filter(m => m.role !== 'system')
    .map(m => {
      if (m.role === 'tool') return `[工具结果] ${m.content.slice(0, 400)}`
      if (m.role === 'assistant' && m.toolCalls?.length) {
        return `[助手调用了： ${m.toolCalls.map(tc => tc.name).join(', ')}]`
      }
      return `[${m.role === 'user' ? '用户' : '助手'}] ${m.content.slice(0, 600)}`
    })
    .join('\n')

  if (joined.length <= MAX_COMPACT_HISTORY_CHARS) return joined
  // 保留开头 20%（初始任务与背景）+ 优先保留尾部 80%（最近进展与决策），避免长对话只摘要前 6000 字丢失近期状态
  const head = joined.slice(0, COMPACT_HISTORY_HEAD_CHARS)
  const tail = joined.slice(-COMPACT_HISTORY_TAIL_CHARS)
  return `${head}\n\n[... 中段更早对话已省略 ...]\n\n${tail}`
}
