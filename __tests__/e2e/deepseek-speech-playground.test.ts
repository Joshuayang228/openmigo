/**
 * DeepSeek 语音输入与伙伴朗读 Playground P0 隔离候选 E2E 验收测试（克制精简版）。
 *
 * 覆盖：
 * - 明暗双主题（porcelain-blue / yao-stone）与宽窄视口（1280×860 宽屏 / 720×860 窄屏 + 440px 窄卡）零横向溢出；
 * - 产品画布零测试文案、零工程话术、零重复说明/计数/静态「未朗读」徽章，优先控件/图标/按需反馈表达；
 * - 首次启用优先「边说边转」并可选「结束后转写」；独立分段授权弹窗、计费与隐私披露、遮罩禁关与 Esc 仅关弹窗不退 Playground；
 * - 「边说边转」听写区与手动草稿/附件分离：边录边显、取消只清听写区保留编辑、完成合并一次、部分失败单处提示保留已识别可插入、
 *   2 分钟上限尾段仅插入已识别、切会话 B 清任务零跨会话插入；
 * - 「结束后转写」整段模式回归：无听写预览区、进入真实「转写中…」可取消、正常完成保留草稿与附件；
 * - 云端朗读按需展开、试听、伙伴音色覆盖、自动朗读持续计费、朗读 1/3 -> 2/3、录播互斥与撤销授权；
 * - 四态 + 处理中五子态 + 6 类异常恢复 + 几何稳定性 + 严格零副作用 Spy。
 */

import { expect, test, type Locator, type Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'

const SCREENSHOT_DIR = process.env.SPEECH_E2E_SCREENSHOT_DIR || ''

async function installIsolationSpies(page: Page, theme: string) {
  await page.addInitScript((selectedTheme) => {
    localStorage.setItem('theme', selectedTheme)
    const w = window as unknown as Record<string, unknown>
    const counts = {
      getUserMedia: 0,
      speechSynthesisSpeak: 0,
      externalFetch: 0,
      electronApiCalls: 0,
      localStorageWritesAfterOpen: 0,
    }
    w.__speechIsolationCounts = counts
    w.__speechTrackStorageWrites = false

    const origSetItem = Storage.prototype.setItem
    Storage.prototype.setItem = function patchedSetItem(key: string, value: string) {
      if (this === window.localStorage && w.__speechTrackStorageWrites === true) {
        counts.localStorageWritesAfterOpen += 1
      }
      return origSetItem.call(this, key, value)
    }

    const mediaDevices = navigator.mediaDevices as unknown as { getUserMedia?: (...args: unknown[]) => unknown } | undefined
    if (mediaDevices) {
      mediaDevices.getUserMedia = () => {
        counts.getUserMedia += 1
        return Promise.reject(new Error('Playground must not call getUserMedia'))
      }
    }
    if ('speechSynthesis' in window && window.speechSynthesis) {
      window.speechSynthesis.speak = () => {
        counts.speechSynthesisSpeak += 1
      }
    }
    const origFetch = window.fetch.bind(window)
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.startsWith('http://') || url.startsWith('https://')) {
        const parsed = new URL(url)
        if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
          counts.externalFetch += 1
          return Promise.reject(new Error('Playground must not call external fetch'))
        }
      }
      return origFetch(input, init)
    }

    const existingApi = (window as unknown as Record<string, unknown>).electronAPI
    w.__enableElectronApiTrap = () => {
      if (existingApi !== undefined) return
      Object.defineProperty(window, 'electronAPI', {
        configurable: true,
        get() {
          counts.electronApiCalls += 1
          return undefined
        },
      })
    }
  }, theme)
}

async function openSpeechPlayground(page: Page, theme: string, narrowCard: boolean) {
  await page.goto('/')
  await page.getByTestId('navigation-rail').getByRole('button', { name: 'Playground', exact: true }).click()
  await page.getByTestId('playground-nav').getByRole('button', { name: '设置', exact: true }).click()
  await page.getByTestId('settings-experience-mode-deepseek-speech').click()
  await expect(page.getByTestId('deepseek-speech-candidate')).toBeVisible()

  const themeBtn = page.getByTestId(`settings-experiment-theme-${theme}`)
  await expect(themeBtn).toBeVisible()
  await themeBtn.click()
  await page.getByTestId(narrowCard ? 'speech-width-narrow' : 'speech-width-wide').click()

  await page.evaluate(() => {
    const w = window as unknown as Record<string, unknown>
    w.__speechTrackStorageWrites = true
    ;(w.__enableElectronApiTrap as () => void)()
  })
}

async function saveShot(page: Page, fileName: string, target?: Locator) {
  if (!SCREENSHOT_DIR) return
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true })
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  const outPath = path.join(SCREENSHOT_DIR, fileName)
  if (target) {
    await target.screenshot({ path: outPath, animations: 'disabled' })
  } else {
    await page.screenshot({ path: outPath, fullPage: false, animations: 'disabled' })
  }
}

for (const theme of ['porcelain-blue', 'yao-stone'] as const) {
  for (const viewport of [
    { name: 'wide', width: 1280, height: 860, narrowCard: false },
    { name: 'narrow', width: 720, height: 860, narrowCard: true },
  ] as const) {
    test(`语音分段 P0 精简候选 ${theme} ${viewport.name} 首次使用流程、按需反馈与零副作用`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      await installIsolationSpies(page, theme)
      await openSpeechPlayground(page, theme, viewport.narrowCard)

      const stage = page.getByTestId('settings-deepseek-speech-stage')
      const productStage = page.getByTestId('speech-product-stage')
      const candidate = page.getByTestId('deepseek-speech-candidate')
      const settingsCard = page.getByTestId('speech-settings-card')
      const inputCard = page.getByTestId('speech-input-card')
      const playbackCard = page.getByTestId('speech-playback-card')
      const composerBar = page.getByTestId('speech-composer-bar')
      const draft = page.getByTestId('speech-draft-textarea')
      const modal = page.getByTestId('speech-consent-modal')

      // 1. 默认态核查：极简设置、无静态「未朗读」徽章、无测试/工程/预览话术、空状态槽占位
      await expect(page.getByTestId('speech-simulator-bar')).toBeVisible()
      await expect(page.getByTestId('speech-product-stage')).not.toContainText('模型 → 语音')
      await expect(page.getByTestId('speech-status-line')).toHaveText('')
      await expect(page.getByTestId('speech-input-switch')).toHaveAttribute('aria-checked', 'false')
      await expect(page.getByTestId('speech-input-mode-row')).toHaveCount(0)
      await expect(page.getByTestId('speech-cloud-options')).toHaveCount(0)
      await expect(page.getByTestId('speech-record-start-btn')).toBeDisabled()
      const defaultProductText = (await productStage.textContent()) ?? ''
      expect(defaultProductText).not.toMatch(/未朗读|验收|演示|设置预览|对话体验预览|会话 A|会话 B|流式朗读/)
      await saveShot(page, `speech-${theme}-${viewport.name}-01-settings-default.png`)

      // 2. 展开「高级」：官方连接、伙伴音色、撤销授权固定槽位；切聊天模型不改语音连接
      const advanced = page.getByTestId('speech-advanced-disclosure')
      await advanced.locator('summary').click()
      await expect(page.getByTestId('speech-connection-select')).toHaveValue('conn-ds-official')
      await expect(page.getByTestId('speech-revoke-consents')).toBeDisabled()
      await page.getByTestId('speech-chat-model-select').selectOption('claude-sonnet-4')
      await expect(page.getByTestId('speech-connection-select')).toHaveValue('conn-ds-official')
      await expect(page.getByTestId('speech-status-line')).toContainText('语音连接保持不变')

      // 3. 首次启用语音输入：优先「边说边转」，可选「结束后转写」；验证遮罩禁关、Esc 仅关弹窗、整段与分段独立授权
      const settingsBoxBefore = await settingsCard.boundingBox()
      await page.getByTestId('speech-input-switch').click()
      await expect(modal).toBeVisible()
      await expect(modal).toContainText('分段上传')
      await expect(modal).toContainText('已上传片段无法撤回')
      await saveShot(page, `speech-${theme}-${viewport.name}-02-consent.png`)

      await modal.click({ position: { x: 8, y: 8 } })
      await expect(modal).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(modal).toHaveCount(0)
      await expect(candidate).toBeVisible()
      await expect(page.getByTestId('speech-input-switch')).toHaveAttribute('aria-checked', 'false')

      // 先以「结束后转写」授权 -> 再切「边说边转」必须独立弹窗确认
      await page.getByTestId('speech-input-switch').click()
      await modal.getByRole('group', { name: '首次启用转写方式' }).getByRole('button', { name: '结束后转写' }).click()
      await modal.getByRole('button', { name: '开启整段转写' }).click()
      await expect(page.getByTestId('speech-input-switch')).toHaveAttribute('aria-checked', 'true')
      await expect(page.getByTestId('speech-input-mode-row')).toBeVisible()
      const modeGroup = settingsCard.getByRole('group', { name: '语音转写模式' })
      await expect(modeGroup.getByRole('button', { name: '结束后转写' })).toHaveAttribute('aria-pressed', 'true')
      const settingsBoxAfter = await settingsCard.boundingBox()
      expect(Math.abs((settingsBoxAfter?.y ?? 0) - (settingsBoxBefore?.y ?? 0))).toBeLessThanOrEqual(2)

      await modeGroup.getByRole('button', { name: '边说边转' }).click()
      await expect(modal).toBeVisible()
      await expect(modal).toContainText('分段上传')
      await expect(modal).toContainText('按段计费')
      await page.keyboard.press('Escape')
      await expect(modeGroup.getByRole('button', { name: '结束后转写' })).toHaveAttribute('aria-pressed', 'true')

      await modeGroup.getByRole('button', { name: '边说边转' }).click()
      await modal.getByRole('button', { name: '开启边说边转' }).click()
      await expect(modeGroup.getByRole('button', { name: '边说边转' })).toHaveAttribute('aria-pressed', 'true')

      // 4. 「边说边转」听写与草稿分离：无冗余标题/计数，手动编辑与附件保留，取消只清听写区，完成合并一次
      await draft.fill('已有草稿，')
      await expect(page.getByTestId('speech-attachment-tray')).toContainText('周报提纲.md')

      const composerBarBefore = await composerBar.boundingBox()
      await page.getByTestId('speech-record-start-btn').click()
      await expect(page.getByTestId('speech-recording-bar')).toBeVisible()
      await expect(page.getByTestId('speech-waveform')).toBeVisible()
      await expect(page.getByTestId('speech-dictation-preview')).toBeVisible()

      await page.getByTestId('speech-sim-utterance-btn').click()
      await expect(page.getByTestId('speech-dictation-preview-text')).toContainText('先把今天晚上的安排说一下，')
      const livePreviewText = (await page.getByTestId('speech-dictation-preview').textContent()) ?? ''
      expect(livePreviewText).not.toMatch(/已识别 \d+ 段|边说边转预览/)
      await draft.fill('已有草稿，手动补充一句，')
      await expect(draft).toHaveValue('已有草稿，手动补充一句，')
      await saveShot(page, `speech-${theme}-${viewport.name}-03-dictation-live.png`, inputCard)

      // 取消只清听写区，手动编辑与附件完好
      await page.getByTestId('speech-record-cancel-btn').click()
      await expect(page.getByTestId('speech-dictation-preview')).toHaveCount(0)
      await expect(draft).toHaveValue('已有草稿，手动补充一句，')
      await expect(page.getByTestId('speech-attachment-tray')).toContainText('周报提纲.md')

      // 再次录音说两句 -> 点击「完成」合并一次并保留编辑与附件
      await page.getByTestId('speech-record-start-btn').click()
      await page.getByTestId('speech-sim-utterance-btn').click()
      await expect(page.getByTestId('speech-dictation-preview-text')).toContainText('先把今天晚上的安排说一下，')
      await page.getByTestId('speech-sim-utterance-btn').click()
      await expect(page.getByTestId('speech-dictation-preview-text')).toContainText('下班后顺路买点水果再回去，')
      await page.getByTestId('speech-record-stop-btn').click()
      await expect(page.getByTestId('speech-dictation-preview')).toHaveCount(0)
      await expect(draft).toHaveValue('已有草稿，手动补充一句，先把今天晚上的安排说一下，下班后顺路买点水果再回去，')
      await expect(page.getByTestId('speech-attachment-tray')).toContainText('周报提纲.md')
      const composerBarAfter = await composerBar.boundingBox()
      expect(Math.abs((composerBarAfter?.height ?? 0) - (composerBarBefore?.height ?? 0))).toBeLessThanOrEqual(4)

      // 5. 部分失败恢复：单处底栏提示，听写区仅保留已识别文字，无重复报错或段计数
      await draft.fill('今天安排：')
      await page.getByTestId('speech-record-start-btn').click()
      await page.getByTestId('speech-sim-utterance-btn').click()
      await expect(page.getByTestId('speech-dictation-preview-text')).toContainText('先把今天晚上的安排说一下，')
      await page.getByTestId('speech-sim-partial-fail-btn').click()
      await expect(page.getByTestId('speech-partial-failed-bar')).toBeVisible()
      await expect(page.getByTestId('speech-partial-failed-bar')).toContainText('服务较忙，已停止上传')
      const partialPreviewText = (await page.getByTestId('speech-dictation-preview').textContent()) ?? ''
      expect(partialPreviewText).not.toMatch(/段未完成|部分转写已保留/)
      await saveShot(page, `speech-${theme}-${viewport.name}-04-dictation-partial-failed.png`, inputCard)
      await page.getByTestId('speech-insert-partial-btn').click()
      await expect(draft).toHaveValue('今天安排：先把今天晚上的安排说一下，')

      // 6. 2 分钟上限尾段待确认 -> 仅插入已识别
      await draft.fill('晚上计划：')
      await page.getByTestId('speech-sim-limit-btn').click()
      await expect(page.getByTestId('speech-limit-confirm-notice')).toBeVisible()
      await page.getByTestId('speech-discard-tail-insert-btn').click()
      await expect(draft).toHaveValue('晚上计划：先把今天晚上的安排说一下，')

      // 7. 切会话 B 立即停听写并清预览，零跨会话插入
      await page.getByTestId('speech-record-start-btn').click()
      await page.getByTestId('speech-sim-utterance-btn').click()
      await expect(page.getByTestId('speech-dictation-preview-text')).toContainText('先把今天晚上的安排说一下，')
      await page.getByTestId('speech-simulator-bar').getByRole('group', { name: '模拟当前会话' }).getByRole('button', { name: '会话 B' }).click()
      await expect(page.getByTestId('speech-dictation-preview')).toHaveCount(0)
      await expect(draft).toHaveValue('周末计划：')
      await page.getByTestId('speech-simulator-bar').getByRole('group', { name: '模拟当前会话' }).getByRole('button', { name: '会话 A' }).click()

      // 8. 「结束后转写」整段回归
      await modeGroup.getByRole('button', { name: '结束后转写' }).click()
      await draft.fill('顺路记一下，')
      await page.getByTestId('speech-record-start-btn').click()
      await expect(page.getByTestId('speech-recording-bar')).toBeVisible()
      await expect(page.getByTestId('speech-dictation-preview')).toHaveCount(0)
      await draft.fill('顺路记一下，晚上见，')
      await page.getByTestId('speech-record-stop-btn').click()
      await expect(page.getByTestId('speech-transcribing-bar')).toBeVisible()
      await page.getByTestId('speech-transcribe-cancel-btn').click()
      await expect(draft).toHaveValue('顺路记一下，晚上见，')

      await page.getByTestId('speech-record-start-btn').click()
      await page.getByTestId('speech-record-stop-btn').click()
      await expect(page.getByTestId('speech-transcribing-bar')).toBeVisible()
      await expect(draft).toHaveValue('顺路记一下，晚上见，下班后顺路买点水果，晚点我们一起对一下安排。')

      // 9. 云端朗读展开、按需状态徽章、试听、伙伴音色覆盖、自动朗读与撤销授权
      const ttsModeGroup = settingsCard.getByRole('group', { name: '伙伴朗读方式' })
      await ttsModeGroup.getByRole('button', { name: 'DeepSeek' }).click()
      await expect(modal).toBeVisible()
      await expect(modal).toContainText('按字符计费')
      await modal.getByRole('button', { name: '启用 DeepSeek 朗读' }).click()
      await expect(page.getByTestId('speech-cloud-options')).toBeVisible()
      await expect(ttsModeGroup.getByRole('button', { name: 'DeepSeek' })).toHaveAttribute('aria-pressed', 'true')
      await saveShot(page, `speech-${theme}-${viewport.name}-05-settings-cloud-expanded.png`)

      await page.getByTestId('speech-audition-btn').click()
      await expect(playbackCard).toContainText('试听 · 海星')
      await page.getByTestId('speech-role-select').selectOption('hang')
      await expect(playbackCard).not.toContainText('试听')
      await expect(settingsCard.getByRole('group', { name: '当前伙伴音色' }).getByRole('button', { name: '暗潮' })).toHaveAttribute('aria-pressed', 'true')

      await page.getByTestId('speech-autoread-switch').click()
      await modal.getByRole('button', { name: '开启自动朗读' }).click()
      await page.getByTestId('speech-auto-stream-btn').click()
      await expect(playbackCard).toContainText('朗读 1/3')
      await page.getByTestId('speech-sim-next-segment-btn').click()
      await expect(playbackCard).toContainText('朗读 2/3')

      await page.getByTestId('speech-record-start-btn').click()
      await expect(playbackCard).not.toContainText('朗读')
      await page.getByTestId('speech-revoke-consents').click()
      await expect(page.getByTestId('speech-cloud-options')).toHaveCount(0)
      await expect(page.getByTestId('speech-input-mode-row')).toHaveCount(0)
      await expect(page.getByTestId('speech-input-switch')).toHaveAttribute('aria-checked', 'false')
      await expect(page.getByTestId('speech-revoke-consents')).toBeDisabled()

      // 10. 四态 + 处理中五子态 + 6 类异常（零工程术语）+ 恢复 + 零横向溢出
      await page.getByTestId('speech-scene-loading').click()
      await expect(page.getByTestId('speech-dictation-preview')).toBeVisible()
      await page.getByTestId('speech-loading-partial-failed').click()
      await expect(page.getByTestId('speech-partial-failed-bar')).toBeVisible()
      await page.getByTestId('speech-loading-tail-confirm').click()
      await expect(page.getByTestId('speech-limit-confirm-notice')).toBeVisible()
      await page.getByTestId('speech-loading-whole-transcribing').click()
      await expect(page.getByTestId('speech-transcribing-bar')).toBeVisible()
      await page.getByTestId('speech-loading-auto-streaming').click()
      await expect(playbackCard).toContainText('朗读 1/3')
      await expect(page.getByTestId('speech-auto-stream-btn')).toBeEnabled()
      await page.getByTestId('speech-auto-stream-btn').click()
      await expect(playbackCard).not.toContainText('朗读 1/3')

      await page.getByTestId('speech-scene-empty').click()
      await expect(page.getByTestId('speech-empty-official-connection')).toBeVisible()
      await expect(ttsModeGroup.getByRole('button', { name: '系统' })).toHaveAttribute('aria-pressed', 'true')
      await expect(ttsModeGroup.getByRole('button', { name: 'DeepSeek' })).toBeDisabled()
      await page.getByTestId('speech-message-speaker-btn').click()
      await expect(playbackCard).toContainText('系统朗读')
      await page.getByTestId('speech-stop-all-btn').click()
      await saveShot(page, `speech-${theme}-${viewport.name}-06-empty.png`)

      await page.getByTestId('speech-scene-error').click()
      const errorPanel = page.getByTestId('speech-error-panel')
      for (const errId of [
        'mic-denied',
        'mic-missing',
        'mic-disconnected',
        'audio-over-limit',
        'rate-limited',
        'non-official-blocked',
      ] as const) {
        await page.getByTestId(`speech-error-${errId}`).click()
        await expect(errorPanel).toBeVisible()
        const panelText = (await errorPanel.textContent()) ?? ''
        expect(panelText).not.toMatch(/429|PCM WAV|api\.deepseek\.com|跨域重定向|双端|队列上限/)
      }
      await saveShot(page, `speech-${theme}-${viewport.name}-07-error.png`)

      await page.getByTestId('speech-error-recover').click()
      await expect(candidate).toHaveAttribute('data-speech-scene', 'ready')

      const overflow = await stage.evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      }))
      expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 2)

      // 11. 严格零副作用验证
      const counts = await page.evaluate(() => (window as unknown as Record<string, Record<string, number>>).__speechIsolationCounts)
      expect(counts).toEqual({
        getUserMedia: 0,
        speechSynthesisSpeak: 0,
        externalFetch: 0,
        electronApiCalls: 0,
        localStorageWritesAfterOpen: 0,
      })
    })
  }
}
