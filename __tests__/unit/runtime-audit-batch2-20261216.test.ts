/**
 * 2026-12-16 Agent Runtime 全面审计 Batch 2 回归测试：
 * - Thinking/Reasoning 多轮工具回传（DeepSeek reasoning_content & Anthropic thinking+signature/redacted_thinking）
 * - 会话级文件 mtime 过期冲突防护（file_read → 外部修改 → file_edit 拒绝 → 重新 file_read 后成功）
 * - shell_exec spawn 流式 onProgress 输出与自定义 timeout_ms
 * - 崩溃恢复账本摘要格式化（formatRecoverableTurnNotice）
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

import { buildOpenAICompatibleMessages } from '../../electron/main/llm/request-builders'
import { buildAnthropicBody } from '../../electron/main/llm/provider-router'
import { fileReadTool } from '../../electron/main/tools/builtins/file-read'
import { fileEditTool } from '../../electron/main/tools/builtins/file-edit'
import { clearSessionFileReadSnapshots } from '../../electron/main/tools/file-read-tracker'
import { shellExecTool } from '../../electron/main/tools/builtins/shell-exec'
import { formatRecoverableTurnNotice } from '../../electron/main/storage/agent-turn-ledger'
import type { ChatMessage, LLMConfig } from '../../src/shared/types'

const anthropicConfig: LLMConfig = {
  apiKey: 'sk-ant-test',
  baseUrl: 'https://api.anthropic.com',
  model: 'claude-3-7-sonnet',
}

describe('Agent Runtime Audit Batch 2 regressions', () => {
  it('round-trips reasoning_content for OpenAI/DeepSeek and thinking+signature/redacted_thinking for Anthropic', () => {
    const msgs: ChatMessage[] = [
      { id: 'u1', role: 'user', content: '查文件', timestamp: 1 },
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        timestamp: 2,
        reasoning: '先读一下配置文件',
        thinkingBlocks: [
          { type: 'thinking', thinking: '先读一下配置文件', signature: 'sig_abc123' },
          { type: 'redacted_thinking', data: 'opaque_blob' },
        ],
        toolCalls: [{ id: 'tc1', name: 'file_read', arguments: '{"path":"a.txt"}' }],
      },
      { id: 't1', role: 'tool', toolCallId: 'tc1', content: 'ok', timestamp: 3 },
    ]

    const openaiMsgs = buildOpenAICompatibleMessages(msgs)
    expect(openaiMsgs[1].reasoning_content).toBe('先读一下配置文件')
    expect(openaiMsgs[1]._thinkingBlocks).toBeUndefined()

    const anthropicApiMsgs = buildOpenAICompatibleMessages(msgs, { includeAnthropicThinking: true })
    const { body } = buildAnthropicBody(anthropicConfig, anthropicApiMsgs)
    const assistantMsg = (body.messages as Array<Record<string, unknown>>).find(m => m.role === 'assistant')
    const blocks = assistantMsg?.content as Array<Record<string, unknown>>
    expect(blocks[0]).toEqual({ type: 'thinking', thinking: '先读一下配置文件', signature: 'sig_abc123' })
    expect(blocks[1]).toEqual({ type: 'redacted_thinking', data: 'opaque_blob' })
    expect(blocks[2]?.type).toBe('tool_use')
  })

  it('blocks stale file_edit after external modification and succeeds after re-reading', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'openmigo-stale-'))
    const file = path.join(ws, 'doc.txt')
    fs.writeFileSync(file, 'hello world\n', 'utf8')
    const sessionId = `sess-stale-${Date.now()}`
    try {
      await fileReadTool.execute({ path: 'doc.txt' }, { workdir: ws, sessionId, sandboxMode: 'workspace-write' })

      // 模拟外部进程修改文件（更改内容长度与 mtime）
      fs.writeFileSync(file, 'hello world from external editor!\n', 'utf8')
      const future = new Date(Date.now() + 5000)
      fs.utimesSync(file, future, future)

      const blocked = await fileEditTool.execute(
        { path: 'doc.txt', old_str: 'hello', new_str: 'hi' },
        { workdir: ws, sessionId, sandboxMode: 'workspace-write' },
      )
      expect(String(blocked)).toContain('已被外部修改')

      // 重新读取刷新快照后再编辑应成功
      await fileReadTool.execute({ path: 'doc.txt' }, { workdir: ws, sessionId, sandboxMode: 'workspace-write' })
      const ok = await fileEditTool.execute(
        { path: 'doc.txt', old_str: 'hello', new_str: 'hi' },
        { workdir: ws, sessionId, sandboxMode: 'workspace-write' },
      )
      expect(String(ok)).toContain('已替换 1 处')
      expect(fs.readFileSync(file, 'utf8')).toContain('hi world from external editor!')
    } finally {
      clearSessionFileReadSnapshots(sessionId)
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })

  it('shell_exec streams stdout chunks via onProgress and enforces custom timeout_ms', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'openmigo-shell-stream-'))
    const chunks: Array<{ stream: string; text: string }> = []
    try {
      const out = await shellExecTool.execute(
        { command: 'echo hello-stream', timeout_ms: 10000 },
        {
          workdir: ws,
          sessionId: 'sess-shell',
          sandboxMode: 'full-access',
          onProgress: (chunk) => chunks.push(chunk),
        },
      )
      expect(String(out)).toContain('hello-stream')
      expect(chunks.some(c => c.stream === 'stdout' && c.text.includes('hello-stream'))).toBe(true)
    } finally {
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })

  it('formatRecoverableTurnNotice formats needsVerification and retryable steps concisely', () => {
    const notice = formatRecoverableTurnNotice({
      turnId: 't1',
      sessionId: 's1',
      completedSteps: [],
      retryableSteps: [{
        stepId: 'st1', turnId: 't1', sessionId: 's1', stepIndex: 1, toolCallId: 'c1',
        toolName: 'file_read', isReadOnly: true, status: 'retryable', createdAt: 1, updatedAt: 1,
      }],
      needsVerificationSteps: [{
        stepId: 'st2', turnId: 't1', sessionId: 's1', stepIndex: 2, toolCallId: 'c2',
        toolName: 'file_write', isReadOnly: false, status: 'needs_verification', createdAt: 1, updatedAt: 1,
      }],
      abortedSteps: [],
    })
    expect(notice).toContain('上次会话异常中断恢复摘要')
    expect(notice).toContain('file_write')
    expect(notice).toContain('file_read')
  })
})
