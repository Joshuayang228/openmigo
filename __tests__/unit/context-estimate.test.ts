import { describe, it, expect } from 'vitest'
import {
  estimateTokens,
  estimateRequestTokens,
  L1_THRESHOLD,
  pruneHistoricalToolResults,
  stripImagesForCompression,
} from '../../electron/main/agent/context-manager'
import { buildCompactHistoryPrompt } from '../../electron/main/prompts/compact'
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
})
