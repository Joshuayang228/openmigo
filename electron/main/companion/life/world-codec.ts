/**
 * 世界状态编解码。
 *
 * 背景：第一版人物世界资产已成为唯一真相，旧占位 world_json 不再具有保留价值。
 * 设计意图：只接受当前 schema；旧版、缺字段或坏 JSON 直接重置为 Role Pack 出厂世界。
 * 关键约束：所有数值和字符串有界；有 world.default.json 时以资产为准，没有该资产时不得编造住所或当前位置。
 */

import { loadRoleWorldDefaults } from '../identity/loader'
import type { CompanionWorldState, RoleWorldInitialState } from '../types'

const WORLD_STATE_SCHEMA_VERSION = 1 as const
const DEFAULT_TZ = 'Asia/Shanghai'
const UNSET_PLACE = '未设定'
const INVENTED_HOMES = new Set([
  '城西小公寓',
  '热闹街区合租',
  '临街工作室合租',
  '靠窗的安静小屋',
  '安静的房间小屋',
  '日常住处',
])
const DEFAULT_RUNTIME: RoleWorldInitialState = {
  mood: 60,
  energy: 70,
  socialNeed: 45,
  currentLocation: UNSET_PLACE,
  locationDetail: '',
  currentActivity: '',
  statusTags: [],
}

/**
 * 清掉旧 codec 写进运行态的未确认住所。
 *
 * 背景：lin / zhou / xia 没有 world.default.json，但旧默认值曾把公寓、合租、小屋和「家」写入 world_json。
 * 设计意图：只回收我们自己编造的那批字符串；用户后来写的居所和生活事件地点保留。
 * 关键约束：有 Role Pack 世界默认时不改写；currentLocation 仅在旧出厂「家」且居所也是编造值时才重置。
 */
function sanitizeInventedWorldState(
  roleId: string,
  world: CompanionWorldState,
): CompanionWorldState {
  if (loadRoleWorldDefaults(roleId)) return world
  const inventedHome = INVENTED_HOMES.has(world.home)
  if (!inventedHome && world.currentLocation !== '家') return world
  return {
    ...world,
    home: inventedHome ? UNSET_PLACE : world.home,
    currentLocation: inventedHome && world.currentLocation === '家' ? UNSET_PLACE : world.currentLocation,
  }
}

function boundedScore(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(100, Math.round(value)))
    : fallback
}

function shortText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function statusTags(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().slice(0, 24))
    .filter(Boolean)
    .slice(0, 8)
}

/**
 * 判定持久化世界态是否属于当前 schema。
 *
 * 背景：第一版明确废弃旧三字段占位数据，不能在读取时暗中迁移成新结构。
 * 设计意图：先做结构门闸，再在返回阶段统一裁剪字段；坏结构直接回到角色默认世界。
 * 关键约束：这里只判断必需字段类型，数组内容和数值范围仍由规范化函数收口。
 */
function isCurrentWorldState(value: unknown): value is CompanionWorldState {
  if (!value || typeof value !== 'object') return false
  const world = value as Record<string, unknown>
  return world.schemaVersion === WORLD_STATE_SCHEMA_VERSION
    && typeof world.home === 'string'
    && typeof world.timezone === 'string'
    && typeof world.situation === 'string'
    && typeof world.mood === 'number'
    && typeof world.energy === 'number'
    && typeof world.socialNeed === 'number'
    && typeof world.currentLocation === 'string'
    && typeof world.locationDetail === 'string'
    && typeof world.currentActivity === 'string'
    && Array.isArray(world.statusTags)
    && typeof world.updatedAt === 'number'
    && Number.isFinite(world.updatedAt)
}

// 共创发布与已安装世界首次激活都可能只有部分初态。共用运行时边界，保留显式的零值和地点。
export function normalizeWorldInitialState(value: unknown, initialLocation: string): RoleWorldInitialState {
  const initialState = value && typeof value === 'object' ? value as Partial<RoleWorldInitialState> : {}
  const currentLocation = shortText(initialState.currentLocation, 40) || shortText(initialLocation, 40) || UNSET_PLACE
  return {
    mood: boundedScore(initialState.mood, DEFAULT_RUNTIME.mood),
    energy: boundedScore(initialState.energy, DEFAULT_RUNTIME.energy),
    socialNeed: boundedScore(initialState.socialNeed, DEFAULT_RUNTIME.socialNeed),
    currentLocation,
    locationDetail: shortText(initialState.locationDetail, 80),
    currentActivity: shortText(initialState.currentActivity, 80),
    statusTags: statusTags(initialState.statusTags),
  }
}

export function defaultWorldState(roleId: string, universeId?: string): CompanionWorldState {
  const defaults = loadRoleWorldDefaults(roleId, universeId)
  if (!defaults) {
    return {
      schemaVersion: WORLD_STATE_SCHEMA_VERSION,
      home: UNSET_PLACE,
      timezone: DEFAULT_TZ,
      situation: '',
      ...DEFAULT_RUNTIME,
      updatedAt: 0,
    }
  }
  // 背景：用户共创发布或手工导入的 world.default.json 可能省略 initialState / home.shortName / timezone，
  // 首次切换世界观时 resumeRole 会触发 defaultWorldState，若直接解引用会抛 TypeError 导致整笔切换事务回滚。
  // 设计意图：对缺省或部分字段平滑回退到 DEFAULT_RUNTIME 与安全默认值，完整资产原样保留。
  // 关键约束：绝不编造虚构住所名；缺失 home.shortName 时统一回退 UNSET_PLACE。
  const home = shortText(defaults.home?.shortName, 40) || UNSET_PLACE
  const timezone = shortText(defaults.timezone, 64) || DEFAULT_TZ
  return {
    schemaVersion: WORLD_STATE_SCHEMA_VERSION,
    home,
    timezone,
    situation: '',
    ...normalizeWorldInitialState(defaults.initialState, shortText(defaults.initialLocation, 40) || home),
    updatedAt: 0,
  }
}

export function parseWorldJson(
  raw: string | null | undefined,
  roleId: string,
): CompanionWorldState {
  if (!raw?.trim()) return defaultWorldState(roleId)
  try {
    const obj = JSON.parse(raw) as unknown
    if (!isCurrentWorldState(obj)) return defaultWorldState(roleId)
    return sanitizeInventedWorldState(roleId, {
      schemaVersion: WORLD_STATE_SCHEMA_VERSION,
      home: shortText(obj.home, 40),
      timezone: shortText(obj.timezone, 64),
      situation: shortText(obj.situation, 80),
      mood: boundedScore(obj.mood, 0),
      energy: boundedScore(obj.energy, 0),
      socialNeed: boundedScore(obj.socialNeed, 0),
      currentLocation: shortText(obj.currentLocation, 40),
      locationDetail: shortText(obj.locationDetail, 80),
      currentActivity: shortText(obj.currentActivity, 80),
      statusTags: statusTags(obj.statusTags),
      updatedAt: obj.updatedAt,
    })
  } catch {
    return defaultWorldState(roleId)
  }
}

/**
 * 将世界运行态格式化为 L2 分档语义切片。
 *
 * 背景：过去直接拼接 `精力82/100；心情75/100`，导致后台心跳 1 点微抖动就会破坏 Delta-Only 去重并整块重发。
 * 设计意图：心情、精力、社交需求统一转为粗粒度语义分档，只有地点/活动改变或跨档变化时才触发新一轮增量刷新。
 * 关键约束：纯函数无副作用；不暴露原始数值，避免模型照念分数。
 */
export function formatWorldSliceForPrompt(world: CompanionWorldState): string {
  const bits: string[] = []
  if (world.home) bits.push(`居所${world.home}`)
  if (world.timezone) bits.push(`时区${world.timezone}`)
  if (world.currentLocation) {
    bits.push(`当前地点${world.currentLocation}${world.locationDetail ? `（${world.locationDetail}）` : ''}`)
  }
  if (world.currentActivity) bits.push(`正在${world.currentActivity}`)
  bits.push(`心情${narrativeMood(world.mood)}；${narrativeEnergy(world.energy)}；${narrativeSocialNeed(world.socialNeed)}`)
  if (world.statusTags.length > 0) bits.push(`状态${world.statusTags.join('、')}`)
  if (world.situation) bits.push(`近况${world.situation}`)
  return bits.join(' · ')
}

export function narrativeMood(score: number): string {
  if (score >= 80) return '明亮有劲'
  if (score >= 65) return '轻快稳定'
  if (score >= 45) return '平静'
  if (score >= 25) return '有些低落或疲惫'
  return '明显沉重，需要放慢节奏'
}

function narrativeEnergy(score: number): string {
  if (score >= 75) return '精力充沛'
  if (score >= 45) return '精力正常'
  if (score >= 20) return '有点累'
  return '很困疲惫'
}

function narrativeSocialNeed(score: number): string {
  if (score >= 70) return '很想找人聊聊'
  if (score >= 35) return '愿意聊两句'
  return '偏想静一静'
}
