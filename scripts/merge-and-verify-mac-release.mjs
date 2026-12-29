#!/usr/bin/env node
/**
 * 双架构 macOS 自动更新清单合并、发布资产校验与发布说明芯片区分补齐脚本。
 *
 * 背景：此前 release.yml 仅按缩进拼接找到的 `latest-mac-*.yml`，缺少单架构时仍会静默成功，
 *       也未核验双架构 DMG/ZIP/blockmap 资产与清单引用一致；发布说明若遗漏芯片区分，
 *       Apple Silicon 用户容易误装 x64 包。
 * 设计意图：零第三方依赖（可在 `publish-release` 未安装 `node_modules` 的 runner 上直接运行），
 *           导出纯函数供 Vitest 覆盖全部正反例矩阵，同时提供 CLI 供 release.yml 调用。
 * 关键约束：
 * - 不修改 Windows `latest.yml` 语义，仅核验其版本与引用的 `.exe` 资产存在。
 * - 任一架构清单、ZIP、DMG 或校验和缺失、版本不一致或重复条目时立即非零退出阻断发布。
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const GITHUB_REPO = 'Joshuayang228/openmigo'
const SEMVER_RE = /^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}(?:[-+][0-9A-Za-z.-]{1,24})?$/

function stripQuotes(raw) {
  const trimmed = raw.trim()
  if ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

export function normalizeReleaseVersion(rawTagOrVersion) {
  const cleaned = String(rawTagOrVersion ?? '').trim().replace(/^v/i, '')
  if (!SEMVER_RE.test(cleaned)) {
    throw new Error(`非法发布版本号或 Tag：${String(rawTagOrVersion)}`)
  }
  return cleaned
}

/**
 * 解析 electron-builder 生成的扁平 `latest*.yml` 清单。
 */
export function parseFlatUpdaterYaml(rawText, sourceLabel = 'manifest.yml') {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    throw new Error(`${sourceLabel} 为空`)
  }
  const lines = rawText.replace(/^\uFEFF/, '').split(/\r?\n/)
  const doc = {
    version: '',
    files: [],
    path: '',
    sha512: '',
    releaseDate: '',
  }

  let inFiles = false
  let currentFile = null

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue

    if (!line.startsWith(' ')) {
      inFiles = false
      currentFile = null
      const colonIdx = line.indexOf(':')
      if (colonIdx <= 0) {
        throw new Error(`${sourceLabel}:${i + 1} 无法解析顶层键值：${line}`)
      }
      const key = line.slice(0, colonIdx).trim()
      const value = stripQuotes(line.slice(colonIdx + 1))
      if (key === 'files') {
        inFiles = true
      } else if (key === 'version' || key === 'path' || key === 'sha512' || key === 'releaseDate') {
        doc[key] = value
      }
      continue
    }

    if (!inFiles) continue

    const itemMatch = /^\s*-\s*([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(line)
    if (itemMatch) {
      currentFile = {}
      doc.files.push(currentFile)
      const field = itemMatch[1]
      const rawVal = stripQuotes(itemMatch[2])
      currentFile[field] = field === 'size' || field === 'blockMapSize' ? Number(rawVal) : rawVal
      continue
    }

    const propMatch = /^\s+([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(line)
    if (propMatch && currentFile) {
      const field = propMatch[1]
      const rawVal = stripQuotes(propMatch[2])
      currentFile[field] = field === 'size' || field === 'blockMapSize' ? Number(rawVal) : rawVal
      continue
    }

    throw new Error(`${sourceLabel}:${i + 1} 无法解析 files 列表项：${line}`)
  }

  if (!doc.version || !SEMVER_RE.test(doc.version)) {
    throw new Error(`${sourceLabel} 缺少合法 version 字段`)
  }
  if (doc.files.length === 0) {
    throw new Error(`${sourceLabel} 缺少有效的 files 条目`)
  }
  for (const entry of doc.files) {
    if (!entry.url || typeof entry.url !== 'string') {
      throw new Error(`${sourceLabel} 存在缺少 url 的 files 条目`)
    }
    if (!entry.sha512 || typeof entry.sha512 !== 'string') {
      throw new Error(`${sourceLabel} 条目 ${entry.url} 缺少 sha512 校验和`)
    }
    if (!Number.isFinite(entry.size) || entry.size <= 0) {
      throw new Error(`${sourceLabel} 条目 ${entry.url} 缺少有效正整数 size`)
    }
  }
  return doc
}

function formatYamlScalar(value) {
  const str = String(value)
  if (/[:#'"\s]/.test(str) || str === '') {
    return `'${str.replace(/'/g, "''")}'`
  }
  return str
}

export function serializeMacUpdaterYaml(doc) {
  const lines = [`version: ${doc.version}`, 'files:']
  for (const entry of doc.files) {
    lines.push(`  - url: ${formatYamlScalar(entry.url)}`)
    lines.push(`    sha512: ${entry.sha512}`)
    lines.push(`    size: ${Math.trunc(entry.size)}`)
    if (Number.isFinite(entry.blockMapSize) && entry.blockMapSize > 0) {
      lines.push(`    blockMapSize: ${Math.trunc(entry.blockMapSize)}`)
    }
  }
  if (doc.path) lines.push(`path: ${formatYamlScalar(doc.path)}`)
  if (doc.sha512) lines.push(`sha512: ${doc.sha512}`)
  if (doc.releaseDate) lines.push(`releaseDate: ${formatYamlScalar(doc.releaseDate)}`)
  return `${lines.join('\n')}\n`
}

function walkFiles(dir) {
  const result = []
  if (!fs.existsSync(dir)) return result
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) result.push(...walkFiles(full))
    else if (entry.isFile()) result.push(full)
  }
  return result.sort()
}

const HASH_READ_CHUNK_BYTES = 1024 * 1024

/** 按固定 1 MiB 块流式计算磁盘文件的 SHA-512 Base64 摘要（与 electron-builder 口径一致）。 */
export function computeFileSha512Base64(filePath) {
  const hash = crypto.createHash('sha512')
  const fd = fs.openSync(filePath, 'r')
  const buf = Buffer.allocUnsafe(HASH_READ_CHUNK_BYTES)
  try {
    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null)
      if (bytesRead <= 0) break
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead))
    }
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('base64')
}

function assertNonEmptyAsset(filesByBaseName, fileName, label) {
  const matched = filesByBaseName.get(fileName)
  if (!matched || matched.length === 0) {
    throw new Error(`缺少必需发布资产 ${label}：${fileName}`)
  }
  if (matched.length > 1) {
    throw new Error(`存在重复发布资产 ${label}：${matched.join(', ')}`)
  }
  const stat = fs.statSync(matched[0])
  if (!stat.isFile() || stat.size <= 0) {
    throw new Error(`发布资产为空文件 ${label}：${matched[0]}`)
  }
  return { filePath: matched[0], size: stat.size }
}

function assertMacAssetIntegrity(filesByBaseName, entry, label) {
  const asset = assertNonEmptyAsset(filesByBaseName, entry.url, label)
  if (asset.size !== entry.size) {
    throw new Error(`${label} 文件大小与清单不符（${entry.url}）：清单=${entry.size}，磁盘=${asset.size}`)
  }
  const actualSha512 = computeFileSha512Base64(asset.filePath)
  if (actualSha512 !== entry.sha512) {
    throw new Error(`${label} 文件 SHA512 与清单不符（${entry.url}），可能存在资产篡改或清单错配`)
  }
  return asset
}

function validateSingleArchMacFragment(doc, arch, expectedVersion, label) {
  if (doc.version !== expectedVersion) {
    throw new Error(`${label} 版本不匹配：期望 ${expectedVersion}，实际 ${doc.version}`)
  }
  const expectedZip = `OpenMigo_${expectedVersion}_${arch}.zip`
  const otherArch = arch === 'arm64' ? 'x64' : 'arm64'
  const hasOtherArch = doc.files.some((item) => item.url.toLowerCase().includes(otherArch))
  if (hasOtherArch) {
    throw new Error(`${label} 混入了非目标架构（${otherArch}）条目`)
  }
  const matchedZips = doc.files.filter((item) => item.url === expectedZip)
  if (matchedZips.length !== 1) {
    throw new Error(`${label} 必须且只能包含目标架构 ZIP（${expectedZip}），实际匹配 ${matchedZips.length} 条`)
  }
  const zipEntry = matchedZips[0]
  if (doc.path !== expectedZip) {
    throw new Error(`${label} 顶层 path 必须指向目标 ZIP（${expectedZip}），实际为：${doc.path || '<empty>'}`)
  }
  if (doc.sha512 !== zipEntry.sha512) {
    throw new Error(`${label} 顶层 sha512 必须与目标 ZIP（${expectedZip}）条目一致`)
  }
  return zipEntry
}

/**
 * 合并双架构 macOS 更新清单并严格校验双架构与 Windows 发布资产完整性。
 */
export function mergeAndVerifyMacManifests({
  artifactsDir,
  expectedVersion: rawExpectedVersion,
  verifyWindows = true,
}) {
  const version = normalizeReleaseVersion(rawExpectedVersion)
  const allFiles = walkFiles(artifactsDir)
  if (allFiles.length === 0) {
    throw new Error(`资产目录为空：${artifactsDir}`)
  }

  const filesByBaseName = new Map()
  for (const file of allFiles) {
    const base = path.basename(file)
    const list = filesByBaseName.get(base) ?? []
    list.push(file)
    filesByBaseName.set(base, list)
  }

  const arm64ManifestAsset = assertNonEmptyAsset(filesByBaseName, 'latest-mac-arm64.yml', 'macOS arm64 更新清单')
  const x64ManifestAsset = assertNonEmptyAsset(filesByBaseName, 'latest-mac-x64.yml', 'macOS x64 更新清单')

  const arm64Doc = parseFlatUpdaterYaml(fs.readFileSync(arm64ManifestAsset.filePath, 'utf8'), 'latest-mac-arm64.yml')
  const x64Doc = parseFlatUpdaterYaml(fs.readFileSync(x64ManifestAsset.filePath, 'utf8'), 'latest-mac-x64.yml')

  const arm64ZipEntry = validateSingleArchMacFragment(arm64Doc, 'arm64', version, 'latest-mac-arm64.yml')
  const x64ZipEntry = validateSingleArchMacFragment(x64Doc, 'x64', version, 'latest-mac-x64.yml')

  const mergedFiles = []
  const seenUrls = new Set()
  for (const entry of [...arm64Doc.files, ...x64Doc.files]) {
    if (seenUrls.has(entry.url)) {
      throw new Error(`合并后的 latest-mac.yml 存在重复文件条目：${entry.url}`)
    }
    seenUrls.add(entry.url)
    mergedFiles.push(entry)
  }

  const mergedDoc = {
    version,
    files: mergedFiles,
    path: arm64ZipEntry.url,
    sha512: arm64ZipEntry.sha512,
    releaseDate: arm64Doc.releaseDate || x64Doc.releaseDate || new Date().toISOString(),
  }

  // 校验双架构 DMG、ZIP、blockmap 存在，并对 latest-mac.yml 全部 Mac 条目校验实际字节大小与 SHA512 摘要
  assertNonEmptyAsset(filesByBaseName, `OpenMigo_${version}_arm64.dmg`, 'macOS Apple 芯片 DMG')
  assertNonEmptyAsset(filesByBaseName, `OpenMigo_${version}_x64.dmg`, 'macOS Intel DMG')
  assertNonEmptyAsset(filesByBaseName, `OpenMigo_${version}_arm64.zip`, 'macOS Apple 芯片 ZIP')
  assertNonEmptyAsset(filesByBaseName, `OpenMigo_${version}_x64.zip`, 'macOS Intel ZIP')
  assertNonEmptyAsset(filesByBaseName, `OpenMigo_${version}_arm64.zip.blockmap`, 'macOS Apple 芯片 ZIP blockmap')
  assertNonEmptyAsset(filesByBaseName, `OpenMigo_${version}_x64.zip.blockmap`, 'macOS Intel ZIP blockmap')

  for (const entry of mergedDoc.files) {
    assertMacAssetIntegrity(filesByBaseName, entry, 'latest-mac.yml 引用资产')
  }

  if (verifyWindows) {
    const winManifestAsset = assertNonEmptyAsset(filesByBaseName, 'latest.yml', 'Windows 更新清单')
    const winDoc = parseFlatUpdaterYaml(fs.readFileSync(winManifestAsset.filePath, 'utf8'), 'latest.yml')
    if (winDoc.version !== version) {
      throw new Error(`latest.yml 版本不匹配：期望 ${version}，实际 ${winDoc.version}`)
    }
    const expectedWinExe = `OpenMigo_${version}_x64.exe`
    if (!winDoc.files.some((entry) => entry.url === expectedWinExe)) {
      throw new Error(`latest.yml 缺少 Windows 安装包条目：${expectedWinExe}`)
    }
    for (const entry of winDoc.files) {
      assertNonEmptyAsset(filesByBaseName, entry.url, 'latest.yml 引用资产')
    }
  }

  const mergedText = serializeMacUpdaterYaml(mergedDoc)
  const targetPath = path.join(artifactsDir, 'latest-mac.yml')
  fs.writeFileSync(targetPath, mergedText, 'utf8')

  // 回读合并产物验证无语法漂移、含双架构 ZIP 且顶层 path/sha512 与 ZIP 一致
  const verified = parseFlatUpdaterYaml(fs.readFileSync(targetPath, 'utf8'), 'latest-mac.yml')
  const verifiedArm64Zip = verified.files.find((item) => item.url === arm64ZipEntry.url)
  const verifiedX64Zip = verified.files.find((item) => item.url === x64ZipEntry.url)
  if (!verifiedArm64Zip || !verifiedX64Zip) {
    throw new Error('回读 latest-mac.yml 未同时包含 arm64 与 x64 ZIP 条目')
  }
  if (verified.path !== verifiedArm64Zip.url || verified.sha512 !== verifiedArm64Zip.sha512) {
    throw new Error('回读 latest-mac.yml 顶层 path/sha512 与 arm64 ZIP 条目不一致')
  }

  fs.unlinkSync(arm64ManifestAsset.filePath)
  fs.unlinkSync(x64ManifestAsset.filePath)

  return {
    version,
    targetPath,
    mergedFiles: verified.files.map((item) => item.url),
  }
}

/**
 * 确保 GitHub Release 发布说明明确区分 Apple 芯片（arm64）与 Intel（x64）安装包及官方下载链接。
 */
export function ensureReleaseNotesChipGuidance({ notesText = '', tag }) {
  const version = normalizeReleaseVersion(tag)
  const arm64Dmg = `OpenMigo_${version}_arm64.dmg`
  const x64Dmg = `OpenMigo_${version}_x64.dmg`
  const winExe = `OpenMigo_${version}_x64.exe`
  const baseDownload = `https://github.com/${GITHUB_REPO}/releases/download/v${version}`

  const normalized = String(notesText ?? '').trim()
  const hasArm64Link = normalized.includes(`${baseDownload}/${arm64Dmg}`)
  const hasX64Link = normalized.includes(`${baseDownload}/${x64Dmg}`)
  const mentionsApple = /Apple\s*芯片|Apple\s*Silicon/i.test(normalized)
  const mentionsIntel = /Intel/i.test(normalized)

  if (hasArm64Link && hasX64Link && mentionsApple && mentionsIntel) {
    return `${normalized}\n`
  }

  const guidanceBlock = [
    '### 安装包选择（macOS / Windows）',
    `- **macOS · Apple 芯片（M 系列）**：[${arm64Dmg}](${baseDownload}/${arm64Dmg})`,
    `- **macOS · Intel 芯片**：[${x64Dmg}](${baseDownload}/${x64Dmg})`,
    `- **Windows（x64）**：[${winExe}](${baseDownload}/${winExe})`,
    '',
    '> 不确定本机 Mac 芯片？点击屏幕左上角 Apple 菜单 →「关于本机」，芯片显示 Apple M 系列请选 `arm64.dmg`，处理器显示 Intel 请选 `x64.dmg`。',
    '> 如在应用内无法直接完成跨架构替换，请先完全退出 OpenMigo，下载对应芯片 DMG 拖入「应用程序」替换旧文件（本地数据不会丢失）。',
  ].join('\n')

  return normalized ? `${normalized}\n\n${guidanceBlock}\n` : `${guidanceBlock}\n`
}

function parseCliArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token.startsWith('--')) {
      const key = token.slice(2)
      const next = argv[i + 1]
      if (next && !next.startsWith('--')) {
        args[key] = next
        i += 1
      } else {
        args[key] = 'true'
      }
    }
  }
  return args
}

function main() {
  const [command, ...rest] = process.argv.slice(2)
  const opts = parseCliArgs(rest)

  if (command === 'merge-verify') {
    const artifactsDir = opts['artifacts-dir'] || 'artifacts'
    const tag = opts.tag || opts.version
    if (!tag) throw new Error('缺少 --tag 参数')
    const verifyWindows = opts['skip-windows'] !== 'true'
    const result = mergeAndVerifyMacManifests({
      artifactsDir,
      expectedVersion: tag,
      verifyWindows,
    })
    console.log(
      `Verified & merged dual-arch macOS release (${result.version}): ${result.mergedFiles.join(', ')} -> ${result.targetPath}`,
    )
    return
  }

  if (command === 'ensure-notes') {
    const tag = opts.tag || opts.version
    const notesFile = opts['notes-file'] || 'release-notes.md'
    if (!tag) throw new Error('缺少 --tag 参数')
    const existing = fs.existsSync(notesFile) ? fs.readFileSync(notesFile, 'utf8') : ''
    const updated = ensureReleaseNotesChipGuidance({ notesText: existing, tag })
    fs.writeFileSync(notesFile, updated, 'utf8')
    console.log(`Verified macOS chip download guidance in ${notesFile} for ${tag}`)
    return
  }

  throw new Error('用法：node scripts/merge-and-verify-mac-release.mjs <merge-verify|ensure-notes> --tag <vX.Y.Z> ...')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (err) {
    console.error(`[release-verify] ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}
