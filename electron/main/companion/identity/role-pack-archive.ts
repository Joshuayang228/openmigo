/**
 * Role Pack（角色包）零依赖 ZIP 导入与导出引擎（v0.1.2）。
 *
 * 背景：用户希望将自己打磨的角色包导出为单文件 `.zip` 分享到社区，或一键导入他人分享的角色包。
 * 设计意图：仅依赖 Node 内置 `node:zlib` 实现标准 ZIP 打包与解包（兼容系统解压器），
 * 导入的角色包落盘至 `userData/universes/<universeId>/roles/<roleId>/`，不修改只读应用内置资源。
 * 关键约束：
 * - 严格防 Zip-Slip（拒绝 `..`、绝对路径、反斜杠与非法扩展名）；
 * - 严格防 Zip-Bomb（单包最多 200 文件、解压总上限 20MB）；
 * - 必须包含合法 `manifest.json`（`id` 白名单 `/^[a-z0-9][a-z0-9_-]{1,47}$/`）与 `protected.md`。
 */

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { getUniversesRoot, getUserUniversesRoot } from './loader'
import type { RoleManifest } from '../types'
import { parseStoredJson } from '../../utils/parse-json'

const MAX_ARCHIVE_FILES = 200
const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024
const ROLE_ID_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/
const ALLOWED_EXTENSIONS = new Set(['.json', '.md', '.txt', '.png', '.jpg', '.jpeg', '.webp'])

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let j = 0; j < 8; j++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

export interface ZipFileEntry {
  name: string
  data: Buffer
}

/** 构造标准 ZIP 二进制缓冲区（使用 DEFLATE 压缩）。 */
export function buildZipBuffer(entries: readonly ZipFileEntry[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8')
    const uncompressed = entry.data
    const compressed = zlib.deflateRawSync(uncompressed)
    const crc = crc32(uncompressed)

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4) // version needed
    localHeader.writeUInt16LE(0x0800, 6) // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8) // DEFLATE
    localHeader.writeUInt16LE(0, 10)
    localHeader.writeUInt16LE(0, 12)
    localHeader.writeUInt32LE(crc, 14)
    localHeader.writeUInt32LE(compressed.length, 18)
    localHeader.writeUInt32LE(uncompressed.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28)

    localParts.push(localHeader, nameBuf, compressed)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(20, 4)
    centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt16LE(0x0800, 8)
    centralHeader.writeUInt16LE(8, 10)
    centralHeader.writeUInt16LE(0, 12)
    centralHeader.writeUInt16LE(0, 14)
    centralHeader.writeUInt32LE(crc, 16)
    centralHeader.writeUInt32LE(compressed.length, 20)
    centralHeader.writeUInt32LE(uncompressed.length, 24)
    centralHeader.writeUInt16LE(nameBuf.length, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE(0, 38)
    centralHeader.writeUInt32LE(offset, 42)

    centralParts.push(centralHeader, nameBuf)
    offset += localHeader.length + nameBuf.length + compressed.length
  }

  const centralDir = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDir.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, centralDir, eocd])
}

/** 解析并安全校验标准 ZIP 缓冲区（支持 STORE=0 与 DEFLATE=8）。 */
export function parseZipBuffer(buffer: Buffer): ZipFileEntry[] {
  let eocdOffset = -1
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) throw new Error('无效的 ZIP 压缩包文件')

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10)
  if (totalEntries === 0 || totalEntries > MAX_ARCHIVE_FILES) {
    throw new Error(`角色包文件数量异常（允许 1–${MAX_ARCHIVE_FILES} 个文件）`)
  }
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16)
  const entries: ZipFileEntry[] = []
  let pos = cdOffset
  let totalUncompressed = 0

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > buffer.length || buffer.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('ZIP 中央目录损坏')
    }
    const method = buffer.readUInt16LE(pos + 10)
    const compressedSize = buffer.readUInt32LE(pos + 20)
    const uncompressedSize = buffer.readUInt32LE(pos + 24)
    const nameLen = buffer.readUInt16LE(pos + 28)
    const extraLen = buffer.readUInt16LE(pos + 30)
    const commentLen = buffer.readUInt16LE(pos + 32)
    const localOffset = buffer.readUInt32LE(pos + 42)
    const name = buffer.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
    pos += 46 + nameLen + extraLen + commentLen

    if (name.endsWith('/')) continue // 目录项跳过

    totalUncompressed += uncompressedSize
    if (totalUncompressed > MAX_ARCHIVE_BYTES) {
      throw new Error('角色包解压体积超出 20MB 安全上限')
    }

    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error('ZIP 条目头损坏')
    }
    const localNameLen = buffer.readUInt16LE(localOffset + 26)
    const localExtraLen = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const slice = buffer.subarray(dataStart, dataStart + compressedSize)

    let data: Buffer
    if (method === 0) {
      data = Buffer.from(slice)
    } else if (method === 8) {
      data = zlib.inflateRawSync(slice, { maxOutputLength: MAX_ARCHIVE_BYTES })
    } else {
      throw new Error(`不支持的 ZIP 压缩方式（method=${method}）`)
    }
    entries.push({ name, data })
  }

  return entries
}

function sanitizeZipRelativePath(rawName: string): string | null {
  const normalized = rawName.replace(/\\/g, '/').replace(/^\/+/, '')
  if (!normalized || normalized.startsWith('__MACOSX/') || normalized.includes('..') || /^[A-Za-z]:/.test(normalized)) {
    return null
  }
  const segments = normalized.split('/')
  if (segments.some((s) => !s || s === '.' || s === '..' || s.startsWith('.'))) return null
  const ext = path.extname(normalized).toLowerCase()
  if (!ALLOWED_EXTENSIONS.has(ext)) return null
  return normalized
}

function collectRoleDirectoryEntries(dir: string, relPrefix = '', out: ZipFileEntry[] = []): ZipFileEntry[] {
  const items = fs.readdirSync(dir, { withFileTypes: true })
  for (const item of items) {
    if (item.name.startsWith('.') || item.isSymbolicLink()) continue
    const full = path.join(dir, item.name)
    const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name
    if (item.isDirectory()) {
      collectRoleDirectoryEntries(full, rel, out)
    } else if (item.isFile()) {
      const ext = path.extname(item.name).toLowerCase()
      if (!ALLOWED_EXTENSIONS.has(ext)) continue
      out.push({ name: rel, data: fs.readFileSync(full) })
    }
  }
  return out
}

export function exportRolePackToZip(roleId: string, destZipPath: string, universeId = 'default'): { roleId: string; roleName: string; fileCount: number } {
  if (!ROLE_ID_RE.test(roleId)) throw new Error('无效的角色 ID')
  const userDir = path.join(getUserUniversesRoot(), universeId, 'roles', roleId)
  const builtinDir = path.join(getUniversesRoot(), universeId, 'roles', roleId)
  const sourceDir = fs.existsSync(path.join(userDir, 'manifest.json'))
    ? userDir
    : fs.existsSync(path.join(builtinDir, 'manifest.json'))
      ? builtinDir
      : null
  if (!sourceDir) throw new Error(`找不到角色包目录：${roleId}`)

  const manifestRaw = fs.readFileSync(path.join(sourceDir, 'manifest.json'), 'utf8')
  const manifest = parseStoredJson<Partial<RoleManifest>>(manifestRaw, '角色包清单损坏。')
  const entries = collectRoleDirectoryEntries(sourceDir)
  if (!entries.length) throw new Error('角色包目录为空')

  const zipBuffer = buildZipBuffer(entries)
  fs.mkdirSync(path.dirname(destZipPath), { recursive: true })
  fs.writeFileSync(destZipPath, zipBuffer)

  return {
    roleId,
    roleName: manifest.name?.trim() || roleId,
    fileCount: entries.length,
  }
}

export function importRolePackFromZip(zipPath: string, universeId = 'default'): { roleId: string; roleName: string; fileCount: number } {
  const raw = fs.readFileSync(zipPath)
  if (raw.length > MAX_ARCHIVE_BYTES) throw new Error('角色包文件超过 20MB 上限')

  const rawEntries = parseZipBuffer(raw)
  const sanitized = rawEntries
    .map((entry) => ({ rel: sanitizeZipRelativePath(entry.name), data: entry.data }))
    .filter((entry): entry is { rel: string; data: Buffer } => entry.rel !== null)

  // 兼容顶层直接放 manifest.json 或包裹在单一子目录下（如 <roleId>/manifest.json）
  const hasRootManifest = sanitized.some((item) => item.rel === 'manifest.json')
  let normalizedEntries = sanitized
  if (!hasRootManifest) {
    const firstSegments = new Set(sanitized.map((item) => item.rel.split('/')[0]))
    if (firstSegments.size === 1) {
      const prefix = `${[...firstSegments][0]}/`
      normalizedEntries = sanitized
        .map((item) => ({ rel: item.rel.startsWith(prefix) ? item.rel.slice(prefix.length) : item.rel, data: item.data }))
        .filter((item) => Boolean(item.rel))
    }
  }

  const manifestEntry = normalizedEntries.find((item) => item.rel === 'manifest.json')
  const protectedEntry = normalizedEntries.find((item) => item.rel === 'protected.md')
  if (!manifestEntry || !protectedEntry) {
    throw new Error('角色包缺少必需的 manifest.json 或 protected.md')
  }

  let manifest: Partial<RoleManifest>
  try {
    manifest = JSON.parse(manifestEntry.data.toString('utf8')) as Partial<RoleManifest>
  } catch {
    throw new Error('角色包中的 manifest.json 格式无效')
  }

  const roleId = typeof manifest.id === 'string' ? manifest.id.trim() : ''
  const roleName = typeof manifest.name === 'string' ? manifest.name.trim() : ''
  if (!ROLE_ID_RE.test(roleId) || !roleName) {
    throw new Error('manifest.json 需包含合法 id（小写字母/数字/连字符）与 name')
  }

  const rolesRoot = path.join(getUserUniversesRoot(), universeId, 'roles')
  const targetDir = path.join(rolesRoot, roleId)
  const resolvedRoot = path.resolve(rolesRoot)
  if (!path.resolve(targetDir).startsWith(resolvedRoot + path.sep)) {
    throw new Error('目标路径越界')
  }

  fs.mkdirSync(targetDir, { recursive: true })
  for (const entry of normalizedEntries) {
    const dest = path.resolve(targetDir, entry.rel)
    if (!dest.startsWith(path.resolve(targetDir) + path.sep)) {
      throw new Error(`检测到非法路径条目：${entry.rel}`)
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.writeFileSync(dest, entry.data)
  }

  return { roleId, roleName, fileCount: normalizedEntries.length }
}
