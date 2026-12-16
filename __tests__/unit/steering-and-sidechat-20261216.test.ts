/**
 * 2026-12-16 运行中用户插话队列（Mid-Turn Steering）与侧边聊天（SideChat）回归测试。
 */
import { readFileSync } from 'node:fs'
import os from 'node:os'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (v: string) => Buffer.from(v),
    decryptString: (v: Buffer) => v.toString(),
  },
}))

import { agentLoop } from '../../electron/main/agent/loop'
import { ToolRegistry } from '../../electron/main/tools/registry'
import { createInitialChatTurnData, reduceAgentStreamEvent } from '../../src/stores/chat-turn-store'
import type { ChatMessage, LLMConfig } from '../../src/shared/types'

const dummyConfig: LLMConfig = {
  apiKey: 'test-key',
  baseUrl: 'https://api.example.com/v1',
  model: 'gpt-4o-mini',
}

describe('Mid-Turn Steering Queue & SideChat regressions', () => {
  it('agentLoop drains steering messages between tool turns and emits steering_applied', async () => {
    const registry = new ToolRegistry()
    registry.register({
      name: 'ro_ping',
      description: 'ping',
      parameters: { type: 'object', properties: {} },
      metadata: { isReadOnly: true, isConcurrencySafe: true },
      execute: async () => 'pong',
    })

    const queue: ChatMessage[] = [
      { id: 'steer-1', role: 'user', content: '改一下方向，只要简要总结', timestamp: 2 },
    ]
    let turn = 0
    let sawSteerInSecondTurn = false
    const appliedIds: string[] = []

    for await (const ev of agentLoop({
      config: dummyConfig,
      messages: [{ id: 'u1', role: 'user', content: '先查一下', timestamp: 1 }],
      tools: registry.getAll(),
      drainSteeringMessages: async () => queue.splice(0, queue.length),
      _streamChatOverride: async function* (opts: { request: { messages: ChatMessage[] } }) {
        turn++
        if (turn === 1) {
          return {
            content: null,
            toolCalls: [{ id: 'tc-1', name: 'ro_ping', arguments: '{}' }],
            usage: null,
            stopReason: 'tool_calls',
          }
        }
        sawSteerInSecondTurn = opts.request.messages.some((m) => m.content.includes('改一下方向'))
        return { content: '好的，简要总结如下', toolCalls: [], usage: null, stopReason: 'stop' }
      },
    }, registry)) {
      if (ev.type === 'steering_applied') {
        appliedIds.push(...ev.messages.map((m) => m.id))
      }
    }

    expect(turn).toBe(2)
    expect(appliedIds).toEqual(['steer-1'])
    expect(sawSteerInSecondTurn).toBe(true)
  })

  it('agentLoop drains steering messages queued during final text reply and continues seamlessly', async () => {
    const registry = new ToolRegistry()
    const queue: ChatMessage[] = []
    let turn = 0
    const appliedIds: string[] = []

    for await (const ev of agentLoop({
      config: dummyConfig,
      messages: [{ id: 'u1', role: 'user', content: '你好', timestamp: 1 }],
      tools: [],
      drainSteeringMessages: async () => queue.splice(0, queue.length),
      _streamChatOverride: async function* () {
        turn++
        if (turn === 1) {
          queue.push({ id: 'steer-tail', role: 'user', content: '顺便再说一句', timestamp: 2 })
          return { content: '第一段回复', toolCalls: [], usage: null, stopReason: 'stop' }
        }
        return { content: '第二段顺便回复', toolCalls: [], usage: null, stopReason: 'stop' }
      },
    }, registry)) {
      if (ev.type === 'steering_applied') appliedIds.push(...ev.messages.map((m) => m.id))
    }

    expect(turn).toBe(2)
    expect(appliedIds).toEqual(['steer-tail'])
  })

  it('reduceAgentStreamEvent pops steered items from queuedMessages and appends to messages', () => {
    const initial = {
      ...createInitialChatTurnData(),
      queuedMessages: [
        { id: 'steer-1', text: '中途插话' },
        { id: 'steer-2', text: '后面一条' },
      ],
    }
    const steeredMsg: ChatMessage = { id: 'steer-1', role: 'user', content: '中途插话', timestamp: 100 }
    const next = reduceAgentStreamEvent(
      initial,
      { type: 'steering_applied', messages: [steeredMsg] },
      { roleId: 'luffy', genId: () => 'gen-1', now: () => 100 },
    )
    expect(next.messages.map((m) => m.id)).toEqual(['steer-1'])
    expect(next.queuedMessages.map((q) => q.id)).toEqual(['steer-2'])
  })

  it('SideChatPanel preserves session on unmount (abort only), supports Enter send, and wires onTakeToChat', () => {
    const src = readFileSync('src/components/chat/right-dock/SideChatPanel.tsx', 'utf8')
    expect(src).not.toContain('session.delete(activeSessionId)')
    expect(src).toContain('chat.abort(activeSessionId)')
    expect(src).toContain('handleInputKeyDown')
    expect(src).toContain('onTakeToChat')
    expect(src).toContain('引用到主对话')
  })
})
