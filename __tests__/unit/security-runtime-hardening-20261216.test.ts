/**
 * 安全护栏与 Runtime 全链路加固回归（2026-12-16）：
 * - command-guard：拦截 Windows cmd `^` 转义绕过与 PowerShell `-EncodedCommand` / `-enc`
 * - file-path-guard：扩展只读凭据/私钥黑名单（.pem / .key / .p12 / .pfx / .ssh / .aws / .kube / id_ecdsa）
 * - ToolRegistry：全局 64KB UTF-8 工具输出截断天花板
 * - SubAgent：独立 3 分钟总超时常量
 */
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { guardCommand } from '../../electron/main/sandbox/command-guard'
import { buildPolicy } from '../../electron/main/sandbox/policy'
import { checkFileReadSandbox } from '../../electron/main/sandbox/file-path-guard'
import { MAX_GLOBAL_TOOL_OUTPUT_BYTES, truncateGlobalToolOutput } from '../../electron/main/tools/registry'
import { SUBAGENT_TIMEOUT_MS } from '../../electron/main/agent/subagent'

describe('Security & Runtime hardening (2026-12-16)', () => {
  it('guardCommand blocks Windows cmd caret escape and PowerShell EncodedCommand in workspace-write mode', () => {
    const ws = process.cwd()
    const policy = buildPolicy('workspace-write', ws)

    const caret = guardCommand('r^m -rf foo', ws, policy)
    expect(caret.allowed).toBe(false)

    const psEnc = guardCommand('powershell -EncodedCommand SQBuAHYAbwBrAGUA', ws, policy)
    expect(psEnc.allowed).toBe(false)

    const pwshShort = guardCommand('pwsh -enc c29tZWNtZA==', ws, policy)
    expect(pwshShort.allowed).toBe(false)

    // 正常命令不受影响
    const normal = guardCommand('git status', ws, policy)
    expect(normal.allowed).toBe(true)
  })

  it('checkFileReadSandbox blocks private keys, certificates, and cloud credential dirs', () => {
    const ws = process.cwd()
    for (const rel of [
      'certs/server.pem',
      'certs/private.key',
      'certs/cert.p12',
      'certs/cert.pfx',
      '.ssh/id_ecdsa',
      '.aws/credentials',
      '.kube/config',
    ]) {
      const blocked = checkFileReadSandbox(path.join(ws, rel), 'workspace-write', ws)
      expect(blocked, `expected ${rel} to be blocked`).toContain('SANDBOX BLOCKED')
    }

    expect(checkFileReadSandbox(path.join(ws, 'README.md'), 'workspace-write', ws)).toBeNull()
  })

  it('truncateGlobalToolOutput caps oversized UTF-8 tool output at 64KB without corrupting CJK', () => {
    expect(truncateGlobalToolOutput('ok')).toBe('ok')
    const huge = '测试工具大体积输出内容。'.repeat(5000)
    expect(Buffer.byteLength(huge, 'utf-8')).toBeGreaterThan(MAX_GLOBAL_TOOL_OUTPUT_BYTES)
    const clipped = truncateGlobalToolOutput(huge, 2048)
    expect(clipped).toContain('工具输出已截断')
    expect(clipped).not.toContain('\uFFFD')
    const body = clipped.split('\n\n[工具输出已截断')[0]
    expect(Buffer.byteLength(body, 'utf-8')).toBeLessThanOrEqual(2048)
  })

  it('SubAgent enforces a bounded default total timeout', () => {
    expect(SUBAGENT_TIMEOUT_MS).toBe(180_000)
  })
})
