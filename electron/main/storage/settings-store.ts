import { SPEECH_DEFAULT_SETTINGS } from '../../../src/shared/speech'
import { safeStorage } from 'electron'
import { getDatabase, getInitializedDatabase } from './database'
import { assertEncryptionPersisted, ensureEncryptionPersisted } from './encryption-persistence'
import { createLogger } from '../utils/logger'
import { invalidateCompanionLifecycle } from '../utils/companion-lifecycle'
import type { ModelConfigurationInput } from '../../../src/shared/types'
import { DEFAULT_CHAT_DISPLAY_PREFERENCES_JSON } from '../../../src/shared/chat-display'
import type { Database } from 'sql.js'

const log = createLogger('SettingsStore')
const modelConfigurationListeners = new Set<() => void | Promise<void>>()

export function subscribeModelConfigurationCommitted(listener: () => void | Promise<void>): () => void {
  modelConfigurationListeners.add(listener)
  return () => { modelConfigurationListeners.delete(listener) }
}

/**
 * 背景：配置保存及备份导入成功后，派生索引需要读取新身份，不能继续等待记忆被编辑。
 * 意图：存储只发布无凭据的提交通知，由上层服务订阅，不反向 import 记忆或模型模块。
 * 约束：仅在整次持久化成功后调用；监听失败不反转已成功的保存，通知不等待网络。
 */
export function publishModelConfigurationCommitted(keys: readonly string[]): void {
  if (!keys.some(key => key === 'modelConnections' || key === 'modelRoutes')) return
  for (const listener of [...modelConfigurationListeners]) {
    try {
      void Promise.resolve(listener()).catch(() => log.warn('Model configuration observer failed'))
    } catch { log.warn('Model configuration observer failed') }
  }
}

const companionSelectionListeners = new Set<() => void | Promise<void>>()

export function subscribeCompanionSelectionCommitted(listener: () => void | Promise<void>): () => void {
  companionSelectionListeners.add(listener)
  return () => { companionSelectionListeners.delete(listener) }
}

export function publishCompanionSelectionCommitted(keys: readonly string[]): void {
  if (!keys.some(key => key === 'activeRoleId' || key === 'universeId')) return
  invalidateCompanionLifecycle()
  for (const listener of [...companionSelectionListeners]) {
    try {
      void Promise.resolve(listener()).catch(() => log.warn('Companion selection observer failed'))
    } catch { log.warn('Companion selection observer failed') }
  }
}

const ENCRYPTED_KEYS = new Set<keyof AppSettings>(['llmApiKey', 'mcpServers', 'mcpOAuthTokens', 'modelConnections', 'webSearchApiKey'])
const ENCRYPTED_VALUE_PREFIX = 'enc:v1:'
/**
 * 伙伴世界选择键在显式落盘为空串时必须保留空值，不能被静默替换成默认角色/默认世界。
 *
 * 背景：`getSetting` 过去把所有空串值都回退为 `getDefaults()[key]`，导致数据库显式写入
 * `universeId='   '` 且 `activeRoleId=''` 时，`universeId` 按空白保留而 `activeRoleId` 被回填成 `'luffy'`，
 * 在跨世界重名角色场景触发伪冲突且无法通过只读读取区分「未配置」与「已选默认」。
 * 设计意图：键不存在于 settings 表时仍沿用 `getDefaults()`；一旦行已存在且值为空串，
 * 对 `activeRoleId` / `universeId` 按原值返回，由上层作用域解析器统一按默认世界观回退而不污染配置。
 * 关键约束：不改变其他设置项（如加密凭据解密失败、JSON 数组/枚举键）的空串回退语义。
 */
const PRESERVE_EMPTY_STORED_KEYS = new Set<keyof AppSettings>(['activeRoleId', 'universeId'])
export const MAX_SETTING_VALUE_LENGTH = 1_000_000

export async function ensureSettingsEncryption(keys: readonly string[]): Promise<void> {
  if (keys.some(key => ENCRYPTED_KEYS.has(key as keyof AppSettings))) await ensureEncryptionPersisted()
}

function encrypt(value: string): string {
  if (!value) return value
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('系统安全存储不可用，无法安全保存敏感设置')
  }
  assertEncryptionPersisted()
  return ENCRYPTED_VALUE_PREFIX + safeStorage.encryptString(value).toString('base64')
}

function decryptPayload(encoded: string): string | null {
  if (!encoded || !safeStorage.isEncryptionAvailable()) return null
  try {
    return safeStorage.decryptString(Buffer.from(encoded, 'base64'))
  } catch {
    return null
  }
}

/**
 * 解码敏感设置并迁移旧格式。
 *
 * 背景：旧版本既出现过明文 API Key / MCP JSON，也出现过没有格式前缀的 safeStorage
 * base64；若解密失败后直接返回原字符串，会把旧明文继续留在 SQLite，甚至把损坏密文
 * 当作 API Key 交给 Provider。
 * 设计意图：新密文统一使用 `enc:v1:` 包络；旧密文先尝试解密，失败则按旧明文迁移。
 * 关键约束：带新前缀的值解密失败必须 fail-closed，不能回退为原文。
 */
export function decodeStoredSetting(
  key: keyof AppSettings,
  stored: string,
): { value: string; migratedValue?: string } {
  if (!stored || !safeStorage.isEncryptionAvailable()) return { value: '' }

  if (stored.startsWith(ENCRYPTED_VALUE_PREFIX)) {
    return { value: decryptPayload(stored.slice(ENCRYPTED_VALUE_PREFIX.length)) ?? '' }
  }

  if (key === 'mcpServers' && stored.trimStart().startsWith('[')) {
    return { value: stored, migratedValue: encrypt(stored) }
  }

  const legacyCipher = decryptPayload(stored)
  if (legacyCipher !== null) {
    return { value: legacyCipher, migratedValue: encrypt(legacyCipher) }
  }

  return { value: stored, migratedValue: encrypt(stored) }
}

export const __test = { ENCRYPTED_VALUE_PREFIX }

export interface AppSettings {
  llmApiKey: string
  llmBaseUrl: string
  llmModel: string
  llmTemperature: string
  llmTopP: string
  llmMaxTokens: string
  /** 是否启用主对话自定义生成参数（true | false）；关闭时保留已填草稿并沿用模型默认 */
  llmGenerationParamsEnabled: string
  /** 是否启用主对话自定义思考强度（true | false）；关闭时沿用模型默认 */
  llmThinkingEffortEnabled: string
  /** 主对话默认思考强度：off | low | medium | high | max */
  llmThinkingEffort: string
  /** 对话显示七项独立偏好 JSON（沉浸 / 标准 / 专业三预设由此派生） */
  chatDisplayPreferences: string
  systemPrompt: string
  /** 当前活跃主角（Companion Role Pack id） */
  activeRoleId: string
  /** 当前宇宙 id，默认 default */
  universeId: string
  /** JSON string — McpServerConfig[] */
  mcpServers: string
  /** JSON string — Record<serverId, PersistedMcpOAuthRecord>（仅主进程 safeStorage 读写，Renderer 不可见） */
  mcpOAuthTokens: string
  /** 对话页审批模式：auto | confirm-all | plan-first | full-access（并推导有效沙箱） */
  executionMode: string
  /**
   * 用户专家度（M30-G3）：auto | novice | intermediate | expert | unknown
   * auto/空 = 启发式；显式值覆盖解释粒度。
   */
  userExpertiseLevel: string
  /** 辅助任务模型（标题/画像/压缩摘要，留空则沿用主模型） */
  auxModel: string
  /** 会话级 Token 预算（0 = 无限制） */
  sessionTokenBudget: string
  /** 日级 Token 预算（0 = 无限制） */
  dailyTokenBudget: string
  /** 当前项目目录路径 */
  currentProject: string
  /** 最近使用的项目目录列表（JSON 字符串） */
  recentProjects: string
  /** 自定义权限规则 JSON（PermissionRule[]），启动时 loadRules */
  permissionRules: string
  /** 成长核冷启动时钟（按 role 分桶）：JSON Record<roleId, ms>；空对象=尚未开始 */
  companionGrowthStartedAtByRole: string
  /** 关系里程碑（按 role）：JSON Record<roleId, MilestoneKind[]>（M30-G1） */
  companionMilestonesByRole: string
  /** 上次记忆做梦整理（Dream Consolidation）时间戳 ms */
  memoryDreamLastConsolidatedAt: string
  /** 新 Moment 应用内轻提示是否静音（M31-G1）：true|false */
  companionMomentTipsMuted: string
  /** 上次 Moment 轻提示时间戳 ms（M31-G1 冷却） */
  companionMomentTipsLastAt: string
  /** 勿扰开始小时 0–23（M31-G2），默认 22；与 end 相等=关闭勿扰 */
  companionMomentTipsQuietStart: string
  /** 勿扰结束小时 0–23（M31-G2），默认 8；可跨午夜 */
  companionMomentTipsQuietEnd: string
  /** 每日最多生活轻提示条数（M31-G2），默认 3；0=不限 */
  companionMomentTipsMaxPerDay: string
  /** 当日计数 JSON：{ day: YYYY-MM-DD, count: number }（M31-G2） */
  companionMomentTipsDayStats: string
  /** 朋友圈自动更新节奏：manual | low | regular */
  companionMomentCadence: string
  /** 朋友圈可见范围：always | three_days | private */
  companionMomentVisibility: string
  companionChatBackdropEnabled: string
  companionChatBackdropOpacity: string
  /** 自动发布每日上限，字符串数字，默认 3 */
  companionMomentMaxPerDay: string
  /** 自动发布最短间隔分钟，字符串数字，默认 240 */
  companionMomentCooldownMinutes: string
  /** 自动发布勿扰开始小时 0–23，默认 23 */
  companionMomentPostingQuietStart: string
  /** 自动发布勿扰结束小时 0–23，默认 7 */
  companionMomentPostingQuietEnd: string
  /** 自动配图偏好：never | existing */
  companionMomentImagePolicy: string
  /** 自动生图每日上限，字符串数字，默认 1 */
  companionMomentImageMaxPerDay: string
  companionMomentInteractionPolicy: string
  /** 定时主动问候开关（M31-G3 / L4）：默认 false */
  companionProactiveGreetingEnabled: string
  /** 上次主动问候本地日 YYYY-MM-DD（M31-G3） */
  companionProactiveGreetingLastDay: string
  /** 伙伴后台自主生活总开关（true | false）；false 时 LifeEngine 零 LLM 调用 */
  companionAutonomousLifeEnabled: string
  /** 新用户冷启后台生活授权选择：''（未选择）| 'enabled' | 'paused' */
  companionAutonomousLifeDecision: string
  /** 伙伴世界每日后台辅助模型调用上限（字符串整数，默认 5） */
  companionWorldDailyAuxBudget: string
  /** 48h 一次性用户近期挂念回响映射（JSON） */
  companionUserCareEchoes: string
  /** 联网搜索服务商：tavily | bocha | brave | serper */
  webSearchProvider: string
  /** 联网搜索 API Key（经 safeStorage 加密存储，Renderer 仅可见是否已配置） */
  webSearchApiKey: string
  /**
   * 已废弃的 Chat 内 Debug 旧键（M32-G7）：true|false。
   * 为兼容既有设置导出而保留；当前 Debug 统一由全页 DevPanel 承载，不再读取此键。
   */
  conversationDebugMode: string
  /** 普通模式隐藏 Debug / Playground；仅由关于页显式开启。 */
  developerMode: string
  /**
   * 模型能力探测缓存（Playground「模型测试」写入）：
   * JSON Record<`${baseUrl}|${model}`, { thinkingDisable, probedAt?, note? }>
   */
  llmCapabilityCache: string
  /** JSON ModelConnectionProfile[]；为空时沿用旧单连接字段。 */
  modelConnections: string
  /** JSON ModelRouteProfile[]；为空时由旧主/辅助字段生成默认路由。 */
  modelRoutes: string
  /** 应用图标自定义覆盖：空=跟随当前激活伙伴头像；asset:<relPath> | file:<absPath> */
  appIconOverride: string
  /** 系统托盘悬停文案自定义覆盖：空=跟随当前伙伴名称 */
  appIconTooltip: string
  /** 关闭主窗口时最小化到系统托盘（true）或直接退出应用（false） */
  closeToTray: string
  /** 登录系统时开机自启动（true | false） */
  autoStartOnLogin: string
  /** 发送消息快捷键：enter（Enter 发送 / Shift+Enter 换行）| ctrl-enter（Ctrl+Enter 发送） */
  sendShortcut: string
  /** 全局唤出窗口快捷键（任意合法 Accelerator 或 off） */
  globalWakeShortcut: string
  /** 应用内自定义快捷键覆盖 JSON（键为 AppShortcutId，值为 Accelerator 或 off） */
  customShortcuts: string
  /** 本地应用健康监测开关（true | false）；默认开启，关闭立即清空内存样本 */
  appHealthMonitoringEnabled: string
  /** 严重卡顿恢复后的伙伴主动轻提示开关（true | false）；默认开启且独立可关，受既有静音/勿扰/每日额度制约 */
  appHealthProactiveTipsEnabled: string
  /** macOS Rosetta 误装启动轻提示已关闭的应用版本号（空串表示未关闭；同版本重启不再打扰，升级后自动恢复） */
  macArchPromptDismissedVersion: string
  /** DeepSeek 语音绑定的官方模型连接 ID（只存 ID，不存密钥；切换聊天模型不改变此项） */
  speechConnectionId: string
  /** 语音输入总开关（true | false）；默认关闭 */
  speechInputEnabled: string
  /** 语音输入转写模式：segmented（边说边转，默认）| whole（结束后转写） */
  speechInputMode: string
  /** 语音输入「结束后转写」首次云端上传与计费知情授权（true | false）；不可替代分段授权 */
  speechInputCloudConsent: string
  /** 语音输入「边说边转」独立分段上传与按段计费知情授权（true | false）；取消后不再发起分段 ASR 请求 */
  speechInputSegmentedConsent: string
  /** 伙伴朗读方式：system（默认系统朗读）| deepseek（DeepSeek 云端）| off（关闭） */
  speechTtsMode: string
  /** 云端朗读 / 试听首次计费知情授权（true | false）；取消后不再发起 TTS 请求 */
  speechTtsCloudConsent: string
  /** 新伙伴回复自动朗读开关（true | false）；默认关闭 */
  speechAutoReadEnabled: string
  /** 自动朗读持续计费知情授权（true | false）；须与开关同时为 true 才允许自动朗读 */
  speechAutoReadConsent: string
  /** DeepSeek 默认伙伴音色：stella（海星）| tide（暗潮） */
  speechDefaultVoice: string
  /** 按伙伴覆盖的 DeepSeek 音色映射 JSON（Record<roleId, 'stella' | 'tide'>） */
  speechVoiceByRole: string
}

export function isAppSettingKey(key: string): key is keyof AppSettings {
  return Object.prototype.hasOwnProperty.call(getDefaults(), key)
}

function getDefaults(): AppSettings {
  return {
    llmApiKey: process.env.LLM_API_KEY || '',
    llmBaseUrl: process.env.LLM_BASE_URL || 'https://api.openai.com/v1',
    llmModel: process.env.LLM_MODEL || 'gpt-4o',
    llmTemperature: '0.7',
    llmTopP: '1',
    llmMaxTokens: '',
    llmGenerationParamsEnabled: 'false',
    llmThinkingEffortEnabled: 'false',
    llmThinkingEffort: 'medium',
    chatDisplayPreferences: DEFAULT_CHAT_DISPLAY_PREFERENCES_JSON,
    systemPrompt: '',
    activeRoleId: 'luffy',
    universeId: 'default',
    mcpServers: '[]',
    mcpOAuthTokens: '{}',
    executionMode: 'auto',
    userExpertiseLevel: 'auto',
    auxModel: '',
    sessionTokenBudget: '0',
    dailyTokenBudget: '0',
    currentProject: '',
    recentProjects: '[]',
    permissionRules: '[]',
    companionGrowthStartedAtByRole: '{}',
    companionMilestonesByRole: '{}',
    memoryDreamLastConsolidatedAt: '',
    companionMomentTipsMuted: 'false',
    companionMomentTipsLastAt: '',
    companionMomentTipsQuietStart: '22',
    companionMomentTipsQuietEnd: '8',
    companionMomentTipsMaxPerDay: '3',
    companionMomentTipsDayStats: '',
    companionMomentCadence: 'regular',
    companionMomentVisibility: 'ai',
    companionChatBackdropEnabled: 'true',
    companionChatBackdropOpacity: '12',
    companionMomentMaxPerDay: '1',
    companionMomentCooldownMinutes: '720',
    companionMomentPostingQuietStart: '23',
    companionMomentPostingQuietEnd: '8',
    companionMomentImagePolicy: 'never',
    companionMomentImageMaxPerDay: '1',
    companionMomentInteractionPolicy: 'occasional',
    companionProactiveGreetingEnabled: 'false',
    companionProactiveGreetingLastDay: '',
    companionAutonomousLifeEnabled: 'true',
    companionAutonomousLifeDecision: '',
    companionWorldDailyAuxBudget: '5',
    companionUserCareEchoes: '',
    webSearchProvider: 'tavily',
    webSearchApiKey: '',
    conversationDebugMode: 'false',
    developerMode: 'false',
    llmCapabilityCache: '{}',
    modelConnections: '[]',
    modelRoutes: '[]',
    appIconOverride: '',
    appIconTooltip: '',
    closeToTray: 'true',
    autoStartOnLogin: 'false',
    sendShortcut: 'enter',
    globalWakeShortcut: 'CommandOrControl+Shift+A',
    customShortcuts: '{}',
    // 正式设置开关已回流至「关于 OpenMigo」，按施工合同默认开启，关闭即清空样本且主动提醒独立可关。
    appHealthMonitoringEnabled: 'true',
    appHealthProactiveTipsEnabled: 'true',
    macArchPromptDismissedVersion: '',
    ...SPEECH_DEFAULT_SETTINGS,
  }
}

export async function ensureTable(): Promise<void> {
  const db = await getDatabase()
  db.run(`
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `)
  // 破坏性重置：旧 personaId 键直接删除，不做映射兼容
  db.run(`DELETE FROM settings WHERE key = 'personaId'`)
  db.run(`DELETE FROM settings WHERE key = 'companionResponseNote'`)
}

export async function getSetting<K extends keyof AppSettings>(key: K): Promise<AppSettings[K]> {
  await ensureTable()
  const db = await getDatabase()
  const stmt = db.prepare('SELECT value FROM settings WHERE key = ?')
  stmt.bind([key])

  if (stmt.step()) {
    const row = stmt.getAsObject() as { value: string }
    stmt.free()
    let val = row.value
    if (val && ENCRYPTED_KEYS.has(key)) {
      const decoded = decodeStoredSetting(key, val)
      val = decoded.value
      if (decoded.migratedValue) {
        db.run('UPDATE settings SET value = ? WHERE key = ?', [decoded.migratedValue, key])
      }
    }
    const defaults = getDefaults()
    if (val === '' && PRESERVE_EMPTY_STORED_KEYS.has(key)) {
      return '' as AppSettings[K]
    }
    return (val !== '' ? val : defaults[key]) as AppSettings[K]
  }

  stmt.free()
  return getDefaults()[key]
}

export async function isActiveRole(roleId: string): Promise<boolean> {
  const activeRoleId = (await getSetting('activeRoleId')).trim()
  return !activeRoleId || activeRoleId === roleId
}

export async function setSetting<K extends keyof AppSettings>(
  key: K,
  value: AppSettings[K],
): Promise<void> {
  if (value) await ensureSettingsEncryption([key])
  const prepared = prepareSettingWrite(key, value)
  await ensureTable()
  const db = await getDatabase()
  try {
    writePreparedSetting(db, prepared)
  } catch (error) {
    if (key !== 'modelConnections' && key !== 'modelRoutes') throw error
    throw new Error('模型配置保存失败，原配置已保留，请重试')
  }
  publishModelConfigurationCommitted([key])
  publishCompanionSelectionCommitted([key])
  log.info(`Setting updated: ${key}`)
}

/**
 * 背景：备份不能在写入其他表后才发现密钥加密失败。
 * 意图：普通保存与批量导入共用准备逻辑，不复制校验或密文格式。
 * 约束：此函数不写库，prepared 值只供主进程同步提交，不向 Renderer 暴露。
 */
export function prepareSettingWrite<K extends keyof AppSettings>(key: K, value: AppSettings[K]) {
  if (!isAppSettingKey(String(key))) throw new Error('无效的设置项')
  if (typeof value !== 'string' || value.length > MAX_SETTING_VALUE_LENGTH) {
    throw new Error('设置值无效或超出长度限制')
  }
  const stored = ENCRYPTED_KEYS.has(key) && value ? encrypt(String(value)) : String(value)
  return { key, stored }
}

export function writePreparedSetting(db: Database, { key, stored }: ReturnType<typeof prepareSettingWrite>): void {
  const existing = db.prepare('SELECT 1 FROM settings WHERE key = ?')
  existing.bind([key])
  const exists = existing.step()
  existing.free()

  if (exists) {
    db.run('UPDATE settings SET value = ? WHERE key = ?', [stored, key])
  } else {
    db.run('INSERT INTO settings (key, value) VALUES (?, ?)', [key, stored])
  }
}

/**
 * 背景：模型连接与用途路由分开写盘会在失败时留下半套配置。
 * 设计意图：使用同步 SAVEPOINT 保证两键原子写入，允许嵌套事务。
 * 关键约束：密文先准备，释放保存点前不 await、不发布配置变更。
 */
export async function saveModelConfiguration(input: ModelConfigurationInput): Promise<void> {
  if ([input.connections, input.routes].some((value) => typeof value !== 'string' || value.length > MAX_SETTING_VALUE_LENGTH)) {
    throw new Error('模型配置无效或超出长度限制')
  }
  if (input.connections) await ensureSettingsEncryption(['modelConnections'])
  const values = [encrypt(input.connections), input.routes]
  await ensureTable()
  const db = await getDatabase()
  const keys = ['modelConnections', 'modelRoutes'] as const
  db.run('SAVEPOINT model_configuration')
  try {
    keys.forEach((key, index) => db.run(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, values[index]],
    ))
    db.run('RELEASE SAVEPOINT model_configuration')
  } catch {
    try {
      db.run('ROLLBACK TO SAVEPOINT model_configuration')
      db.run('RELEASE SAVEPOINT model_configuration')
    } catch {
      log.error('Model configuration rollback failed')
      throw new Error('模型配置恢复失败，请重启应用后重试')
    }
    throw new Error('模型配置保存失败，原配置已保留，请重试')
  }
  publishModelConfigurationCommitted(keys)
}

export async function getAllSettings(): Promise<AppSettings> {
  await ensureTable()
  const db = await getDatabase()
  const stmt = db.prepare('SELECT key, value FROM settings')

  const result = { ...getDefaults() }
  const migrations: Array<{ key: keyof AppSettings; value: string }> = []
  while (stmt.step()) {
    const row = stmt.getAsObject() as { key: string; value: string }
    if (row.key in result && (row.value !== '' || PRESERVE_EMPTY_STORED_KEYS.has(row.key as keyof AppSettings))) {
      const key = row.key as keyof AppSettings
      let val = row.value
      if (val && ENCRYPTED_KEYS.has(key)) {
        const decoded = decodeStoredSetting(key, val)
        val = decoded.value
        if (decoded.migratedValue) migrations.push({ key, value: decoded.migratedValue })
      }
      ;(result as Record<string, string>)[row.key] = val
    }
  }
  stmt.free()
  for (const migration of migrations) {
    db.run('UPDATE settings SET value = ? WHERE key = ?', [migration.value, migration.key])
  }
  return result
}

/** 背景：设置的普通读取可迁移旧密文，Debug 浏览不应触发这类写入。
 * 意图：仅从已打开实例读取并解码，不调用初始化或加密迁移。
 * 关键约束：新包络解密失败仍关闭凭据；返回值仅供主进程诊断，不可直接传给 Renderer。
 */
export function getAllSettingsReadOnly(): AppSettings {
  const db = getInitializedDatabase()
  if (!db) throw new Error('设置存储尚未就绪')
  const exists = db.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'settings'")
  const result = { ...getDefaults() }
  if (!exists.length) return result
  const stmt = db.prepare('SELECT key, value FROM settings')
  try {
    while (stmt.step()) {
      const row = stmt.getAsObject() as { key: string; value: string }
      if (!(row.key in result) || (!row.value && !PRESERVE_EMPTY_STORED_KEYS.has(row.key as keyof AppSettings))) continue
      const key = row.key as keyof AppSettings
      let value = row.value
      if (ENCRYPTED_KEYS.has(key)) {
        if (!safeStorage.isEncryptionAvailable()) value = ''
        else if (value.startsWith(ENCRYPTED_VALUE_PREFIX)) value = decryptPayload(value.slice(ENCRYPTED_VALUE_PREFIX.length)) ?? ''
        else value = decryptPayload(value) ?? value
      }
      ;(result as Record<string, string>)[row.key] = value
    }
  } finally { stmt.free() }
  return result
}
