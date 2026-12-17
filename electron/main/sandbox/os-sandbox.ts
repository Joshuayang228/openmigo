/**
 * OS 级进程沙箱包装器（macOS Seatbelt `sandbox-exec` + Linux Bubblewrap `bwrap`）。
 *
 * 背景：应用层静态命令检查可以拦截显式越界命令，但一旦用户批准执行 `npm test` 或 `python script.py`，
 *       脚本进程内部仍可能在 OS 层面读写工作区外文件或读取 `~/.ssh` / `~/.aws` 凭据。
 * 设计意图：零原生 C++/Rust 依赖，复用 macOS 系统自带 `/usr/bin/sandbox-exec` 与 Linux `bwrap`，
 *           在 `read-only` / `workspace-write` 模式下为子进程施加 OS 内核级写隔离与敏感凭据目录读隔离；
 *           Windows、未装 `bwrap` 的 Linux 或 `full-access` 模式平滑回退至既有应用层五层护栏。
 * 关键约束：
 *   - 绝不通过 shell 字符串拼接传入 profile 或 command，统一经 `execFile(executable, argv)` 参数数组传递；
 *   - 路径先经 realpath 归一化并拒绝控制字符（`\0`/`\r`/`\n`），防 Seatbelt/bwrap 参数注入。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SandboxMode } from './policy'
import type { OsSandboxCapability } from '../../../src/shared/types'

export type OsSandboxBackend = 'macos-sandbox-exec' | 'linux-bwrap'

export type OsSandboxWrapResult =
  | { wrapped: false; reason: string }
  | {
      wrapped: true
      backend: OsSandboxBackend
      executable: string
      argv: string[]
    }

export const MACOS_SANDBOX_EXEC = '/usr/bin/sandbox-exec'
export const LINUX_BWRAP_CANDIDATES = ['/usr/bin/bwrap', '/bin/bwrap'] as const
export const SENSITIVE_HOME_DIRS = ['.ssh', '.aws', '.kube', '.gnupg'] as const

function isExecutable(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

function safeRealpath(target: string): string {
  try {
    return fs.realpathSync(target)
  } catch {
    return path.resolve(target)
  }
}

export function escapeSeatbeltPath(rawPath: string): string {
  if (/[\0\r\n]/.test(rawPath)) {
    throw new Error('Unsafe control character in macOS sandbox path')
  }
  return rawPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/**
 * 构建 macOS Seatbelt（sandbox-exec）策略。
 * 策略模型：允许常规系统工具与运行时读取，默认拒绝全部文件写入，再按模式白名单放行临时目录与工作区，
 * 同时在内核层禁止写入 `.git` 及读取 `~/.ssh` / `~/.aws` / `~/.kube` / `~/.gnupg`。
 */
export function buildMacOsSandboxProfile(input: {
  mode: Exclude<SandboxMode, 'full-access'>
  workspaceRoot: string
  homeDir?: string
  tmpDir?: string
}): string {
  const realWorkspace = safeRealpath(input.workspaceRoot)
  const homeDir = input.homeDir ? safeRealpath(input.homeDir) : safeRealpath(os.homedir())
  const tmpDir = input.tmpDir ? safeRealpath(input.tmpDir) : safeRealpath(os.tmpdir())

  const lines: string[] = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    '(allow file-write* (literal "/dev/null"))',
    '(allow file-write* (subpath "/private/tmp"))',
    '(allow file-write* (subpath "/tmp"))',
    `(allow file-write* (subpath "${escapeSeatbeltPath(tmpDir)}"))`,
  ]

  if (input.mode === 'workspace-write') {
    lines.push(`(allow file-write* (subpath "${escapeSeatbeltPath(realWorkspace)}"))`)
    lines.push(`(deny file-write* (subpath "${escapeSeatbeltPath(path.join(realWorkspace, '.git'))}"))`)
  }

  for (const rel of SENSITIVE_HOME_DIRS) {
    const sensitivePath = path.join(homeDir, rel)
    lines.push(`(deny file-read* (subpath "${escapeSeatbeltPath(sensitivePath)}"))`)
  }

  return lines.join('\n')
}

/**
 * 构建 Linux Bubblewrap (`bwrap`) 参数数组。
 * 根目录只读挂载，`workspace-write` 仅放行工作区可写绑定，并用空 tmpfs 遮罩存在的敏感凭据目录。
 */
export function buildLinuxBwrapArgs(input: {
  command: string
  mode: Exclude<SandboxMode, 'full-access'>
  workspaceRoot: string
  homeDir?: string
  existingPaths?: (p: string) => boolean
}): string[] {
  const realWorkspace = safeRealpath(input.workspaceRoot)
  const homeDir = input.homeDir ? safeRealpath(input.homeDir) : safeRealpath(os.homedir())
  const exists = input.existingPaths ?? ((p: string) => fs.existsSync(p))

  const args: string[] = [
    '--die-with-parent',
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--tmpfs', '/tmp',
  ]

  if (input.mode === 'workspace-write') {
    args.push('--bind', realWorkspace, realWorkspace)
  }

  for (const rel of SENSITIVE_HOME_DIRS) {
    const sensitivePath = path.join(homeDir, rel)
    if (exists(sensitivePath)) {
      args.push('--tmpfs', sensitivePath)
    }
  }

  args.push('--', '/bin/sh', '-c', input.command)
  return args
}

/**
 * 按当前平台与沙箱模式解析 OS 级沙箱包装命令。
 */
export function resolveOsSandboxCommand(input: {
  command: string
  mode: SandboxMode
  workspaceRoot?: string
  platform?: NodeJS.Platform
  checkExecutable?: (p: string) => boolean
}): OsSandboxWrapResult {
  if (input.mode === 'full-access') {
    return { wrapped: false, reason: 'full-access mode bypasses OS sandbox' }
  }
  const ws = input.workspaceRoot?.trim()
  if (!ws) {
    return { wrapped: false, reason: 'no workspace root' }
  }

  const platform = input.platform ?? process.platform
  const hasExec = input.checkExecutable ?? isExecutable

  if (platform === 'darwin') {
    if (!hasExec(MACOS_SANDBOX_EXEC)) {
      return { wrapped: false, reason: 'macos sandbox-exec unavailable' }
    }
    const profile = buildMacOsSandboxProfile({ mode: input.mode, workspaceRoot: ws })
    return {
      wrapped: true,
      backend: 'macos-sandbox-exec',
      executable: MACOS_SANDBOX_EXEC,
      argv: ['-p', profile, '/bin/sh', '-c', input.command],
    }
  }

  if (platform === 'linux') {
    const bwrap = LINUX_BWRAP_CANDIDATES.find(hasExec)
    if (!bwrap) {
      return { wrapped: false, reason: 'linux bwrap unavailable' }
    }
    return {
      wrapped: true,
      backend: 'linux-bwrap',
      executable: bwrap,
      argv: buildLinuxBwrapArgs({ command: input.command, mode: input.mode, workspaceRoot: ws }),
    }
  }

  return { wrapped: false, reason: `no OS sandbox backend on ${platform}` }
}

/**
 * 探测当前平台实际的操作系统级沙箱能力，向 UI 诚实透出隔离等级而非静默降级。
 */
export function getOsSandboxCapability(
  platform: NodeJS.Platform = process.platform,
  checkExecutable: (p: string) => boolean = isExecutable,
): OsSandboxCapability {
  if (platform === 'darwin' && checkExecutable(MACOS_SANDBOX_EXEC)) {
    return {
      available: true,
      backend: 'macos-sandbox-exec',
      platform,
      labelZh: '系统级沙箱（macOS Seatbelt）',
      detailZh: '受限模式下子进程写入受操作系统策略限制在工作区内',
    }
  }
  if (platform === 'linux' && LINUX_BWRAP_CANDIDATES.some(checkExecutable)) {
    return {
      available: true,
      backend: 'linux-bwrap',
      platform,
      labelZh: '系统级沙箱（Linux Bubblewrap）',
      detailZh: '受限模式下子进程文件系统受操作系统命名空间隔离',
    }
  }
  return {
    available: false,
    backend: 'app-guard-only',
    platform,
    labelZh: '应用层护栏（无 OS 沙箱）',
    detailZh: '当前平台无操作系统级沙箱，仅依赖应用层命令校验与人工审批',
  }
}
