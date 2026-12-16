import { describe, it, expect } from 'vitest'
import {
  appendVerbatimUserAnchors,
  clearExpiredToolResults,
  compressContext,
  estimateTokens,
  estimateRequestTokens,
  L1_THRESHOLD,
  pruneHistoricalToolResults,
  resolveAutoCompactThreshold,
  stripImagesForCompression,
} from '../../electron/main/agent/context-manager'
import { buildCompactHistoryPrompt, formatCompactSummary } from '../../electron/main/prompts/compact'
import type { ChatMessage, ToolDefinition } from '../../src/shared/types'

function msg(partial: Partial<ChatMessage> & { content: string }): ChatMessage {
  return {
    id: partial.id ?? 'm1',
    role: partial.role ?? 'user',
    content: partial.content,
    timestamp: Date.now(),
    images: partial.images,
    toolCalls: partial.toolCalls,
  }
}

describe('estimateTokens G13', () => {
  it('中文比同等长度 ASCII 估得更高', () => {
    const ascii = estimateTokens([msg({ content: 'a'.repeat(100) })])
    const cjk = estimateTokens([msg({ content: '中'.repeat(100) })])
    expect(cjk).toBeGreaterThan(ascii)
  })

  it('图片计入占位 token', () => {
    const noImg = estimateTokens([msg({ content: 'hi' })])
    const withImg = estimateTokens([msg({
      content: 'hi',
      images: [{ dataUrl: 'data:image/png;base64,xx', mimeType: 'image/png' }],
    })])
    expect(withImg).toBeGreaterThan(noImg + 500)
  })

  it('完整请求预算包含工具 schema', () => {
    const tool: ToolDefinition = {
      name: 'file_write',
      description: '写入一个文件并保存内容',
      parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } },
      metadata: { isReadOnly: false, isDestructive: true, isConcurrencySafe: false },
      execute: async () => 'ok',
    }
    expect(estimateRequestTokens([msg({ content: '创建文件' })], [tool]))
      .toBeGreaterThan(estimateTokens([msg({ content: '创建文件' })]))
  })
})

describe('stripImagesForCompression G5', () => {
  it('剥离 images 并写入占位文案', () => {
    const input = [msg({
      content: 'see this',
      images: [
        { dataUrl: 'data:image/png;base64,aa', mimeType: 'image/png' },
        { dataUrl: 'data:image/png;base64,bb', mimeType: 'image/png' },
      ],
    })]
    const out = stripImagesForCompression(input)
    expect(out[0].images).toBeUndefined()
    expect(out[0].content).toContain('压缩前已移除 2 张图片')
    expect(out[0].content).toContain('see this')
  })

  it('无图片时原样返回', () => {
    const input = [msg({ content: 'plain' })]
    expect(stripImagesForCompression(input)[0]).toEqual(input[0])
  })
})

describe('pruneHistoricalToolResults', () => {
  it('只修剪历史工具结果并保留最近结果', () => {
    const long = 'x'.repeat(13_000)
    const messages: ChatMessage[] = [
      msg({ role: 'system', content: 'sys' }),
      msg({ role: 'tool', content: long }),
      ...Array.from({ length: 6 }, (_, index) => msg({ role: index % 2 ? 'assistant' : 'user', content: 'recent' })),
      msg({ role: 'tool', content: long }),
    ]
    const result = pruneHistoricalToolResults(messages)
    expect(result[1].content).toContain('历史工具结果已修剪')
    expect(result.at(-1)?.content).toBe(long)
  })
})

describe('context compaction hardening (2026-12-16)', () => {
  it('estimateTokens 计入 msg.systemReminder 避免低估上下文占用', () => {
    const plain = msg({ content: 'hello' })
    const withReminder: ChatMessage = {
      ...plain,
      systemReminder: '这是一段持久化在用户消息中的动态上下文提醒内容。'.repeat(20),
    }
    expect(estimateTokens([withReminder])).toBeGreaterThan(estimateTokens([plain]) + 200)
  })

  it('stripImagesForCompression 传 keepRecentCount 时保留最近窗口（含本轮用户图片）', () => {
    const img = [{ dataUrl: 'data:image/png;base64,xx', mimeType: 'image/png' }]
    const messages = [
      msg({ id: 'old', content: 'old pic', images: img }),
      msg({ id: 'mid', content: 'mid text' }),
      msg({ id: 'cur', content: 'current pic', images: img }),
    ]
    const out = stripImagesForCompression(messages, 2)
    expect(out[0].images).toBeUndefined()
    expect(out[0].content).toContain('压缩前已移除 1 张图片')
    expect(out[2].images).toEqual(img)
    expect(out[2].content).toBe('current pic')
  })

  it('buildCompactHistoryPrompt 对超长对话保留开头与最近尾部 80%，不丢弃近期进展', () => {
    const messages: ChatMessage[] = [
      msg({ id: 'u1', role: 'user', content: 'INITIAL_GOAL_ANCHOR_Alpha ' + 'a'.repeat(500) }),
      ...Array.from({ length: 60 }, (_, i) => msg({ id: `m${i}`, role: i % 2 ? 'assistant' : 'user', content: `MIDDLE_NOISE_${i} ` + 'b'.repeat(550) })),
      msg({ id: 'u_last', role: 'user', content: 'RECENT_DECISION_ANCHOR_Omega ' + 'c'.repeat(400) }),
    ]
    const history = buildCompactHistoryPrompt(messages)
    expect(history).toContain('INITIAL_GOAL_ANCHOR_Alpha')
    expect(history).toContain('RECENT_DECISION_ANCHOR_Omega')
    expect(history).toContain('中段更早对话已省略')
  })

  it('L1 阈值保持 >= 0.75 以减少过早破坏前缀 KV-Cache', () => {
    expect(L1_THRESHOLD).toBeGreaterThanOrEqual(0.75)
  })

  it('formatCompactSummary 剥离 <analysis> 草稿并提取 <summary> 正文', () => {
    const raw = '<analysis>\n这是内部梳理草稿\n</analysis>\n\n<summary>\n## 1. 核心目标\n完成上下文压缩升级\n</summary>'
    expect(formatCompactSummary(raw)).toBe('## 1. 核心目标\n完成上下文压缩升级')
    expect(formatCompactSummary('无标签的直接摘要')).toBe('无标签的直接摘要')
  })

  it('clearExpiredToolResults 原地清理历史可过期工具输出并保留调用骨架与近期输出', () => {
    const huge = 'line\n'.repeat(300)
    const messages: ChatMessage[] = [
      msg({ id: 's', role: 'system', content: 'sys' }),
      msg({ id: 'a1', role: 'assistant', content: '', toolCalls: [{ id: 'tc1', name: 'file_read', arguments: JSON.stringify({ path: 'src/app.ts' }) }] }),
      { id: 't1', role: 'tool', toolCallId: 'tc1', content: huge, timestamp: Date.now() },
      ...Array.from({ length: 6 }, (_, i) => msg({ id: `r${i}`, role: i % 2 ? 'assistant' : 'user', content: 'recent' })),
      msg({ id: 'a2', role: 'assistant', content: '', toolCalls: [{ id: 'tc2', name: 'file_read', arguments: JSON.stringify({ path: 'src/new.ts' }) }] }),
      { id: 't2', role: 'tool', toolCallId: 'tc2', content: huge, timestamp: Date.now() },
    ]
    const out = clearExpiredToolResults(messages)
    expect(out.length).toBe(messages.length)
    expect(out[2].content).toContain('旧工具结果已清理：file_read(src/app.ts)')
    expect(out.at(-1)?.content).toBe(huge)
  })

  it('resolveAutoCompactThreshold 兼顾小窗口百分比与大窗口固定 Buffer', () => {
    expect(resolveAutoCompactThreshold(32_000)).toBe(Math.floor(32_000 * 0.78))
    expect(resolveAutoCompactThreshold(200_000)).toBe(Math.floor(200_000 * 0.88))
  })

  it('L3 Collapse 输出 boundaryAnchorMessageId 并恢复 activeSkillName', async () => {
    const messages: ChatMessage[] = [
      msg({ id: 's', role: 'system', content: 'sys' }),
      msg({ id: 'u0', role: 'user', content: '初始任务' }),
      ...Array.from({ length: 18 }, (_, i) => msg({ id: `m${i}`, role: i % 2 ? 'assistant' : 'user', content: `轮次 ${i}：` + '内容'.repeat(250) })),
    ]
    const out = await compressContext(messages, {
      maxTokens: 1500,
      querySource: 'memory',
      activeSkillName: 'character-system-builder',
    })
    const summary = out.find(m => m.compactMetadata)
    expect(summary?.compactMetadata?.boundaryAnchorMessageId).toBeTruthy()
    expect(summary?.compactMetadata?.fileRestoreContent).toContain('character-system-builder')
    expect(summary?.content).toContain('[压缩区间用户原话锚点]')
  })

  it('appendVerbatimUserAnchors 剥离 system-reminder、跳过 recovery 并遵守总字符预算', () => {
    const msgs: ChatMessage[] = [
      msg({ id: 'u1', role: 'user', content: '<system-reminder>内部提醒</system-reminder>我要深蓝主题、不要动数据库' }),
      msg({ id: 'user-recovery-1', role: 'user', content: '请继续' }),
      msg({ id: 'u2', role: 'user', content: '另外按钮要圆角' }),
    ]
    const out = appendVerbatimUserAnchors('[摘要]', msgs, 200)
    expect(out).toContain('[压缩区间用户原话锚点]')
    expect(out).toContain('我要深蓝主题、不要动数据库')
    expect(out).toContain('另外按钮要圆角')
    expect(out).not.toContain('内部提醒')
    expect(out).not.toContain('请继续')
  })
})
