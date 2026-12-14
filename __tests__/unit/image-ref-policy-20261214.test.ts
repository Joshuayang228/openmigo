import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  IMAGE_REF_SCENE_POLICIES,
  MAX_REFERENCE_IMAGES,
  assembleReferenceSlots,
  type ImageRefScene,
  type ReferenceImageCandidate,
} from '../../electron/main/companion/life/image-ref-policy'
import { resolveDefaultImageRefScene } from '../../electron/main/companion/life/image-gen-prep'
import { buildStudioAssetImagePrompt } from '../../electron/main/companion/application/asset-image-generation'
import { MAX_IMAGE_REFERENCE_COUNT } from '../../electron/main/llm/image-generation'
import { companionTakePhotoTool, imageGenerateTool } from '../../electron/main/tools/builtins/image-generate'

function makeCandidate(
  role: ReferenceImageCandidate['role'],
  label: string,
  dedupeKey?: string,
): ReferenceImageCandidate {
  return {
    role,
    label,
    dedupeKey: dedupeKey ?? `${role}:${label}`,
    image: { bytes: Buffer.from(`img-${role}-${label}`), mimeType: 'image/png' },
  }
}

describe('10-scene x 9-image declarative reference policy', () => {
  it('defines all 10 scenes and aligns max reference count with llm layer', () => {
    const scenes = Object.keys(IMAGE_REF_SCENE_POLICIES) as ImageRefScene[]
    expect(scenes).toHaveLength(10)
    expect(MAX_REFERENCE_IMAGES).toBe(9)
    expect(MAX_IMAGE_REFERENCE_COUNT).toBe(9)
  })

  it('keeps studio-item, scenery, and freeform strictly zero-reference', () => {
    const noisyCandidates: ReferenceImageCandidate[] = [
      makeCandidate('protagonist', 'luffy'),
      makeCandidate('garment', 'red-vest'),
      makeCandidate('room', 'sunny-deck'),
      makeCandidate('room-object', 'lamp'),
    ]
    for (const scene of ['studio-item', 'scenery', 'freeform'] as const) {
      const result = assembleReferenceSlots(scene, noisyCandidates)
      expect(result.referenceImages).toHaveLength(0)
      expect(result.refLabels).toHaveLength(0)
      expect(result.referenceGuide).toBe('')
    }
  })

  it('assembles room-evolution with 1 room + up to 8 room-objects (9 total) and ignores protagonist', () => {
    const candidates: ReferenceImageCandidate[] = [
      makeCandidate('protagonist', 'luffy'),
      makeCandidate('room', '卧室'),
      ...Array.from({ length: 10 }, (_, i) => makeCandidate('room-object', `摆件${i + 1}`)),
    ]
    const result = assembleReferenceSlots('room-evolution', candidates)
    expect(result.referenceImages).toHaveLength(9)
    expect(result.refLabels[0]).toBe('卧室')
    expect(result.refLabels.slice(1)).toHaveLength(8)
    expect(result.referenceGuide).toContain('参考图 1（空间底图：卧室）')
    expect(result.referenceGuide).toContain('按当前时段和天气重新打光')
    expect(result.referenceGuide).toContain('参考图 9（空间摆件：摆件8）')
    expect(result.referenceGuide).not.toContain('主角身份底图')
  })

  it('assembles try-on with protagonist + up to 4 garments + 1 room in priority order and deduplicates by key', () => {
    const candidates: ReferenceImageCandidate[] = [
      makeCandidate('room', '客厅', '/shared/room.png'),
      makeCandidate('garment', '风衣', '/g/1.png'),
      makeCandidate('garment', '风衣重复', '/g/1.png'),
      makeCandidate('garment', '短裤', '/g/2.png'),
      makeCandidate('garment', '草帽', '/g/3.png'),
      makeCandidate('garment', '靴子', '/g/4.png'),
      makeCandidate('garment', '第五件超限', '/g/5.png'),
      makeCandidate('protagonist', '素底三视图', '/p/base.png'),
    ]
    const result = assembleReferenceSlots('try-on', candidates)
    expect(result.refLabels).toEqual(['素底三视图', '风衣', '短裤', '草帽', '靴子', '客厅'])
    expect(result.referenceImages).toHaveLength(6)
    expect(result.referenceGuide).toContain('共 6 张')
    expect(result.referenceGuide).toContain('参考图 1（主角身份底图）')
    expect(result.referenceGuide).toContain('参考图 2（服装单品：风衣）')
    expect(result.referenceGuide).toContain('参考图 6（空间底图：客厅）')
  })

  it('maps categories and inputs to expected default reference scenes', () => {
    expect(resolveDefaultImageRefScene({ category: 'selfie', useCharacterRef: true, hasExtraRefs: true, hasTargetItem: false })).toBe('chat-edit')
    expect(resolveDefaultImageRefScene({ category: 'food', useCharacterRef: false, hasExtraRefs: false, hasTargetItem: false })).toBe('scenery')
    expect(resolveDefaultImageRefScene({ category: 'hangout', useCharacterRef: true, hasExtraRefs: false, hasTargetItem: false })).toBe('hangout')
    expect(resolveDefaultImageRefScene({ category: 'cover', useCharacterRef: true, hasExtraRefs: false, hasTargetItem: false })).toBe('profile-visual')
    expect(resolveDefaultImageRefScene({ category: 'gift', useCharacterRef: true, hasExtraRefs: false, hasTargetItem: false })).toBe('item-showcase')
    expect(resolveDefaultImageRefScene({ category: 'outing', useCharacterRef: true, hasExtraRefs: false, hasTargetItem: true })).toBe('item-showcase')
    expect(resolveDefaultImageRefScene({ category: 'selfie', useCharacterRef: true, hasExtraRefs: false, hasTargetItem: false })).toBe('daily-selfie')
  })

  it('distinguishes room-evolution, furniture studio-item, and culture photography in asset prompt builder', () => {
    const roomSpec = buildStudioAssetImagePrompt({ kind: 'home', name: '阳光甲板客厅', payload: { recordType: 'space' } })
    expect(roomSpec.scene).toBe('room-evolution')
    expect(roomSpec.aspectRatio).toBe('16:9')

    const furnitureSpec = buildStudioAssetImagePrompt({ kind: 'home', name: '暖光航海吊灯', payload: { recordType: 'furniture' } })
    expect(furnitureSpec.scene).toBe('studio-item')
    expect(furnitureSpec.description).toContain('纯白干净背景')

    const photoSpec = buildStudioAssetImagePrompt({ kind: 'culture', name: '傍晚港湾胶片', payload: { type: 'photography' } })
    expect(photoSpec.scene).toBe('scenery')
    expect(photoSpec.description).toContain('摄影作品')

    const bookSpec = buildStudioAssetImagePrompt({ kind: 'culture', name: '航海日志手记', payload: { type: 'book' } })
    expect(bookSpec.scene).toBe('studio-item')
  })

  it('exposes scene and targetItemAssetId on both image_generate and companion_take_photo tool schemas', () => {
    for (const tool of [imageGenerateTool, companionTakePhotoTool]) {
      const props = tool.parameters.properties as Record<string, { enum?: string[]; type?: string }>
      expect(props.scene?.enum).toHaveLength(10)
      expect(props.scene?.enum).toContain('item-showcase')
      expect(props.scene?.enum).toContain('room-evolution')
      expect(props.targetItemAssetId?.type).toBe('string')
    }
  })

  it('verifies clean character-free room sheets for Luffy and all 9 cast ref sheets exist on disk', () => {
    const rolesRoot = path.resolve('electron/main/companion/universes/default/roles')
    const luffyWorld = JSON.parse(fs.readFileSync(path.join(rolesRoot, 'luffy/world.default.json'), 'utf8'))
    expect(luffyWorld.home.visualPath).toBe('visual/room-shared-deck-v1.png')
    for (const room of luffyWorld.rooms as Array<{ visualPath: string }>) {
      expect(room.visualPath).not.toContain('thousand-sunny-interior')
      expect(room.visualPath).not.toContain('thousand-sunny-crew-scene')
      expect(fs.existsSync(path.join(rolesRoot, 'luffy', room.visualPath))).toBe(true)
    }

    const castIds = ['zoro', 'nami', 'usopp', 'sanji', 'chopper', 'robin', 'franky', 'brook', 'jinbe']
    for (const id of castIds) {
      expect(fs.existsSync(path.join(rolesRoot, id, 'profile.json'))).toBe(true)
      expect(fs.existsSync(path.join(rolesRoot, id, 'visual', `ref-sheet-${id}.png`))).toBe(true)
    }
  })
})
