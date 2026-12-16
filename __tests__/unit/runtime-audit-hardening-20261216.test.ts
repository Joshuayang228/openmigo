/**
 * 2026-12-16 Agent Runtime 全面审计 Batch 1（P0 + 高收益 P1）回归测试。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (v: string) => Buffer.from(v),
    decryptString: (v: Buffer) => v.toString(),
  },
}))

import { toAgentError, AgentErrorCode } from '../../electron/main/errs/index'
import { isContextLengthLLMError, LLMError, MAX_RETRY_AFTER_MS, parseRetryAfterMs } from '../../electron/main/llm/index'
import { compileAgentRequest, compileDefaultSystem } from '../../electron/main/prompts/registered-request'
import { mergeConsecutiveRoles } from '../../electron/main/agent/message-pipeline'
import { ToolRegistry } from '../../electron/main/tools/registry'
import { fileEditTool } from '../../electron/main/tools/builtins/file-edit'
import { agentLoop } from '../../electron/main/agent/loop'
import type { ChatMessage, LLMConfig, ToolDefinition } from '../../src/shared/types'

const dummyConfig: LLMConfig = {
  apiKey: 'test-key',
  baseUrl: 'https://api.example.com/v1',
  model: 'gpt-4o-mini',
}

describe('Agent Runtime Audit Batch 1 regressions', () => {
  it('toAgentError marks 4xx client errors non-retryable and 408/429/5xx retryable', () => {
    for (const status of [400, 401, 403, 404, 413, 422]) {
      const err = toAgentError(new LLMError(`HTTP ${status}`, status))
      expect(err.retryable).toBe(false)
    }
    for (const status of [408, 429, 500, 502, 503, 504, 529]) {
      const err = toAgentError(new LLMError(`HTTP ${status}`, status))
      expect(err.retryable).toBe(true)
    }
    expect(toAgentError(new LLMError('Unauthorized', 401)).message).toContain('鉴权失败')
  })

  it('parseRetryAfterMs caps at MAX_RETRY_AFTER_MS and isContextLengthLLMError avoids max_tokens false positive', () => {
    const huge = new Response('', { headers: { 'retry-after': '999' } })
    expect(parseRetryAfterMs(huge)).toBe(MAX_RETRY_AFTER_MS)
    const zero = new Response('', { headers: { 'retry-after': '0' } })
    expect(parseRetryAfterMs(zero)).toBeUndefined()

    expect(isContextLengthLLMError(new LLMError('Payload too large', 413))).toBe(true)
    expect(isContextLengthLLMError(new Error('This model maximum context length is 128000'))).toBe(true)
    expect(isContextLengthLLMError(new Error('Invalid parameter: max_tokens must be <= 4096'))).toBe(false)
  })

  it('compileAgentRequest keeps messages[0] frozen on deniedTools and preserves systemReminder on mergeConsecutiveRoles', () => {
    const sys = compileDefaultSystem()
    const req = compileAgentRequest({
      systemPrompt: sys,
      messages: [
        { id: 'system', role: 'system', content: sys.text, timestamp: 0 },
        { id: 'u1', role: 'user', content: '执行写入', timestamp: 1 },
      ],
      deniedTools: [{ name: 'file_write', reason: '用户拒绝' }],
      deniedCommands: [],
    })
    expect(req.messages[0].content).toBe(sys.text)
    expect(req.messages[1].content).toContain('file_write')

    const merged = mergeConsecutiveRoles([
      { id: 'u1', role: 'user', content: '第一句', systemReminder: '<system-reminder>R1</system-reminder>', timestamp: 1 },
      { id: 'u2', role: 'user', content: '第二句', systemReminder: '<system-reminder>R2</system-reminder>', timestamp: 2 },
    ])
    expect(merged).toHaveLength(1)
    expect(merged[0].systemReminder).toContain('R1')
    expect(merged[0].systemReminder).toContain('R2')
  })

  it('ToolRegistry sorts getAll deterministically, rejects non-object JSON args, and lets resultPersistenceMiddleware spill full output before 64KB cap', async () => {
    const registry = new ToolRegistry()
    const bigChinese = '中文长输出测试行\n'.repeat(8000) // ~72,000 chars (~216KB UTF-8) > 50,000 chars & > 64KB
    const toolB: ToolDefinition = {
      name: 'z_tool',
      description: 'z',
      parameters: { type: 'object', properties: {} },
      metadata: { isReadOnly: true, isConcurrencySafe: true },
      execute: async () => bigChinese,
    }
    const toolA: ToolDefinition = {
      name: 'a_tool',
      description: 'a',
      parameters: { type: 'object', properties: {} },
      metadata: { isReadOnly: true, isConcurrencySafe: true },
      execute: async () => 'ok',
    }
    registry.register(toolB)
    registry.register(toolA)
    expect(registry.getAll().map(t => t.name)).toEqual(['a_tool', 'z_tool'])

    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'openmigo-spill-'))
    try {
      const invalid = await registry.executeAll([{ id: 'c1', name: 'a_tool', arguments: 'null' }])
      expect(invalid[0].isError).toBe(true)
      expect(invalid[0].errorCode).toBe('invalid_args')

      const spilled = await registry.executeAll(
        [{ id: 'c2', name: 'z_tool', arguments: '{}' }],
        { workdir: ws },
      )
      expect(spilled[0].isError).toBeFalsy()
      expect(spilled[0].content).toContain('完整输出已保存到：')
      expect(spilled[0].content).toContain('首部预览')
      expect(spilled[0].content).toContain('尾部预览')
      const match = spilled[0].content.match(/完整输出已保存到：(.+)/)
      expect(match).toBeTruthy()
      const savedContent = fs.readFileSync(match![1].trim(), 'utf8')
      expect(savedContent.length).toBe(bigChinese.length)
    } finally {
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })

  it('file_edit rejects ambiguous multi-match when count is omitted, but allows explicit count', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'openmigo-fedit-'))
    const file = path.join(ws, 'sample.txt')
    fs.writeFileSync(file, 'foo\nbar\nfoo\n', 'utf8')
    try {
      const ambiguous = await fileEditTool.execute(
        { path: 'sample.txt', old_str: 'foo', new_str: 'baz' },
        { workdir: ws, sandboxMode: 'workspace-write' },
      )
      expect(String(ambiguous)).toContain('存在歧义')
      expect(fs.readFileSync(file, 'utf8')).toBe('foo\nbar\nfoo\n')

      const explicit = await fileEditTool.execute(
        { path: 'sample.txt', old_str: 'foo', new_str: 'baz', count: 1 },
        { workdir: ws, sandboxMode: 'workspace-write' },
      )
      expect(String(explicit)).toContain('已替换 1 处')
      expect(fs.readFileSync(file, 'utf8')).toBe('baz\nbar\nfoo\n')
    } finally {
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })

  it('agentLoop terminates on per-turn checkBudget failure and identical-call doom-loop', async () => {
    const registry = new ToolRegistry()
    registry.register({
      name: 'echo_ro',
      description: 'echo',
      parameters: { type: 'object', properties: {} },
      metadata: { isReadOnly: true, isConcurrencySafe: true },
      execute: async () => 'same-output',
    })

    // 1. Per-turn budget_exceeded
    const budgetEvents: string[] = []
    for await (const ev of agentLoop({
      config: dummyConfig,
      messages: [{ id: 'u1', role: 'user', content: 'hi', timestamp: 1 } as ChatMessage],
      tools: registry.getAll(),
      checkBudget: async () => ({ allowed: false, warning: '预算已满' }),
      _streamChatOverride: async function* () {
        return { content: 'should not run', toolCalls: [], usage: null, stopReason: 'stop' }
      },
    }, registry)) {
      if (ev.type === 'done') budgetEvents.push(ev.reason)
      if (ev.type === 'error') expect(ev.code).toBe(AgentErrorCode.BUDGET_EXCEEDED)
    }
    expect(budgetEvents).toEqual(['budget_exceeded'])

    // 2. Identical tool-call doom_loop
    let calls = 0
    const doomReasons: string[] = []
    for await (const ev of agentLoop({
      config: dummyConfig,
      messages: [{ id: 'u1', role: 'user', content: 'loop', timestamp: 1 } as ChatMessage],
      tools: registry.getAll(),
      _streamChatOverride: async function* () {
        calls++
        return {
          content: null,
          toolCalls: [{ id: `tc-${calls}`, name: 'echo_ro', arguments: '{"k":1}' }],
          usage: null,
          stopReason: 'tool_calls',
        }
      },
    }, registry)) {
      if (ev.type === 'done') doomReasons.push(ev.reason)
    }
    expect(doomReasons).toEqual(['doom_loop'])
    expect(calls).toBe(4)
  })
})
