import { app } from 'electron'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { getExecutionSignal } from '../../utils/execution-cancellation'
import { invalidateRoleLifePresetsCache } from '../identity/life-presets'

export type CharacterDraftStatus = 'draft' | 'review'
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

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,63}$/i
const MAX_TEXT = 50_000
const SECTIONS = new Set<CharacterDraftSection>([
  'identity', 'voice', 'world', 'relationships', 'appearance', 'behaviors', 'materials',
  'dramaturgy', 'decisionRules', 'continuity', 'firstContact', 'evidence', 'canon', 'externalEvidence',
  'profileJson', 'worldDefaultsJson', 'lifePresetsJson', 'scenesJson', 'behaviorsJson', 'castJson',
  'avatarImageId', 'themeColor', 'asideStyle',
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
  const normalized = value.trim()
  if (!ID_PATTERN.test(normalized)) throw new Error(`${label} 格式无效。`)
  return normalized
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
  protectedPrompt?: string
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
    const id = typeof rec.id === 'string' && ID_PATTERN.test(rec.id.trim()) ? rec.id.trim() : ''
    const name = typeof rec.name === 'string' ? rec.name.trim() : ''
    if (!id || !name) continue
    out.push({
      id,
      name,
      description: typeof rec.description === 'string' && rec.description.trim() ? rec.description.trim() : `${name}，主角身边的同伴。`,
      protectedPrompt: typeof rec.protectedPrompt === 'string' && rec.protectedPrompt.trim() ? rec.protectedPrompt.trim() : undefined,
      relationType: typeof rec.relationType === 'string' && rec.relationType.trim() ? rec.relationType.trim() : 'friend',
      relationNote: typeof rec.relationNote === 'string' && rec.relationNote.trim() ? rec.relationNote.trim() : undefined,
      arc: rec.arc && typeof rec.arc === 'object' ? rec.arc as DraftCastMemberSpec['arc'] : undefined,
    })
  }
  return out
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
  const roleId = assertId(`${universeId}-${draft.roleId}`.slice(0, 64), '发布人物标识')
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

    // 1. 绑定可选受控头像图片（严格校验 64 位 SHA256，防路径穿越）
    let avatarVisualPath: string | undefined
    const avatarId = draft.sections.avatarImageId?.trim()
    if (avatarId && /^[a-f0-9]{64}$/.test(avatarId)) {
      const candidateExts = ['.png', '.jpg', '.jpeg', '.webp']
      for (const ext of candidateExts) {
        const srcImg = join(companionImagesRoot(), `${avatarId}${ext}`)
        if (existsSync(srcImg)) {
          await mkdir(join(roleRoot, 'visual'), { recursive: true })
          const destRel = `visual/avatar-v1${ext}`
          await copyFile(srcImg, join(roleRoot, destRel))
          avatarVisualPath = destRel
          break
        }
      }
    }

    // 2. 写入可选配角 Role Pack 与 relations.json 关系弧线
    for (const member of castSpecs) {
      const castRoleId = assertId(`${universeId}-${member.id}`.slice(0, 64), '配角标识')
      if (castRoleId === roleId) continue
      castIds.push(castRoleId)
      const castDir = join(temporaryRoot, 'roles', castRoleId)
      await mkdir(castDir, { recursive: true })
      await writeFile(join(castDir, 'manifest.json'), JSON.stringify({
        id: castRoleId,
        name: member.name,
        description: member.description.slice(0, 240),
        canBeProtagonist: false,
        ownership: 'user',
      }, null, 2), { encoding: 'utf8', signal })
      await writeFile(join(castDir, 'protected.md'), member.protectedPrompt || `你是${member.name}。\n\n${member.description}`, { encoding: 'utf8', signal })
      await writeFile(join(castDir, 'mutable.default.md'), '保持与主角一致的世界观和自然互动。', { encoding: 'utf8', signal })
      await writeFile(join(castDir, 'summary.txt'), member.description.slice(0, 400), { encoding: 'utf8', signal })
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
    if (profileObj) {
      await writeFile(join(roleRoot, 'profile.json'), JSON.stringify({ schemaVersion: 1, ...profileObj }, null, 2), { encoding: 'utf8', signal })
    }
    const worldDefaultsObj = tryParseJsonObject(draft.sections.worldDefaultsJson)
    if (worldDefaultsObj) {
      await writeFile(join(roleRoot, 'world.default.json'), JSON.stringify({ schemaVersion: 1, ...worldDefaultsObj }, null, 2), { encoding: 'utf8', signal })
    }
    const lifePresetsObj = tryParseJsonObject(draft.sections.lifePresetsJson)
    if (lifePresetsObj) {
      await writeFile(join(roleRoot, 'life-presets.json'), JSON.stringify(lifePresetsObj, null, 2), { encoding: 'utf8', signal })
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
}): Promise<CharacterDraft> {
  const now = Date.now()
  const existing = input.draftId ? await readCharacterDraft(input.draftId) : null
  if (input.action !== 'create' && !existing) throw new Error('找不到人物草稿。')
  const draft: CharacterDraft = existing ?? {
    id: assertId(
      `${(input.universeId ?? 'character').slice(0, 32)}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
      '草稿标识',
    ),
    universeId: assertId(input.universeId ?? '', '世界观标识'),
    title: assertText(input.title ?? '', '草稿标题', 120),
    roleId: assertId(input.roleId ?? '', '人物标识'),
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
  if (input.section) {
    if (!SECTIONS.has(input.section)) throw new Error('人物草稿分区无效。')
    draft.sections[input.section] = assertText(input.content ?? '', '分区内容')
  }
  if (input.action === 'submit_for_review') draft.status = 'review'
  draft.updatedAt = now
  await writeDraft(draft)
  return draft
}
