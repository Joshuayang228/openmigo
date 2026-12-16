import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ChatMessage } from '../../src/shared/types'

// Mock chatComplete 以捕获传入的结构化指令
const capturedCalls: Array<{ messages: Array<{ role: string; content: string }> }> = []

vi.mock('../../electron/main/llm/index', () => ({
  chatComplete: vi.fn(async (opts: { request: { messages: Array<{ role: string; content: string }> } }) => {
    capturedCalls.push({ messages: opts.request.messages })
    return '<analysis>内部梳理草稿</analysis>\n<summary>\n## 1. 核心目标与原始意图\n测试任务\n## 4. 踩过的坑与修法\n无\n## 6. 全部用户消息要点\n测试要求\n## 8. 压缩前最后状态\n进行中\n## 9. 下一步与原话锚点\n无\n</summary>'
  }),
}))

vi.mock('../../electron/main/utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}))

const { compressContext } = await import('../../electron/main/agent/context-manager')

function msg(role: ChatMessage['role'], content: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id: `${role}-${Math.random().toString(36).slice(2, 8)}`, role, content, timestamp: Date.now(), ...extra }
}

describe('B1: 结构化摘要', () => {
  beforeEach(() => {
    capturedCalls.length = 0
  })

  it('L3 Collapse 使用结构化框架指令调用 LLM', async () => {
    const system = msg('system', 'sys')
    const old = Array.from({ length: 30 }, (_, i) =>
      msg(i % 2 === 0 ? 'user' : 'assistant', 'x'.repeat(2000)))
    const recent = Array.from({ length: 3 }, () => msg('user', 'recent'))

    const llmConfig = { apiKey: 'test', baseUrl: 'https://api.test.com', model: 'test-model' }
    const result = await compressContext([system, ...old, ...recent], {
      maxTokens: 2000,
      llmConfig,
      querySource: 'main',
    })

    // 验证 LLM 被调用且指令包含 9+1 结构化防漂移框架与 <analysis>/<summary> 契约
    expect(capturedCalls.length).toBeGreaterThan(0)
    const instruction = capturedCalls[0].messages.find(m => m.role === 'system')?.content ?? ''
    expect(instruction).toContain('<analysis>')
    expect(instruction).toContain('<summary>')
    expect(instruction).toContain('## 1. 核心目标与原始意图')
    expect(instruction).toContain('## 4. 踩过的坑与修法')
    expect(instruction).toContain('## 6. 全部用户消息要点')
    expect(instruction).toContain('## 9. 下一步与原话锚点')
    expect(instruction).toContain('## 10. 关系最小集')

    // 验证摘要被标记为 usedLLM 且 <analysis> 草稿已被剥离
    const summaryMsg = result.find(m => m.compactMetadata)
    expect(summaryMsg?.compactMetadata?.usedLLM).toBe(true)
    expect(summaryMsg?.content).not.toContain('<analysis>')
    expect(summaryMsg?.content).toContain('## 1. 核心目标与原始意图')
  })
})
