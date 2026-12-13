import { describe, expect, it } from 'vitest'
import { isMetaAsidePlaceholder, parseAsideSegments, splitAside } from '../../src/shared/aside'
import { buildProcessSummaryText } from '../../src/components/chat/callbacks/resolve-tools-for-message'
import { promptOverridesCurrentOutfit } from '../../electron/main/companion/life/image-gen-prep'

describe('2026-12-14 chat UX & image-gen bugfixes', () => {
  it('filters meta aside placeholders without suppressing real character asides', () => {
    expect(isMetaAsidePlaceholder('(不写独白，遵守本轮要求)')).toBe(true)
    expect(isMetaAsidePlaceholder('(本轮不加独白)')).toBe(true)
    expect(isMetaAsidePlaceholder('(不加独白)')).toBe(true)
    expect(isMetaAsidePlaceholder('这轮说不加，就不加。')).toBe(true)
    expect(isMetaAsidePlaceholder('有人给我买衣服，嘿嘿。')).toBe(false)

    const raw = [
      '没进，我刚翻了衣柜。',
      '~> (不写独白，遵守本轮要求)',
      '你要的话我就加上。',
      '~> 这轮说不加，就不加。',
    ].join('\n')
    const parsed = splitAside(raw)
    expect(parsed.asides).toEqual([])
    expect(parseAsideSegments(raw).every((s) => s.type === 'markdown')).toBe(true)

    const normal = '真的？那我就不客气了！\n~> 有人给我买衣服，嘿嘿。\n你挑吧。'
    expect(splitAside(normal).asides).toEqual(['有人给我买衣服，嘿嘿。'])
  })

  it('maps capability_* and skill_invoke_* tool names to readable Chinese labels', () => {
    const text = buildProcessSummaryText(
      ['image_generate', 'capability_workspace_root_read', 'companion_take_photo'],
      3,
      false,
    )
    expect(text).toBe('已完成 3 步处理 · 生成图片、查看工作区、拍一张照片')

    const runtimeText = buildProcessSummaryText(['capability_companion_runtime_read'], 1, true)
    expect(runtimeText).toBe('已思考并完成 1 步处理 · 查看伙伴状态')

    const fallbackText = buildProcessSummaryText(['capability_other_read', 'skill_invoke_slides'], 2, false)
    expect(fallbackText).toBe('已完成 2 步处理 · 读取运行状态、调用技能')
  })

  it('detects when image description requests a new outfit so old wear-state ref does not override it', () => {
    expect(promptOverridesCurrentOutfit('穿一件深红航海长风衣站在甲板迎风大笑', '轻便红色背心、深蓝短裤')).toBe(true)
    expect(promptOverridesCurrentOutfit('试穿新外套看看帅不帅', '草帽冒险日常装')).toBe(true)
    expect(promptOverridesCurrentOutfit('在甲板晒太阳打个盹，夕阳洒在海面上', '轻便红色背心、深蓝短裤')).toBe(false)
    expect(promptOverridesCurrentOutfit('穿着深蓝外套出门散步', '深蓝外套')).toBe(false)
  })
})
