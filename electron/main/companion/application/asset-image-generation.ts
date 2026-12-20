/**
 * 人物世界资产一键生成 / 重绘配图应用服务（衣柜白底单品图 / 穿搭图 / 家居场景与物件图）。
 *
 * 背景：此前新建衣物或家居资产（如「防风轻便外搭」）若未在对话里手动配图，人物世界卡片只能长期显示「暂无图片」，
 * 也没有干净白底单品图可供后续换装拍照作衣物垫图。
 * 设计意图：按资产类型自动拼装干净的白底单品 / 物件 / 场景提示词（单件衣物不带人物、整套穿搭自动复用素底身份图），
 * 经统一生图路由生成并原子挂载至 `companion_assets`，完成后广播实时刷新。
 * 关键约束：
 * - 不直接导入 `electron` 或 `ipc/`；磁盘落盘与窗口广播经 adapters 层完成；
 * - 所有生图请求必须通过 `compileImageGenerationRequest` 签发，严禁绕过注册配方；
 * - 未配置生图模型时返回友好提示，不抛未捕获异常。
 */

import fs from 'node:fs'
import path from 'node:path'
import type { CompanionGenerateAssetImageResult } from '../../../../src/shared/types'
import { loadImageGenerationConfig } from '../../llm/aux-config'
import { requestGeneratedImage, type GeneratedImageBytes, type ImageAspectRatio } from '../../llm/image-generation'
import { normalizeGeneratedImage } from '../../utils/generated-image-codec'
import { compileImageGenerationRequest } from '../../prompts/registered-request'
import { createLogger } from '../../utils/logger'
import { broadcastCompanionAssetUpdated } from '../adapters/media-broadcast'
import { saveManagedCompanionImageBytes } from '../adapters/starter-visual-media'
import { loadRolePack, resolveRoleAssetFilePath } from '../identity/loader'
import { resolveUniverseIdForRole } from '../core/scope'
import { attachWorldAssetImage, getAsset, listAssets } from '../life/assets'
import { COMPANION_IMAGE_STYLE_ANCHOR, prepareCompanionImageGen } from '../life/image-gen-prep'
import {
  assembleReferenceSlots,
  type ImageRefScene,
  type ReferenceImageCandidate,
} from '../life/image-ref-policy'
import type { CompanionAsset } from '../types'

const log = createLogger('AssetImageGen')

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

export interface StudioAssetPromptSpec {
  description: string
  aspectRatio: ImageAspectRatio
  scene: ImageRefScene
  useCharacterTryOn: boolean
}

/**
 * 按资产类型构造白底单品 / 物件 / 空间演化 / 摄影生图描述与参考图场景。
 */
export function buildStudioAssetImagePrompt(
  asset: Pick<CompanionAsset, 'kind' | 'name' | 'payload'>,
): StudioAssetPromptSpec {
  const name = asset.name.trim()
  const visualDesc = typeof asset.payload.visualDescription === 'string' ? asset.payload.visualDescription.trim() : ''
  const desc = typeof asset.payload.description === 'string' ? asset.payload.description.trim() : ''
  const color = typeof asset.payload.color === 'string' ? asset.payload.color.trim() : ''
  const style = typeof asset.payload.style === 'string' ? asset.payload.style.trim() : ''
  const detailParts = [visualDesc || desc, color ? `色调：${color}` : '', style ? `风格：${style}` : ''].filter(Boolean)
  const detailText = detailParts.length ? `，${detailParts.join('，')}` : ''

  if (asset.kind === 'wardrobe') {
    const rt = String(asset.payload.recordType ?? '')
    if (rt === 'outfit' || rt === 'wear-state') {
      return {
        description: `人物全身穿搭展示照，自然站姿微笑，完整展示整套穿着「${name}」${detailText}，光线明亮自然、服装版型与细节清晰。`,
        aspectRatio: '3:4',
        scene: 'try-on',
        useCharacterTryOn: true,
      }
    }
    return {
      description: `单件衣物白底平铺展示图：「${name}」${detailText}。纯白干净背景，无人物、无衣架、无模特、无文字与水印，居中完整呈现服装版型、领口、质感与颜色细节，柔和棚拍漫射光。`,
      aspectRatio: '3:4',
      scene: 'studio-item',
      useCharacterTryOn: false,
    }
  }

  if (asset.kind === 'home') {
    const rt = String(asset.payload.recordType ?? '')
    if (rt === 'furniture' || rt === 'item' || rt === 'object') {
      return {
        description: `家居单品白底展示图：「${name}」${detailText}。纯白干净背景，无人物、无文字与水印，居中完整呈现家具或摆件的造型、材质与细节，柔和棚拍漫射光。`,
        aspectRatio: '1:1',
        scene: 'studio-item',
        useCharacterTryOn: false,
      }
    }
    return {
      description: `室内空间场景图：「${name}」${detailText}。干净明亮的温暖生活空间视角，无人物入镜、无文字与水印，光影自然有生活质感。`,
      aspectRatio: '16:9',
      scene: 'room-evolution',
      useCharacterTryOn: false,
    }
  }

  if (asset.kind === 'footprint') {
    return {
      description: `旅途风景明信片视角：「${name}」${detailText}。无人物正脸、无文字与水印，自然光影与氛围感构图。`,
      aspectRatio: '4:3',
      scene: 'scenery',
      useCharacterTryOn: false,
    }
  }

  if (asset.kind === 'culture' && String(asset.payload.type ?? '') === 'photography') {
    return {
      description: `生活纪实摄影作品：「${name}」${detailText}。自然光影与真实镜头感构图，无人物正脸、无多余文字与水印。`,
      aspectRatio: '4:3',
      scene: 'scenery',
      useCharacterTryOn: false,
    }
  }

  return {
    description: `精致物件展示图：「${name}」${detailText}。干净浅素色背景，无人物、无文字与水印，主体居中清晰，柔和自然光影。`,
    aspectRatio: '1:1',
    scene: 'studio-item',
    useCharacterTryOn: false,
  }
}

export async function generateAndAttachWorldAssetImage(
  roleId: string,
  assetId: string,
  signal?: AbortSignal,
): Promise<CompanionGenerateAssetImageResult> {
  const config = await loadImageGenerationConfig()
  if (!config) {
    return { ok: false, error: '请先在「设置 → 模型」中配置生图模型。' }
  }

  const asset = await getAsset(assetId)
  if (!asset || asset.roleId !== roleId) {
    return { ok: false, error: '该生活资产不存在或不属于当前伙伴。' }
  }

  const expectedOutfitVersion =
    asset.kind === 'wardrobe' && ['outfit', 'wear-state'].includes(String(asset.payload.recordType))
      && Number.isSafeInteger(asset.payload.outfitVersion)
      ? Number(asset.payload.outfitVersion)
      : undefined

  const universeId = await resolveUniverseIdForRole(roleId)
  let styleAnchor = COMPANION_IMAGE_STYLE_ANCHOR
  try {
    const pack = loadRolePack(roleId, universeId)
    if (pack.profile?.appearance?.artStyle?.trim()) {
      styleAnchor = pack.profile.appearance.artStyle.trim()
    }
  } catch {
    // 使用平台默认画风锚点
  }

  const spec = buildStudioAssetImagePrompt(asset)
  let prompt = spec.description
  let anchor = styleAnchor
  let referenceImages: Awaited<ReturnType<typeof prepareCompanionImageGen>>['referenceImages'] = []
  let aspectRatio: ImageAspectRatio = spec.aspectRatio

  if (spec.useCharacterTryOn) {
    const prepared = await prepareCompanionImageGen({
      roleId,
      universeId,
      description: spec.description,
      category: 'outing',
      scene: 'try-on',
      aspectRatio: spec.aspectRatio,
      useDirector: false,
      signal,
    })
    prompt = prepared.prompt
    anchor = prepared.visualAnchor
    referenceImages = prepared.referenceImages
    aspectRatio = prepared.aspectRatio
  } else if (spec.scene === 'room-evolution') {
    // 空间增量演化：原房间底图（优先 Role Pack 原始 visualPath 防多代画质漂移）+ 归属于该空间的物品图（最多 8 件）
    const candidates: ReferenceImageCandidate[] = []
    const baseVisualPath = typeof asset.payload.visualPath === 'string' && asset.payload.visualPath.trim()
      ? resolveRoleAssetFilePath(roleId, asset.payload.visualPath.trim(), universeId)
      : null
    const runtimeRoomImg = asset.payload.image as { path?: unknown } | undefined
    const roomImgPath = baseVisualPath
      ?? (typeof runtimeRoomImg?.path === 'string' && runtimeRoomImg.path.trim() ? runtimeRoomImg.path.trim() : null)
    const roomBytes = roomImgPath ? readLocalImageBytes(roomImgPath) : null
    if (roomBytes && roomImgPath) {
      candidates.push({
        role: 'room',
        label: `room:${asset.name}`,
        dedupeKey: path.resolve(roomImgPath),
        image: roomBytes,
      })
    }

    const roomMatchKeys = new Set<string>([asset.id])
    if (typeof asset.payload.roomId === 'string' && asset.payload.roomId.trim()) {
      roomMatchKeys.add(asset.payload.roomId.trim())
    }
    const isResidence = String(asset.payload.recordType ?? '') === 'residence'
    const allAssets = await listAssets(roleId)
    const objectNames: string[] = []
    for (const item of allAssets) {
      if (item.id === asset.id) continue
      const spaceId = typeof item.payload.spaceId === 'string' ? item.payload.spaceId.trim() : ''
      const itemRoomId = typeof item.payload.roomId === 'string' ? item.payload.roomId.trim() : ''
      const belongsHere =
        (spaceId && roomMatchKeys.has(spaceId))
        || (itemRoomId && roomMatchKeys.has(itemRoomId))
        || (isResidence && item.payload.displayInHome === true)
      if (!belongsHere) continue
      const itemImgObj = item.payload.image as { path?: unknown } | undefined
      const itemImgPath = typeof itemImgObj?.path === 'string' && itemImgObj.path.trim()
        ? itemImgObj.path.trim()
        : (typeof item.payload.visualPath === 'string' && item.payload.visualPath.trim()
          ? resolveRoleAssetFilePath(roleId, item.payload.visualPath.trim(), universeId)
          : null)
      const itemBytes = itemImgPath ? readLocalImageBytes(itemImgPath) : null
      if (itemBytes && itemImgPath) {
        candidates.push({
          role: 'room-object',
          label: `room-object:${item.name}`,
          dedupeKey: path.resolve(itemImgPath),
          image: itemBytes,
        })
        objectNames.push(item.name)
      }
    }

    const assembled = assembleReferenceSlots('room-evolution', candidates)
    if (assembled.referenceImages.length > 0) {
      referenceImages = assembled.referenceImages
      if (assembled.referenceGuide) {
        anchor = `${styleAnchor}；${assembled.referenceGuide}`
      }
      if (objectNames.length > 0) {
        prompt = `${spec.description} 在保持原有空间格局与主要结构不变的前提下，将以下新添置物件自然融入并摆放在合理位置：${objectNames.slice(0, 8).join('、')}。`
      }
    }
  }

  try {
    const response = await requestGeneratedImage(
      config,
      compileImageGenerationRequest(prompt, anchor),
      signal,
      { referenceImages, aspectRatio },
    )
    const normalized = await normalizeGeneratedImage(response.bytes, signal)
    const imageRef = saveManagedCompanionImageBytes(normalized.bytes, normalized.width, normalized.height)
    const linked = await attachWorldAssetImage(assetId, imageRef, {
      expectedRoleId: roleId,
      expectedOutfitVersion,
    })
    if (!linked.ok) {
      return { ok: false, error: linked.error }
    }
    broadcastCompanionAssetUpdated({ roleId, assetId, kind: asset.kind })
    return { ok: true, assetId, imageId: imageRef.id }
  } catch (err) {
    log.warn('Generate world asset image failed', { roleId, assetId, error: String(err) })
    return { ok: false, error: '配图生成失败，请检查生图模型配置或稍后重试。' }
  }
}
