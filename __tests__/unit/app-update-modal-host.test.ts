import { describe, expect, it } from 'vitest'
import { formatReleaseNotesText } from '../../src/components/AppUpdateModalHost'

describe('AppUpdateModalHost helpers', () => {
  it('清洗 HTML 更新日志为安全纯文本并保留列表结构', () => {
    const html = '<h3>新特性</h3><ul><li>修复自动更新</li><li>优化 &amp; 加固 &lt;script&gt;alert(1)&lt;/script&gt;</li></ul>'
    const text = formatReleaseNotesText(html)
    expect(text).toContain('新特性')
    expect(text).toContain('• 修复自动更新')
    expect(text).toContain('优化 & 加固 <script>alert(1)</script>')
    expect(text).not.toContain('<ul>')
    expect(text).not.toContain('<li>')
  })

  it('支持 electron-updater 版本数组格式并截断超长正文', () => {
    const notes = formatReleaseNotesText([
      { version: '0.1.8', note: '<p>第一条更新</p>' },
      { version: '0.1.7', note: '<p>第二条更新</p>' },
    ])
    expect(notes).toContain('第一条更新')
    expect(notes).toContain('第二条更新')

    const longText = formatReleaseNotesText('a'.repeat(2000))
    expect(longText.length).toBeLessThanOrEqual(1501)
    expect(longText.endsWith('…')).toBe(true)
  })
})
