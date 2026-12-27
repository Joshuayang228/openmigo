import { _electron } from 'playwright'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'

// 同一隔离目录连续启动，区分首次引导和返回聊天。只记录性能数字，不读取真实会话或发送输入。
const profile = await mkdtemp(join(tmpdir(), 'openmigo-timing-'))
const executablePath = process.argv[2]
const needsNoSandbox = process.platform === 'linux' || process.env.OPENMIGO_TIMING_NO_SANDBOX === '1'
const baseEnv = {
  ...process.env,
  NODE_ENV: 'production',
  OPENMIGO_IGNORE_DOTENV: '1',
  LLM_API_KEY: '',
  LLM_BASE_URL: '',
  LLM_MODEL: '',
}
delete baseEnv.ELECTRON_RUN_AS_NODE

try {
  for (const launch of ['first', 'return']) {
    const start = Date.now()
    const launchArgs = [
      ...(executablePath ? [] : [resolve('dist-electron/index.js')]),
      '--user-data-dir=' + profile,
      ...(needsNoSandbox ? ['--no-sandbox'] : []),
    ]
    const app = await _electron.launch({
      executablePath,
      args: launchArgs,
      env: baseEnv,
    })
    try {
      const page = await app.firstWindow()
      const windowMs = Date.now() - start
      console.log('runtime', await app.evaluate(({ app }) => ({
        arch: process.arch,
        platform: process.platform,
        version: app.getVersion(),
        gpu: app.getGPUFeatureStatus().gpu_compositing,
      })))
      await page.evaluate(() => {
        window.longTasks = []
        new PerformanceObserver(list => {
          for (const entry of list.getEntries()) window.longTasks.push(Math.round(entry.duration))
        }).observe({ type: 'longtask', buffered: true })
      })
      // 旧版基准会在新版发布后弹出升级提示，阻断引导或输入。只在隔离窗口推迟本次升级，
      // 保留其余弹窗的真实拦截行为，记录受影响轮次，不触发下载或安装。
      const update = page.getByTestId('app-update-modal')
      await page.addLocatorHandler(update, async () => {
        await update.getByTestId('app-update-dismiss').click()
        console.log('update deferred during timing', launch)
      })
      const onboardingModal = page.getByTestId('cold-start-onboarding-modal')
      const input = page.locator('textarea:visible,[contenteditable=true]:visible').first()
      // 等待首屏完成挂载（引导弹窗或聊天输入框任一先出现），避免在 splash 尚未结束时误判弹窗不可见。
      await Promise.race([
        onboardingModal.waitFor({ state: 'visible', timeout: 20_000 }),
        input.waitFor({ state: 'visible', timeout: 20_000 }),
      ])
      if (await onboardingModal.isVisible().catch(() => false)) {
        await onboardingModal.getByRole('button', { name: /先逛逛人物世界/ }).click()
        await page.getByTestId('rail-nav-chat').click()
      }
      await input.waitFor({ state: 'visible', timeout: 20_000 })
      const readyMs = Date.now() - start
      const domAudit = await page.evaluate(() => {
        let blurLayers = 0
        let inlineImageChars = 0
        for (const el of document.querySelectorAll('*')) {
          const st = getComputedStyle(el)
          const bf = st.backdropFilter || st.webkitBackdropFilter || 'none'
          const f = st.filter || 'none'
          if ((bf !== 'none' && bf !== '') || f.includes('blur(')) {
            const rect = el.getBoundingClientRect()
            if (rect.width > 0 && rect.height > 0) blurLayers += 1
          }
          if (el.tagName === 'IMG') {
            const src = el.getAttribute('src') || ''
            if (src.startsWith('data:')) inlineImageChars += src.length
          }
        }
        const fp = performance.getEntriesByType('paint').find((e) => e.name === 'first-paint')
        return {
          firstPaintMs: fp ? Math.round(fp.startTime) : null,
          blurLayers,
          inlineImageKB: Math.round(inlineImageChars / 1024),
        }
      })
      const cdp = await page.context().newCDPSession(page).catch(() => null)
      if (cdp) await cdp.send('Performance.enable').catch(() => {})
      const beforeMetrics = cdp ? Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value])) : null
      const clicks = []
      const typing = []
      for (let i = 0; i < 12; i++) {
        await input.evaluate(el => el.blur())
        const before = Date.now()
        await input.click()
        assert(await input.evaluate(el => document.activeElement === el))
        clicks.push(Date.now() - before)
        const key = Date.now()
        await page.keyboard.type('a')
        await input.evaluate(el => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
          resolve((el.value ?? el.textContent).includes('a'))
        })))).then(visible => assert(visible))
        typing.push(Date.now() - key)
        await page.keyboard.press('Backspace')
        await page.waitForTimeout(350)
      }
      const afterMetrics = cdp ? Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value])) : null
      const tasks = await page.evaluate(() => window.longTasks)
      console.log('timingMs', JSON.stringify({
        launch,
        windowMs,
        readyMs,
        ...domAudit,
        layoutCount: beforeMetrics && afterMetrics ? Math.round((afterMetrics.LayoutCount ?? 0) - (beforeMetrics.LayoutCount ?? 0)) : null,
        recalcStyleCount: beforeMetrics && afterMetrics ? Math.round((afterMetrics.RecalcStyleCount ?? 0) - (beforeMetrics.RecalcStyleCount ?? 0)) : null,
        clicks,
        typing,
        tasks,
      }))
    } finally {
      // 生产外壳默认启用 closeToTray，退出前通知主进程直接结束，避免定时脚本挂死。
      await app.evaluate(({ app, BrowserWindow }) => {
        app.emit('before-quit')
        for (const w of BrowserWindow.getAllWindows()) w.destroy()
      }).catch(() => {})
      await app.close().catch(() => {})
    }
  }
} finally {
  await rm(profile, { recursive: true, force: true }).catch(() => {})
}
