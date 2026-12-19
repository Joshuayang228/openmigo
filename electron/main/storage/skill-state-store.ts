import { getDatabase } from './database'
import { ensureTable } from './settings-store'

const KEY = 'skillDisabledNames'

/**
 * 背景：启停是用户本机状态，不应修改内置 SKILL.md 或生产资产指纹。
 * 设计意图：复用 settings 表存储独立键，不引入第二套数据库或旧数据迁移。
 * 关键约束：损坏状态拒绝加载；不能把解析失败解释为全部启用。
 */
export async function loadDisabledSkills(): Promise<Set<string>> {
  await ensureTable()
  const db = await getDatabase()
  const value = db.exec('SELECT value FROM settings WHERE key = ?', [KEY])[0]?.values[0]?.[0]
  if (value === undefined) return new Set()
  let parsed: unknown
  try {
    parsed = JSON.parse(String(value))
  } catch {
    throw new Error('Skill 启停状态无效，请检查本机数据。')
  }
  if (!Array.isArray(parsed) || parsed.length > 10000 || parsed.some((name) => typeof name !== 'string' || name.length > 64)) {
    throw new Error('Skill 启停状态无效，请检查本机数据。')
  }
  return new Set(parsed)
}

/**
 * Skill 注册表串行提交启停状态。单条 SQLite 写入失败会自动回滚，
 * 因此只在 SQL 成功返回后由调用方发布运行态，避免反写覆盖原值。
 */
export async function saveDisabledSkills(names: ReadonlySet<string>): Promise<void> {
  await ensureTable()
  const db = await getDatabase()
  db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [KEY, JSON.stringify([...names])])
}
