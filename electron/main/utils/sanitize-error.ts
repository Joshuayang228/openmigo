/**
 * 错误信息脱敏 — 移除 API Key、JWT、URL 与本机路径后再传给渲染进程
 */
import { redactSensitiveText } from './text-capture'

const URL_PATTERN = /https?:\/\/[^\s"']+/g
const LOCAL_PATH_PATTERN = /(?:[A-Za-z]:\\[^\s"'<>|]+|\/(?:Users|home|var|tmp|private|etc|opt)\/[^\s"'<>|]+)/g

export function sanitizeError(message: string): string {
  return redactSensitiveText(message)
    .replace(URL_PATTERN, (url) => {
      try {
        const u = new URL(url)
        return `${u.protocol}//${u.hostname}/***`
      } catch {
        return '***'
      }
    })
    .replace(LOCAL_PATH_PATTERN, '[LOCAL_PATH]')
}

export function sanitizeErrorFromCatch(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return sanitizeError(raw)
}
