import { normalizeWorldInitialState } from '../life/world-codec'
import { app } from 'electron'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { getExecutionSignal } from '../../utils/execution-cancellation'
import { invalidateRoleLifePresetsCache } from '../identity/life-presets'

type CharacterDraftStatus = 'draft' | 'review'
export type CharacterDraftSection =
  | 'identity'
  | 'voice'
  | 'world'
  | 'relationships'
  | 'appearance'
  | 'behaviors'
  | 'materials'
  | 'dramaturgy'
  | 'decisionRules'
  | 'continuity'
  | 'firstContact'
  | 'evidence'
  | 'canon'
  | 'externalEvidence'
  | 'profileJson'
  | 'worldDefaultsJson'
  | 'lifePresetsJson'
  | 'scenesJson'
  | 'behaviorsJson'
  | 'castJson'
  | 'avatarImageId'
  | 'refSheetImageId'
  | 'themeColor'
  | 'asideStyle'

export interface CharacterDraft {
  id: string
  universeId: string
  title: string
  roleId: string
  roleName: string
  status: CharacterDraftStatus
  sections: Partial<Record<CharacterDraftSection, string>>
  createdAt: number
  updatedAt: number
}

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,47}$/
const JSON_OBJECT_SECTIONS = new Set<CharacterDraftSection>([
  'profileJson', 'worldDefaultsJson', 'lifePresetsJson', 'scenesJson', 'behaviorsJson',
])
const JSON_ARRAY_SECTIONS = new Set<CharacterDraftSection>(['castJson'])
const MAX_TEXT = 50_000
const SECTIONS = new Set<CharacterDraftSection>([
  'identity', 'voice', 'world', 'relationships', 'appearance', 'behaviors', 'materials',
  'dramaturgy', 'decisionRules', 'continuity', 'firstContact', 'evidence', 'canon', 'externalEvidence',
  'profileJson', 'worldDefaultsJson', 'lifePresetsJson', 'scenesJson', 'behaviorsJson', 'castJson',
  'avatarImageId', 'refSheetImageId', 'themeColor', 'asideStyle',
])

function draftsRoot(): string {
  try { return join(app.getPath('userData'), 'character-drafts') } catch { return join(process.cwd(), '.agent-data', 'character-drafts') }
}

function universesRoot(): string {
  try { return join(app.getPath('userData'), 'universes') } catch { return join(process.cwd(), '.agent-data', 'universes') }
}

function companionImagesRoot(): string {
  try { return join(app.getPath('userData'), 'companion-media', 'images') } catch { return join(process.cwd(), '.agent-data', 'companion-media', 'images') }
}

function assertId(value: string, label: string): string {
  const normalized = value.trim().toLowerCase()
  if (!ID_PATTERN.test(normalized)) throw new Error(`${label} 格式无效（需为 2–48 位小写字母、数字、连字符或下划线）。`)
  return normalized
}

function slugifyId(raw: string, fallback: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
  return cleaned.length >= 2 ? cleaned : fallback
}

function assertText(value: string, label: string, max = MAX_TEXT): string {
  const normalized = value.trim()
  if (!normalized || normalized.length > max) throw new Error(`${label}不能为空且不能超过 ${max} 字。`)
  return normalized
}

function tryParseJsonObject(raw?: string): Record<string, unknown> | null {
  if (!raw?.trim()) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

function tryParseJsonArray(raw?: string): unknown[] | null {
  if (!raw?.trim()) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function draftPath(id: string): string { return join(draftsRoot(), `${id}.json`) }

async function writeDraft(draft: CharacterDraft): Promise<void> {
  const signal = getExecutionSignal()
  signal?.throwIfAborted()
  const root = draftsRoot()
  await mkdir(root, { recursive: true })
  const temporary = `${draftPath(draft.id)}.tmp-${process.pid}-${Date.now()}`
  try {
    await writeFile(temporary, JSON.stringify(draft, null, 2), { encoding: 'utf8', signal })
    signal?.throwIfAborted()
    await rename(temporary, draftPath(draft.id))
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

export async function readCharacterDraft(id: string): Promise<CharacterDraft | null> {
  const normalized = assertId(id, '草稿标识')
  try {
    const value = JSON.parse(await readFile(draftPath(normalized), 'utf8')) as CharacterDraft
    if (value.id !== normalized || !value.sections || typeof value.sections !== 'object') return null
    return value
  } catch { return null }
}

export async function listCharacterDrafts(): Promise<CharacterDraft[]> {
  try {
    const entries = await readdir(draftsRoot(), { withFileTypes: true })
    const drafts = await Promise.all(entries.filter(entry => entry.isFile() && entry.name.endsWith('.json')).map(entry => readCharacterDraft(entry.name.slice(0, -5))))
    return drafts.filter((draft): draft is CharacterDraft => Boolean(draft)).sort((a, b) => b.updatedAt - a.updatedAt)
  } catch { return [] }
}

interface DraftCastMemberSpec {
  id: string
  name: string
  description: string
  voice?: string
  protectedPrompt?: string
  origin?: string
  occupation?: string
  appearance?: string
  avatarImageId?: string
  refSheetImageId?: string
  relationType?: string
  relationNote?: string
  arc?: { bond: string; friction: string; repair: string; growthSignal?: string }
}

function normalizeCastSpecs(raw?: string): DraftCastMemberSpec[] {
  const arr = tryParseJsonArray(raw)
  if (!arr) return []
  const out: DraftCastMemberSpec[] = []
  for (const item of arr.slice(0, 6)) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const rawId = typeof rec.id === 'string' ? rec.id.trim().toLowerCase() : ''
    const id = ID_PATTERN.test(rawId) ? rawId : ''
    const name = typeof rec.name === 'string' ? rec.name.trim() : ''
    if (!id || !name) continue
    const avatarImageId = typeof rec.avatarImageId === 'string' && /^[a-f0-9]{64}$/.test(rec.avatarImageId.trim())
      ? rec.avatarImageId.trim()
      : undefined
    const refSheetImageId = typeof rec.refSheetImageId === 'string' && /^[a-f0-9]{64}$/.test(rec.refSheetImageId.trim())
      ? rec.refSheetImageId.trim()
      : undefined
    out.push({
      id,
      name,
      description: typeof rec.description === 'string' && rec.description.trim() ? rec.description.trim() : `${name}，主角身边的同伴。`,
      voice: typeof rec.voice === 'string' && rec.voice.trim() ? rec.voice.trim() : undefined,
      protectedPrompt: typeof rec.protectedPrompt === 'string' && rec.protectedPrompt.trim() ? rec.protectedPrompt.trim() : undefined,
      origin: typeof rec.origin === 'string' && rec.origin.trim() ? rec.origin.trim() : undefined,
      occupation: typeof rec.occupation === 'string' && rec.occupation.trim() ? rec.occupation.trim() : undefined,
      appearance: typeof rec.appearance === 'string' && rec.appearance.trim() ? rec.appearance.trim() : undefined,
      avatarImageId,
      refSheetImageId,
      relationType: typeof rec.relationType === 'string' && rec.relationType.trim() ? rec.relationType.trim() : 'friend',
      relationNote: typeof rec.relationNote === 'string' && rec.relationNote.trim() ? rec.relationNote.trim() : undefined,
      arc: rec.arc && typeof rec.arc === 'object' ? rec.arc as DraftCastMemberSpec['arc'] : undefined,
    })
  }
  return out
}

/**
 * 宽容归一化模型产出的 worldDefaultsJson，确保发布后能被 RoleWorldDefaults 与家居/足迹播种器完整读取。
 *
 * 背景：LLM 在共创中常产出 `residence` / `rooms` / `frequentPlaces` 等简化字段，与引擎要求的 `city` / `home` / `favoritePlaces` 不一致，导致发布后家居与足迹页空白。
 * 设计意图：保留标准字段原样透传，同时对常见简化字段做无损映射并补齐必需缺省值；不编造未提及的剧情。
 * 关键约束：输出始终符合 RoleWorldDefaults（schemaVersion=1），保证 ensureStarterHome / ensureStarterFootprints 正常工作。
 */
function normalizeWorldDefaultsForPublish(raw: Record<string, unknown>, roleName: string): Record<string, unknown> {
  const existingHome = raw.home && typeof raw.home === 'object' && !Array.isArray(raw.home)
    ? raw.home as Record<string, unknown>
    : null
  const residenceText = typeof raw.residence === 'string'
    ? raw.residence.trim()
    : raw.residence && typeof raw.residence === 'object'
      ? String((raw.residence as Record<string, unknown>).name || (raw.residence as Record<string, unknown>).description || '').trim()
      : ''
  const roomsText = Array.isArray(raw.rooms)
    ? raw.rooms.map((r) => (typeof r === 'string' ? r : r && typeof r === 'object' ? String((r as Record<string, unknown>).name || '') : '')).filter(Boolean).join('、')
    : ''
  const fallbackHomeName = residenceText.slice(0, 24) || `${roleName}的住所`
  const home = existingHome
    ? {
        ...existingHome,
        shortName: typeof existingHome.shortName === 'string' && existingHome.shortName.trim()
          ? existingHome.shortName.trim()
          : fallbackHomeName,
        residence: typeof existingHome.residence === 'string' && existingHome.residence.trim()
          ? existingHome.residence.trim()
          : (residenceText || `${roleName}的日常居所`),
        surroundings: typeof existingHome.surroundings === 'string' ? existingHome.surroundings : '日常生活的熟悉街区',
        interior: typeof existingHome.interior === 'string' ? existingHome.interior : (roomsText ? `包含${roomsText}等空间` : `${roleName}的起居空间`),
        layout: typeof existingHome.layout === 'string' ? existingHome.layout : (roomsText || '起居与工作区相连'),
        view: typeof existingHome.view === 'string' ? existingHome.view : '窗外的日常街景',
        sensoryDetails: Array.isArray(existingHome.sensoryDetails) ? existingHome.sensoryDetails.map(String).filter(Boolean) : [],
      }
    : {
        shortName: fallbackHomeName,
        residence: residenceText || `${roleName}的日常居所`,
        surroundings: typeof raw.surroundings === 'string' ? raw.surroundings : '日常生活的熟悉街区',
        interior: roomsText ? `包含${roomsText}等空间` : (residenceText || `${roleName}的起居空间`),
        layout: roomsText || '起居与工作区相连',
        view: typeof raw.view === 'string' ? raw.view : '窗外的日常街景',
        sensoryDetails: Array.isArray(raw.sensoryDetails) ? raw.sensoryDetails.map(String).filter(Boolean) : [],
      }
  const existingCity = raw.city && typeof raw.city === 'object' && !Array.isArray(raw.city)
    ? raw.city as Record<string, unknown>
    : null
  const cityName = typeof raw.city === 'string' ? raw.city.trim() : (typeof raw.district === 'string' ? raw.district.trim() : '所在城市')
  const city = existingCity ?? {
    id: 'user-city',
    name: cityName || '所在城市',
    fictional: false,
    description: residenceText || `${roleName}生活的地方`,
    climate: '四季分明',
  }
  const rawPlaces = Array.isArray(raw.favoritePlaces)
    ? raw.favoritePlaces
    : Array.isArray(raw.frequentPlaces)
      ? raw.frequentPlaces
      : []
  const favoritePlaces = rawPlaces.slice(0, 8).map((p, idx) => {
    if (typeof p === 'string') {
      return { id: `place-${idx + 1}`, name: p, kind: 'neighborhood', travelMinutes: 10, description: p }
    }
    const rec = (p && typeof p === 'object' ? p : {}) as Record<string, unknown>
    const name = String(rec.name || rec.title || `常去地点 ${idx + 1}`).trim()
    const travelMinutes = typeof rec.travelMinutes === 'number' && Number.isFinite(rec.travelMinutes)
      ? rec.travelMinutes
      : typeof rec.distanceMinutes === 'number' && Number.isFinite(rec.distanceMinutes)
        ? rec.distanceMinutes
        : 10
    return {
      id: typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `place-${idx + 1}`,
      name,
      kind: typeof rec.kind === 'string' && rec.kind.trim() ? rec.kind.trim() : 'neighborhood',
      travelMinutes,
      description: String(rec.description || rec.summary || name).trim(),
    }
  })
  const initialLocation = typeof raw.initialLocation === 'string' && raw.initialLocation.trim()
    ? raw.initialLocation.trim()
    : String(home.shortName || `${roleName}的住所`)
  const initialState = normalizeWorldInitialState(raw.initialState, initialLocation)
  const rawRoutines = raw.routines && typeof raw.routines === 'object' && !Array.isArray(raw.routines)
    ? raw.routines as Record<string, unknown>
    : {}
  const routines = {
    weekday: Array.isArray(rawRoutines.weekday) ? rawRoutines.weekday.map(String).filter(Boolean) : [],
    weekend: Array.isArray(rawRoutines.weekend) ? rawRoutines.weekend.map(String).filter(Boolean) : [],
  }
  const standingFacts = Array.isArray(raw.standingFacts)
    ? raw.standingFacts.map(String).filter(Boolean)
    : []
  const possessions = Array.isArray(raw.possessions)
    ? raw.possessions.map((item, idx) => {
        if (!item || typeof item !== 'object') return null
        const rec = item as Record<string, unknown>
        const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : ''
        if (!name) return null
        const kind = typeof rec.kind === 'string' && rec.kind.trim() ? rec.kind.trim() : 'symbolic-item'
        return {
          ...rec,
          id: typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `item-${idx + 1}`,
          kind,
          name,
          description: typeof rec.description === 'string' && rec.description.trim() ? rec.description.trim() : name,
          condition: typeof rec.condition === 'string' && rec.condition.trim() ? rec.condition.trim() : '日常使用中',
        }
      }).filter(Boolean)
    : []
  return {
    schemaVersion: 1,
    ...raw,
    city,
    timezone: typeof raw.timezone === 'string' && raw.timezone.trim() ? raw.timezone.trim() : 'Asia/Shanghai',
    district: typeof raw.district === 'string' && raw.district.trim() ? raw.district.trim() : String(home.shortName || ''),
    districtDescription: typeof raw.districtDescription === 'string' && raw.districtDescription.trim() ? raw.districtDescription.trim() : String(home.surroundings || ''),
    home,
    initialLocation,
    mobility: raw.mobility && typeof raw.mobility === 'object' ? raw.mobility : { primary: '步行', alternatives: ['地铁', '骑行'] },
    favoritePlaces,
    possessions,
    routines,
    standingFacts,
    initialState,
  }
}

/**
 * 宽容归一化模型产出的 lifePresetsJson，确保 starterMoments / starterThoughts / starterWardrobe / starterCulture 可被引擎直接播种。
 *
 * 背景：LLM 常把 starterMoments 写成 `{ content, mood }` 或把 starterCulture 写成对象，导致 ensureStarterMoments / ensureStarterCulture 静默跳空。
 * 设计意图：保留完整标准条目原样不动，对简化条目自动补齐 key / hoursAgo / text / eventPayload / momentMeta / links / payload 等契约字段。
 * 关键约束：仅做结构归一化，不篡改角色台词与设定内容。
 */
function normalizeLifePresetsForPublish(raw: Record<string, unknown>, roleId: string, fallbackLocation: string): Record<string, unknown> {
  const defaultLocation = typeof raw.defaultLocation === 'string' && raw.defaultLocation.trim()
    ? raw.defaultLocation.trim()
    : fallbackLocation

  const starterMoments = Array.isArray(raw.starterMoments)
    ? raw.starterMoments.slice(0, 5).map((item, idx) => {
        const rec = (item && typeof item === 'object' ? item : { text: String(item ?? '') }) as Record<string, unknown>
        const text = String(rec.text || rec.content || '').trim()
        if (!text) return null
        const mood = typeof rec.mood === 'string' && rec.mood.trim() ? rec.mood.trim() : '平静'
        const location = typeof rec.location === 'string' && rec.location.trim() ? rec.location.trim() : defaultLocation
        const key = typeof rec.key === 'string' && rec.key.trim() ? rec.key.trim() : `starter-moment-${idx + 1}`
        const hoursAgo = typeof rec.hoursAgo === 'number' && Number.isFinite(rec.hoursAgo) ? rec.hoursAgo : 28 - idx * 6
        return {
          ...rec,
          key,
          hoursAgo,
          text,
          eventPayload: rec.eventPayload && typeof rec.eventPayload === 'object'
            ? rec.eventPayload
            : { activity: text.slice(0, 40), story: text, mood, location, seededFrom: `role-pack:${roleId}` },
          momentMeta: rec.momentMeta && typeof rec.momentMeta === 'object'
            ? rec.momentMeta
            : { type: 'moment', mood, location, textSource: 'template', interactions: [] },
          links: Array.isArray(rec.links) ? rec.links : [],
        }
      }).filter(Boolean)
    : undefined

  const starterThoughts = Array.isArray(raw.starterThoughts)
    ? raw.starterThoughts.slice(0, 5).map((item, idx) => {
        const rec = (item && typeof item === 'object' ? item : { content: String(item ?? '') }) as Record<string, unknown>
        const content = String(rec.content || rec.text || '').trim()
        if (!content) return null
        return {
          title: typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : content.slice(0, 14),
          content,
          mood: typeof rec.mood === 'string' && rec.mood.trim() ? rec.mood.trim() : '平静',
          thoughtType: typeof rec.thoughtType === 'string' && rec.thoughtType.trim() ? rec.thoughtType.trim() : 'diary',
          location: typeof rec.location === 'string' && rec.location.trim() ? rec.location.trim() : defaultLocation,
          offsetMs: typeof rec.offsetMs === 'number' && Number.isFinite(rec.offsetMs) ? rec.offsetMs : (idx + 1) * 24 * 60 * 60 * 1000,
        }
      }).filter(Boolean)
    : undefined

  const starterWardrobe = Array.isArray(raw.starterWardrobe)
    ? raw.starterWardrobe.slice(0, 8).map((item, idx) => {
        const rec = (item && typeof item === 'object' ? item : { name: String(item ?? '') }) as Record<string, unknown>
        const name = String(rec.name || rec.title || '').trim()
        if (!name) return null
        if (rec.key && rec.payload && typeof rec.payload === 'object') return rec
        return {
          key: typeof rec.key === 'string' && rec.key.trim() ? rec.key.trim() : `garment-${idx + 1}`,
          name,
          payload: {
            recordType: 'garment',
            category: typeof rec.category === 'string' ? rec.category : 'outfit',
            style: typeof rec.style === 'string' ? rec.style : '日常穿搭',
            description: String(rec.description || name).trim(),
            seededFrom: `role-pack:${roleId}`,
          },
        }
      }).filter(Boolean)
    : undefined

  const rawCultureList: Array<Record<string, unknown>> = []
  if (Array.isArray(raw.starterCulture)) {
    for (const item of raw.starterCulture) {
      if (item && typeof item === 'object') rawCultureList.push(item as Record<string, unknown>)
      else if (typeof item === 'string' && item.trim()) rawCultureList.push({ name: item.trim(), type: 'reading' })
    }
  } else if (raw.starterCulture && typeof raw.starterCulture === 'object') {
    for (const [k, v] of Object.entries(raw.starterCulture as Record<string, unknown>)) {
      const inferredType = /film|movie|show|影视|电影/i.test(k) ? 'film' : /music|song|音乐/i.test(k) ? 'music' : 'reading'
      if (typeof v === 'string' && v.trim()) {
        rawCultureList.push({ name: v.trim(), type: inferredType })
      } else if (v && typeof v === 'object' && !Array.isArray(v)) {
        rawCultureList.push({ type: inferredType, ...(v as Record<string, unknown>) })
      } else if (Array.isArray(v)) {
        for (const sub of v) {
          if (typeof sub === 'string' && sub.trim()) rawCultureList.push({ name: sub.trim(), type: inferredType })
          else if (sub && typeof sub === 'object') rawCultureList.push({ type: inferredType, ...(sub as Record<string, unknown>) })
        }
      }
    }
  }
  const starterCulture = rawCultureList.length > 0
    ? rawCultureList.slice(0, 8).map((rec, idx) => {
        const name = String(rec.name || rec.title || '').trim()
        if (!name) return null
        if (rec.key && rec.payload && typeof rec.payload === 'object') return rec
        const type = typeof rec.type === 'string' && rec.type.trim() ? rec.type.trim() : 'reading'
        return {
          key: typeof rec.key === 'string' && rec.key.trim() ? rec.key.trim() : `culture-${idx + 1}`,
          name,
          payload: {
            type,
            title: name,
            summary: String(rec.summary || rec.description || rec.note || name).trim(),
            seededFrom: `role-pack:${roleId}`,
          },
        }
      }).filter(Boolean)
    : undefined

  return {
    ...raw,
    defaultLocation,
    ...(starterMoments ? { starterMoments } : {}),
    ...(starterThoughts ? { starterThoughts } : {}),
    ...(starterWardrobe ? { starterWardrobe } : {}),
    ...(starterCulture ? { starterCulture } : {}),
  }
}

/**
 * 将已提交审阅的人物草稿完整编译并发布为用户世界观（支持 L1 + L2 + 可选配角 + 头像绑定）。
 *
 * 背景：用户生成的人物必须进入与内置 Universe 相同的 loader 形状，才能完整复用 14 个 Prompt 入口、
 *       12 个投影切面、21 个生活预设槽位与 Debug 目录。
 * 设计意图：发布时生成带世界观前缀的内部 role id，规避运行库按 role_id 分桶造成的跨世界碰撞；
 *           若草稿包含 voice / scenes / behaviors / profileJson / worldDefaultsJson / lifePresetsJson / castJson / avatarImageId，
 *           一并原子写入目录；缺省项不编造，保持优雅降级。
 * 关键约束：只接受 review 草稿，拒绝覆盖既有世界；avatarImageId 仅允许 64 位受控图片摘要，防止路径穿越。
 */
export async function publishCharacterDraft(id: string): Promise<{ universeId: string; roleId: string; title: string }> {
  const signal = getExecutionSignal()
  signal?.throwIfAborted()
  const draft = await readCharacterDraft(id)
  if (!draft) throw new Error('找不到人物草稿。')
  if (draft.status !== 'review') throw new Error('人物草稿必须先提交审阅。')
  const universeId = assertId(draft.universeId, '世界观标识')
  const roleId = assertId(`${universeId}-${draft.roleId}`.slice(0, 48), '发布人物标识')
  const root = join(universesRoot(), universeId)
  if (await readFile(join(root, 'manifest.json'), 'utf8').then(() => true).catch(() => false)) throw new Error('世界观已存在，不能覆盖。')
  const temporaryRoot = join(universesRoot(), `.tmp-${universeId}-${process.pid}-${Date.now()}`)
  const roleRoot = join(temporaryRoot, 'roles', roleId)
  await mkdir(roleRoot, { recursive: true })

  const identity = draft.sections.identity || `${draft.roleName} 的稳定身份和表达仍待补充。`
  const world = draft.sections.world || '人物世界尚未设定，不能补造居所、经历或当前位置。'
  const firstContact = draft.sections.firstContact || '首次冷启尚未设定；发布后不会自动补造名言或经历。'
  const continuity = draft.sections.continuity || '既有经历、当前状态和用户共同经历尚未分开设定。'
  const canon = draft.sections.canon || '人物既有经历尚未整理为篇章 / 事件索引。'
  const externalEvidence = draft.sections.externalEvidence || '尚无待确认的外部搜索证据。'
  const asideStyle = draft.sections.asideStyle?.trim() || '沿用已确认的人物表达，缺少资料时明确说明。'
  const themeColor = draft.sections.themeColor?.trim() && /^#[0-9a-fA-F]{6}$/.test(draft.sections.themeColor.trim())
    ? draft.sections.themeColor.trim()
    : undefined

  const castSpecs = normalizeCastSpecs(draft.sections.castJson)
  const castIds: string[] = []
  const relationEdges: Array<Record<string, unknown>> = []

  try {
    await mkdir(join(roleRoot, 'scenes'), { recursive: true })
    await mkdir(join(roleRoot, 'behaviors'), { recursive: true })
    await mkdir(join(roleRoot, 'timeline'), { recursive: true })

    // 1. 绑定可选受控头像与极简素底身份三视图（严格校验 64 位 SHA256，防路径穿越）
    const copyManagedVisual = async (imageId: string | undefined, targetDir: string, baseName: string): Promise<string | undefined> => {
      const normalized = imageId?.trim()
      if (!normalized || !/^[a-f0-9]{64}$/.test(normalized)) return undefined
      const candidateExts = ['.png', '.jpg', '.jpeg', '.webp']
      for (const ext of candidateExts) {
        const srcImg = join(companionImagesRoot(), `${normalized}${ext}`)
        if (existsSync(srcImg)) {
          await mkdir(join(targetDir, 'visual'), { recursive: true })
          const destRel = `visual/${baseName}${ext}`
          await copyFile(srcImg, join(targetDir, destRel))
          return destRel
        }
      }
      return undefined
    }
    const avatarVisualPath = await copyManagedVisual(draft.sections.avatarImageId, roleRoot, 'avatar-v1')
    const refSheetVisualPath = await copyManagedVisual(draft.sections.refSheetImageId, roleRoot, `ref-sheet-${roleId}-base`)

    // 2. 写入可选配角 Role Pack（含可选头像、白底设定图与结构化 profile.json）与 relations.json 关系弧线
    for (const member of castSpecs) {
      const castRoleId = assertId(`${universeId}-${member.id}`.slice(0, 48), '配角标识')
      if (castRoleId === roleId) continue
      castIds.push(castRoleId)
      const castDir = join(temporaryRoot, 'roles', castRoleId)
      await mkdir(castDir, { recursive: true })
      const castAvatarRel = await copyManagedVisual(member.avatarImageId, castDir, 'avatar-v1')
      const castRefSheetRel = await copyManagedVisual(member.refSheetImageId, castDir, `ref-sheet-${castRoleId}`)
      await writeFile(join(castDir, 'manifest.json'), JSON.stringify({
        id: castRoleId,
        name: member.name,
        description: member.description.slice(0, 240),
        canBeProtagonist: false,
        ownership: 'user',
        ...(castAvatarRel ? { avatarVisualPath: castAvatarRel } : {}),
      }, null, 2), { encoding: 'utf8', signal })
      await writeFile(join(castDir, 'protected.md'), member.protectedPrompt || `你是${member.name}。\n\n${member.description}`, { encoding: 'utf8', signal })
      await writeFile(join(castDir, 'mutable.default.md'), '保持与主角一致的世界观和自然互动。', { encoding: 'utf8', signal })
      await writeFile(join(castDir, 'summary.txt'), member.description.slice(0, 400), { encoding: 'utf8', signal })
      if (member.voice) {
        await writeFile(join(castDir, 'voice.md'), member.voice, { encoding: 'utf8', signal })
      }
      const castRefs = [castRefSheetRel, castAvatarRel].filter((v): v is string => Boolean(v))
      if (member.origin || member.occupation || member.appearance || castRefs.length > 0) {
        await writeFile(join(castDir, 'profile.json'), JSON.stringify({
          schemaVersion: 1,
          ...(member.origin ? { origin: member.origin } : {}),
          ...(member.occupation ? { occupation: member.occupation } : {}),
          ...(member.appearance || castRefs.length > 0 ? {
            appearance: {
              ...(member.appearance ? { overall: member.appearance } : {}),
              ...(castRefs.length > 0 ? { visualReferencePath: castRefs[0], visualReferencePaths: castRefs } : {}),
            },
          } : {}),
        }, null, 2), { encoding: 'utf8', signal })
      }
      relationEdges.push({
        from: roleId,
        to: castRoleId,
        type: member.relationType || 'friend',
        ...(member.relationNote ? { note: member.relationNote } : {}),
        ...(member.arc ? { arc: member.arc } : {}),
      })
    }

    // 3. 写入宇宙 manifest & relations
    await writeFile(join(temporaryRoot, 'manifest.json'), JSON.stringify({
      id: universeId,
      title: draft.title,
      version: 1,
      protagonistIds: [roleId],
      castIds,
      plannedProtagonistSlots: Math.max(1, castIds.length + 1),
      defaultProtagonistId: roleId,
      ownership: 'user',
    }, null, 2), { encoding: 'utf8', signal })
    await writeFile(join(temporaryRoot, 'relations.json'), JSON.stringify({ edges: relationEdges }, null, 2), { encoding: 'utf8', signal })

    // 4. 写入主角 L1 核心文件
    await writeFile(join(roleRoot, 'manifest.json'), JSON.stringify({
      id: roleId,
      name: draft.roleName,
      description: identity.slice(0, 240),
      canBeProtagonist: true,
      asideStyle,
      ...(themeColor ? { themeColor } : {}),
      ...(avatarVisualPath ? { avatarVisualPath } : {}),
      ownership: 'user',
      sourceDraftId: draft.id,
    }, null, 2), { encoding: 'utf8', signal })
    await writeFile(join(roleRoot, 'protected.md'), `你是${draft.roleName}。\n\n${identity}\n\n世界观资料：\n${world}`, { encoding: 'utf8', signal })
    await writeFile(join(roleRoot, 'mutable.default.md'), '当前可变行为状态尚未设定，只根据用户确认逐步形成。', { encoding: 'utf8', signal })
    await writeFile(join(roleRoot, 'summary.txt'), identity.slice(0, 1000), { encoding: 'utf8', signal })
    if (draft.sections.voice?.trim()) {
      await writeFile(join(roleRoot, 'voice.md'), draft.sections.voice.trim(), { encoding: 'utf8', signal })
    }

    // 5. 写入 scenes/*.md（first-contact + interact / execute / display）
    await writeFile(join(roleRoot, 'scenes', 'first-contact.md'), firstContact, { encoding: 'utf8', signal })
    const scenesObj = tryParseJsonObject(draft.sections.scenesJson)
    if (scenesObj) {
      for (const sceneKey of ['interact', 'execute', 'display'] as const) {
        const val = scenesObj[sceneKey]
        if (typeof val === 'string' && val.trim()) {
          await writeFile(join(roleRoot, 'scenes', `${sceneKey}.md`), val.trim(), { encoding: 'utf8', signal })
        }
      }
    }

    // 6. 写入 behaviors/*.md（day-script / moment-polish / reflection / catchup）
    const behaviorsObj = tryParseJsonObject(draft.sections.behaviorsJson)
    if (behaviorsObj) {
      for (const behaviorKey of ['day-script', 'moment-polish', 'reflection', 'catchup'] as const) {
        const val = behaviorsObj[behaviorKey]
        if (typeof val === 'string' && val.trim()) {
          await writeFile(join(roleRoot, 'behaviors', `${behaviorKey}.md`), val.trim(), { encoding: 'utf8', signal })
        }
      }
    }

    // 7. 写入 L2 结构化档案与世界资产（profile.json / world.default.json / life-presets.json）
    const profileObj = tryParseJsonObject(draft.sections.profileJson)
    const protagonistRefs = [refSheetVisualPath, avatarVisualPath].filter((v): v is string => Boolean(v))
    if (profileObj || protagonistRefs.length > 0) {
      const mergedProfile: Record<string, unknown> = { schemaVersion: 1, ...(profileObj ?? {}) }
      if (protagonistRefs.length > 0) {
        const existingApp = mergedProfile.appearance && typeof mergedProfile.appearance === 'object' && !Array.isArray(mergedProfile.appearance)
          ? { ...(mergedProfile.appearance as Record<string, unknown>) }
          : {}
        if (!existingApp.visualReferencePath) existingApp.visualReferencePath = protagonistRefs[0]
        if (!Array.isArray(existingApp.visualReferencePaths) || existingApp.visualReferencePaths.length === 0) {
          existingApp.visualReferencePaths = protagonistRefs
        }
        mergedProfile.appearance = existingApp
      }
      await writeFile(join(roleRoot, 'profile.json'), JSON.stringify(mergedProfile, null, 2), { encoding: 'utf8', signal })
    }
    const worldDefaultsObj = tryParseJsonObject(draft.sections.worldDefaultsJson)
    const normalizedWorldDefaults = worldDefaultsObj
      ? normalizeWorldDefaultsForPublish(worldDefaultsObj, draft.roleName)
      : null
    if (normalizedWorldDefaults) {
      await writeFile(join(roleRoot, 'world.default.json'), JSON.stringify(normalizedWorldDefaults, null, 2), { encoding: 'utf8', signal })
    }
    const lifePresetsObj = tryParseJsonObject(draft.sections.lifePresetsJson)
    if (lifePresetsObj) {
      const fallbackLoc = typeof normalizedWorldDefaults?.initialLocation === 'string'
        ? normalizedWorldDefaults.initialLocation
        : `${draft.roleName}的住所`
      const normalizedPresets = normalizeLifePresetsForPublish(lifePresetsObj, roleId, fallbackLoc)
      await writeFile(join(roleRoot, 'life-presets.json'), JSON.stringify(normalizedPresets, null, 2), { encoding: 'utf8', signal })
    }

    // 8. 写入时间线边界
    await writeFile(join(roleRoot, 'timeline', 'continuity.md'), continuity, { encoding: 'utf8', signal })
    await writeFile(join(roleRoot, 'timeline', 'canon.md'), canon, { encoding: 'utf8', signal })
    await writeFile(join(roleRoot, 'timeline', 'external-evidence.md'), externalEvidence, { encoding: 'utf8', signal })

    signal?.throwIfAborted()
    let promoted = false
    for (let attempt = 0; attempt < 3; attempt++) {
      signal?.throwIfAborted()
      try {
        await rename(temporaryRoot, root)
        promoted = true
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EPERM' || attempt === 2) throw error
        await delay(40, undefined, { signal })
      }
    }
    if (!promoted) throw new Error('人物草稿发布失败。')
  } catch (error) {
    await rm(temporaryRoot, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
  invalidateRoleLifePresetsCache(roleId, universeId)
  return { universeId, roleId, title: draft.title }
}

/**
 * 保存人物体系草稿，不直接写入生产 Role Pack。
 */
export async function saveCharacterDraft(input: {
  action: 'create' | 'update' | 'submit_for_review'
  draftId?: string
  universeId?: string
  title?: string
  roleId?: string
  roleName?: string
  section?: CharacterDraftSection
  content?: string
  sections?: Partial<Record<CharacterDraftSection, string>>
}): Promise<CharacterDraft> {
  const now = Date.now()
  const existing = input.draftId ? await readCharacterDraft(input.draftId) : null
  if (input.action !== 'create' && !existing) throw new Error('找不到人物草稿。')
  const resolvedRoleId = existing
    ? existing.roleId
    : assertId(input.roleId?.trim() || slugifyId(input.roleName ?? '', 'partner'), '人物标识')
  const resolvedUniverseId = existing
    ? existing.universeId
    : assertId(input.universeId?.trim() || `${resolvedRoleId.slice(0, 32)}-world`, '世界观标识')
  const draft: CharacterDraft = existing ?? {
    id: assertId(
      `${resolvedUniverseId.slice(0, 24)}-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`,
      '草稿标识',
    ),
    universeId: resolvedUniverseId,
    title: assertText(input.title || `${input.roleName || resolvedRoleId}的世界`, '草稿标题', 120),
    roleId: resolvedRoleId,
    roleName: assertText(input.roleName ?? '', '人物名称', 120),
    status: 'draft',
    sections: {},
    createdAt: now,
    updatedAt: now,
  }
  if (input.action !== 'create') {
    if (input.universeId) draft.universeId = assertId(input.universeId, '世界观标识')
    if (input.title) draft.title = assertText(input.title, '草稿标题', 120)
    if (input.roleId) draft.roleId = assertId(input.roleId, '人物标识')
    if (input.roleName) draft.roleName = assertText(input.roleName, '人物名称', 120)
  }
  const applySection = (sec: CharacterDraftSection, rawVal: string) => {
    if (!SECTIONS.has(sec)) throw new Error(`人物草稿分区无效：${sec}`)
    const val = assertText(rawVal, `分区内容(${sec})`)
    if (JSON_OBJECT_SECTIONS.has(sec) && !tryParseJsonObject(val)) {
      throw new Error(`分区 ${sec} 必须是合法 JSON 对象字符串。`)
    }
    if (JSON_ARRAY_SECTIONS.has(sec) && !tryParseJsonArray(val)) {
      throw new Error(`分区 ${sec} 必须是合法 JSON 数组字符串。`)
    }
    draft.sections[sec] = val
  }
  if (input.section) {
    applySection(input.section, input.content ?? '')
  }
  if (input.sections && typeof input.sections === 'object') {
    for (const [key, val] of Object.entries(input.sections)) {
      if (typeof val === 'string' && val.trim()) {
        applySection(key as CharacterDraftSection, val)
      }
    }
  }
  if (input.action === 'submit_for_review') draft.status = 'review'
  draft.updatedAt = now
  await writeDraft(draft)
  return draft
}
