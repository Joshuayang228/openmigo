/**
 * DeepSeek 语音输入与伙伴朗读 Playground P0 隔离候选 E2E 验收测试（含智能分段增补）。
 *
 * 覆盖：
 * - 明暗双主题（porcelain-blue / yao-stone）与宽窄视口（1280×860 宽屏 / 720×860 窄屏 + 440px 窄卡）零横向溢出；
 * - 精简设置默认态（系统朗读默认、语音输入关闭、云端音色与自动朗读默认收起、状态槽空文本占位）；
 * - 首次启用优先提供「边说边转」，可选「结束后转写」；验证「已有整段授权不能代替分段授权」的独立弹窗、遮罩禁关与 Esc 仅关弹窗不退 Playground；
 * - 「边说边转」智能分段模式：输入框内独立听写预览、边录边显多句、录音期间手动编辑草稿与保留附件、取消只清预览保留编辑、
 *   完成合并一次保留编辑与附件、部分失败（限流）停传保留已识别内容可插入、2 分钟上限尾段待确认可仅插入已识别、切会话 B 清任务零跨会话插入；
 * - 「结束后转写」整段模式回归：录音中无分段预览、完成进入真实「转写中」并可「取消转写」丢弃结果、正常转写保留草稿与附件、2 分钟上限待确认；
 * - 云端朗读展开、试听、伙伴覆盖、自动朗读持续计费确认、流式朗读 1/3 -> 2/3、录播互斥、撤销授权；
 * - 四态 + 处理中五子态 + 全部 6 类异常子场景（零状态码/黑话）+ 恢复 + 几何稳定性；
 * - 严格隔离 Spy：零 getUserMedia、零 speechSynthesis、零外部 fetch、零 electronAPI、进入候选后零 localStorage 写盘。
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

    // 拦截打开候选后对 window.electronAPI 的任何意外访问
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
    test(`语音智能分段 P0 候选 ${theme} ${viewport.name} 双模式授权隔离、边录边显与零副作用`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      await installIsolationSpies(page, theme)
      await openSpeechPlayground(page, theme, viewport.narrowCard)

      const stage = page.getByTestId('settings-deepseek-speech-stage')
      const candidate = page.getByTestId('deepseek-speech-candidate')
      const settingsCard = page.getByTestId('speech-settings-card')
      const inputCard = page.getByTestId('speech-input-card')
      const playbackCard = page.getByTestId('speech-playback-card')
      const composerBar = page.getByTestId('speech-composer-bar')
      const draft = page.getByTestId('speech-draft-textarea')
      const modal = page.getByTestId('speech-consent-modal')

      // 1. 默认态核查：系统朗读默认，语音输入关闭，转写模式与云端朗读选项默认收起，状态槽占位无隐藏文本
      await expect(page.getByTestId('speech-simulator-bar')).toBeVisible()
      await expect(page.getByTestId('speech-status-line')).toHaveText('')
      await expect(page.getByTestId('speech-input-switch')).toHaveAttribute('aria-checked', 'false')
      await expect(page.getByTestId('speech-input-mode-row')).toHaveCount(0)
      await expect(page.getByTestId('speech-cloud-options')).toHaveCount(0)
      await expect(page.getByTestId('speech-record-start-btn')).toBeDisabled()
      await saveShot(page, `speech-${theme}-${viewport.name}-01-default.png`)

      // 2. 展开「高级」：官方连接、伙伴覆盖、撤销授权固定槽位；切聊天模型不改语音连接
      const advanced = page.getByTestId('speech-advanced-disclosure')
      await advanced.locator('summary').click()
      await expect(page.getByTestId('speech-connection-select')).toHaveValue('conn-ds-official')
      await expect(page.getByTestId('speech-revoke-consents')).toBeDisabled()
      await page.getByTestId('speech-chat-model-select').selectOption('claude-sonnet-4')
      await expect(page.getByTestId('speech-connection-select')).toHaveValue('conn-ds-official')

      // 3. 首次启用语音输入：默认优先推荐「边说边转」，可选「结束后转写」；测试遮罩禁关、Esc 仅关弹窗、整段授权不可代替分段授权
      const settingsBoxBefore = await settingsCard.boundingBox()
      await page.getByTestId('speech-input-switch').click()
      await expect(modal).toBeVisible()
      await expect(modal).toContainText('分段上传')
      await expect(modal).toContainText('已上传的片段无法撤回')
      await saveShot(page, `speech-${theme}-${viewport.name}-02-consent-segmented.png`)

      // 点遮罩不关，Esc 仅关弹窗不退 Playground
      await modal.click({ position: { x: 8, y: 8 } })
      await expect(modal).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(modal).toHaveCount(0)
      await expect(candidate).toBeVisible()
      await expect(page.getByTestId('speech-input-switch')).toHaveAttribute('aria-checked', 'false')

      // 先以「结束后转写」完成整段授权 -> 验证已有整段授权不能代替分段授权
      await page.getByTestId('speech-input-switch').click()
      await modal.getByRole('group', { name: '首次启用转写方式' }).getByRole('button', { name: '结束后转写' }).click()
      await modal.getByRole('button', { name: '开启结束后转写' }).click()
      await expect(page.getByTestId('speech-input-switch')).toHaveAttribute('aria-checked', 'true')
      await expect(page.getByTestId('speech-input-mode-row')).toBeVisible()
      const modeGroup = settingsCard.getByRole('group', { name: '语音转写模式' })
      await expect(modeGroup.getByRole('button', { name: '结束后转写' })).toHaveAttribute('aria-pressed', 'true')
      const settingsBoxAfter = await settingsCard.boundingBox()
      expect(Math.abs((settingsBoxAfter?.y ?? 0) - (settingsBoxBefore?.y ?? 0))).toBeLessThanOrEqual(2)

      // 切到「边说边转」必须触发独立的分段授权弹窗
      await modeGroup.getByRole('button', { name: '边说边转' }).click()
      await expect(modal).toBeVisible()
      await expect(modal).toContainText('已有整段授权不能代替分段授权')
      await page.keyboard.press('Escape')
      await expect(modeGroup.getByRole('button', { name: '结束后转写' })).toHaveAttribute('aria-pressed', 'true')

      // 正式确认开启「边说边转」
      await modeGroup.getByRole('button', { name: '边说边转' }).click()
      await modal.getByRole('button', { name: '确认并切到边说边转' }).click()
      await expect(modeGroup.getByRole('button', { name: '边说边转' })).toHaveAttribute('aria-pressed', 'true')

      // 4. 「边说边转」模式核心验收：输入框内独立听写预览、边录边显、手动编辑草稿与附件保留、取消只清预览、完成合并一次
      await draft.fill('已有草稿，')
      await expect(page.getByTestId('speech-attachment-tray')).toContainText('语音验收清单.md')

      const composerBarBefore = await composerBar.boundingBox()
      await page.getByTestId('speech-record-start-btn').click()
      await expect(page.getByTestId('speech-recording-bar')).toBeVisible()
      await expect(page.getByTestId('speech-waveform')).toBeVisible()
      await expect(page.getByTestId('speech-dictation-preview')).toBeVisible()

      // 模拟说一句 -> 听写预览逐句显示，下方草稿由用户自由编辑且互不覆盖
      await page.getByTestId('speech-sim-utterance-btn').click()
      await expect(page.getByTestId('speech-dictation-preview-text')).toContainText('先把今天要核对的语音分段方案讲清楚，')
      await draft.fill('已有草稿，手动补充一句，')
      await expect(draft).toHaveValue('已有草稿，手动补充一句，')
      await saveShot(page, `speech-${theme}-${viewport.name}-03-segmented-live.png`, inputCard)

      // 取消只清本次听写预览，手动编辑与附件完全保留
      await page.getByTestId('speech-record-cancel-btn').click()
      await expect(page.getByTestId('speech-dictation-preview')).toHaveCount(0)
      await expect(draft).toHaveValue('已有草稿，手动补充一句，')
      await expect(page.getByTestId('speech-attachment-tray')).toContainText('语音验收清单.md')

      // 再次录音并说两句 -> 点击「完成并插入」按序合并一次且保留手动编辑与附件
      await page.getByTestId('speech-record-start-btn').click()
      await page.getByTestId('speech-sim-utterance-btn').click()
      await expect(page.getByTestId('speech-dictation-preview-text')).toContainText('先把今天要核对的语音分段方案讲清楚，')
      await page.getByTestId('speech-sim-utterance-btn').click()
      await expect(page.getByTestId('speech-dictation-preview-text')).toContainText('停顿后前面几句就会直接出现在听写预览里，')
      await page.getByTestId('speech-record-stop-btn').click()
      await expect(page.getByTestId('speech-dictation-preview')).toHaveCount(0)
      await expect(draft).toHaveValue(
        '已有草稿，手动补充一句，先把今天要核对的语音分段方案讲清楚，停顿后前面几句就会直接出现在听写预览里，',
      )
      await expect(page.getByTestId('speech-attachment-tray')).toContainText('语音验收清单.md')
      const composerBarAfter = await composerBar.boundingBox()
      expect(Math.abs((composerBarAfter?.height ?? 0) - (composerBarBefore?.height ?? 0))).toBeLessThanOrEqual(4)

      // 5. 部分失败恢复：第 1 句成功、第 2 句触发限流停传 -> 标明未完成并保留已识别内容供插入
      await draft.fill('部分失败前缀：')
      await page.getByTestId('speech-record-start-btn').click()
      await page.getByTestId('speech-sim-utterance-btn').click()
      await expect(page.getByTestId('speech-dictation-preview-text')).toContainText('先把今天要核对的语音分段方案讲清楚，')
      await page.getByTestId('speech-sim-partial-fail-btn').click()
      await expect(page.getByTestId('speech-partial-failed-bar')).toBeVisible()
      await expect(page.getByTestId('speech-dictation-preview')).toContainText('1 段未完成')
      await saveShot(page, `speech-${theme}-${viewport.name}-04-partial-failed.png`, inputCard)
      await page.getByTestId('speech-insert-partial-btn').click()
      await expect(draft).toHaveValue('部分失败前缀：先把今天要核对的语音分段方案讲清楚，')

      // 6. 分段模式 2 分钟上限 -> 尾段待确认 -> 选择「仅插入已识别」不上传尾段
      await draft.fill('尾段前缀：')
      await page.getByTestId('speech-sim-limit-btn').click()
      await expect(page.getByTestId('speech-limit-confirm-notice')).toBeVisible()
      await expect(page.getByTestId('speech-discard-tail-insert-btn')).toBeVisible()
      await page.getByTestId('speech-discard-tail-insert-btn').click()
      await expect(draft).toHaveValue('尾段前缀：先把今天要核对的语音分段方案讲清楚，')

      // 7. 切会话 B 立即停止分段听写并清预览，禁止跨会话插入
      await page.getByTestId('speech-record-start-btn').click()
      await page.getByTestId('speech-sim-utterance-btn').click()
      await expect(page.getByTestId('speech-dictation-preview-text')).toContainText('先把今天要核对的语音分段方案讲清楚，')
      await page.getByTestId('speech-simulator-bar').getByRole('group', { name: '模拟当前会话' }).getByRole('button', { name: '会话 B' }).click()
      await expect(page.getByTestId('speech-dictation-preview')).toHaveCount(0)
      await expect(draft).toHaveValue('会话 B 原有草稿：')
      await page.getByTestId('speech-simulator-bar').getByRole('group', { name: '模拟当前会话' }).getByRole('button', { name: '会话 A' }).click()

      // 8. 「结束后转写」整段模式回归：无分段预览、完成进入真实转写中可取消、正常完成保留草稿与附件
      await modeGroup.getByRole('button', { name: '结束后转写' }).click()
      await expect(modeGroup.getByRole('button', { name: '结束后转写' })).toHaveAttribute('aria-pressed', 'true')
      await draft.fill('整段草稿，')
      await page.getByTestId('speech-record-start-btn').click()
      await expect(page.getByTestId('speech-recording-bar')).toBeVisible()
      await expect(page.getByTestId('speech-dictation-preview')).toHaveCount(0)
      await draft.fill('整段草稿，手动加字，')
      await page.getByTestId('speech-record-stop-btn').click()
      await expect(page.getByTestId('speech-transcribing-bar')).toBeVisible()
      await page.getByTestId('speech-transcribe-cancel-btn').click()
      await expect(draft).toHaveValue('整段草稿，手动加字，')

      await page.getByTestId('speech-record-start-btn').click()
      await page.getByTestId('speech-record-stop-btn').click()
      await expect(page.getByTestId('speech-transcribing-bar')).toBeVisible()
      await expect(draft).toHaveValue('整段草稿，手动加字，顺便核对一下 DeepSeek 语音连接和草稿保留。')

      // 9. 云端朗读展开、试听、切伙伴停播、自动朗读持续计费、流式 1/3 -> 2/3、录播互斥与撤销授权
      const ttsModeGroup = settingsCard.getByRole('group', { name: '伙伴朗读方式' })
      await ttsModeGroup.getByRole('button', { name: 'DeepSeek' }).click()
      await expect(modal).toBeVisible()
      await expect(modal).toContainText('按字符单独计费')
      await modal.getByRole('button', { name: '启用云端朗读' }).click()
      await expect(page.getByTestId('speech-cloud-options')).toBeVisible()
      await expect(ttsModeGroup.getByRole('button', { name: 'DeepSeek' })).toHaveAttribute('aria-pressed', 'true')
      await saveShot(page, `speech-${theme}-${viewport.name}-05-cloud-expanded.png`)

      await page.getByTestId('speech-audition-btn').click()
      await expect(playbackCard).toContainText('试听中 · 海星')
      await page.getByTestId('speech-role-select').selectOption('hang')
      await expect(playbackCard).toContainText('未朗读')
      await expect(advanced).toContainText('小航当前使用：暗潮')

      await page.getByTestId('speech-autoread-switch').click()
      await modal.getByRole('button', { name: '开启自动朗读' }).click()
      await page.getByTestId('speech-auto-stream-btn').click()
      await expect(playbackCard).toContainText('流式朗读 1/3')
      await page.getByTestId('speech-sim-next-segment-btn').click()
      await expect(playbackCard).toContainText('流式朗读 2/3')

      await page.getByTestId('speech-record-start-btn').click()
      await expect(playbackCard).toContainText('未朗读')
      await page.getByTestId('speech-revoke-consents').click()
      await expect(page.getByTestId('speech-cloud-options')).toHaveCount(0)
      await expect(page.getByTestId('speech-input-mode-row')).toHaveCount(0)
      await expect(page.getByTestId('speech-input-switch')).toHaveAttribute('aria-checked', 'false')
      await expect(page.getByTestId('speech-revoke-consents')).toBeDisabled()

      // 10. 四态 + 处理中五子态 + 6 类异常（零工程黑话）+ 恢复 + 零横向溢出
      await page.getByTestId('speech-scene-loading').click()
      await expect(page.getByTestId('speech-dictation-preview')).toBeVisible()
      await page.getByTestId('speech-loading-partial-failed').click()
      await expect(page.getByTestId('speech-partial-failed-bar')).toBeVisible()
      await page.getByTestId('speech-loading-tail-confirm').click()
      await expect(page.getByTestId('speech-limit-confirm-notice')).toBeVisible()
      await page.getByTestId('speech-loading-whole-transcribing').click()
      await expect(page.getByTestId('speech-transcribing-bar')).toBeVisible()
      await page.getByTestId('speech-loading-auto-streaming').click()
      await expect(playbackCard).toContainText('流式朗读 1/3')
      await expect(page.getByTestId('speech-auto-stream-btn')).toBeEnabled()
      await page.getByTestId('speech-auto-stream-btn').click()
      await expect(playbackCard).toContainText('未朗读')

      await page.getByTestId('speech-scene-empty').click()
      await expect(page.getByTestId('speech-empty-official-connection')).toBeVisible()
      await expect(ttsModeGroup.getByRole('button', { name: '系统' })).toHaveAttribute('aria-pressed', 'true')
      await expect(ttsModeGroup.getByRole('button', { name: 'DeepSeek' })).toBeDisabled()
      await page.getByTestId('speech-message-speaker-btn').click()
      await expect(playbackCard).toContainText('系统朗读中')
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
        expect(panelText).not.toMatch(/429|PCM WAV|api\.deepseek\.com|跨域重定向|双端/)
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
