import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { buildTool } from '../builder'
import { loadGeneratedImageFile } from '../../storage/generated-images'
import { listCharacterDrafts, publishCharacterDraft, readCharacterDraft, saveCharacterDraft, type CharacterDraftSection } from '../../companion/authoring/draft-store'

const SECTIONS = [
  'identity', 'voice', 'world', 'relationships', 'appearance', 'behaviors', 'materials',
  'dramaturgy', 'decisionRules', 'continuity', 'firstContact', 'evidence', 'canon', 'externalEvidence',
  'profileJson', 'worldDefaultsJson', 'lifePresetsJson', 'scenesJson', 'behaviorsJson', 'castJson',
  'avatarImageId', 'refSheetImageId', 'themeColor', 'asideStyle',
] as const

/**
 * 将本会话 `image_generate` 生成的图片物化到 `userData/companion-media/images/<sha256>.png`。
 *
 * 背景：`image_generate` 默认保存到项目目录 `images/<name>.png`，而 `publishCharacterDraft`
 *       按 64 位 SHA-256 在 `userData/companion-media/images/` 查找头像，此前会导致生成的头像发布时断链丢失。
 * 设计意图：复用 `loadGeneratedImageFile(sessionId, imageId)` 做本会话白名单与 SHA-256 安全核验后落盘，
 *           不接受外部任意路径。
 * 关键约束：仅在当前会话能查到合法生成图且目标文件尚不存在时落盘；静默失败时交由 publish 自然降级。
 */
async function materializeSessionAvatarIfNeeded(sessionId: string | undefined, avatarId: string | undefined): Promise<void> {
  if (!sessionId || !avatarId || !/^[a-f0-9]{64}$/.test(avatarId.trim())) return
  const normalizedId = avatarId.trim()
  let userDataDir = path.join(process.cwd(), '.agent-data')
  try { userDataDir = app.getPath('userData') } catch { /* 纯 Node 测试环境降级 */ }
  const targetDir = path.join(path.resolve(userDataDir), 'companion-media', 'images')
  const targetPath = path.join(targetDir, `${normalizedId}.png`)
  if (fs.existsSync(targetPath)) return
  const loaded = await loadGeneratedImageFile(sessionId, normalizedId)
  if (!loaded.ok) return
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(targetPath, loaded.bytes, { mode: 0o600 })
}

export const companionCharacterDraftTool = buildTool({
  name: 'companion_character_draft',
  description: '创建、整理并按用户确认发布人物体系草稿。支持用 sections 一次批量写入多个分区；草稿与发布结果仅保存到用户数据目录，不修改内置只读资产，也不自动切换当前主角。',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['create', 'update', 'submit_for_review', 'publish', 'read', 'list'] },
      draftId: { type: 'string', description: '已有草稿标识。' },
      universeId: { type: 'string', description: '世界观套装标识（2–48 位小写字母/数字/连字符；create 省略时自动按 roleId 派生）。' },
      title: { type: 'string', description: '人物体系草稿标题。' },
      roleId: { type: 'string', description: '人物标识（2–48 位小写字母/数字/连字符）。' },
      roleName: { type: 'string', description: '人物名称。' },
      section: { type: 'string', enum: [...SECTIONS], description: '单分区写入时的分区名。' },
      content: { type: 'string', description: '单分区写入时的内容。' },
      sections: {
        type: 'object',
        description: '推荐：批量写入多个分区的键值映射（键为分区名，值为对应文本或 JSON 字符串），避免连续十几次单分区调用。',
      },
    },
    required: ['action'],
  },
  metadata: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false },
  resolveMetadata: (args) => ({ isDestructive: args.action === 'publish' }),
  execute: async (args, ctx) => {
    const action = typeof args.action === 'string' ? args.action : ''
    if (action === 'list') return JSON.stringify(await listCharacterDrafts())
    if (action === 'read') {
      if (typeof args.draftId !== 'string') return '读取人物草稿需要 draftId。'
      const draft = await readCharacterDraft(args.draftId)
      return draft ? JSON.stringify(draft) : '找不到人物草稿。'
    }
    if (action === 'publish') {
      if (typeof args.draftId !== 'string') return '发布人物草稿需要 draftId。'
      try {
        const result = await publishCharacterDraft(args.draftId)
        return `人物草稿已发布为用户世界观「${result.title}」，世界观 ID：${result.universeId}，主角 ID：${result.roleId}。尚未自动切换当前世界观。`
      } catch (error) {
        return `人物草稿未发布：${error instanceof Error ? error.message : '发布校验失败'}。`
      }
    }
    if (!['create', 'update', 'submit_for_review'].includes(action)) return '人物草稿操作无效。'
    try {
      const sectionsArg = args.sections && typeof args.sections === 'object' && !Array.isArray(args.sections)
        ? args.sections as Partial<Record<CharacterDraftSection, string>>
        : undefined
      const imageIdsToMaterialize: string[] = []
      const pushIfId = (val: unknown) => {
        if (typeof val === 'string' && /^[a-f0-9]{64}$/.test(val.trim())) {
          imageIdsToMaterialize.push(val.trim())
        }
      }
      if ((args.section === 'avatarImageId' || args.section === 'refSheetImageId') && typeof args.content === 'string') {
        pushIfId(args.content)
      }
      pushIfId(sectionsArg?.avatarImageId)
      pushIfId(sectionsArg?.refSheetImageId)
      const castJsonRaw = args.section === 'castJson' && typeof args.content === 'string'
        ? args.content
        : typeof sectionsArg?.castJson === 'string'
          ? sectionsArg.castJson
          : undefined
      if (castJsonRaw) {
        try {
          const parsedCast = JSON.parse(castJsonRaw) as unknown
          if (Array.isArray(parsedCast)) {
            for (const item of parsedCast) {
              if (item && typeof item === 'object') {
                const rec = item as Record<string, unknown>
                pushIfId(rec.avatarImageId)
                pushIfId(rec.refSheetImageId)
              }
            }
          }
        } catch {
          // 非法 JSON 交由 saveCharacterDraft 统一报错
        }
      }
      for (const imgId of new Set(imageIdsToMaterialize)) {
        await materializeSessionAvatarIfNeeded(ctx?.sessionId, imgId)
      }
      const draft = await saveCharacterDraft({
        action: action as 'create' | 'update' | 'submit_for_review',
        draftId: typeof args.draftId === 'string' ? args.draftId : undefined,
        universeId: typeof args.universeId === 'string' ? args.universeId : undefined,
        title: typeof args.title === 'string' ? args.title : undefined,
        roleId: typeof args.roleId === 'string' ? args.roleId : undefined,
        roleName: typeof args.roleName === 'string' ? args.roleName : undefined,
        section: typeof args.section === 'string' ? args.section as CharacterDraftSection : undefined,
        content: typeof args.content === 'string' ? args.content : undefined,
        sections: sectionsArg,
      })
      return `人物草稿已保存：${draft.id}，世界观 ID：${draft.universeId}，状态：${draft.status}，已写分区：${Object.keys(draft.sections).join(', ') || '无'}。`
    } catch (error) {
      return `人物草稿未保存：${error instanceof Error ? error.message : '参数无效'}。`
    }
  },
})
