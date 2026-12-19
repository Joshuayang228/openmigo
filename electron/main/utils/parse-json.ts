/**
 * SQLite 与本地资产中的 JSON 可能被旧版本或中断写入破坏。统一转换为用户可理解的领域错误，
 * 不把原始解析器信息、路径或存储内容泄露到 IPC / 日志边界。
 */
export function parseStoredJson<T>(value: unknown, errorMessage = '本地持久化数据损坏。'): T {
  try {
    return JSON.parse(String(value)) as T
  } catch {
    throw new Error(errorMessage)
  }
}
