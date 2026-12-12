import { describe, expect, it } from 'vitest'
import { wrapTextLines } from '../../src/shared/share-card-renderer'

describe('share-card-renderer text wrapping', () => {
  it('wraps CJK and mixed text cleanly while preserving empty paragraphs', () => {
    const lines = wrapTextLines('今天甲板上的风特别舒服，大家一起吃了烤肉。\n\n明天继续向下一座岛出发！', 10)
    expect(lines).toContain('')
    expect(lines.every((line) => line.length <= 10)).toBe(true)
    expect(lines.join('')).toContain('今天甲板上的风特别舒服')
    expect(lines.join('')).toContain('明天继续向下一座岛出发！')
  })
})
