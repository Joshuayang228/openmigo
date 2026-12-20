export const evidenceObject = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
export function evidenceTime(value: unknown, timezone: string): string {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? new Date(value).toLocaleString('zh-CN', { timeZone: timezone, hour12: false }) : '时间未记录'
}
