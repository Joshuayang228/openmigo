import { expect, test, type ElectronApplication } from '@playwright/test'
import { _electron as electron } from 'playwright'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { closeElectronForTeardown, openSettingsFromColdStart } from './electron-helpers'

test('Windows 原生标题栏跟随四种外观并在重新加载后恢复', async () => {
  test.skip(process.platform !== 'win32', '仅 Windows 原生标题栏')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'openmigo-theme-'))
  let app: ElectronApplication | undefined
  try {
    const desktop = await electron.launch({
      args: [fileURLToPath(new URL('../../dist-electron/index.js', import.meta.url)), '--user-data-dir=' + dir, '--no-sandbox'],
      env: { ...process.env, NODE_ENV: 'production', LLM_API_KEY: '', LLM_BASE_URL: '', LLM_MODEL: '' },
    })
    app = desktop
    const page = await desktop.firstWindow()
    const source = () => desktop.evaluate(({ nativeTheme }) => nativeTheme.themeSource)
    await openSettingsFromColdStart(page)
    await page.getByTestId('settings-nav-appearance').click()
    for (const [id, mode] of [['yao-stone', 'dark'], ['song-smoke', 'light'], ['deep-plum', 'dark'], ['porcelain-blue', 'light']] as const) {
      await page.getByTestId('settings-theme-' + id).click()
      await expect(page.locator('html')).toHaveAttribute('data-theme', id)
      await expect.poll(source).toBe(mode)
    }
    await expect(page.evaluate(() => window.electronAPI.settings.syncNativeTheme('system' as never))).rejects.toThrow('无效的窗口主题')
    expect(await source()).toBe('light')
    await page.evaluate(() => localStorage.setItem('theme', 'deep-plum'))
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'deep-plum')
    await expect.poll(source).toBe('dark')
  } finally {
    await closeElectronForTeardown(app)
    await rm(dir, { recursive: true, force: true, maxRetries: 6 })
  }
})
