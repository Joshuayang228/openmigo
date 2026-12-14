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

import type { CompanionGenerateAssetImageResult } from '../../../../src/shared/types'
import { loadImageGenerationConfig } from '../../llm/aux-config'
import { requestGeneratedImage, type ImageAspectRatio } from '../../llm/image-generation'
import { normalizeGeneratedImage } from '../../utils/generated-image-codec'
import { compileImageGenerationRequest } from '../../prompts/registered-request'
import { createLogger } from '../../utils/logger'
import { broadcastCompanionAssetUpdated } from '../adapters/media-broadcast'
import { saveManagedCompanionImageBytes } from '../adapters/starter-visual-media'
import { loadRolePack } from '../identity/loader'
import { attachWorldAssetImage, getAsset } from '../life/assets'
import { COMPANION_IMAGE_STYLE_ANCHOR, prepareCompanionImageGen } from '../life/image-gen-prep'
import type { CompanionAsset } from '../types'

const log = createLogger('AssetImageGen')

export interface StudioAssetPromptSpec {
  description: string
  aspectRatio: ImageAspectRatio
  useCharacterTryOn: boolean
}

/**
 * 按资产类型构造白底单品 / 物件 / 房间场景生图描述。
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
        useCharacterTryOn: true,
      }
    }
    return {
      description: `单件衣物白底平铺展示图：「${name}」${detailText}。纯白干净背景，无人物、无衣架、无模特、无文字与水印，居中完整呈现服装版型、领口、质感与颜色细节，柔和棚拍漫射光。`,
      aspectRatio: '3:4',
      useCharacterTryOn: false,
    }
  }

  if (asset.kind === 'home') {
    return {
      description: `室内空间场景图：「${name}」${detailText}。干净明亮的温暖生活空间视角，无人物入镜、无文字与水印，光影自然有生活质感。`,
      aspectRatio: '16:9',
      useCharacterTryOn: false,
    }
  }

  if (asset.kind === 'footprint') {
    return {
      description: `旅途风景明信片视角：「${name}」${detailText}。无人物正脸、无文字与水印，自然光影与氛围感构图。`,
      aspectRatio: '4:3',
      useCharacterTryOn: false,
    }
  }

  return {
    description: `精致物件展示图：「${name}」${detailText}。干净浅素色背景，无人物、无文字与水印，主体居中清晰，柔和自然光影。`,
    aspectRatio: '1:1',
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

  let styleAnchor = COMPANION_IMAGE_STYLE_ANCHOR
  try {
    const pack = loadRolePack(roleId)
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
      description: spec.description,
      category: 'outing',
      aspectRatio: spec.aspectRatio,
      skipDirector: true,
      signal,
    })
    prompt = prepared.prompt
    anchor = prepared.visualAnchor
    referenceImages = prepared.referenceImages
    aspectRatio = prepared.aspectRatio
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
