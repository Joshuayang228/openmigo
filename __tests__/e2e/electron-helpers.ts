/**
 * Electron E2E 共享导航与 teardown 工具。
 *
 * 背景：产品冷启动已由全屏设置页改为居中冷启动弹窗，主导航入口迁移至左侧 NavigationRail；
 *       且主进程存在系统托盘拦截及 will-quit 异步退出窗口，直接调用 app.close() 在失败收尾时可能挂起。
 * 设计意图：封装真实的冷启动进设置路径与仅用于 finally/afterAll 的防挂起回收，避免各用例散落过时选择器或泄露孤儿进程。
 * 关键约束：closeElectronForTeardown 仅允许用于 finally/afterAll 清理，禁止替代用例内正常的重启退出断言，以免掩盖产品退出路径缺陷。
 */
import { expect, type ElectronApplication, type Page } from '@playwright/test'

export async function dismissColdStartToChat(page: Page): Promise<void> {
  await expect(page.locator('#startup-splash')).toBeHidden()
  const modal = page.getByTestId('cold-start-onboarding-modal')
  await expect(modal).toBeVisible()
  await modal.getByRole('button', { name: /先逛逛人物世界/ }).click()
  await expect(modal).toBeHidden()
  await page.getByTestId('rail-nav-chat').click()
}

export async function openSettingsFromColdStart(page: Page): Promise<void> {
  await dismissColdStartToChat(page)
  await page.getByTestId('rail-nav-settings').click()
  await expect(page.getByTestId('settings-panel')).toBeVisible()
}

export async function closeElectronForTeardown(app: ElectronApplication | undefined): Promise<void> {
  if (!app) return
  const child = app.process()
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()))
  // 参考 onboarding.test.ts：先 emit before-quit 解除托盘隐藏拦截并销毁测试窗口，避免受保护草稿或托盘挂住清理。
  await app.evaluate(({ app, BrowserWindow }) => {
    app.emit('before-quit')
    for (const window of BrowserWindow.getAllWindows()) window.destroy()
  }).catch(() => {})
  await Promise.race([
    app.close().catch(() => {}),
    new Promise<void>(resolve => setTimeout(resolve, 3_000)),
  ])
  if (child.exitCode === null && child.signalCode === null) {
    await app.evaluate(({ app }) => app.exit(0)).catch(() => {})
  }
  if (child.exitCode === null && child.signalCode === null) {
    child.kill()
  }
  await Promise.race([exited, new Promise<void>(resolve => setTimeout(resolve, 3_000))])
}
