/**
 * 项目文件路径边界与缺失/越界/非文件诊断纯函数。
 *
 * 背景：渲染进程传来的项目文件路径属于不可信输入；原先统一用 `realpathSync` 返回 `string | null`，
 *       导致项目内已删除文件与项目外越界路径、目录路径全部落入同一个“文件不在当前项目内或不是普通文件”误报。
 * 设计意图：结合 `lstatSync`、`realpathSync` 与 `resolveToolWriteBoundaryPath`，在绝不放宽工作区隔离和
 *           symlink 防逃逸的前提下，精准区分未选项目、越界、文件已被删除或移走、非普通文件四种失败语义，
 *           供 `project.ts` 与 `browser.ts` 复用且避免引入 Electron/DB 顶层耦合。
 * 关键约束：任何项目外路径、相邻前缀目录、指向项目外的符号链接（含悬空链接）一律判定为 `OUTSIDE_PROJECT`；
 *           调用方必须使用返回的 `resolvedPath` / `boundaryPath` 继续操作，不可回退到原始输入。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { isPathInsideRoot, resolveToolWriteBoundaryPath } from '../sandbox/file-path-guard'

export type ProjectFileErrorCode =
  | 'INVALID_PATH'
  | 'NO_PROJECT'
  | 'OUTSIDE_PROJECT'
  | 'NOT_FOUND'
  | 'NOT_A_FILE'

export type ProjectFileInspection =
  | {
      ok: true
      root: string
      resolvedPath: string
      stat: fs.Stats
    }
  | {
      ok: false
      code: ProjectFileErrorCode
      error: string
      root?: string
      /** 当 code === 'NOT_FOUND' 且目标落在当前项目根内（且非悬空符号链接）时的规范目标路径 */
      boundaryPath?: string
    }

function resolveRealPathSafe(targetPath: string): string | null {
  try {
    return fs.realpathSync(targetPath)
  } catch {
    return null
  }
}

export function inspectProjectFilePath(
  filePath: unknown,
  currentProjectRoot: string | null,
): ProjectFileInspection {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { ok: false, code: 'INVALID_PATH', error: '文件路径无效' }
  }
  if (!currentProjectRoot) {
    return { ok: false, code: 'NO_PROJECT', error: '尚未打开项目，请先选择项目目录' }
  }

  const root = resolveRealPathSafe(currentProjectRoot)
  if (!root) {
    return { ok: false, code: 'NO_PROJECT', error: '当前项目目录不存在或已不可访问' }
  }

  const trimmed = filePath.trim()
  const candidate = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(root, trimmed)

  let lstat: fs.Stats | null = null
  let lstatErrCode: string | undefined
  try {
    lstat = fs.lstatSync(candidate)
  } catch (err) {
    lstatErrCode = (err as NodeJS.ErrnoException | undefined)?.code
  }

  if (lstat) {
    const realPath = resolveRealPathSafe(candidate)
    if (!realPath) {
      // 目标 lstat 存在但 realpath 失败：常见于悬空 symlink。绝不给 boundaryPath，且先判断 symlink 及其目标是否越界。
      const parentReal = resolveRealPathSafe(path.dirname(candidate))
      if (!parentReal || !isPathInsideRoot(parentReal, root)) {
        return { ok: false, code: 'OUTSIDE_PROJECT', error: '文件不在当前项目内', root }
      }
      if (lstat.isSymbolicLink()) {
        try {
          const linkTarget = fs.readlinkSync(candidate)
          const resolvedLinkTarget = path.resolve(parentReal, linkTarget)
          const linkBoundary = resolveToolWriteBoundaryPath(resolvedLinkTarget)
          if (!linkBoundary || !isPathInsideRoot(linkBoundary, root)) {
            return { ok: false, code: 'OUTSIDE_PROJECT', error: '文件不在当前项目内', root }
          }
        } catch {
          return { ok: false, code: 'OUTSIDE_PROJECT', error: '文件不在当前项目内', root }
        }
      }
      return { ok: false, code: 'NOT_FOUND', error: '文件已被删除或移走', root }
    }

    if (!isPathInsideRoot(realPath, root)) {
      return { ok: false, code: 'OUTSIDE_PROJECT', error: '文件不在当前项目内', root }
    }

    try {
      const stat = fs.statSync(realPath)
      if (!stat.isFile()) {
        return { ok: false, code: 'NOT_A_FILE', error: '目标路径不是普通文件', root }
      }
      return { ok: true, root, resolvedPath: realPath, stat }
    } catch {
      return { ok: false, code: 'NOT_FOUND', error: '文件已被删除或移走', root }
    }
  }

  // 目标不存在：沿最近存在的祖先解析 realpath，同时识别项目外路径与目录 symlink 越界。
  const boundaryPath = resolveToolWriteBoundaryPath(candidate)
  if (!boundaryPath || !isPathInsideRoot(boundaryPath, root)) {
    return { ok: false, code: 'OUTSIDE_PROJECT', error: '文件不在当前项目内', root }
  }

  if (lstatErrCode === 'ENOTDIR') {
    return { ok: false, code: 'NOT_A_FILE', error: '目标路径不是普通文件', root }
  }

  if (lstatErrCode === 'ENOENT') {
    return {
      ok: false,
      code: 'NOT_FOUND',
      error: '文件已被删除或移走',
      root,
      boundaryPath,
    }
  }

  return { ok: false, code: 'INVALID_PATH', error: '无法访问该文件路径', root }
}
