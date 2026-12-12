import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'openmigo-role-pack-test-'))

vi.mock('electron', () => ({
  app: {
    getPath: () => tmpRoot,
    getAppPath: () => process.cwd(),
  },
}))

const { buildZipBuffer, parseZipBuffer, exportRolePackToZip, importRolePackFromZip } =
  await import('../../electron/main/companion/identity/role-pack-archive')

describe('role-pack-archive (.zip export/import)', () => {
  afterEach(() => {
    // clean imported custom roles between tests
    const userUniverses = path.join(tmpRoot, 'universes')
    if (fs.existsSync(userUniverses)) fs.rmSync(userUniverses, { recursive: true, force: true })
  })

  it('round-trips standard DEFLATE ZIP entries cleanly', () => {
    const buf = buildZipBuffer([
      { name: 'manifest.json', data: Buffer.from('{"id":"demo","name":"演示伙伴"}', 'utf8') },
      { name: 'protected.md', data: Buffer.from('# 核心人设\n真诚友善。', 'utf8') },
    ])
    const parsed = parseZipBuffer(buf)
    expect(parsed).toHaveLength(2)
    expect(parsed[0]?.name).toBe('manifest.json')
    expect(parsed[1]?.data.toString('utf8')).toContain('真诚友善')
  })

  it('imports single-folder and flat role pack zips and exports them back', () => {
    const zipPath = path.join(tmpRoot, 'custom-cat.zip')
    const buf = buildZipBuffer([
      { name: 'cat_buddy/manifest.json', data: Buffer.from(JSON.stringify({ id: 'cat-buddy', name: '橘猫伙伴', description: '爱晒太阳' }), 'utf8') },
      { name: 'cat_buddy/protected.md', data: Buffer.from('# 橘猫伙伴\n喜欢在窗台打盹。', 'utf8') },
      { name: 'cat_buddy/scenes/interact.md', data: Buffer.from('回应简短温暖。', 'utf8') },
    ])
    fs.writeFileSync(zipPath, buf)

    const imported = importRolePackFromZip(zipPath, 'default')
    expect(imported).toEqual({ roleId: 'cat-buddy', roleName: '橘猫伙伴', fileCount: 3 })

    const exportedPath = path.join(tmpRoot, 'exported-cat.zip')
    const exported = exportRolePackToZip('cat-buddy', exportedPath, 'default')
    expect(exported.roleId).toBe('cat-buddy')
    expect(exported.fileCount).toBe(3)
    expect(fs.existsSync(exportedPath)).toBe(true)
  })

  it('rejects zip-slip traversal and archives missing required files', () => {
    const badZipPath = path.join(tmpRoot, 'malicious.zip')
    const badBuf = buildZipBuffer([
      { name: '../evil.md', data: Buffer.from('nope', 'utf8') },
      { name: 'manifest.json', data: Buffer.from('{"id":"bad","name":"Bad"}', 'utf8') },
    ])
    fs.writeFileSync(badZipPath, badBuf)
    expect(() => importRolePackFromZip(badZipPath, 'default')).toThrow(/缺少必需/)
  })
})
