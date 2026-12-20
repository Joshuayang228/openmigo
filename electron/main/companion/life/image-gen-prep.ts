/**
 * 角色生图统一垫图与构图装配器（Companion Image Generation Prep）。
 *
 * 背景：此前生图只静态读取固定参考图且默认单一画幅，纯食物/风景照也会硬塞人物参考图，
 * 角色多角度设定图也容易被生图模型画成多胞胎克隆或呆板直视镜头。
 * 设计意图：借鉴成熟的多图垫图实践，按 8 类场景（selfie / outing / food / gift /
 * hangout / scenery / mood / cover）动态组装：
 *   1. 人物场景：优先角色多角度设定图（ref-sheet）+ 当前穿着衣物参考 + 房间场景参考（最多 3 张）；
 *   2. 纯食物/纯风景/静物场景：跳过人物垫图，让朋友圈视觉层次像真人一样丰富；
 *   3. 自动注入统一画风锚点（STYLE_ANCHOR）、构图方向、动态画幅（aspectRatio）与防克隆/防呆板视线提示。
 * 关键约束：缺失某张参考图时静默降级，绝不抛异常阻断生图；纯中文提示词协议，不改变权限或审批边界。
 */

import fs from 'node:fs'
import path from 'node:path'
import { hasLLMAuthentication } from '../../../../src/shared/llm-connection-test'
import { loadAuxLLMConfig } from '../../llm/aux-config'
import { chatComplete } from '../../llm/index'
import type { GeneratedImageBytes, ImageAspectRatio } from '../../llm/image-generation'
import { compileImageDirectorRequest } from '../../prompts/registered-request'
import { createLogger } from '../../utils/logger'
import { loadRolePack, loadRoleReferenceImages, resolveRoleAssetFilePath } from '../identity/loader'
import { resolveUniverseIdForRole } from '../core/scope'
import { formatRoleAppearanceForImagePrompt } from '../identity/profile'
import { readRoleVisualOverrideBytes } from '../identity/visual-overrides'
import { buildRosterLines } from '../cast/roster'
import { getAsset, getCurrentWearingSummary, listAssets } from './assets'
import {
  assembleReferenceSlots,
  type ImageRefScene,
  type ReferenceImageCandidate,
} from './image-ref-policy'

const log = createLogger('ImageGenPrep')
const VALID_ASPECT_RATIOS = new Set<ImageAspectRatio>(['1:1', '3:4', '4:3', '16:9', '9:16'])

function getTimeOfDayLightLabel(hour: number): string {
  if (hour >= 5 && hour < 8) return '清晨柔光（微暖晨光与淡雾）'
  if (hour >= 8 && hour < 11) return '上午明亮日光（通透清爽）'
  if (hour >= 11 && hour < 14) return '正午充沛阳光（明快高光）'
  if (hour >= 14 && hour < 17) return '午后斜阳（柔和暖金色）'
  if (hour >= 17 && hour < 19) return '黄昏晚霞（橙金与淡紫暮光）'
  if (hour >= 19 && hour < 22) return '夜晚暖灯与微凉夜色'
  return '深夜静谧月光与室内微光'
}

export type CompanionImageCategory =
  | 'selfie'
  | 'outing'
  | 'food'
  | 'gift'
  | 'hangout'
  | 'scenery'
  | 'mood'
  | 'cover'

export const COMPANION_IMAGE_STYLE_ANCHOR =
  '自然统一的高质感生活插画与光影美学，色调协调、构图舒展、细节有呼吸感，无多余文字水印。'

export const ANTI_CLONE_REF_SHEET_GUARD =
  '画面中只画一个主角（参考图是同一人物的多角度设定图，不是多人）。严格保持与参考图一致的画风、五官与标志物，但不要照搬参考图中的站姿和视线方向，让动作与眼神自然融入当前场景。'

export const IMAGE_CATEGORY_CONFIG: Readonly<Record<CompanionImageCategory, {
  aspectRatio: ImageAspectRatio
  includeCharacterRef: boolean
  compositionGuide: string
}>> = {
  selfie: {
    aspectRatio: '3:4',
    includeCharacterRef: true,
    compositionGuide: '半身近景（胸部以上），轻松自然的日常定格视角，表情贴合此刻心情，背景轻微虚化，画面中不要出现手机或相机。',
  },
  outing: {
    aspectRatio: '3:4',
    includeCharacterRef: true,
    compositionGuide: '中景半身构图，人物自然融入眼前环境（吹风、眺望、闲逛或忙手头的事），不要呆板站立死盯镜头。',
  },
  food: {
    aspectRatio: '1:1',
    includeCharacterRef: false,
    compositionGuide: '俯拍或斜角美食特写，画面中不出现人物，聚焦食物的色泽、热气、质感与桌面氛围。',
  },
  gift: {
    aspectRatio: '3:4',
    includeCharacterRef: true,
    compositionGuide: '半身或手部近景，人物正在捧着、拆开或端详礼物，神情自然欣喜。',
  },
  hangout: {
    aspectRatio: '4:3',
    includeCharacterRef: true,
    compositionGuide: '横向群像半身构图，人物与伙伴各自有自然动作（聊天、大笑、吃东西或看风景），不需要所有人都看镜头。',
  },
  scenery: {
    aspectRatio: '16:9',
    includeCharacterRef: false,
    compositionGuide: '宽幅纯风景与环境构图，画面中不出现人物，突出光影、海天层次、云团或建筑细节。',
  },
  mood: {
    aspectRatio: '1:1',
    includeCharacterRef: false,
    compositionGuide: '静物与氛围特写，画面中不出现人物，聚焦桌面物件、书页、光影或窗外天气细节。',
  },
  cover: {
    aspectRatio: '16:9',
    includeCharacterRef: true,
    compositionGuide: '宽幅电影感场景封面构图，留出柔和的天空或背景呼吸空间，人物位于画面一侧自然看向前方或融入风景。',
  },
}

/**
 * 根据动态正文轻量推断最合适的配图构图分类。
 */
export function inferMomentImageCategory(text: string, castNames: readonly string[] = []): CompanionImageCategory {
  const t = text.trim()
  const mentionsCast = castNames.some((name) => name.trim().length > 0 && t.includes(name.trim()))
  if (mentionsCast || /(伙伴|大家|一起|宴会|干杯|打赌)/.test(t)) return 'hangout'
  if (/(烤肉|炒饭|早饭|午饭|晚饭|拉面|美食|甜瓜|料理|肉排|咖啡|茶)/.test(t) && !/(我|吹风|甲板|自拍)/.test(t)) return 'food'
  if (/(日落|日出|晚霞|星空|海平线|云团|海浪|风景|暴雨|彩虹)/.test(t) && !/(我|笑|抢|吃|吹风)/.test(t)) return 'scenery'
  if (/(礼物|信物|送|收到)/.test(t)) return 'gift'
  if (/(草帽|书页|笔记本|安静|发呆|雨滴)/.test(t) && t.length < 30) return 'mood'
  return 'outing'
}

function readLocalImageBytes(filePath: string): GeneratedImageBytes | null {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null
    const bytes = fs.readFileSync(filePath)
    if (!bytes.length || bytes.length > 4 * 1024 * 1024) return null
    const ext = path.extname(filePath).toLowerCase()
    const mimeType: GeneratedImageBytes['mimeType'] =
      ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png'
    return { bytes, mimeType }
  } catch {
    return null
  }
}

export interface PrepareCompanionImageGenInput {
  roleId: string
  description: string
  category?: CompanionImageCategory
  /** 可选：显式指定 10 场景垫图策略（省略时由 category / extraReferenceImages 自动推断）。 */
  scene?: ImageRefScene
  /** 可选：指定要手持展示的目标物品/礼物资产 ID（用于 item-showcase 等场景注入物品垫图）。 */
  targetItemAssetId?: string
  aspectRatio?: ImageAspectRatio
  homeRoomId?: string
  universeId?: string
  forceCharacterRef?: boolean
  /** 可选：是否启用辅助 LLM 绘画导演扩写（默认 true；未配置辅助模型或失败时静默回退模板）。 */
  useDirector?: boolean
  /** 可选：当前心情简述，供绘画导演捕捉神情与氛围。 */
  moodSummary?: string
  /** 可选：用户主动指定的额外参考垫图（如聊天中刚发送的图片），按 chat-edit 策略优先占位。 */
  extraReferenceImages?: ReadonlyArray<GeneratedImageBytes>
  signal?: AbortSignal
}

export interface PreparedCompanionImageGen {
  scene: ImageRefScene
  category: CompanionImageCategory
  aspectRatio: ImageAspectRatio
  prompt: string
  visualAnchor: string
  referenceImages: GeneratedImageBytes[]
  refLabels: string[]
  homeRoomId?: string
  directedByLlm?: boolean
}

interface ImageDirectorResult {
  prompt: string
  homeRoom?: string
  aspectRatio?: ImageAspectRatio
}

/**
 * 调用辅助 LLM 将简短场景描述扩写为高质感中文生图提示词，并推断匹配房间与画幅比例。
 *
 * 背景：直接把 10~30 字简短描述发给生图模型容易出图平淡；由辅助模型结合时段光线、穿着与构图方向扩写可显著提升成片质量。
 * 设计意图：仅在已配置可用辅助模型且未取消时发起一次受控 JSON 请求；任何失败或格式异常均返回 null 由上层无缝回退确定性模板。
 * 关键约束：必须通过 compileImageDirectorRequest 签发请求；不得抛异常阻断生图主流程。
 */
async function directCompanionImagePrompt(params: {
  roleName: string
  artStyle: string
  appearanceAnchor?: string
  description: string
  category: CompanionImageCategory
  compositionGuide: string
  includeCharacter: boolean
  moodSummary?: string
  currentOutfit?: string
  availableRooms?: ReadonlyArray<{ id: string; name: string }>
  signal?: AbortSignal
}): Promise<ImageDirectorResult | null> {
  if (params.signal?.aborted) return null
  try {
    const auxConfig = await loadAuxLLMConfig()
    if (!hasLLMAuthentication(auxConfig)) return null
    const request = compileImageDirectorRequest({
      roleName: params.roleName,
      artStyle: params.artStyle,
      appearanceAnchor: params.appearanceAnchor,
      description: params.description,
      category: params.category,
      compositionGuide: params.compositionGuide,
      includeCharacter: params.includeCharacter,
      timeLabel: getTimeOfDayLightLabel(new Date().getHours()),
      moodSummary: params.moodSummary,
      currentOutfit: params.currentOutfit,
      availableRooms: params.availableRooms,
    })
    const raw = await chatComplete({
      config: { ...auxConfig, maxTokens: 420, temperature: 0.6 },
      request,
      caller: 'image-director',
      signal: params.signal,
    })
    const match = raw.match(/\{[\s\S]*\}/)
    if (!match) return null
    const parsed = JSON.parse(match[0]) as Record<string, unknown>
    const prompt = typeof parsed.prompt === 'string' ? parsed.prompt.trim() : ''
    if (!prompt || prompt.length < 12) return null

    const rawRoom = typeof parsed.homeRoom === 'string' ? parsed.homeRoom.trim() : ''
    const validRoom = rawRoom && params.availableRooms?.some((r) => r.id === rawRoom) ? rawRoom : undefined
    const rawRatio = typeof parsed.aspectRatio === 'string' ? parsed.aspectRatio.trim() : ''
    const validRatio = VALID_ASPECT_RATIOS.has(rawRatio as ImageAspectRatio)
      ? (rawRatio as ImageAspectRatio)
      : undefined

    return {
      prompt: prompt.slice(0, 1200),
      homeRoom: validRoom,
      aspectRatio: validRatio,
    }
  } catch (err) {
    log.warn('Image director expansion skipped, falling back to template', { error: String(err) })
    return null
  }
}

const NEW_OUTFIT_KEYWORDS = [
  '风衣', '大衣', '长外套', '外套', '夹克', '卫衣', '毛衣', '西装', '礼服',
  '衬衫', '连衣裙', '长袍', '斗篷', '冲锋衣', '汉服', '和服', '皮衣',
  '牛仔衣', '针织衫', '棉服', '羽绒服', '新衣服', '换上', '试穿',
]

/**
 * 判断生图描述是否明确要求穿戴/试穿一件不在当前穿着里的新服装。
 *
 * 背景：拍试穿新衣服照片时，若继续把旧穿搭（如红色背心）作为当前穿着文本与衣物参考图强行塞进垫图，
 * 图像模型往往被旧垫图拉回原造型，忽略新衣服描述。
 * 设计意图：命中明确新服装词且该词未出现在当前穿着名称中时，仅跳过旧衣物锚点与旧穿搭垫图，仍保留人物脸部参考图。
 * 关键约束：纯函数无 IO；不误伤正常日常自拍（不含新服装词时继续沿用当前穿着垫图）。
 */
export function promptOverridesCurrentOutfit(description: string, currentOutfitLabel: string): boolean {
  const text = description.trim()
  if (!text) return false
  const current = currentOutfitLabel.trim()
  return NEW_OUTFIT_KEYWORDS.some((kw) => text.includes(kw) && !current.includes(kw))
}

/**
 * 将生图类别与输入上下文映射到 10 场景垫图策略表的默认场景。
 */
export function resolveDefaultImageRefScene(params: {
  explicitScene?: ImageRefScene
  category: CompanionImageCategory
  useCharacterRef: boolean
  hasExtraRefs: boolean
  hasTargetItem: boolean
}): ImageRefScene {
  if (params.explicitScene) return params.explicitScene
  if (params.hasExtraRefs) return 'chat-edit'
  if (!params.useCharacterRef) return 'scenery'
  if (params.category === 'hangout') return 'hangout'
  if (params.category === 'cover') return 'profile-visual'
  if (params.category === 'gift' || params.hasTargetItem) return 'item-showcase'
  return 'daily-selfie'
}

/**
 * 统一装配角色生图的提示词、画幅、外观锚点与多职责垫图（基于 10 场景 × 最多 9 张策略表）。
 */
export async function prepareCompanionImageGen(
  input: PrepareCompanionImageGenInput,
): Promise<PreparedCompanionImageGen> {
  const universeId = await resolveUniverseIdForRole(input.roleId, input.universeId)
  let rosterLines: ReturnType<typeof buildRosterLines> = []
  try {
    rosterLines = buildRosterLines(input.roleId, universeId)
  } catch {
    rosterLines = []
  }
  const castNames = rosterLines.map((r) => r.otherName)
  const category = input.category ?? inferMomentImageCategory(input.description, castNames)
  const cfg = IMAGE_CATEGORY_CONFIG[category]
  let aspectRatio = input.aspectRatio ?? cfg.aspectRatio
  const useCharacterRef = input.forceCharacterRef ?? cfg.includeCharacterRef

  const validExtraRefs = Array.isArray(input.extraReferenceImages)
    ? input.extraReferenceImages.filter(
      (extra) => Buffer.isBuffer(extra.bytes) && extra.bytes.length > 0 && extra.bytes.length <= 4 * 1024 * 1024,
    )
    : []

  const scene = resolveDefaultImageRefScene({
    explicitScene: input.scene,
    category,
    useCharacterRef,
    hasExtraRefs: validExtraRefs.length > 0,
    hasTargetItem: Boolean(input.targetItemAssetId),
  })

  const candidates: ReferenceImageCandidate[] = []
  for (let i = 0; i < validExtraRefs.length; i += 1) {
    candidates.push({
      role: 'chat-image',
      label: `chat-ref-${i + 1}`,
      dedupeKey: `chat-ref-${i + 1}`,
      image: validExtraRefs[i],
    })
  }

  let pack: ReturnType<typeof loadRolePack> | null = null
  try {
    pack = loadRolePack(input.roleId, universeId)
  } catch {
    pack = null
  }
  const styleAnchor = pack?.profile?.appearance?.artStyle?.trim() || COMPANION_IMAGE_STYLE_ANCHOR
  const anchorParts: string[] = [styleAnchor]
  let currentOutfitName: string | undefined

  if (useCharacterRef) {
    if (pack?.profile) {
      const appearance = formatRoleAppearanceForImagePrompt(pack.profile)
      if (appearance) anchorParts.push(appearance)
    }

    // 1. 主角身份锚点：覆写头像 → 素底三视图 ref-sheet-<role>-base.png（锁脸不锁衣）→ 常规三视图 → 回退参考图
    const overrideAvatar = readRoleVisualOverrideBytes(input.roleId, 'avatar', { universeId, maxBytes: 4 * 1024 * 1024 })
    if (overrideAvatar) {
      candidates.push({
        role: 'protagonist',
        label: `avatar-override:${input.roleId}`,
        dedupeKey: `protagonist:${input.roleId}`,
        image: overrideAvatar,
      })
    } else {
      const baseSheetPath = resolveRoleAssetFilePath(input.roleId, `visual/ref-sheet-${input.roleId}-base.png`, universeId)
      const baseSheetBytes = baseSheetPath ? readLocalImageBytes(baseSheetPath) : null
      const refSheetPath = baseSheetBytes
        ? baseSheetPath
        : resolveRoleAssetFilePath(input.roleId, `visual/ref-sheet-${input.roleId}.png`, universeId)
      const refSheetBytes = baseSheetBytes ?? (refSheetPath ? readLocalImageBytes(refSheetPath) : null)
      if (refSheetBytes) {
        candidates.push({
          role: 'protagonist',
          label: baseSheetBytes ? `ref-sheet-${input.roleId}-base.png` : `ref-sheet-${input.roleId}.png`,
          dedupeKey: refSheetPath ?? `protagonist:${input.roleId}`,
          image: refSheetBytes,
        })
        anchorParts.push(ANTI_CLONE_REF_SHEET_GUARD)
      } else {
        const fallbackRefs = loadRoleReferenceImages(input.roleId, universeId, 1)
        if (fallbackRefs[0]) {
          candidates.push({
            role: 'protagonist',
            label: 'role-reference-fallback',
            dedupeKey: `protagonist-fallback:${input.roleId}`,
            image: fallbackRefs[0],
          })
        }
      }
    }

    // 2. 当前穿着（支持多件单品各自进入 garment 槽位，最多 4 件；若描述明确要求试穿新衣则跳过旧穿搭垫图）
    try {
      const wearing = await getCurrentWearingSummary(input.roleId)
      if (wearing && !promptOverridesCurrentOutfit(input.description, wearing.label)) {
        const richOutfit = wearing.visualDescription
          ? `${wearing.label}（${wearing.visualDescription}）`
          : wearing.label
        currentOutfitName = richOutfit
        anchorParts.push(`当前穿着：${richOutfit}`)

        let garmentAdded = 0
        try {
          const wardrobe = await listAssets(input.roleId, { kind: 'wardrobe' })
          const wearState = wardrobe.find((a) => a.payload.recordType === 'wear-state')
          const rawSlots =
            wearState && typeof wearState.payload.slots === 'object' && wearState.payload.slots && !Array.isArray(wearState.payload.slots)
              ? (wearState.payload.slots as Record<string, unknown>)
              : {}
          for (const slotId of Object.values(rawSlots)) {
            if (typeof slotId !== 'string') continue
            const garment = wardrobe.find(
              (a) => a.id === slotId && a.payload.recordType !== 'wear-state' && a.payload.recordType !== 'outfit',
            )
            if (!garment) continue
            const imgObj = garment.payload.image as { path?: unknown } | undefined
            const imgPath = typeof imgObj?.path === 'string' && imgObj.path.trim()
              ? imgObj.path.trim()
              : (typeof garment.payload.visualPath === 'string' && garment.payload.visualPath.trim()
                ? resolveRoleAssetFilePath(input.roleId, garment.payload.visualPath.trim(), universeId)
                : null)
            if (!imgPath) continue
            const bytes = readLocalImageBytes(imgPath)
            if (bytes) {
              candidates.push({
                role: 'garment',
                label: `garment:${garment.name}`,
                dedupeKey: path.resolve(imgPath),
                image: bytes,
              })
              garmentAdded += 1
            }
          }
        } catch {
          // 多单品槽位读取降级，下方自动回退套装汇总图
        }

        if (garmentAdded === 0) {
          let outfitPath: string | null = null
          let outfitBytes: GeneratedImageBytes | null = null
          if (wearing.image?.path) {
            outfitBytes = readLocalImageBytes(wearing.image.path)
            if (outfitBytes) outfitPath = wearing.image.path
          }
          if (!outfitBytes && wearing.visualPath) {
            const full = resolveRoleAssetFilePath(input.roleId, wearing.visualPath, universeId)
            outfitBytes = full ? readLocalImageBytes(full) : null
            if (outfitBytes && full) outfitPath = full
          }
          if (outfitBytes) {
            candidates.push({
              role: 'garment',
              label: `outfit:${wearing.label}`,
              dedupeKey: outfitPath ? path.resolve(outfitPath) : `outfit:${wearing.label}`,
              image: outfitBytes,
            })
          }
        }
      }
    } catch {
      // 衣柜读取降级，不阻断生图
    }

    // 2.2 目标物品/礼物参考图（如晒礼物、手持某件文化角/家居小物）
    if (input.targetItemAssetId) {
      try {
        const targetAsset = await getAsset(input.targetItemAssetId)
        if (targetAsset && targetAsset.roleId === input.roleId) {
          const imgObj = targetAsset.payload.image as { path?: unknown } | undefined
          const imgPath = typeof imgObj?.path === 'string' && imgObj.path.trim()
            ? imgObj.path.trim()
            : (typeof targetAsset.payload.visualPath === 'string' && targetAsset.payload.visualPath.trim()
              ? resolveRoleAssetFilePath(input.roleId, targetAsset.payload.visualPath.trim(), universeId)
              : null)
          const itemBytes = imgPath ? readLocalImageBytes(imgPath) : null
          if (itemBytes) {
            candidates.push({
              role: 'item',
              label: `item:${targetAsset.name}`,
              dedupeKey: imgPath ? path.resolve(imgPath) : `item:${targetAsset.id}`,
              image: itemBytes,
            })
          }
        }
      } catch {
        // 物品参考图读取降级
      }
    }

    // 2.5 群像 / 封面场景：检测描述中提及的同世界伙伴，附加其外貌锚点与参考图（最多 4 位由策略表裁决）
    if ((scene === 'hangout' || scene === 'profile-visual') && rosterLines.length > 0) {
      const mentioned = rosterLines.filter(
        (member) => member.otherName.trim().length > 0 && input.description.includes(member.otherName.trim()),
      )
      for (const member of mentioned) {
        try {
          const castPack = loadRolePack(member.otherId, universeId)
          const castAppearance = castPack?.profile ? formatRoleAppearanceForImagePrompt(castPack.profile) : ''
          if (castAppearance) {
            anchorParts.push(`同框伙伴 ${member.otherName}：${castAppearance}`)
          }
        } catch {
          // 伙伴外貌读取降级
        }
        const castOverride = readRoleVisualOverrideBytes(member.otherId, 'avatar', { universeId, maxBytes: 4 * 1024 * 1024 })
        const castRef = castOverride ?? loadRoleReferenceImages(member.otherId, universeId, 1)[0] ?? null
        if (castRef) {
          candidates.push({
            role: 'cast',
            label: `cast:${member.otherName || member.otherId}`,
            dedupeKey: `cast:${member.otherId}`,
            image: castRef,
          })
        }
      }
    }
  }

  // 读取运行时房间资产，合并进导演可选房间列表并用于优先房间垫图
  let homeAssets: Awaited<ReturnType<typeof listAssets>> = []
  try {
    homeAssets = await listAssets(input.roleId, { kind: 'home' })
  } catch {
    homeAssets = []
  }

  const roomMap = new Map<string, { id: string; name: string }>()
  for (const r of pack?.worldDefaults?.rooms ?? []) {
    roomMap.set(r.id, { id: r.id, name: r.name })
  }
  for (const asset of homeAssets) {
    const rid = typeof asset.payload.roomId === 'string' && asset.payload.roomId.trim()
      ? asset.payload.roomId.trim()
      : asset.id
    if (!roomMap.has(rid)) {
      roomMap.set(rid, { id: rid, name: asset.name })
    }
  }

  // 可选：调用辅助 LLM「绘画导演」扩写提示词，并推断匹配房间与画幅比例
  const availableRooms = [...roomMap.values()]
  let resolvedRoomId = input.homeRoomId
  let directedPrompt: string | null = null
  if (input.useDirector !== false) {
    const directed = await directCompanionImagePrompt({
      roleName: pack?.name || input.roleId,
      artStyle: styleAnchor,
      appearanceAnchor: anchorParts.filter(Boolean).join('；'),
      description: input.description.trim(),
      category,
      compositionGuide: cfg.compositionGuide,
      includeCharacter: useCharacterRef,
      moodSummary: input.moodSummary,
      currentOutfit: currentOutfitName,
      availableRooms,
      signal: input.signal,
    })
    if (directed) {
      directedPrompt = directed.prompt
      if (!resolvedRoomId && directed.homeRoom) resolvedRoomId = directed.homeRoom
      if (!input.aspectRatio && directed.aspectRatio) aspectRatio = directed.aspectRatio
    }
  }

  // 3. 若显式指定或由导演推断出房间场景，收集房间底图候选（优先运行时 home 资产配图，回退 Role Pack 默认房间图）
  if (useCharacterRef && resolvedRoomId) {
    let roomAttached = false
    const matchedHomeAsset = homeAssets.find(
      (a) => a.id === resolvedRoomId || a.payload.roomId === resolvedRoomId || a.name === resolvedRoomId,
    )
    const runtimeImg = matchedHomeAsset?.payload.image as { path?: unknown } | undefined
    if (typeof runtimeImg?.path === 'string' && runtimeImg.path) {
      const roomBytes = readLocalImageBytes(runtimeImg.path)
      if (roomBytes) {
        candidates.push({
          role: 'room',
          label: `room-asset:${matchedHomeAsset!.name || matchedHomeAsset!.id}`,
          dedupeKey: path.resolve(runtimeImg.path),
          image: roomBytes,
        })
        roomAttached = true
      }
    }
    if (!roomAttached && pack?.worldDefaults?.rooms) {
      const room = pack.worldDefaults.rooms.find((r) => r.id === resolvedRoomId)
      const roomVisual = room?.visualPath
      if (roomVisual) {
        const full = resolveRoleAssetFilePath(input.roleId, roomVisual, universeId)
        if (full) {
          const roomBytes = readLocalImageBytes(full)
          if (roomBytes) {
            candidates.push({
              role: 'room',
              label: `room:${room.name || room.id}`,
              dedupeKey: path.resolve(full),
              image: roomBytes,
            })
          }
        }
      }
    }
  }

  // 4. 经 10 场景 × 9 垫图策略表统一裁决最终参考图与显式中文图号说明
  const assembled = assembleReferenceSlots(scene, candidates)
  if (assembled.referenceGuide) {
    anchorParts.push(assembled.referenceGuide)
  }

  const prompt = directedPrompt
    ? `${directedPrompt}\n【构图方向】${cfg.compositionGuide}`
    : `${input.description.trim()}\n【构图方向】${cfg.compositionGuide}`
  return {
    scene: assembled.scene,
    category,
    aspectRatio,
    prompt,
    visualAnchor: anchorParts.filter(Boolean).join('；'),
    referenceImages: assembled.referenceImages,
    refLabels: assembled.refLabels,
    ...(resolvedRoomId ? { homeRoomId: resolvedRoomId } : {}),
    directedByLlm: Boolean(directedPrompt),
  }
}
