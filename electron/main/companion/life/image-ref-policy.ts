/**
 * 人物世界 10 场景 × 9 图参考垫图编排策略（单一事实源）。
 *
 * 背景：此前生图垫图上限硬编码为 3 张且仅按“人 + 衣 + 房”线性拼接，导致多单品穿搭、
 *       家居空间添物演化、晒礼物/手持物品、多人合照与自由创作缺乏清晰边界，且多图喂入时缺少显式图号角色说明。
 * 设计意图：
 * 1. 将全应用所有生图入口收敛为 10 个明确场景（`IMAGE_REF_SCENE_POLICIES`），支持最多 9 张参考垫图；
 * 2. 按场景声明允许的槽位角色、优先级与张数上限，零硬编码散落；
 * 3. 自动为每张实际喂入的参考图生成显式中文图号索引（含房间底图跨时段/跨天气重打光声明），
 *    防止多图模型把白天底图阳光照抄进深夜场景或混淆人/衣/物职责。
 * 关键约束：
 * - 纯函数无 IO；`studio-item` / `scenery` / `freeform` 严禁注入人物垫图；
 * - 槽位按优先级排序，若老模型/中转站仅支持 3 张参考图，底层客户端可安全截断前 3 张不丢主锚点。
 */

import type { GeneratedImageBytes } from '../../llm/image-generation'

export const MAX_REFERENCE_IMAGES = 9

export type ImageRefScene =
  | 'studio-item'
  | 'room-evolution'
  | 'try-on'
  | 'daily-selfie'
  | 'item-showcase'
  | 'hangout'
  | 'profile-visual'
  | 'scenery'
  | 'chat-edit'
  | 'freeform'

export type ImageRefSlotRole =
  | 'protagonist'
  | 'garment'
  | 'room'
  | 'room-object'
  | 'item'
  | 'cast'
  | 'chat-image'

export interface ImageRefSlotRule {
  role: ImageRefSlotRole
  maxCount: number
}

export interface ImageRefScenePolicy {
  scene: ImageRefScene
  labelZh: string
  maxTotal: number
  includeStyleAnchor: boolean
  /** 按优先级排列的允许槽位；截断降级时天然保留最核心锚点 */
  slots: readonly ImageRefSlotRule[]
}

export const IMAGE_REF_SCENE_POLICIES: Readonly<Record<ImageRefScene, ImageRefScenePolicy>> = {
  'studio-item': {
    scene: 'studio-item',
    labelZh: '单品建档（纯白底无人物）',
    maxTotal: 0,
    includeStyleAnchor: true,
    slots: [],
  },
  'room-evolution': {
    scene: 'room-evolution',
    labelZh: '空间增量演化（原房间底图 + 归置物品）',
    maxTotal: MAX_REFERENCE_IMAGES,
    includeStyleAnchor: true,
    slots: [
      { role: 'room', maxCount: 1 },
      { role: 'room-object', maxCount: 8 },
    ],
  },
  'try-on': {
    scene: 'try-on',
    labelZh: '穿搭试穿照（素底锁脸 + 多单品锁衣）',
    maxTotal: MAX_REFERENCE_IMAGES,
    includeStyleAnchor: true,
    slots: [
      { role: 'protagonist', maxCount: 1 },
      { role: 'garment', maxCount: 4 },
      { role: 'room', maxCount: 1 },
    ],
  },
  'daily-selfie': {
    scene: 'daily-selfie',
    labelZh: '日常自拍与生活照',
    maxTotal: MAX_REFERENCE_IMAGES,
    includeStyleAnchor: true,
    slots: [
      { role: 'protagonist', maxCount: 1 },
      { role: 'garment', maxCount: 4 },
      { role: 'room', maxCount: 1 },
      { role: 'item', maxCount: 1 },
    ],
  },
  'item-showcase': {
    scene: 'item-showcase',
    labelZh: '晒礼物与手持物件互动',
    maxTotal: MAX_REFERENCE_IMAGES,
    includeStyleAnchor: true,
    slots: [
      { role: 'protagonist', maxCount: 1 },
      { role: 'item', maxCount: 2 },
      { role: 'garment', maxCount: 3 },
      { role: 'room', maxCount: 1 },
    ],
  },
  hangout: {
    scene: 'hangout',
    labelZh: '多人同框与聚会合照',
    maxTotal: MAX_REFERENCE_IMAGES,
    includeStyleAnchor: true,
    slots: [
      { role: 'protagonist', maxCount: 1 },
      { role: 'cast', maxCount: 4 },
      { role: 'garment', maxCount: 2 },
      { role: 'room', maxCount: 1 },
    ],
  },
  'profile-visual': {
    scene: 'profile-visual',
    labelZh: '角色头像与主页封面',
    maxTotal: MAX_REFERENCE_IMAGES,
    includeStyleAnchor: true,
    slots: [
      { role: 'protagonist', maxCount: 1 },
      { role: 'garment', maxCount: 2 },
      { role: 'room', maxCount: 1 },
      { role: 'cast', maxCount: 2 },
    ],
  },
  scenery: {
    scene: 'scenery',
    labelZh: '纯风景、足迹、美食与摄影',
    maxTotal: 0,
    includeStyleAnchor: true,
    slots: [],
  },
  'chat-edit': {
    scene: 'chat-edit',
    labelZh: '用户发图二创与陪我看图',
    maxTotal: MAX_REFERENCE_IMAGES,
    includeStyleAnchor: false,
    slots: [
      { role: 'chat-image', maxCount: 3 },
      { role: 'protagonist', maxCount: 1 },
      { role: 'garment', maxCount: 2 },
    ],
  },
  freeform: {
    scene: 'freeform',
    labelZh: '自由创作与工作区出图',
    maxTotal: 0,
    includeStyleAnchor: false,
    slots: [],
  },
}

export interface ReferenceImageCandidate {
  role: ImageRefSlotRole
  label: string
  /** 去重键（通常是规范化后的本地文件路径或摘要 ID） */
  dedupeKey?: string
  image: GeneratedImageBytes
}

export interface AssembledReferenceSlots {
  scene: ImageRefScene
  referenceImages: GeneratedImageBytes[]
  refLabels: string[]
  /** 显式中文图号角色说明，可直接拼入视觉锚点，避免多图串台 */
  referenceGuide: string
}

function describeSlotInstruction(index: number, candidate: ReferenceImageCandidate): string {
  const n = index + 1
  const cleanLabel = candidate.label.replace(/^[a-z-]+:/i, '').trim()
  switch (candidate.role) {
    case 'protagonist':
      return `参考图 ${n}（主角身份底图）：仅参考五官、发型、标志性特征与体型画风，服装与动作按正文描述。`
    case 'garment':
      return `参考图 ${n}（服装单品${cleanLabel ? `：${cleanLabel}` : ''}）：保持该单品版型、颜色与材质细节，穿在人物身上。`
    case 'room':
      return `参考图 ${n}（空间底图${cleanLabel ? `：${cleanLabel}` : ''}）：仅参考房间格局、建筑结构与原有家具位置，光影与窗外天色按当前时段和天气重新打光。`
    case 'room-object':
      return `参考图 ${n}（空间摆件${cleanLabel ? `：${cleanLabel}` : ''}）：保持该物品外观与材质细节，自然摆放在房间合理位置。`
    case 'item':
      return `参考图 ${n}（目标物品/礼物${cleanLabel ? `：${cleanLabel}` : ''}）：保持该物品外观细节一致，用于人物手持或近景展示。`
    case 'cast':
      return `参考图 ${n}（同框伙伴${cleanLabel ? `：${cleanLabel}` : ''}）：保持该伙伴的五官、发型与辨识特征。`
    case 'chat-image':
      return `参考图 ${n}（用户提供原图${cleanLabel ? `：${cleanLabel}` : ''}）：按用户要求以此图为核心参考进行编辑或二次创作。`
  }
}

/**
 * 按场景策略与槽位优先级装配最终参考图数组与显式图号说明。
 */
export function assembleReferenceSlots(
  scene: ImageRefScene,
  candidates: readonly ReferenceImageCandidate[],
): AssembledReferenceSlots {
  const policy = IMAGE_REF_SCENE_POLICIES[scene]
  if (!policy || policy.maxTotal <= 0 || policy.slots.length === 0) {
    return { scene, referenceImages: [], refLabels: [], referenceGuide: '' }
  }

  const picked: ReferenceImageCandidate[] = []
  const seenKeys = new Set<string>()

  for (const slot of policy.slots) {
    if (picked.length >= policy.maxTotal) break
    let countForRole = 0
    for (const candidate of candidates) {
      if (candidate.role !== slot.role) continue
      if (countForRole >= slot.maxCount || picked.length >= policy.maxTotal) break
      if (!Buffer.isBuffer(candidate.image.bytes) || candidate.image.bytes.length === 0 || candidate.image.bytes.length > 4 * 1024 * 1024) {
        continue
      }
      const key = candidate.dedupeKey?.trim()
      if (key && seenKeys.has(key)) continue
      if (key) seenKeys.add(key)
      picked.push(candidate)
      countForRole += 1
    }
  }

  const referenceImages = picked.map((item) => item.image)
  const refLabels = picked.map((item) => item.label)
  const referenceGuide = picked.length > 0
    ? `多图参考说明（共 ${picked.length} 张）：${picked.map((c, idx) => describeSlotInstruction(idx, c)).join(' ')}`
    : ''

  return { scene, referenceImages, refLabels, referenceGuide }
}
