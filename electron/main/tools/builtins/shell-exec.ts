import { buildTool } from '../builder'
import { execFile, spawn } from 'node:child_process'
import path from 'node:path'
import { createLogger, hashForLog } from '../../utils/logger'
import { decodeProcessOutput } from '../../utils/process-output'
import { buildSafeChildProcessEnv } from '../../utils/safe-process-env'
import { checkCommandPermission } from '../../sandbox/permission-engine'
import { resolveToolSandboxMode } from '../../sandbox/effective-sandbox'
import { resolveOsSandboxCommand } from '../../sandbox/os-sandbox'
import { getWorkspaceRoot } from '../../workspace/workspace-root'
import { PERMISSION_SANDBOX_ASSET_KEYS } from '../../sandbox/asset-keys'
import type { ToolContext } from '../../../../src/shared/types'

const log = createLogger('ShellExec')

const DEFAULT_TIMEOUT_MS = 30_000
const MIN_TIMEOUT_MS = 1_000
const MAX_TIMEOUT_MS = 180_000
/** 单流内存缓冲上限（512KB）：超过后停止继续堆积内存，同时放行给外层 resultPersistenceMiddleware 完整落盘 */
const MAX_STREAM_BUFFER_BYTES = 512 * 1024
const MAX_COMMAND_LENGTH = 100_000
const MAX_CWD_LENGTH = 4_096


/**
 * 解析 Shell 真正使用的工作目录。
 *
 * 背景：只在参数显式传 cwd 时设置 child_process cwd，会让无参数调用退回 Electron
 * 主进程的 process.cwd()，绕过子 Agent ToolContext.workdir。设计意图：缺省也绑定有效
 * 工作区；关键约束：没有工作区时返回 process.cwd()，随后由权限引擎在非 full-access 拒绝。
 */
export function resolveShellCwd(requestedCwd: unknown, workspaceRoot?: string): string {
  const base = workspaceRoot || process.cwd()
  if (typeof requestedCwd !== 'string' || !requestedCwd.trim()) return path.resolve(base)
  return path.isAbsolute(requestedCwd)
    ? path.resolve(requestedCwd)
    : path.resolve(base, requestedCwd)
}

export const shellExecTool = buildTool({
  name: 'shell_exec',
  description: "执行 shell 命令并返回输出。\n\n适用场景：\n- 运行构建脚本、测试或编译命令\n- 安装或管理 npm、pip、cargo 等包\n- 检查磁盘空间、进程、环境变量等系统信息\n- 运行 Git status、diff、log 等命令\n- 执行使用 shell 更方便的文件操作，例如 find 或复杂 grep\n- 执行项目专用脚本和工具\n\n不适用场景：\n- 简单文件读写，优先使用更安全、更快的专用文件工具\n- 搜索代码，优先使用会返回结构化结果的 code_search\n- 需要交互输入的命令；shell 是非交互式的\n- 长时间运行的进程；命令在 30 秒后超时\n\n行为：\n- 命令 30 秒超时，并返回已有输出和超时标记\n- 沙箱模式控制允许的命令：\n  - read-only：阻止所有写操作\n  - workspace-write：阻止 rm -rf、dd、format 等危险命令，以及工作区外写入\n  - full-access：允许所有命令，必须谨慎使用\n- 返回 stdout、stderr 和退出码\n- 输出超过 30,000 个字符时截断；大型输出可重定向到文件\n\n安全：所有命令都经过权限引擎，包括自定义规则、审批记录与沙箱。危险操作可能被阻止；此前被拒绝的命令会自动阻止。",
  parameters: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description: "要执行的 shell 命令。",
      },
      cwd: {
        type: 'string',
        description: "命令的工作目录，默认为当前目录。",
      },
      timeout_ms: {
        type: 'number',
        description: "可选超时毫秒数（默认 30000，范围 1000–180000）。",
      },
    },
    required: ['command'],
  },
  inputExamples: [
    { command: 'npm test' },
    { command: 'git status', cwd: 'packages/core' },
  ],
  metadata: {
    isDestructive: true,
  },
  resolveMetadata: (args) => (
    typeof args.timeout_ms === 'number' && args.timeout_ms > DEFAULT_TIMEOUT_MS
      ? { longRunning: true }
      : {}
  ),
  execute: async (args, ctx?: ToolContext) => {
    const command = args.command
    const requestedCwd = args.cwd
    if (typeof command !== 'string' || !command.trim()) return '错误：必须提供命令'
    if (command.length > MAX_COMMAND_LENGTH) return '错误：命令过长'
    if (requestedCwd !== undefined && (typeof requestedCwd !== 'string' || requestedCwd.length > MAX_CWD_LENGTH)) {
      return '错误：工作目录参数无效或过长'
    }
    if (args.timeout_ms !== undefined && (typeof args.timeout_ms !== 'number' || !Number.isFinite(args.timeout_ms))) {
      return '错误：timeout_ms 必须是有限数字'
    }
    const timeoutMs = args.timeout_ms !== undefined
      ? Math.min(Math.max(Math.round(args.timeout_ms), MIN_TIMEOUT_MS), MAX_TIMEOUT_MS)
      : DEFAULT_TIMEOUT_MS

    const mode = await resolveToolSandboxMode(ctx)
    const workspaceRoot = ctx?.workdir?.trim() || getWorkspaceRoot()
    const cwd = resolveShellCwd(requestedCwd, workspaceRoot)
    // 统一走五层责任链（自定义规则 / 审批记录 / 沙箱），禁止工具内自管权限
    const decision = checkCommandPermission(command, cwd, mode, workspaceRoot)
    const decisionValue = decision.allowed === true ? 'allow' : decision.allowed === 'needs_approval' ? 'needs_approval' : 'deny'
    const decisionStatus = decision.allowed === true ? 'success' : 'blocked'
    ctx?.assetUsageReporter?.({
      assetKey: PERMISSION_SANDBOX_ASSET_KEYS.commandSafetyGrading,
      relation: 'used', usageKind: 'permission-decision', status: decisionStatus,
      metadata: { decision: decisionValue, decisionType: decision.decisionType, chain: decision.chain },
    })
    ctx?.assetUsageReporter?.({
      assetKey: PERMISSION_SANDBOX_ASSET_KEYS.sandboxModes,
      relation: 'used', usageKind: 'permission-decision', status: decisionStatus,
      metadata: { sandboxMode: mode, decision: decisionValue },
    })

    if (decision.allowed === false) {
      log.warn('Command blocked by permission engine', {
        commandHash: hashForLog(command),
        commandLength: command.length,
        reason: decision.reason,
        decisionType: decision.decisionType,
        chain: decision.chain,
      })
      return `[沙箱已阻止] ${decision.reason}\n\n当前沙箱模式为“${mode}”。出于安全原因，此命令已被阻止。`
    }

    if (decision.allowed === 'needs_approval') {
      // 责任链已查过审批库仍为 needs_approval → 尚无允许记录。
      // Loop 在 confirmTool 通过后会 recordApproval(session)；若仍到这里说明未确认或 confirm 被跳过。
      log.warn('Command needs approval but none recorded', {
        commandHash: hashForLog(command),
        commandLength: command.length,
        reason: decision.reason,
      })
      return `[沙箱已阻止] ${decision.reason}\n\n此命令执行前需要批准。请请求用户确认，或改用权限更低的替代方案。`
    }

    log.info('Executing command', {
      commandHash: hashForLog(command),
      commandLength: command.length,
      cwdHash: cwd ? hashForLog(cwd) : undefined,
      effectiveSandbox: mode,
      decisionType: decision.decisionType,
    })

    const sanitizedEnv = buildSafeChildProcessEnv()
    if (mode !== 'full-access') {
      delete sanitizedEnv.LD_PRELOAD
      delete sanitizedEnv.DYLD_INSERT_LIBRARIES
    }

    const isWin = process.platform === 'win32'
    const osSandbox = resolveOsSandboxCommand({ command, mode, workspaceRoot })
    const actualCommand = isWin ? `chcp 65001 >nul && ${command}` : command
    ctx?.signal?.throwIfAborted()

    if (osSandbox.wrapped) {
      log.info('OS sandbox active for shell_exec', { backend: osSandbox.backend, mode })
    }

    return new Promise<string>((resolve) => {
      const killTree = (pid?: number) => {
        if (!pid) return
        if (isWin) {
          execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {})
        } else {
          // Unix 侧以 detached 独立进程组启动，优先用负 PID 回收整棵子进程树
          try {
            process.kill(-pid, 'SIGKILL')
          } catch {
            try { process.kill(pid, 'SIGKILL') } catch { /* already exited */ }
          }
        }
      }

      const spawnOpts = {
        cwd,
        env: sanitizedEnv,
        stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
        detached: !isWin,
        windowsHide: true,
      }
      const child = osSandbox.wrapped
        ? spawn(osSandbox.executable, osSandbox.argv, spawnOpts)
        : isWin
          ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', actualCommand], spawnOpts)
          : spawn('/bin/sh', ['-c', command], spawnOpts)

      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      let stdoutBytes = 0
      let stderrBytes = 0
      let stdoutTruncated = false
      let stderrTruncated = false
      let timedOut = false
      let settled = false

      const appendChunk = (
        chunk: Buffer,
        stream: 'stdout' | 'stderr',
      ) => {
        const text = decodeProcessOutput(chunk)
        if (text) ctx?.onProgress?.({ stream, text })
        if (stream === 'stdout') {
          if (stdoutBytes < MAX_STREAM_BUFFER_BYTES) {
            const remaining = MAX_STREAM_BUFFER_BYTES - stdoutBytes
            const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
            stdoutChunks.push(slice)
            stdoutBytes += slice.length
            if (chunk.length > remaining) stdoutTruncated = true
          } else {
            stdoutTruncated = true
          }
        } else {
          if (stderrBytes < MAX_STREAM_BUFFER_BYTES) {
            const remaining = MAX_STREAM_BUFFER_BYTES - stderrBytes
            const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
            stderrChunks.push(slice)
            stderrBytes += slice.length
            if (chunk.length > remaining) stderrTruncated = true
          } else {
            stderrTruncated = true
          }
        }
      }

      child.stdout?.on('data', (chunk: Buffer) => appendChunk(chunk, 'stdout'))
      child.stderr?.on('data', (chunk: Buffer) => appendChunk(chunk, 'stderr'))

      const finish = (exitCode: number | null, spawnErr?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        ctx?.signal?.removeEventListener('abort', onAbort)

        const parts: string[] = []
        const decodedOut = decodeProcessOutput(Buffer.concat(stdoutChunks))
        if (decodedOut) {
          parts.push(stdoutTruncated ? `${decodedOut}\n[... stdout 超过 512KB 内存缓冲上限，已截断尾部]` : decodedOut)
        }
        const decodedErr = decodeProcessOutput(Buffer.concat(stderrChunks))
        if (decodedErr) {
          parts.push(`[标准错误]\n${stderrTruncated ? `${decodedErr}\n[... stderr 超过 512KB 上限，已截断]` : decodedErr}`)
        }

        if (spawnErr) {
          parts.push(`[启动失败：${spawnErr.message}]`)
          log.warn('Command spawn failed', { commandHash: hashForLog(command), error: spawnErr.message })
        } else if (timedOut || (exitCode !== null && exitCode !== 0)) {
          parts.push(`[退出码：${exitCode ?? 'unknown'}]`)
          if (timedOut) parts.push(`[进程因超时（${timeoutMs}ms）被终止]`)
          log.warn('Command failed', { commandHash: hashForLog(command), commandLength: command.length, exitCode, timedOut })
        } else {
          log.info('Command completed', { commandHash: hashForLog(command), commandLength: command.length })
        }

        resolve(parts.join('\n') || '（无输出）')
      }

      const timer = setTimeout(() => {
        timedOut = true
        killTree(child.pid)
      }, timeoutMs)

      const onAbort = () => {
        killTree(child.pid)
      }
      ctx?.signal?.addEventListener('abort', onAbort, { once: true })

      child.on('error', (err) => finish(null, err))
      child.on('close', (code) => finish(code))
    })
  },
})
