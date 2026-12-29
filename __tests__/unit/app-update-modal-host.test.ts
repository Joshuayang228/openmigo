import { describe, expect, it } from 'vitest'
import {
  formatReleaseNotesText,
  formatUpdaterDownloadError,
  resolveUpdaterManualTarget,
} from '../../src/components/AppUpdateModalHost'
import {
  isUpdatePromptActive,
  resetUpdaterPromptCoordination,
  setUpdatePromptActive,
  subscribeUpdatePromptActive,
} from '../../src/components/updater/updater-prompt-coordination'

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

  it('按目标架构映射受控官方手动下载枚举并安全清洗 IPC 错误（不透传堆栈或路径）', () => {
    expect(resolveUpdaterManualTarget('arm64')).toBe('arm64_dmg')
    expect(resolveUpdaterManualTarget('x64')).toBe('x64_dmg')
    expect(resolveUpdaterManualTarget(null)).toBe('release_page')
    expect(resolveUpdaterManualTarget(undefined)).toBe('release_page')

    expect(
      formatUpdaterDownloadError(
        new Error("Error invoking remote method 'updater:download': Error: 自动更新实际选中的文件与目标架构 arm64 不一致，已拦截下载；请前往官方 Release 页面手动下载对应安装包。"),
      ),
    ).toBe('自动更新实际选中的文件与目标架构 arm64 不一致，已拦截下载；请前往官方 Release 页面手动下载对应安装包。')

    // 英文堆栈 / 本地路径必须回退为通用用户友好文案
    expect(formatUpdaterDownloadError(new Error('ENOENT: /Users/alice/app.zip at updater.js:42'))).toBe('下载更新失败，请检查网络后重试。')
    expect(formatUpdaterDownloadError(new Error('network_timeout'))).toBe('下载更新失败，请检查网络后重试。')
  })

  it('更新弹窗与启动轻提示互斥协调器正确广播状态并在取消订阅后停止通知', () => {
    resetUpdaterPromptCoordination()
    const seen: boolean[] = []
    const off = subscribeUpdatePromptActive((active) => seen.push(active))

    expect(isUpdatePromptActive()).toBe(false)
    setUpdatePromptActive(true)
    setUpdatePromptActive(true)
    setUpdatePromptActive(false)
    off()
    setUpdatePromptActive(true)

    expect(seen).toEqual([true, false])
    resetUpdaterPromptCoordination()
    expect(isUpdatePromptActive()).toBe(false)
  })
})
