/**
 * OS 级进程沙箱包装器单测（macOS Seatbelt `sandbox-exec` + Linux Bubblewrap `bwrap`）。
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildLinuxBwrapArgs,
  buildMacOsSandboxProfile,
  escapeSeatbeltPath,
  resolveOsSandboxCommand,
} from '../../electron/main/sandbox/os-sandbox'

describe('OS Sandbox wrapper (macOS Seatbelt & Linux bwrap)', () => {
  it('escapeSeatbeltPath rejects control characters and escapes quotes/backslashes', () => {
    expect(escapeSeatbeltPath('/Users/alice/my "proj"')).toBe('/Users/alice/my \\"proj\\"')
    expect(() => escapeSeatbeltPath('/tmp/bad\nline')).toThrow('Unsafe control character')
    expect(() => escapeSeatbeltPath('/tmp/bad\0null')).toThrow('Unsafe control character')
  })

  it('buildMacOsSandboxProfile enforces read-only vs workspace-write and blocks sensitive home dirs', () => {
    const ro = buildMacOsSandboxProfile({
      mode: 'read-only',
      workspaceRoot: '/Users/dev/project',
      homeDir: '/Users/dev',
      tmpDir: '/var/folders/tmp',
    })
    expect(ro).toContain('(deny file-write*)')
    expect(ro).not.toContain('(allow file-write* (subpath "/Users/dev/project"))')
    expect(ro).toContain('(deny file-read* (subpath "')
    expect(ro).toContain('.ssh')
    expect(ro).toContain('.aws')
    expect(ro).toContain('.kube')
    expect(ro).toContain('.gnupg')

    const rw = buildMacOsSandboxProfile({
      mode: 'workspace-write',
      workspaceRoot: '/Users/dev/project',
      homeDir: '/Users/dev',
      tmpDir: '/var/folders/tmp',
    })
    expect(rw).toContain('(deny file-write*)')
    expect(rw).toContain('file-write* (subpath "')
    expect(rw).toContain('.git')
  })

  it('buildLinuxBwrapArgs mounts root read-only, binds workspace only in workspace-write, and masks existing secret dirs', () => {
    const roArgs = buildLinuxBwrapArgs({
      command: 'ls -la',
      mode: 'read-only',
      workspaceRoot: '/home/dev/proj',
      homeDir: '/home/dev',
      existingPaths: (p) => p.endsWith('.ssh') || p.endsWith('.aws'),
    })
    expect(roArgs).toContain('--die-with-parent')
    expect(roArgs).toContain('--ro-bind')
    expect(roArgs).not.toContain('--bind')
    expect(roArgs.slice(-3)).toEqual(['/bin/sh', '-c', 'ls -la'])

    const rwArgs = buildLinuxBwrapArgs({
      command: 'npm test',
      mode: 'workspace-write',
      workspaceRoot: '/home/dev/proj',
      homeDir: '/home/dev',
      existingPaths: (p) => p.endsWith('.ssh'),
    })
    expect(rwArgs).toContain('--bind')
    expect(rwArgs.filter(a => a === '--tmpfs').length).toBeGreaterThanOrEqual(2)
  })

  it('resolveOsSandboxCommand wraps on darwin/linux and bypasses on full-access or win32', () => {
    const mac = resolveOsSandboxCommand({
      command: 'npm test',
      mode: 'workspace-write',
      workspaceRoot: '/Users/dev/proj',
      platform: 'darwin',
      checkExecutable: (p) => p === '/usr/bin/sandbox-exec',
    })
    expect(mac.wrapped).toBe(true)
    if (mac.wrapped) {
      expect(mac.backend).toBe('macos-sandbox-exec')
      expect(mac.executable).toBe('/usr/bin/sandbox-exec')
      expect(mac.argv.slice(-3)).toEqual(['/bin/sh', '-c', 'npm test'])
    }

    const linux = resolveOsSandboxCommand({
      command: 'pytest',
      mode: 'read-only',
      workspaceRoot: '/home/dev/proj',
      platform: 'linux',
      checkExecutable: (p) => p === '/usr/bin/bwrap',
    })
    expect(linux.wrapped).toBe(true)
    if (linux.wrapped) {
      expect(linux.backend).toBe('linux-bwrap')
      expect(linux.executable).toBe('/usr/bin/bwrap')
    }

    const fullAccess = resolveOsSandboxCommand({
      command: 'npm test',
      mode: 'full-access',
      workspaceRoot: '/Users/dev/proj',
      platform: 'darwin',
      checkExecutable: () => true,
    })
    expect(fullAccess.wrapped).toBe(false)

    const win = resolveOsSandboxCommand({
      command: 'npm test',
      mode: 'workspace-write',
      workspaceRoot: 'C:\\proj',
      platform: 'win32',
    })
    expect(win.wrapped).toBe(false)
  })
})

describe.runIf(process.platform === 'darwin')('macOS sandbox-exec real kernel enforcement', () => {
  it('enforces workspace-write and read-only boundaries and blocks ~/.ssh on real macOS kernel', () => {
    const home = os.homedir()
    // 工作区放在 $HOME 下而非 /tmp（/tmp 在策略中显式允许写），以真实区分“工作区内可写”与“工作区外禁写”。
    const workspace = fs.mkdtempSync(path.join(home, '.openmigo-sandbox-ws-'))
    const gitDir = path.join(workspace, '.git')
    fs.mkdirSync(gitDir, { recursive: true })
    fs.writeFileSync(path.join(workspace, 'hello.txt'), 'ok', 'utf8')

    const outsideFile = path.join(home, `.openmigo-sandbox-outside-${Date.now()}.txt`)
    const sshDir = path.join(home, '.ssh')
    const createdSshDir = !fs.existsSync(sshDir)
    if (createdSshDir) fs.mkdirSync(sshDir, { recursive: true })
    const sshProbe = path.join(sshDir, `openmigo-probe-${Date.now()}`)
    fs.writeFileSync(sshProbe, 'secret', 'utf8')

    const runSandboxed = (mode: 'read-only' | 'workspace-write', command: string) => {
      const resolved = resolveOsSandboxCommand({ command, mode, workspaceRoot: workspace })
      expect(resolved.wrapped).toBe(true)
      if (!resolved.wrapped) throw new Error('expected macOS sandbox-exec')
      return execFileSync(resolved.executable, resolved.argv, { cwd: workspace, encoding: 'utf8', stdio: 'pipe' })
    }

    try {
      // 1. workspace-write：允许写工作区内文件
      const inWsFile = path.join(workspace, 'created.txt')
      runSandboxed('workspace-write', `printf "inside" > "${inWsFile}"`)
      expect(fs.readFileSync(inWsFile, 'utf8')).toBe('inside')

      // 2. workspace-write：内核拒绝写工作区外文件
      expect(() => runSandboxed('workspace-write', `printf "escape" > "${outsideFile}"`)).toThrow()
      expect(fs.existsSync(outsideFile)).toBe(false)

      // 3. workspace-write：内核拒绝写 .git 目录
      const gitProbe = path.join(gitDir, 'sandbox-probe')
      expect(() => runSandboxed('workspace-write', `printf "pwn" > "${gitProbe}"`)).toThrow()
      expect(fs.existsSync(gitProbe)).toBe(false)

      // 4. workspace-write：内核拒绝读取 ~/.ssh 凭据文件
      expect(() => runSandboxed('workspace-write', `cat "${sshProbe}"`)).toThrow()

      // 5. read-only：允许读工作区文件，拒绝写工作区文件
      expect(runSandboxed('read-only', 'cat hello.txt').trim()).toBe('ok')
      const roFile = path.join(workspace, 'ro-blocked.txt')
      expect(() => runSandboxed('read-only', `printf "no" > "${roFile}"`)).toThrow()
      expect(fs.existsSync(roFile)).toBe(false)
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true })
      fs.rmSync(outsideFile, { force: true })
      fs.rmSync(sshProbe, { force: true })
      if (createdSshDir) fs.rmSync(sshDir, { recursive: true, force: true })
    }
  })
})
