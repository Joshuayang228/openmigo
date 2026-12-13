import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildStudioAssetImagePrompt } from '../../electron/main/companion/application/asset-image-generation'
import { resolveCurrentWearingSummary } from '../../electron/main/companion/life/assets'
import type { CompanionAsset } from '../../electron/main/companion/types'

describe('2026-12-14 layered image-gen (plain base sheet + visualDescription + studio asset prompts)', () => {
  it('ships Luffy plain-outfit neutral identity sheet ref-sheet-luffy-base.png', () => {
    const baseSheet = path.resolve(
      process.cwd(),
      'electron/main/companion/universes/default/roles/luffy/visual/ref-sheet-luffy-base.png',
    )
    expect(fs.existsSync(baseSheet)).toBe(true)
    expect(fs.statSync(baseSheet).size).toBeGreaterThan(50_000)
  })

  it('propagates garment visualDescription into CurrentWearingSummary for image director', () => {
    const assets: CompanionAsset[] = [
      {
        id: 'wear-1',
        roleId: 'luffy',
        kind: 'wardrobe',
        name: '当前穿搭',
        payload: { recordType: 'wear-state', slots: { outerwear: 'coat-1' }, outfitVersion: 2 },
        acquiredAt: 1,
        sourceEventId: null,
      },
      {
        id: 'coat-1',
        roleId: 'luffy',
        kind: 'wardrobe',
        name: '深红航海长风衣',
        payload: {
          recordType: 'garment',
          category: 'outerwear',
          visualDescription: '深红色过膝立领长风衣，金色双排扣，轻质防风帆布材质',
        },
        acquiredAt: 1,
        sourceEventId: null,
      },
    ]

    const wearing = resolveCurrentWearingSummary(assets)
    expect(wearing?.label).toContain('深红航海长风衣')
    expect(wearing?.visualDescription).toContain('深红色过膝立领长风衣')
  })

  it('builds white-background no-person studio prompts for single garments and try-on prompts for outfits', () => {
    const garmentSpec = buildStudioAssetImagePrompt({
      kind: 'wardrobe',
      name: '防风轻便外搭',
      payload: {
        recordType: 'garment',
        category: 'outerwear',
        visualDescription: '米白色连帽防风薄外套，袖口收紧',
      },
    })
    expect(garmentSpec.useCharacterTryOn).toBe(false)
    expect(garmentSpec.aspectRatio).toBe('3:4')
    expect(garmentSpec.description).toContain('纯白干净背景')
    expect(garmentSpec.description).toContain('无人物')
    expect(garmentSpec.description).toContain('米白色连帽防风薄外套')

    const outfitSpec = buildStudioAssetImagePrompt({
      kind: 'wardrobe',
      name: '海风远航套装',
      payload: { recordType: 'outfit' },
    })
    expect(outfitSpec.useCharacterTryOn).toBe(true)
    expect(outfitSpec.aspectRatio).toBe('3:4')

    const homeSpec = buildStudioAssetImagePrompt({
      kind: 'home',
      name: '草坪甲板休息角',
      payload: { recordType: 'space', description: '木质躺椅与遮阳棚' },
    })
    expect(homeSpec.useCharacterTryOn).toBe(false)
    expect(homeSpec.aspectRatio).toBe('16:9')
  })
})
