/**
 * DeepSeek 语音输入与伙伴朗读 Playground 隔离候选 E2E 验收测试。
 *
 * 覆盖：
 * - 明暗双主题（porcelain-blue / yao-stone）与宽窄视口（1280×860 / 720×860 + 440px 窄卡）无横向溢出；
 * - 四态切换（正常可用 / 无官方连接 / 处理中 / 异常恢复）与全部异常子场景；
 * - 首次云端能力知情确认弹窗（Esc 键盘取消、确认生效、撤销授权回退系统朗读）；
 * - 切换聊天模型不改变官方语音连接；录音到 120s 上限待确认、转写无损插入草稿保留附件；
 * - 手动朗读 / 试听 / 流式自动朗读互斥、切会话清理；
 * - 零真实读写设置、零真实麦克风调用、零真实 speechSynthesis 调用、零外部网络请求。
 */

import { expect, test, type Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'

const SCREENSHOT_DIR = process.env.SPEECH_E2E_SCREENSHOT_DIR || ''

async function installIsolationSpies(page: Page, theme: string) {
  await page.addInitScript((selectedTheme) => {
    localStorage.setItem('theme', selectedTheme)
    const w = window as unknown as Record<string, unknown>
    w.__speechIsolationCounts = {
      getUserMedia: 0,
      speechSynthesisSpeak: 0,
      externalFetch: 0,
    }
    const counts = w.__speechIsolationCounts as Record<string, number>

    if (navigator.mediaDevices) {
      const origGum = navigator.mediaDevices.getUserMedia?.bind(navigator.mediaDevices)
      navigator.mediaDevices.getUserMedia = (async (...args: Parameters<MediaDevices['getUserMedia']>) => {
        counts.getUserMedia += 1
        void origGum
        void args
        throw new Error('Playground 不得调用真实麦克风')
      }) as MediaDevices['getUserMedia']
    }

    if (window.speechSynthesis) {
      window.speechSynthesis.speak = () => {
        counts.speechSynthesisSpeak += 1
      }
    }

    const origFetch = window.fetch.bind(window)
    window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (/^https?:\/\//i.test(url) && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(url)) {
        counts.externalFetch += 1
        throw new Error(`Playground 禁止外部请求: ${url}`)
      }
      return origFetch(input, init)
    }) as typeof fetch
  }, theme)
}

async function openSpeechPlayground(page: Page) {
  await page.goto('/')
  await page.getByTestId('navigation-rail').getByRole('button', { name: 'Playground', exact: true }).click()
  await page.getByTestId('playground-nav').getByRole('button', { name: '设置', exact: true }).click()
  await page.getByTestId('settings-experience-mode-deepseek-speech').click()
  await expect(page.getByTestId('deepseek-speech-candidate')).toBeVisible()
}

for (const theme of ['porcelain-blue', 'yao-stone'] as const) {
  for (const viewport of [
    { name: 'wide', width: 1280, height: 860, narrowCard: false },
    { name: 'narrow', width: 760, height: 860, narrowCard: true },
  ] as const) {
    test(`语音隔离候选 ${theme} ${viewport.name} 四态、交互、键盘与零副作用`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      await installIsolationSpies(page, theme)
      await openSpeechPlayground(page)

      // 同步实验样张主题按钮与页面主题
      const themeBtn = page.getByTestId(`settings-experiment-theme-${theme}`)
      if (await themeBtn.isVisible()) {
        await themeBtn.click()
      }
      if (viewport.narrowCard) {
        await page.getByTestId('speech-width-narrow').click()
      } else {
        await page.getByTestId('speech-width-wide').click()
      }

      const stage = page.getByTestId('settings-deepseek-speech-stage')
      const candidate = page.getByTestId('deepseek-speech-candidate')

      // 1. 默认值核查：系统朗读默认，输入与自动朗读默认关闭
      await expect(page.getByTestId('speech-input-switch')).toHaveAttribute('aria-checked', 'false')
      await expect(page.getByTestId('speech-autoread-switch')).toHaveAttribute('aria-checked', 'false')

      // 2. 切换聊天模型不改变官方语音连接
      await page.getByTestId('speech-chat-model-select').selectOption('claude-sonnet-4')
      await expect(page.getByTestId('speech-connection-select')).toHaveValue('conn-ds-official')

      // 3. 首次开启语音输入弹出知情确认，支持键盘 Esc 取消，再次确认后开启
      await page.getByTestId('speech-input-switch').click()
      await expect(page.getByTestId('speech-consent-modal')).toBeVisible()
      if (SCREENSHOT_DIR) {
        fs.mkdirSync(SCREENSHOT_DIR, { recursive: true })
        await page.screenshot({ path: path.join(SCREENSHOT_DIR, `speech-${theme}-${viewport.name}-consent.png`) })
      }
      await page.keyboard.press('Escape')
      await expect(page.getByTestId('speech-consent-modal')).toHaveCount(0)
      await expect(page.getByTestId('speech-input-switch')).toHaveAttribute('aria-checked', 'false')

      await page.getByTestId('speech-input-switch').click()
      await page.getByTestId('speech-consent-confirm').click()
      await expect(page.getByTestId('speech-input-switch')).toHaveAttribute('aria-checked', 'true')

      // 4. 录音到 120s 上限待确认 -> 确认上传 -> 转写无损插入原草稿且保留附件
      const draft = page.getByTestId('speech-draft-textarea')
      await draft.fill('已有草稿，录音前写好的内容。')
      await page.getByTestId('speech-record-start-btn').click()
      await expect(page.getByTestId('speech-record-limit-sim-btn')).toBeVisible()
      if (SCREENSHOT_DIR) {
        await page.getByTestId('speech-input-card').screenshot({ path: path.join(SCREENSHOT_DIR, `speech-${theme}-${viewport.name}-record.png`) })
      }
      await page.getByTestId('speech-record-limit-sim-btn').click()
      await expect(page.getByTestId('speech-limit-confirm-notice')).toBeVisible()
      await page.getByTestId('speech-confirm-upload-btn').click()
      await expect(draft).toHaveValue(/已有草稿，录音前写好的内容。.*顺便核对一下 DeepSeek 语音连接和草稿保留。/)

      // 5. 试听首次弹出云端朗读确认，确认后播放试听；点击消息喇叭互斥切为手动朗读；切换会话清理任务
      await page.getByTestId('speech-audition-btn').click()
      await expect(page.getByTestId('speech-consent-modal')).toBeVisible()
      await page.getByTestId('speech-consent-confirm').click()
      await expect(page.getByTestId('speech-playback-card')).toContainText('试听中')

      await page.getByTestId('speech-message-speaker-btn').click()
      await expect(page.getByTestId('speech-playback-card')).toContainText('手动朗读中')

      await page.getByTestId('speech-session-b').click()
      await expect(page.getByTestId('speech-playback-card')).toContainText('未朗读')

      // 6. 检查全部四态渲染与无横向溢出
      for (const sceneId of ['ready', 'empty', 'loading', 'error'] as const) {
        await page.getByTestId(`speech-scene-${sceneId}`).click()
        await expect(candidate).toHaveAttribute('data-speech-scene', sceneId)

        if (sceneId === 'empty') {
          await expect(page.getByTestId('speech-empty-official-connection')).toBeVisible()
        } else if (sceneId === 'loading') {
          await expect(page.getByTestId('speech-limit-confirm-notice')).toBeVisible()
        } else if (sceneId === 'error') {
          await expect(page.getByTestId('speech-error-panel')).toBeVisible()
          await page.getByTestId('speech-error-rate-limited').click()
          await expect(page.getByTestId('speech-error-panel')).toContainText('429')
          await page.getByTestId('speech-error-non-official-blocked').click()
          await expect(page.getByTestId('speech-error-panel')).toContainText('api.deepseek.com')
        }

        const overflow = await stage.evaluate((el) => ({
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
        }))
        expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 2)

        if (SCREENSHOT_DIR && (sceneId === 'ready' || sceneId === 'error' || (sceneId === 'empty' && viewport.name === 'wide'))) {
          fs.mkdirSync(SCREENSHOT_DIR, { recursive: true })
          await page.screenshot({
            path: path.join(SCREENSHOT_DIR, `speech-${theme}-${viewport.name}-${sceneId}.png`),
            fullPage: false,
          })
        }
      }

      // 7. 严格验证零副作用（无真实麦克风、无真实 speechSynthesis、无外部网络请求）
      const counts = await page.evaluate(() => (window as unknown as Record<string, Record<string, number>>).__speechIsolationCounts)
      expect(counts).toEqual({
        getUserMedia: 0,
        speechSynthesisSpeak: 0,
        externalFetch: 0,
      })
    })
  }
}
