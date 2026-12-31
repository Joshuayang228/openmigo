import { ipcMain, dialog, BrowserWindow, type WebContents } from 'electron'
import { registerSecureIpcHandler, watchIpcDocument } from './ipc-security'
import * as path from 'node:path'
import * as fs from 'node:fs'
import * as settings from '../storage/settings-store'
import { setWorkspaceRoot } from '../workspace/workspace-root'
import { createLogger, hashForLog } from '../utils/logger'
import {
  parseDocxHtmlPreview,
  parsePdfPreview,
  parsePptxPreview,
  parseSpreadsheetPreview,
} from '../utils/document-parser'
import { convertOfficeFileToPdf, hasHostOfficeConverter } from '../utils/office-pdf-converter'
import { inspectProjectFilePath, type ProjectFileInspection } from './project-path-resolver'
import type { ProjectWriteFileInput, SpreadsheetCellEditInput } from '../../../src/shared/types'

const log = createLogger('ProjectIPC')

const MAX_RECENT = 10
const MAX_TREE_DEPTH = 5
const MAX_PROJECT_HTML_BYTES = 10 * 1024 * 1024

interface WatchedTargetEntry {
  filePath: string
  refCount: number
  lastExists: boolean
  lastMtimeMs: number | null
  timer?: ReturnType<typeof setTimeout>
}

interface WatchedDirEntry {
  dirPath: string
  watcher: fs.FSWatcher
  targets: Map<string, WatchedTargetEntry>
}

const watchedDirs = new Map<string, WatchedDirEntry>()
const watchedTargetsByKey = new Map<string, { dirKey: string; nameKey: string; target: WatchedTargetEntry }>()
const senderWatches = new Map<number, { files: Map<string, { filePath: string; count: number }>; unwatchDoc: () => void }>()

function normalizeWatchPathKey(filePath: string): string {
  const resolved = path.resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function normalizeWatchNameKey(fileName: string): string {
  return process.platform === 'win32' ? fileName.toLowerCase() : fileName
}

const BLOCKED_EXTERNAL_EXEC_EXTS = new Set([
  '.exe', '.bat', '.cmd', '.com', '.msi', '.msp', '.vbs', '.vbe',
  '.js', '.jse', '.wsf', '.wsh', '.ps1', '.psm1', '.scr', '.pif',
  '.lnk', '.url', '.reg', '.hta', '.app', '.command', '.sh',
])

export function isBlockedExternalOpenExtension(filePath: string): boolean {
  return BLOCKED_EXTERNAL_EXEC_EXTS.has(path.extname(filePath).toLowerCase())
}

function emitFileChanged(filePath: string, mtimeMs: number, kind: 'changed' | 'deleted' = 'changed'): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send('project:file-changed', { filePath, mtimeMs, kind })
  }
}

function probeWatchedTarget(target: WatchedTargetEntry): void {
  let exists = false
  let mtimeMs: number | null = null
  try {
    const stat = fs.statSync(target.filePath)
    if (stat.isFile()) {
      exists = true
      mtimeMs = stat.mtimeMs
    }
  } catch {
    exists = false
  }

  if (exists && mtimeMs !== null) {
    if (!target.lastExists || target.lastMtimeMs !== mtimeMs) {
      target.lastExists = true
      target.lastMtimeMs = mtimeMs
      emitFileChanged(target.filePath, mtimeMs, 'changed')
    }
    return
  }

  if (target.lastExists) {
    target.lastExists = false
    target.lastMtimeMs = null
    emitFileChanged(target.filePath, 0, 'deleted')
  }
}

function scheduleWatchedTargetProbe(target: WatchedTargetEntry): void {
  if (target.timer) clearTimeout(target.timer)
  target.timer = setTimeout(() => {
    target.timer = undefined
    probeWatchedTarget(target)
  }, 80)
}

/**
 * 同步已知的本应用写盘基线，避免 `project:writeFile` / `saveSpreadsheetCells` 自身原子保存后
 * 80ms 内被父目录 watcher 误报为“外部修改”或触发无意义重载。
 */
function syncWatchedTargetBaseline(filePath: string, mtimeMs: number): void {
  const record = watchedTargetsByKey.get(normalizeWatchPathKey(filePath))
  if (!record) return
  if (record.target.timer) {
    clearTimeout(record.target.timer)
    record.target.timer = undefined
  }
  record.target.lastExists = true
  record.target.lastMtimeMs = mtimeMs
}

/**
 * 监听当前项目内的指定文件（变更、原子替换、删除与移走）。
 *
 * 背景：原先直接 `fs.watch(filePath)` 监听单文件并在 `statSync` 报错时静默吞掉异常，
 *       导致文件删除/移走时前端无感知，且原子保存（写临时文件后 rename 覆盖）可能令旧单文件 watcher 失聪。
 * 设计意图：按父目录聚合 `fs.watch(parentDir)` 并按目标文件名过滤后做防抖状态对比，
 *           仅当存在性或 mtime 真实变化时发出 `changed` / `deleted` 事件；单目录多文件共享同一句柄。
 * 关键约束：仅接收已通过项目边界校验的路径；关闭或切换项目时必须释放全部 timer 与目录 watcher。
 */
function watchProjectFile(filePath: string, sender?: WebContents): boolean {
  const pathKey = normalizeWatchPathKey(filePath)
  const dirPath = path.dirname(filePath)
  const dirKey = normalizeWatchPathKey(dirPath)
  const nameKey = normalizeWatchNameKey(path.basename(filePath))

  const existingRecord = watchedTargetsByKey.get(pathKey)
  if (existingRecord) {
    existingRecord.target.refCount += 1
  } else {
    let dirEntry = watchedDirs.get(dirKey)
    if (!dirEntry) {
      try {
        const createdDirEntry: WatchedDirEntry = {
          dirPath,
          watcher: undefined as unknown as fs.FSWatcher,
          targets: new Map(),
        }
        const watcher = fs.watch(dirPath, { persistent: false }, (_eventType, rawFilename) => {
          if (rawFilename) {
            const matched = createdDirEntry.targets.get(normalizeWatchNameKey(String(rawFilename)))
            if (matched) scheduleWatchedTargetProbe(matched)
            return
          }
          for (const target of createdDirEntry.targets.values()) {
            scheduleWatchedTargetProbe(target)
          }
        })
        watcher.on('error', () => {
          for (const [targetNameKey, target] of createdDirEntry.targets) {
            if (target.timer) {
              clearTimeout(target.timer)
              target.timer = undefined
            }
            probeWatchedTarget(target)
            const tKey = normalizeWatchPathKey(target.filePath)
            if (watchedTargetsByKey.get(tKey)?.target === target) {
              watchedTargetsByKey.delete(tKey)
            }
            createdDirEntry.targets.delete(targetNameKey)
          }
          try { watcher.close() } catch { /* ignore */ }
          if (watchedDirs.get(dirKey) === createdDirEntry) watchedDirs.delete(dirKey)
        })
        createdDirEntry.watcher = watcher
        watchedDirs.set(dirKey, createdDirEntry)
        dirEntry = createdDirEntry
      } catch (err) {
        log.warn('Failed to watch project directory', { errorType: err instanceof Error ? err.name : 'unknown' })
        return false
      }
    }

    let initialExists = false
    let initialMtimeMs: number | null = null
    try {
      const stat = fs.statSync(filePath)
      if (stat.isFile()) {
        initialExists = true
        initialMtimeMs = stat.mtimeMs
      }
    } catch {
      initialExists = false
    }

    const target: WatchedTargetEntry = {
      filePath,
      refCount: 1,
      lastExists: initialExists,
      lastMtimeMs: initialMtimeMs,
    }
    dirEntry.targets.set(nameKey, target)
    watchedTargetsByKey.set(pathKey, { dirKey, nameKey, target })
  }

  if (sender && !sender.isDestroyed()) {
    let bucket = senderWatches.get(sender.id)
    if (!bucket) {
      const files = new Map<string, { filePath: string; count: number }>()
      const unwatchDoc = watchIpcDocument(sender, () => {
        const current = senderWatches.get(sender.id)
        if (!current) return
        senderWatches.delete(sender.id)
        current.unwatchDoc()
        for (const [, info] of current.files) {
          for (let i = 0; i < info.count; i++) unwatchProjectFile(info.filePath)
        }
      })
      bucket = { files, unwatchDoc }
      senderWatches.set(sender.id, bucket)
    }
    const prev = bucket.files.get(pathKey)
    bucket.files.set(pathKey, { filePath, count: (prev?.count ?? 0) + 1 })
  }
  return true
}

function unwatchProjectFile(filePath: string, senderId?: number): void {
  const pathKey = normalizeWatchPathKey(filePath)
  if (senderId !== undefined) {
    const bucket = senderWatches.get(senderId)
    if (bucket) {
      const info = bucket.files.get(pathKey)
      if (info) {
        if (info.count <= 1) bucket.files.delete(pathKey)
        else info.count -= 1
      }
      if (bucket.files.size === 0) {
        bucket.unwatchDoc()
        senderWatches.delete(senderId)
      }
    }
  }
  const record = watchedTargetsByKey.get(pathKey)
  if (!record) return
  record.target.refCount -= 1
  if (record.target.refCount > 0) return
  if (record.target.timer) {
    clearTimeout(record.target.timer)
    record.target.timer = undefined
  }
  watchedTargetsByKey.delete(pathKey)
  const dirEntry = watchedDirs.get(record.dirKey)
  if (!dirEntry) return
  dirEntry.targets.delete(record.nameKey)
  if (dirEntry.targets.size === 0) {
    try { dirEntry.watcher.close() } catch { /* ignore */ }
    watchedDirs.delete(record.dirKey)
  }
}

/** 工作区切换或应用退出时释放全部文件监听句柄，防止旧工作区事件继续推送或句柄泄漏。 */
export function closeAllProjectWatchers(): void {
  for (const [, record] of watchedTargetsByKey) {
    if (record.target.timer) {
      clearTimeout(record.target.timer)
      record.target.timer = undefined
    }
  }
  watchedTargetsByKey.clear()
  for (const [, dirEntry] of watchedDirs) {
    try { dirEntry.watcher.close() } catch { /* ignore */ }
  }
  watchedDirs.clear()
  for (const [, bucket] of senderWatches) {
    bucket.unwatchDoc()
  }
  senderWatches.clear()
}

interface ProjectInfo {
  path: string
  name: string
}

function pathToName(dirPath: string): string {
  return path.basename(dirPath) || dirPath
}

async function getRecentProjects(): Promise<ProjectInfo[]> {
  const raw = await settings.getSetting('recentProjects')
  if (!raw || raw === '[]') return []
  try {
    const list = JSON.parse(raw) as string[]
    return list
      .filter((p) => {
        try { return fs.statSync(p).isDirectory() } catch { return false }
      })
      .map((p) => ({ path: p, name: pathToName(p) }))
  } catch {
    return []
  }
}

async function addToRecent(dirPath: string): Promise<void> {
  const raw = await settings.getSetting('recentProjects')
  let list: string[] = []
  try { list = raw ? JSON.parse(raw) : [] } catch { /* ignore */ }

  list = list.filter((p) => p !== dirPath)
  list.unshift(dirPath)
  if (list.length > MAX_RECENT) list = list.slice(0, MAX_RECENT)

  await settings.setSetting('recentProjects', JSON.stringify(list))
}

export function isPathInsideRoot(candidate: string, root: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function resolveExistingPath(filePath: string): string | null {
  try {
    return fs.realpathSync(filePath)
  } catch {
    return null
  }
}

export async function getCurrentProjectRoot(): Promise<string | null> {
  const configured = await settings.getSetting('currentProject')
  if (!configured) return null
  try {
    if (!fs.existsSync(configured) || !fs.statSync(configured).isDirectory()) return null
    return resolveExistingPath(configured)
  } catch {
    return null
  }
}

function isPathAllowedInProject(filePath: string, projectRoot: string): boolean {
  const resolved = resolveExistingPath(filePath)
  return !!resolved && isPathInsideRoot(resolved, projectRoot)
}

/**
 * 将来自渲染进程的项目文件路径解析为当前项目根内的受控状态（区分已存在、已删除/移走、越界、非普通文件）。
 *
 * 背景：渲染进程是受信任边界内的客户端，但 IPC 参数仍然是不可信输入；同时仅返回 `string | null` 会把
 *       项目内已删除文件误报为“不在当前项目内”。
 * 设计意图：统一委托 `inspectProjectFilePath` 对目标和祖先执行 realpath 边界检查，既保持越界与 symlink
 *           防线不变，又让 `readFile` / `writeFile` / `watchFile` / `openExternal` 返回精准错误码与友好提示。
 * 关键约束：调用方必须使用返回的 `resolvedPath` / `boundaryPath` 继续操作，不能回退到原始输入。
 */
export async function inspectCurrentProjectFile(filePath: unknown): Promise<ProjectFileInspection> {
  const root = await getCurrentProjectRoot()
  return inspectProjectFilePath(filePath, root)
}

function writeFileAtomically(targetPath: string, content: string): fs.Stats {
  const suffix = Math.random().toString(36).slice(2, 8)
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.${suffix}.tmp`
  try {
    fs.writeFileSync(tempPath, content, 'utf-8')
    fs.renameSync(tempPath, targetPath)
  } finally {
    try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath) } catch { /* ignore cleanup failure */ }
  }
  return fs.statSync(targetPath)
}

/**
 * 仅在目标文件不存在时独占创建写入（`flag: 'wx'`），用于在已删除文件写回原路径时防止并发或文件重现导致的静默覆盖。
 */
function writeFileExclusively(targetPath: string, content: string): fs.Stats {
  fs.writeFileSync(targetPath, content, { encoding: 'utf-8', flag: 'wx' })
  return fs.statSync(targetPath)
}

function toProjectWriteErrorCode(
  code: 'INVALID_PATH' | 'NO_PROJECT' | 'OUTSIDE_PROJECT' | 'NOT_FOUND' | 'NOT_A_FILE',
): 'INVALID' | 'NOT_FOUND' | 'OUTSIDE_PROJECT' | 'NOT_A_FILE' {
  if (code === 'NOT_FOUND' || code === 'OUTSIDE_PROJECT' || code === 'NOT_A_FILE') return code
  return 'INVALID'
}

function applyProject(dirPath: string | null): void {
  // 切换或清空工作区时先关闭旧工作区的全部文件监听；不再调用 process.chdir 以免在 Windows 下锁定用户项目目录。
  closeAllProjectWatchers()
  setWorkspaceRoot(dirPath || '')
  if (dirPath) {
    log.info('Workspace root set', { pathHash: hashForLog(dirPath) })
  } else {
    log.info('Workspace root cleared')
  }
}


/** Renderer 只能切换到已由系统目录选择器写入的当前/最近项目，不能凭 IPC 扩大工作区。 */
export function isAuthorizedProjectSelection(
  candidate: string,
  currentProject: string | null,
  recentProjects: ProjectInfo[],
): boolean {
  const resolved = path.resolve(candidate)
  return (currentProject ? path.resolve(currentProject) === resolved : false)
    || recentProjects.some((project) => path.resolve(project.path) === resolved)
}

export function registerProjectIPC(): void {
  registerSecureIpcHandler('project:browse', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
    const opts: Electron.OpenDialogOptions = {
      title: '选择项目目录',
      properties: ['openDirectory'],
    }
    const result = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)

    if (result.canceled || !result.filePaths.length) return null

    const dirPath = resolveExistingPath(result.filePaths[0])
    if (!dirPath || !fs.statSync(dirPath).isDirectory()) return null
    await addToRecent(dirPath)
    await settings.setSetting('currentProject', dirPath)
    applyProject(dirPath)

    return { path: dirPath, name: pathToName(dirPath) }
  })

  registerSecureIpcHandler('project:list', async () => {
    return getRecentProjects()
  })

  registerSecureIpcHandler('project:set', async (_e, dirPath: string | null) => {
    if (dirPath !== null && typeof dirPath !== 'string') return { success: false, error: 'Invalid directory' }
    if (dirPath) {
      try {
        if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) return { success: false, error: 'Directory not found' }
      } catch {
        return { success: false, error: 'Directory not found' }
      }
      const resolvedDir = resolveExistingPath(dirPath)
      if (!resolvedDir) return { success: false, error: 'Directory not found' }
      dirPath = resolvedDir
      const currentProject = await getCurrentProjectRoot()
      const recentProjects = await getRecentProjects()
      if (!isAuthorizedProjectSelection(dirPath, currentProject, recentProjects)) {
        return { success: false, error: '该目录尚未通过系统项目选择器授权，请使用“打开项目”。' }
      }
      await settings.setSetting('currentProject', dirPath)
      applyProject(dirPath)
    } else {
      await settings.setSetting('currentProject', '')
      applyProject(null)
    }
    return { success: true }
  })

  registerSecureIpcHandler('project:get', async () => {
    const dirPath = await getCurrentProjectRoot()
    if (!dirPath) return null
    // 启动后仅读设置不会 set workspace；这里恢复真实工作区，避免 symlink / 相对路径漂移
    applyProject(dirPath)
    return { path: dirPath, name: pathToName(dirPath) }
  })

  registerSecureIpcHandler('project:listFiles', async (_e, dirPath: string, depth = 2) => {
    if (typeof dirPath !== 'string' || !dirPath) return []
    const root = await getCurrentProjectRoot()
    if (!root || !isPathAllowedInProject(dirPath, root)) return []
    const safeDepth = typeof depth === 'number' && Number.isFinite(depth)
      ? Math.min(MAX_TREE_DEPTH, Math.max(0, Math.floor(depth)))
      : 2
    return listDirTree(resolveExistingPath(dirPath) || dirPath, safeDepth)
  })

  registerSecureIpcHandler('project:readFile', async (_e, filePath: string) => {
    try {
      if (!filePath || typeof filePath !== 'string') return { error: '文件路径无效', errorCode: 'INVALID_PATH' as const }
      const inspected = await inspectCurrentProjectFile(filePath)
      if (!inspected.ok) {
        return { error: inspected.error, errorCode: inspected.code }
      }
      const resolvedFile = inspected.resolvedPath
      const stat = inspected.stat

      const ext = path.extname(resolvedFile).toLowerCase()
      const imageExt = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.ico'])
      const spreadsheetExt = new Set(['.xlsx', '.xls', '.csv'])
      // 老旧二进制 Office / 压缩包 / 音视频 / 可执行文件仍交给系统应用打开
      const externalOnly = new Set([
        '.doc', '.ppt',
        '.zip', '.7z', '.rar', '.gz', '.tar',
        '.exe', '.dll', '.so', '.dylib', '.wasm',
        '.mp4', '.mov', '.avi', '.mkv', '.mp3', '.wav', '.flac',
      ])

      if (imageExt.has(ext)) {
        if (stat.size > 8 * 1024 * 1024) return { error: '图片过大（>8MB）', errorCode: 'TOO_LARGE' as const, size: stat.size }
        const mime = mimeFromExt(ext)
        const dataUrl = `data:${mime};base64,${fs.readFileSync(resolvedFile).toString('base64')}`
        return { kind: 'image' as const, mimeType: mime, dataUrl, size: stat.size }
      }

      if (spreadsheetExt.has(ext)) {
        if (stat.size > 10 * 1024 * 1024) return { kind: 'unsupported' as const, size: stat.size, reason: '表格文件超过 10MB 预览上限，可用系统应用打开' }
        const parsed = await parseSpreadsheetPreview(fs.readFileSync(resolvedFile), path.basename(resolvedFile))
        if (!parsed.ok) return { error: parsed.error, errorCode: 'READ_FAILED' as const, size: stat.size }
        return { kind: 'spreadsheet' as const, sheets: parsed.sheets, size: stat.size, mtimeMs: stat.mtimeMs }
      }

      if (ext === '.docx') {
        if (stat.size > 10 * 1024 * 1024) return { kind: 'unsupported' as const, size: stat.size, reason: 'Word 文档超过 10MB 预览上限，可用系统应用打开' }
        const rawBuf = fs.readFileSync(resolvedFile)
        const parsed = await parseDocxHtmlPreview(rawBuf)
        if (!parsed.ok) return { error: parsed.error, errorCode: 'READ_FAILED' as const, size: stat.size }
        return {
          kind: 'docx' as const,
          html: parsed.html,
          docxBase64: rawBuf.toString('base64'),
          notices: parsed.notices,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          nativePdfAvailable: await hasHostOfficeConverter('.docx'),
        }
      }

      if (ext === '.pdf') {
        if (stat.size > 10 * 1024 * 1024) return { kind: 'unsupported' as const, size: stat.size, reason: 'PDF 文件超过 10MB 预览上限，可用系统应用打开' }
        const parsed = await parsePdfPreview(fs.readFileSync(resolvedFile))
        if (!parsed.ok) return { error: parsed.error, errorCode: 'READ_FAILED' as const, size: stat.size }
        return { kind: 'pdf' as const, pages: parsed.pages, pdfBase64: parsed.pdfBase64, size: stat.size, mtimeMs: stat.mtimeMs }
      }

      if (ext === '.pptx') {
        if (stat.size > 10 * 1024 * 1024) return { kind: 'unsupported' as const, size: stat.size, reason: 'PPT 文件超过 10MB 预览上限，可用系统应用打开' }
        const parsed = await parsePptxPreview(fs.readFileSync(resolvedFile))
        if (!parsed.ok) return { error: parsed.error, errorCode: 'READ_FAILED' as const, size: stat.size }
        return {
          kind: 'pptx' as const,
          slides: parsed.slides,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          nativePdfAvailable: await hasHostOfficeConverter('.pptx'),
        }
      }

      if (externalOnly.has(ext)) {
        return {
          kind: 'unsupported' as const,
          size: stat.size,
          reason: '该格式不适合内嵌预览，可用系统应用打开',
        }
      }

      if (ext === '.html' || ext === '.htm') {
        if (stat.size > MAX_PROJECT_HTML_BYTES) return { error: 'HTML 文件超过 10MB 预览上限，请用系统应用打开', errorCode: 'TOO_LARGE' as const, size: stat.size }
        const content = fs.readFileSync(resolvedFile, 'utf-8')
        return {
          kind: 'text' as const,
          content,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          languageHint: 'html',
        }
      }

      if (stat.size > 512 * 1024) return { error: '文件过大（>512KB）', errorCode: 'TOO_LARGE' as const, size: stat.size }

      const buf = fs.readFileSync(resolvedFile)
      if (looksBinary(buf)) {
        return {
          kind: 'unsupported' as const,
          size: stat.size,
          reason: '二进制文件，可用系统应用打开',
        }
      }

      const content = buf.toString('utf-8')
      return {
        kind: 'text' as const,
        content,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        languageHint: languageHintFromExt(ext),
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOENT') {
        return { error: '文件已被删除或移走', errorCode: 'NOT_FOUND' as const }
      }
      log.warn('Project preview failed', { errorType: err instanceof Error ? err.name : 'unknown' })
      return { error: '读取项目文件失败', errorCode: 'READ_FAILED' as const }
    }
  })

  registerSecureIpcHandler('project:saveSpreadsheetCells', async (_event, input: {
    filePath?: unknown
    expectedMtimeMs?: unknown
    force?: unknown
    edits?: unknown
  }) => {
    try {
      const inspected = await inspectCurrentProjectFile(input?.filePath)
      if (!inspected.ok) {
        return {
          ok: false as const,
          code: toProjectWriteErrorCode(inspected.code),
          error: inspected.code === 'NOT_FOUND' ? '原表格文件已被删除或移走，无法原地写回' : inspected.error,
        }
      }
      const resolvedFile = inspected.resolvedPath
      const ext = path.extname(resolvedFile).toLowerCase()
      if (ext === '.xls') return { ok: false as const, code: 'UNSUPPORTED' as const, error: '老式 .xls 文件暂不支持安全写回' }
      if (ext !== '.xlsx' && ext !== '.csv') return { ok: false as const, code: 'INVALID' as const, error: '仅支持写回 .xlsx 或 .csv 文件' }
      const edits = Array.isArray(input?.edits) ? input.edits as SpreadsheetCellEditInput[] : []
      if (edits.length === 0 || edits.length > 200) return { ok: false as const, code: 'INVALID' as const, error: '没有可保存的单元格修改' }
      if (edits.some((edit) => !edit || typeof edit.sheetIndex !== 'number' || !Number.isInteger(edit.row) || !Number.isInteger(edit.col) || edit.row < 0 || edit.col < 0 || edit.row >= 500 || edit.col >= 50 || typeof edit.value !== 'string' || edit.value.length > 10_000)) {
        return { ok: false as const, code: 'INVALID' as const, error: '单元格修改参数无效' }
      }
      const currentStat = fs.statSync(resolvedFile)
      if (!input.force && typeof input.expectedMtimeMs === 'number' && Math.abs(currentStat.mtimeMs - input.expectedMtimeMs) > 1) {
        return { ok: false as const, code: 'CONFLICT' as const, error: '文件已被外部修改，请先重新读取后再保存', currentMtimeMs: currentStat.mtimeMs }
      }
      const tempPath = `${resolvedFile}.${process.pid}.${Date.now()}.tmp`
      if (ext === '.xlsx') {
        // 使用 exceljs 原地按坐标改写，保留原工作簿样式、合并单元格、公式及 500 行之外的完整数据
        const mod = await import('exceljs')
        const ExcelJS = (mod as unknown as { default?: typeof import('exceljs') }).default ?? mod
        const workbook = new ExcelJS.Workbook()
        await workbook.xlsx.load(fs.readFileSync(resolvedFile) as unknown as Parameters<typeof workbook.xlsx.load>[0])
        for (const edit of edits) {
          const worksheet = workbook.worksheets[edit.sheetIndex]
          if (!worksheet || (edit.sheetName && worksheet.name !== edit.sheetName)) {
            return { ok: false as const, code: 'INVALID' as const, error: '工作表已发生变化，请重新读取' }
          }
          const targetCell = worksheet.getCell(edit.row + 1, edit.col + 1)
          // 合并单元格始终写向左上角主格，防止拆分破坏合并结构
          const masterCell = targetCell.master ?? targetCell
          const rawVal = masterCell.value
          if (rawVal && typeof rawVal === 'object' && ('formula' in rawVal || 'sharedFormula' in rawVal)) {
            return { ok: false as const, code: 'INVALID' as const, error: `${worksheet.name}!${masterCell.address} 含公式，不能直接改写` }
          }
          const trimmed = edit.value.trim()
          const numVal = trimmed !== '' && /^[+-]?\d+(?:\.\d+)?$/.test(trimmed) ? Number(trimmed) : null
          masterCell.value = numVal !== null && Number.isFinite(numVal) ? numVal : edit.value
        }
        try {
          await workbook.xlsx.writeFile(tempPath)
          fs.renameSync(tempPath, resolvedFile)
        } finally {
          try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath) } catch { /* ignore cleanup failure */ }
        }
      } else {
        const XLSX = await import('xlsx')
        const workbook = XLSX.read(fs.readFileSync(resolvedFile).toString('utf-8'), { type: 'string' })
        for (const edit of edits) {
          const sheetName = workbook.SheetNames[edit.sheetIndex]
          if (!sheetName) return { ok: false as const, code: 'INVALID' as const, error: '工作表已发生变化，请重新读取' }
          const sheet = workbook.Sheets[sheetName]
          const address = XLSX.utils.encode_cell({ r: edit.row, c: edit.col })
          sheet[address] = { t: 's', v: edit.value }
        }
        try {
          const firstSheet = workbook.Sheets[workbook.SheetNames[0]]
          const csv = XLSX.utils.sheet_to_csv(firstSheet, { FS: ',' })
          fs.writeFileSync(tempPath, csv, 'utf-8')
          fs.renameSync(tempPath, resolvedFile)
        } finally {
          try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath) } catch { /* ignore cleanup failure */ }
        }
      }
      const saved = fs.statSync(resolvedFile)
      syncWatchedTargetBaseline(resolvedFile, saved.mtimeMs)
      const parsed = await parseSpreadsheetPreview(fs.readFileSync(resolvedFile), path.basename(resolvedFile))
      if (!parsed.ok) return { ok: false as const, code: 'ERROR' as const, error: parsed.error }
      return { ok: true as const, mtimeMs: saved.mtimeMs, sheets: parsed.sheets }
    } catch (err) {
      log.warn('Spreadsheet save failed', { errorType: err instanceof Error ? err.name : 'unknown' })
      return { ok: false as const, code: 'LOCKED' as const, error: '文件保存失败，可能正被其他应用占用；请关闭 WPS/Excel 后重试' }
    }
  })

  registerSecureIpcHandler('project:writeFile', async (_event, input: Partial<Record<keyof ProjectWriteFileInput, unknown>>) => {
    try {
      if (typeof input?.content !== 'string') {
        return { ok: false as const, code: 'INVALID' as const, error: '写入内容必须为文本字符串' }
      }
      const force = input.force === true
      const recreateIfMissing = input.recreateIfMissing === true
      const inspected = await inspectCurrentProjectFile(input?.filePath)
      if (!inspected.ok) {
        if (inspected.code === 'NOT_FOUND') {
          if (!inspected.root || !inspected.boundaryPath || !isPathInsideRoot(inspected.boundaryPath, inspected.root)) {
            return { ok: false as const, code: 'OUTSIDE_PROJECT' as const, error: '文件不在当前项目内' }
          }
          if (!force && !recreateIfMissing) {
            return {
              ok: false as const,
              code: 'NOT_FOUND' as const,
              error: '原文件已被外部删除或移走，点击“重新保存”可将当前内容写回原路径',
            }
          }
          const targetPath = inspected.boundaryPath
          const ext = path.extname(targetPath).toLowerCase()
          const maxBytes = ext === '.html' || ext === '.htm' ? MAX_PROJECT_HTML_BYTES : 2 * 1024 * 1024
          if (Buffer.byteLength(input.content, 'utf-8') > maxBytes) {
            return { ok: false as const, code: 'INVALID' as const, error: '文本内容超过允许保存的体积上限' }
          }
          const parentDir = path.dirname(targetPath)
          if (fs.existsSync(parentDir)) {
            const realParent = resolveExistingPath(parentDir)
            if (!realParent || !isPathInsideRoot(realParent, inspected.root) || !fs.statSync(realParent).isDirectory()) {
              return { ok: false as const, code: 'OUTSIDE_PROJECT' as const, error: '文件不在当前项目内' }
            }
          } else {
            fs.mkdirSync(parentDir, { recursive: true })
            const realParent = resolveExistingPath(parentDir)
            if (!realParent || !isPathInsideRoot(realParent, inspected.root)) {
              return { ok: false as const, code: 'OUTSIDE_PROJECT' as const, error: '文件不在当前项目内' }
            }
          }
          try {
            const existingTarget = fs.lstatSync(targetPath)
            if (!existingTarget.isFile() || existingTarget.isSymbolicLink()) {
              return { ok: false as const, code: 'NOT_A_FILE' as const, error: '目标路径不是普通文件' }
            }
          } catch (err) {
            if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
              return { ok: false as const, code: 'INVALID' as const, error: '无法访问目标路径' }
            }
          }
          if (recreateIfMissing && !force) {
            try {
              const saved = writeFileExclusively(targetPath, input.content)
              syncWatchedTargetBaseline(targetPath, saved.mtimeMs)
              return { ok: true as const, mtimeMs: saved.mtimeMs, size: saved.size }
            } catch (err) {
              if ((err as NodeJS.ErrnoException | undefined)?.code === 'EEXIST') {
                let currentMtimeMs: number | undefined
                try { currentMtimeMs = fs.statSync(targetPath).mtimeMs } catch { /* ignore */ }
                return {
                  ok: false as const,
                  code: 'CONFLICT' as const,
                  error: '原路径已重新出现新文件，未自动覆盖，请先决定加载磁盘最新或强制覆盖',
                  ...(typeof currentMtimeMs === 'number' ? { currentMtimeMs } : {}),
                }
              }
              throw err
            }
          }
          const saved = writeFileAtomically(targetPath, input.content)
          syncWatchedTargetBaseline(targetPath, saved.mtimeMs)
          return { ok: true as const, mtimeMs: saved.mtimeMs, size: saved.size }
        }
        return {
          ok: false as const,
          code: toProjectWriteErrorCode(inspected.code),
          error: inspected.error,
        }
      }

      const resolvedFile = inspected.resolvedPath
      const ext = path.extname(resolvedFile).toLowerCase()
      const maxBytes = ext === '.html' || ext === '.htm' ? MAX_PROJECT_HTML_BYTES : 2 * 1024 * 1024
      const byteLength = Buffer.byteLength(input.content, 'utf-8')
      if (byteLength > maxBytes) {
        return { ok: false as const, code: 'INVALID' as const, error: '文本内容超过允许保存的体积上限' }
      }
      const currentStat = fs.statSync(resolvedFile)
      if (recreateIfMissing && !force) {
        return {
          ok: false as const,
          code: 'CONFLICT' as const,
          error: '原路径已重新出现新文件，未自动覆盖，请先决定加载磁盘最新或强制覆盖',
          currentMtimeMs: currentStat.mtimeMs,
        }
      }
      if (!force && typeof input.expectedMtimeMs === 'number' && Math.abs(currentStat.mtimeMs - input.expectedMtimeMs) > 1) {
        return {
          ok: false as const,
          code: 'CONFLICT' as const,
          error: '文件已被外部修改，请先决定加载磁盘最新或强制覆盖',
          currentMtimeMs: currentStat.mtimeMs,
        }
      }
      const saved = writeFileAtomically(resolvedFile, input.content)
      syncWatchedTargetBaseline(resolvedFile, saved.mtimeMs)
      return { ok: true as const, mtimeMs: saved.mtimeMs, size: saved.size }
    } catch (err) {
      log.warn('Project writeFile failed', { errorType: err instanceof Error ? err.name : 'unknown' })
      return { ok: false as const, code: 'LOCKED' as const, error: '文件保存失败，可能正被其他应用占用或无写权限' }
    }
  })

  registerSecureIpcHandler('project:convertOfficeToPdf', async (_event, filePath: string) => {
    const inspected = await inspectCurrentProjectFile(filePath)
    if (!inspected.ok) return { ok: false as const, error: inspected.error }
    return convertOfficeFileToPdf(inspected.resolvedPath)
  })

  registerSecureIpcHandler('project:watchFile', async (event, filePath: string) => {
    const inspected = await inspectCurrentProjectFile(filePath)
    if (inspected.ok) {
      const ok = watchProjectFile(inspected.resolvedPath, event.sender)
      return { ok }
    }
    if (inspected.code === 'NOT_FOUND' && inspected.boundaryPath && fs.existsSync(path.dirname(inspected.boundaryPath))) {
      const ok = watchProjectFile(inspected.boundaryPath, event.sender)
      return { ok }
    }
    return { ok: false as const }
  })

  registerSecureIpcHandler('project:unwatchFile', async (event, filePath: string) => {
    const inspected = await inspectCurrentProjectFile(filePath)
    if (inspected.ok) {
      unwatchProjectFile(inspected.resolvedPath, event.sender.id)
    } else if (inspected.code === 'NOT_FOUND' && inspected.boundaryPath) {
      unwatchProjectFile(inspected.boundaryPath, event.sender.id)
    } else if (typeof filePath === 'string' && filePath.trim()) {
      // 文件已被删除或已切换项目时，仍按规范路径清理既有 watcher，防止句柄泄漏
      unwatchProjectFile(path.resolve(filePath), event.sender.id)
    }
    return { ok: true as const }
  })

  registerSecureIpcHandler('project:openExternal', async (_e, filePath: string) => {
    try {
      if (!filePath || typeof filePath !== 'string') return { ok: false, error: '文件路径无效' }
      const inspected = await inspectCurrentProjectFile(filePath)
      if (!inspected.ok) return { ok: false, error: inspected.error }
      const resolvedFile = inspected.resolvedPath
      const { shell } = await import('electron')
      if (isBlockedExternalOpenExtension(resolvedFile)) {
        // 可执行程序/脚本/快捷方式禁止经 shell.openPath 直接执行，改为在文件管理器中定位，避免绕过沙箱。
        shell.showItemInFolder(resolvedFile)
        return { ok: true }
      }
      const err = await shell.openPath(resolvedFile)
      if (err) {
        log.warn('Open project file rejected by shell', { errorLength: err.length })
        return { ok: false, error: '系统应用无法打开该文件' }
      }
      return { ok: true }
    } catch (err) {
      log.warn('Open project file failed', { errorType: err instanceof Error ? err.name : 'unknown' })
      return { ok: false, error: '打开项目文件失败' }
    }
  })

  log.info('Project IPC registered')
}

function mimeFromExt(ext: string): string {
  switch (ext) {
    case '.png': return 'image/png'
    case '.jpg':
    case '.jpeg': return 'image/jpeg'
    case '.gif': return 'image/gif'
    case '.webp': return 'image/webp'
    case '.bmp': return 'image/bmp'
    case '.svg': return 'image/svg+xml'
    case '.ico': return 'image/x-icon'
    default: return 'application/octet-stream'
  }
}

function languageHintFromExt(ext: string): string {
  const map: Record<string, string> = {
    '.md': 'markdown',
    '.mdx': 'markdown',
    '.json': 'json',
    '.jsonc': 'json',
    '.ts': 'typescript',
    '.tsx': 'tsx',
    '.js': 'javascript',
    '.jsx': 'jsx',
    '.css': 'css',
    '.html': 'html',
    '.htm': 'html',
    '.py': 'python',
    '.rs': 'rust',
    '.go': 'go',
    '.yml': 'yaml',
    '.yaml': 'yaml',
    '.toml': 'toml',
    '.xml': 'xml',
    '.csv': 'csv',
    '.sql': 'sql',
    '.sh': 'shell',
    '.ps1': 'powershell',
    '.txt': 'text',
    '.log': 'text',
  }
  return map[ext] || 'text'
}

/** 粗判二进制：前 8KB 含 NUL，或非 UTF-8 可解码占比过低 */
function looksBinary(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 8192))
  if (sample.includes(0)) return true
  let weird = 0
  for (let i = 0; i < sample.length; i++) {
    const c = sample[i]
    if (c === 9 || c === 10 || c === 13) continue
    if (c < 32) weird++
  }
  return sample.length > 0 && weird / sample.length > 0.3
}

interface FileEntry {
  name: string
  path: string
  isDir: boolean
  children?: FileEntry[]
}

const IGNORE = new Set([
  'node_modules', '.git', 'dist', 'dist-electron', '.next', '__pycache__',
  '.cache', '.vscode', '.idea', 'coverage', '.turbo', '.output',
])

function listDirTree(dir: string, maxDepth: number, currentDepth = 0): FileEntry[] {
  if (currentDepth >= maxDepth) return []
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    const result: FileEntry[] = []

    const dirs: FileEntry[] = []
    const files: FileEntry[] = []

    for (const entry of entries) {
      if (entry.name.startsWith('.') && currentDepth === 0 && entry.name !== '.env.example') continue
      if (IGNORE.has(entry.name)) continue

      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        dirs.push({
          name: entry.name,
          path: fullPath,
          isDir: true,
          children: listDirTree(fullPath, maxDepth, currentDepth + 1),
        })
      } else {
        files.push({ name: entry.name, path: fullPath, isDir: false })
      }
    }

    dirs.sort((a, b) => a.name.localeCompare(b.name))
    files.sort((a, b) => a.name.localeCompare(b.name))
    result.push(...dirs, ...files)
    return result
  } catch {
    return []
  }
}
