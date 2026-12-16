/**
 * OS 级进程沙箱包装器单测（macOS Seatbelt `sandbox-exec` + Linux Bubblewrap `bwrap`）。
 */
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
