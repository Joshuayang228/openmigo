import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  computeFileSha512Base64,
  ensureReleaseNotesChipGuidance,
  mergeAndVerifyMacManifests,
  parseFlatUpdaterYaml,
} from '../../scripts/merge-and-verify-mac-release.mjs'

const localRequire = createRequire(import.meta.url)
const { parseUpdateInfo } = localRequire('electron-updater/out/providers/Provider')
const { serializeToYaml } = localRequire('builder-util')

function sha512Base64(content: string | Buffer): string {
  return crypto.createHash('sha512').update(content).digest('base64')
}

function writeFixtureFile(root: string, rel: string, content: string): { size: number; sha512: string } {
  const full = path.join(root, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  const buf = Buffer.from(content, 'utf8')
  fs.writeFileSync(full, buf)
  return { size: buf.byteLength, sha512: sha512Base64(buf) }
}

function buildCompleteReleaseFixture(root: string, version = '0.1.14'): {
  arm64Zip: { size: number; sha512: string }
  x64Zip: { size: number; sha512: string }
  arm64Dmg: { size: number; sha512: string }
  x64Dmg: { size: number; sha512: string }
  winExe: { size: number; sha512: string }
} {
  const arm64Dmg = writeFixtureFile(root, `OpenMigo_${version}_arm64.dmg`, 'arm64-dmg-bytes-authentic')
  const x64Dmg = writeFixtureFile(root, `OpenMigo_${version}_x64.dmg`, 'x64-dmg-bytes-authentic')
  const arm64Zip = writeFixtureFile(root, `OpenMigo_${version}_arm64.zip`, 'arm64-zip-bytes-authentic')
  const x64Zip = writeFixtureFile(root, `OpenMigo_${version}_x64.zip`, 'x64-zip-bytes-authentic')
  writeFixtureFile(root, `OpenMigo_${version}_arm64.zip.blockmap`, 'arm64-bm')
  writeFixtureFile(root, `OpenMigo_${version}_x64.zip.blockmap`, 'x64-bm')
  const winExe = writeFixtureFile(root, `OpenMigo_${version}_x64.exe`, 'win-exe-bytes-authentic')

  writeFixtureFile(root, 'latest-mac-arm64.yml', [
    `version: ${version}`,
    'files:',
    `  - url: OpenMigo_${version}_arm64.zip`,
    `    sha512: ${arm64Zip.sha512}`,
    `    size: ${arm64Zip.size}`,
    `path: OpenMigo_${version}_arm64.zip`,
    `sha512: ${arm64Zip.sha512}`,
    "releaseDate: '2026-12-29T01:00:00.000Z'",
    '',
  ].join('\n'))
  writeFixtureFile(root, 'latest-mac-x64.yml', [
    `version: ${version}`,
    'files:',
    `  - url: OpenMigo_${version}_x64.zip`,
    `    sha512: ${x64Zip.sha512}`,
    `    size: ${x64Zip.size}`,
    `path: OpenMigo_${version}_x64.zip`,
    `sha512: ${x64Zip.sha512}`,
    "releaseDate: '2026-12-29T01:00:00.000Z'",
    '',
  ].join('\n'))
  writeFixtureFile(root, 'latest.yml', [
    `version: ${version}`,
    'files:',
    `  - url: OpenMigo_${version}_x64.exe`,
    `    sha512: ${winExe.sha512}`,
    `    size: ${winExe.size}`,
    `path: OpenMigo_${version}_x64.exe`,
    `sha512: ${winExe.sha512}`,
    "releaseDate: '2026-12-29T01:00:00.000Z'",
    '',
  ].join('\n'))
  return { arm64Zip, x64Zip, arm64Dmg, x64Dmg, winExe }
}

describe('双架构发布清单合并、资产完整性校验与下载说明检查', () => {
  let tmpDir = ''

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openmigo-release-verify-'))
  })

  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('完整双架构 + Windows 资产通过大小与 SHA512 校验，合并后的 latest-mac.yml 可被真实 electron-updater 解析且不改动 latest.yml', () => {
    const fixture = buildCompleteReleaseFixture(tmpDir, '0.1.14')
    const winBefore = fs.readFileSync(path.join(tmpDir, 'latest.yml'), 'utf8')
    const result = mergeAndVerifyMacManifests({ artifactsDir: tmpDir, expectedVersion: 'v0.1.14' })

    expect(result.version).toBe('0.1.14')
    expect(result.mergedFiles).toEqual(['OpenMigo_0.1.14_arm64.zip', 'OpenMigo_0.1.14_x64.zip'])
    expect(fs.existsSync(path.join(tmpDir, 'latest-mac.yml'))).toBe(true)
    expect(fs.existsSync(path.join(tmpDir, 'latest-mac-arm64.yml'))).toBe(false)
    expect(fs.existsSync(path.join(tmpDir, 'latest-mac-x64.yml'))).toBe(false)
    expect(fs.readFileSync(path.join(tmpDir, 'latest.yml'), 'utf8')).toBe(winBefore)

    const mergedRaw = fs.readFileSync(path.join(tmpDir, 'latest-mac.yml'), 'utf8')
    const parsedByUpdater = parseUpdateInfo(mergedRaw, 'latest-mac.yml', 'https://example.test/latest-mac.yml')
    expect(parsedByUpdater.version).toBe('0.1.14')
    expect(parsedByUpdater.path).toBe('OpenMigo_0.1.14_arm64.zip')
    expect(parsedByUpdater.sha512).toBe(fixture.arm64Zip.sha512)
    expect(parsedByUpdater.files.map((item: { url: string }) => item.url)).toEqual([
      'OpenMigo_0.1.14_arm64.zip',
      'OpenMigo_0.1.14_x64.zip',
    ])
    expect(parseFlatUpdaterYaml(mergedRaw).files).toHaveLength(2)
    expect(computeFileSha512Base64(path.join(tmpDir, 'OpenMigo_0.1.14_arm64.zip'))).toBe(fixture.arm64Zip.sha512)
  })

  it('缺失任一架构清单、DMG、ZIP、blockmap、版本错位、跨架构污染或缺 Windows 安装包时立即失败阻断发布', () => {
    buildCompleteReleaseFixture(tmpDir, '0.1.14')
    fs.unlinkSync(path.join(tmpDir, 'latest-mac-arm64.yml'))
    expect(() => mergeAndVerifyMacManifests({ artifactsDir: tmpDir, expectedVersion: 'v0.1.14' }))
      .toThrow(/latest-mac-arm64\.yml/)

    const runCase = (mutate: (dir: string, meta: ReturnType<typeof buildCompleteReleaseFixture>) => void, pattern: RegExp, expectedTag = 'v0.1.14') => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openmigo-release-verify-'))
      try {
        const meta = buildCompleteReleaseFixture(dir, '0.1.14')
        mutate(dir, meta)
        expect(() => mergeAndVerifyMacManifests({ artifactsDir: dir, expectedVersion: expectedTag })).toThrow(pattern)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }

    runCase((dir) => fs.unlinkSync(path.join(dir, 'OpenMigo_0.1.14_arm64.dmg')), /OpenMigo_0\.1\.14_arm64\.dmg/)
    runCase(() => {}, /版本不匹配/, 'v0.1.15')
    runCase((dir, meta) => {
      writeFixtureFile(dir, 'latest-mac-arm64.yml', [
        'version: 0.1.14',
        'files:',
        '  - url: OpenMigo_0.1.14_x64.zip',
        `    sha512: ${meta.x64Zip.sha512}`,
        `    size: ${meta.x64Zip.size}`,
        'path: OpenMigo_0.1.14_x64.zip',
        `sha512: ${meta.x64Zip.sha512}`,
        '',
      ].join('\n'))
    }, /混入了非目标架构/)
    runCase((dir) => fs.unlinkSync(path.join(dir, 'OpenMigo_0.1.14_x64.exe')), /OpenMigo_0\.1\.14_x64\.exe/)
  })

  it('篡改负例：Mac 资产字节大小不符、同长度字节篡改导致 SHA512 不符、顶层 path/sha512 与 ZIP 不一致均必须阻断', () => {
    const runTamperCase = (mutate: (dir: string, meta: ReturnType<typeof buildCompleteReleaseFixture>) => void, pattern: RegExp) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openmigo-release-tamper-'))
      try {
        const meta = buildCompleteReleaseFixture(dir, '0.1.14')
        mutate(dir, meta)
        expect(() => mergeAndVerifyMacManifests({ artifactsDir: dir, expectedVersion: 'v0.1.14' })).toThrow(pattern)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }

    // 1. 篡改 arm64.zip 内容（保持完全相同字节长度，仅内容被篡改）-> SHA512 校验必须失败
    runTamperCase((dir) => {
      fs.writeFileSync(path.join(dir, 'OpenMigo_0.1.14_arm64.zip'), 'arm64-zip-bytes-TAMPERED!', 'utf8')
    }, /SHA512 与清单不符/)

    // 2. 篡改 x64.zip 文件大小（追加 1 字节）-> 文件大小校验必须失败
    runTamperCase((dir) => {
      fs.appendFileSync(path.join(dir, 'OpenMigo_0.1.14_x64.zip'), 'X', 'utf8')
    }, /文件大小与清单不符/)

    // 3. 顶层 path 指向 DMG 而非目标 ZIP -> 必须失败
    runTamperCase((dir, meta) => {
      writeFixtureFile(dir, 'latest-mac-arm64.yml', [
        'version: 0.1.14',
        'files:',
        '  - url: OpenMigo_0.1.14_arm64.zip',
        `    sha512: ${meta.arm64Zip.sha512}`,
        `    size: ${meta.arm64Zip.size}`,
        'path: OpenMigo_0.1.14_arm64.dmg',
        `sha512: ${meta.arm64Zip.sha512}`,
        '',
      ].join('\n'))
    }, /顶层 path 必须指向目标 ZIP/)

    // 4. 顶层 sha512 与目标 ZIP 条目不一致 -> 必须失败
    runTamperCase((dir, meta) => {
      writeFixtureFile(dir, 'latest-mac-x64.yml', [
        'version: 0.1.14',
        'files:',
        '  - url: OpenMigo_0.1.14_x64.zip',
        `    sha512: ${meta.x64Zip.sha512}`,
        `    size: ${meta.x64Zip.size}`,
        'path: OpenMigo_0.1.14_x64.zip',
        `sha512: ${meta.arm64Zip.sha512}`,
        '',
      ].join('\n'))
    }, /顶层 sha512 必须与目标 ZIP/)
  })

  it('发布说明补齐函数对缺失芯片说明的草稿自动追加官方双架构链接，对已完整说明保持不重复', () => {
    const bare = ensureReleaseNotesChipGuidance({ notesText: '- 修复若干问题', tag: 'v0.1.14' })
    expect(bare).toContain('Apple 芯片')
    expect(bare).toContain('Intel')
    expect(bare).toContain('https://github.com/Joshuayang228/openmigo/releases/download/v0.1.14/OpenMigo_0.1.14_arm64.dmg')
    expect(bare).toContain('https://github.com/Joshuayang228/openmigo/releases/download/v0.1.14/OpenMigo_0.1.14_x64.dmg')

    const alreadyComplete = [
      '- 新功能',
      'Apple 芯片选 [arm64](https://github.com/Joshuayang228/openmigo/releases/download/v0.1.14/OpenMigo_0.1.14_arm64.dmg)，Intel 选 [x64](https://github.com/Joshuayang228/openmigo/releases/download/v0.1.14/OpenMigo_0.1.14_x64.dmg)。',
    ].join('\n')
    const kept = ensureReleaseNotesChipGuidance({ notesText: alreadyComplete, tag: 'v0.1.14' })
    expect(kept.trim()).toBe(alreadyComplete)
  })

  it('仓库 release.yml、check-mac-package.sh 与中英文 README 均明确区分 Apple 芯片与 Intel 安装包', () => {
    const releaseYml = fs.readFileSync(path.resolve('.github/workflows/release.yml'), 'utf8')
    const checkMacSh = fs.readFileSync(path.resolve('scripts/check-mac-package.sh'), 'utf8')
    const readmeZh = fs.readFileSync(path.resolve('README.md'), 'utf8')
    const readmeEn = fs.readFileSync(path.resolve('README.en.md'), 'utf8')

    expect(releaseYml).toContain('scripts/merge-and-verify-mac-release.mjs merge-verify')
    expect(releaseYml).toContain('scripts/merge-and-verify-mac-release.mjs ensure-notes')
    expect(checkMacSh).toContain('latest-mac.yml')
    expect(checkMacSh).toContain('sha512:')

    expect(readmeZh).toContain('Apple 芯片')
    expect(readmeZh).toContain('Intel')
    expect(readmeZh).toContain('_arm64.dmg')
    expect(readmeZh).toContain('_x64.dmg')

    expect(readmeEn).toContain('Apple Silicon')
    expect(readmeEn).toContain('Intel')
    expect(readmeEn).toContain('_arm64.dmg')
    expect(readmeEn).toContain('_x64.dmg')
  })

  it('兼容 electron-builder 真实 serializeToYaml 产出（含 zip+dmg 双条目、真实 SHA512/大小、blockMapSize、版本子目录与 Windows 字段）', () => {
    const version = '0.1.14'
    const nested = path.join(tmpDir, version)
    const arm64Dmg = writeFixtureFile(nested, `OpenMigo_${version}_arm64.dmg`, 'arm64-dmg-payload')
    const x64Dmg = writeFixtureFile(nested, `OpenMigo_${version}_x64.dmg`, 'x64-dmg-payload')
    const arm64Zip = writeFixtureFile(nested, `OpenMigo_${version}_arm64.zip`, 'arm64-zip-payload')
    const x64Zip = writeFixtureFile(nested, `OpenMigo_${version}_x64.zip`, 'x64-zip-payload')
    writeFixtureFile(nested, `OpenMigo_${version}_arm64.zip.blockmap`, 'arm64-bm')
    writeFixtureFile(nested, `OpenMigo_${version}_x64.zip.blockmap`, 'x64-bm')
    const winExe = writeFixtureFile(nested, `OpenMigo_${version}_x64.exe`, 'win-exe-payload')

    const arm64Yaml = serializeToYaml({
      version,
      files: [
        { url: `OpenMigo_${version}_arm64.zip`, sha512: arm64Zip.sha512, size: arm64Zip.size, blockMapSize: 128000 },
        { url: `OpenMigo_${version}_arm64.dmg`, sha512: arm64Dmg.sha512, size: arm64Dmg.size, blockMapSize: 132000 },
      ],
      path: `OpenMigo_${version}_arm64.zip`,
      sha512: arm64Zip.sha512,
      releaseDate: '2026-12-29T02:00:00.000Z',
    })
    const x64Yaml = serializeToYaml({
      version,
      files: [
        { url: `OpenMigo_${version}_x64.zip`, sha512: x64Zip.sha512, size: x64Zip.size, blockMapSize: 129000 },
        { url: `OpenMigo_${version}_x64.dmg`, sha512: x64Dmg.sha512, size: x64Dmg.size, blockMapSize: 133000 },
      ],
      path: `OpenMigo_${version}_x64.zip`,
      sha512: x64Zip.sha512,
      releaseDate: '2026-12-29T02:00:00.000Z',
    })
    const winYaml = serializeToYaml({
      version,
      files: [
        { url: `OpenMigo_${version}_x64.exe`, sha512: winExe.sha512, size: winExe.size, isAdminRightsRequired: false },
      ],
      path: `OpenMigo_${version}_x64.exe`,
      sha512: winExe.sha512,
      releaseDate: '2026-12-29T02:00:00.000Z',
    })

    writeFixtureFile(nested, 'latest-mac-arm64.yml', arm64Yaml)
    writeFixtureFile(nested, 'latest-mac-x64.yml', x64Yaml)
    writeFixtureFile(nested, 'latest.yml', winYaml)

    const result = mergeAndVerifyMacManifests({ artifactsDir: tmpDir, expectedVersion: `v${version}` })
    expect(result.mergedFiles).toEqual([
      `OpenMigo_${version}_arm64.zip`,
      `OpenMigo_${version}_arm64.dmg`,
      `OpenMigo_${version}_x64.zip`,
      `OpenMigo_${version}_x64.dmg`,
    ])

    const parsed = parseUpdateInfo(
      fs.readFileSync(path.join(tmpDir, 'latest-mac.yml'), 'utf8'),
      'latest-mac.yml',
      'https://example.test/latest-mac.yml',
    )
    expect(parsed.files).toHaveLength(4)
    expect(parsed.path).toBe(`OpenMigo_${version}_arm64.zip`)
    expect(parsed.sha512).toBe(arm64Zip.sha512)

    // 篡改双条目清单里的 DMG 文件也必须被捕获
    const tamperDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openmigo-release-dmg-tamper-'))
    try {
      const sub = path.join(tamperDir, version)
      writeFixtureFile(sub, `OpenMigo_${version}_arm64.dmg`, 'arm64-dmg-TAMPERED')
      writeFixtureFile(sub, `OpenMigo_${version}_x64.dmg`, 'x64-dmg-payload')
      writeFixtureFile(sub, `OpenMigo_${version}_arm64.zip`, 'arm64-zip-payload')
      writeFixtureFile(sub, `OpenMigo_${version}_x64.zip`, 'x64-zip-payload')
      writeFixtureFile(sub, `OpenMigo_${version}_arm64.zip.blockmap`, 'arm64-bm')
      writeFixtureFile(sub, `OpenMigo_${version}_x64.zip.blockmap`, 'x64-bm')
      writeFixtureFile(sub, `OpenMigo_${version}_x64.exe`, 'win-exe-payload')
      writeFixtureFile(sub, 'latest-mac-arm64.yml', arm64Yaml)
      writeFixtureFile(sub, 'latest-mac-x64.yml', x64Yaml)
      writeFixtureFile(sub, 'latest.yml', winYaml)
      expect(() => mergeAndVerifyMacManifests({ artifactsDir: tamperDir, expectedVersion: `v${version}` }))
        .toThrow(/文件大小与清单不符|SHA512 与清单不符/)
    } finally {
      fs.rmSync(tamperDir, { recursive: true, force: true })
    }
  })
})
