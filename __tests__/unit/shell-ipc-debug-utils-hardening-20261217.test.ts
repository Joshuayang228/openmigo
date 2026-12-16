/**
 * 2026-12-17 Electron 壳 / Workspace / IPC / Debug / Utils 全面审计回归测试。
 */
import os from 'node:os'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null, fromWebContents: () => null },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (v: string) => Buffer.from(v),
    decryptString: (v: Buffer) => v.toString(),
  },
}))

import { verifyExternalEvalRequestAuth } from '../../electron/main/debug/external-controller'
import { isBlockedExternalOpenExtension } from '../../electron/main/ipc/project'
import { sanitizeLogData } from '../../electron/main/utils/logger'
import { redactSensitiveText } from '../../electron/main/utils/text-capture'
import { sanitizeError } from '../../electron/main/utils/sanitize-error'

describe('Shell, IPC, Debug & Utils audit regressions (2026-12-17)', () => {
  it('verifyExternalEvalRequestAuth rejects Origin, non-loopback Host, non-JSON Content-Type, and invalid Bearer token', () => {
    const token = 'test-secret-token-1234567890'
    expect(verifyExternalEvalRequestAuth({
      host: '127.0.0.1:48761',
      origin: 'https://evil.example',
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    }, token).ok).toBe(false)

    expect(verifyExternalEvalRequestAuth({
      host: 'evil.example:48761',
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    }, token).ok).toBe(false)

    expect(verifyExternalEvalRequestAuth({
      host: '127.0.0.1:48761',
      'content-type': 'text/plain',
      authorization: `Bearer ${token}`,
    }, token).ok).toBe(false)

    expect(verifyExternalEvalRequestAuth({
      host: '127.0.0.1:48761',
      'content-type': 'application/json',
      authorization: 'Bearer wrong',
    }, token).ok).toBe(false)

    expect(verifyExternalEvalRequestAuth({
      host: '127.0.0.1:48761',
      'content-type': 'application/json; charset=utf-8',
      authorization: `Bearer ${token}`,
    }, token)).toEqual({ ok: true })
  })

  it('isBlockedExternalOpenExtension blocks executable/script/shortcut extensions and allows normal docs', () => {
    for (const file of ['a.exe', 'b.BAT', 'c.ps1', 'd.lnk', 'e.sh', 'f.app', 'g.vbs', 'h.cmd']) {
      expect(isBlockedExternalOpenExtension(file)).toBe(true)
    }
    for (const file of ['readme.md', 'report.pdf', 'photo.png', 'sheet.xlsx']) {
      expect(isBlockedExternalOpenExtension(file)).toBe(false)
    }
  })

  it('sanitizeLogData, redactSensitiveText, and sanitizeError mask compound keys, Gemini/AWS/Basic/JWT tokens, and local paths', () => {
    const logged = sanitizeLogData({
      openaiApiKey: 'secret-1',
      'x-api-key': 'secret-2',
      'set-cookie': 'sid=abc',
      privateKey: 'pem-body',
      safe: 'ok',
    }) as Record<string, unknown>
    expect(logged.openaiApiKey).toBe('[REDACTED]')
    expect(logged['x-api-key']).toBe('[REDACTED]')
    expect(logged['set-cookie']).toBe('[REDACTED]')
    expect(logged.privateKey).toBe('[REDACTED]')
    expect(logged.safe).toBe('ok')

    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'
    const gemini = 'AIzaSyD1234567890abcdefGHIJKLMNO_123456'
    const aws = 'AKIAIOSFODNN7EXAMPLE'
    const text = `bearer ${jwt} key=${gemini} aws=${aws} Basic dXNlcjpwYXNzMTIzNA==`
    const redacted = redactSensitiveText(text)
    expect(redacted).not.toContain('eyJhbGci')
    expect(redacted).not.toContain('AIzaSyD')
    expect(redacted).not.toContain('AKIAIOSF')
    expect(redacted).not.toContain('dXNlcjpwYXNz')

    const errOut = sanitizeError(`Failed at C:\\Users\\alice\\secret\\app.ts and /Users/alice/.ssh/id_rsa with ${gemini}`)
    expect(errOut).not.toContain('C:\\Users\\alice')
    expect(errOut).not.toContain('/Users/alice')
    expect(errOut).not.toContain('AIzaSyD')
    expect(errOut).toContain('[LOCAL_PATH]')
  })
})
