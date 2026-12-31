/**
 * DeepSeek 语音输入与伙伴朗读 Playground P0 隔离候选 E2E 验收测试。
 *
 * 覆盖：
 * - 明暗双主题（porcelain-blue / yao-stone）与宽窄视口（1280×860 宽屏 / 720×860 窄屏 + 440px 窄卡）零横向溢出；
 * - 精简设置默认态（系统朗读默认、语音输入关闭、云端音色与自动朗读默认收起隐藏）；
 * - 高级折叠区（DeepSeek 官方连接、伙伴音色覆盖与切伙伴停播、撤销授权固定槽位）；模拟切聊天模型不改语音连接；
 * - 授权弹窗（ConfirmDialog 动作按钮明确、遮罩点击不关、Esc 仅关弹窗不退 Playground）；
 * - 输入框一体化录音：波形/时长可见、录音期间编辑草稿与附件保留、完成进入真实「转写中」并可「取消转写」丢弃结果、
 *   正常转写无损插入最新草稿、模拟到 2 分钟上限待确认；
 * - 云端朗读展开默认音色与自动朗读：试听、自动朗读持续计费确认、流式朗读从 1/3 起步并可推进下一段、
 *   手动朗读/试听/流式朗读/录音严格互斥、切会话 B 清任务、撤销授权回退系统朗读并收起云端项；
 * - 四态（正常可用 / 无官方连接 / 处理中三子态 / 全部 6 类异常子场景）与零状态码/黑话、空态系统朗读可用、异常禁对应操作及恢复；
 * - 状态切换前后关键卡片几何位置稳定性（误差 ≤ 2px）；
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

    if (navigator.mediaDevices) {
      navigator.mediaDevices.getUserMedia = (async () => {
        counts.getUserMedia += 1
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

    const makeCountingProxy = (): unknown =>
      new Proxy(() => {
        counts.electronApiCalls += 1
        return Promise.reject(new Error('Playground 不得调用真实 electronAPI'))
      }, {
        get(_target, prop) {
          if (prop === 'then') return undefined
          return makeCountingProxy()
        },
      })

    if (!w.electronAPI) {
      Object.defineProperty(w, 'electronAPI', {
        configurable: true,
        writable: true,
        value: undefined,
      })
    }
    w.__enableElectronApiTrap = () => {
      w.electronAPI = makeCountingProxy()
    }
  }, theme)
}

async function openSpeechPlayground(page: Page, theme: string, narrowCard: boolean) {
  await page.goto('/')
  await page.getByTestId('navigation-rail').getByRole('button', { name: 'Playground', exact: true }).click()
  await page.getByTestId('playground-nav').getByRole('button', { name: '设置', exact: true }).click()
  await page.getByTestId('settings-experience-mode-deepseek-speech').click()
  await expect(page.getByTestId('deepseek-speech-candidate')).toBeVisible()

  // 硬断言主题切换按钮可见并同步到目标主题
  const themeBtn = page.getByTestId(`settings-experiment-theme-${theme}`)
  await expect(themeBtn).toBeVisible()
  await themeBtn.click()
  await page.getByTestId(narrowCard ? 'speech-width-narrow' : 'speech-width-wide').click()

  // 进入语音候选并完成展厅壳层切换后，开始严控 localStorage 与 electronAPI 零写入/零调用
  await page.evaluate(() => {
    const w = window as unknown as Record<string, unknown>
    w.__speechTrackStorageWrites = true
    ;(w.__enableElectronApiTrap as () => void)()
  })
}

async function saveShot(page: Page, fileName: string, target?: Locator) {
  if (!SCREENSHOT_DIR) return
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true })
  // 等待浏览器完成渲染帧并冻结 CSS 过渡，确保截图定格在最终态而非切换中途帧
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
    test(`语音 P0 隔离候选 ${theme} ${viewport.name} 全链路交互、几何稳定与零副作用`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      await installIsolationSpies(page, theme)
      await openSpeechPlayground(page, theme, viewport.narrowCard)

      const stage = page.getByTestId('settings-deepseek-speech-stage')
      const candidate = page.getByTestId('deepseek-speech-candidate')
      const settingsCard = page.getByTestId('speech-settings-card')
      const inputCard = page.getByTestId('speech-input-card')
      const playbackCard = page.getByTestId('speech-playback-card')
      const composerBar = page.getByTestId('speech-composer-bar')

      // 1. 默认态核查：系统朗读默认，语音输入关闭，云端音色/自动朗读默认收起，录音按钮前置未满足时禁用，状态槽占位无隐藏文本
      await expect(page.getByTestId('speech-simulator-bar')).toBeVisible()
      await expect(page.getByTestId('speech-status-line')).toHaveText('')
      await expect(page.getByTestId('speech-input-switch')).toHaveAttribute('aria-checked', 'false')
      await expect(page.getByTestId('speech-cloud-options')).toHaveCount(0)
      await expect(page.getByTestId('speech-record-start-btn')).toBeDisabled()
      await saveShot(page, `speech-${theme}-${viewport.name}-01-default.png`)

      // 2. 展开「高级」：官方连接、伙伴覆盖、撤销授权（未授权时禁用不消失）；切聊天模型不改语音连接
      const advanced = page.getByTestId('speech-advanced-disclosure')
      await advanced.locator('summary').click()
      await expect(page.getByTestId('speech-connection-select')).toHaveValue('conn-ds-official')
      await expect(page.getByTestId('speech-revoke-consents')).toBeDisabled()
      await page.getByTestId('speech-chat-model-select').selectOption('claude-sonnet-4')
      await expect(page.getByTestId('speech-connection-select')).toHaveValue('conn-ds-official')

      // 3. 首次开启语音输入：授权弹窗动作明确、遮罩点击不关、Esc 仅关弹窗不退 Playground、确认后启用
      const settingsBoxBefore = await settingsCard.boundingBox()
      await page.getByTestId('speech-input-switch').click()
      const modal = page.getByTestId('speech-consent-modal')
      await expect(modal).toBeVisible()
      await expect(modal).toContainText('按录音时长单独计费')
      await saveShot(page, `speech-${theme}-${viewport.name}-02-consent.png`)

      // 点击遮罩边缘不关闭
      await modal.click({ position: { x: 8, y: 8 } })
      await expect(modal).toBeVisible()

      // Esc 关闭弹窗且保留在语音候选中
      await page.keyboard.press('Escape')
      await expect(modal).toHaveCount(0)
      await expect(candidate).toBeVisible()
      await expect(page.getByTestId('speech-input-switch')).toHaveAttribute('aria-checked', 'false')

      // 几何稳定性：开启前后状态行不推挤设置卡位置
      await page.getByTestId('speech-input-switch').click()
      await modal.getByRole('button', { name: '开启语音输入' }).click()
      await expect(page.getByTestId('speech-input-switch')).toHaveAttribute('aria-checked', 'true')
      await expect(page.getByTestId('speech-record-start-btn')).toBeEnabled()
      const settingsBoxAfter = await settingsCard.boundingBox()
      expect(Math.abs((settingsBoxAfter?.y ?? 0) - (settingsBoxBefore?.y ?? 0))).toBeLessThanOrEqual(2)

      // 4. 输入框一体化录音：波形/时长可见 -> 录音期间编辑草稿且保留附件 -> 完成进入真实「转写中」-> 取消转写丢弃结果
      const draft = page.getByTestId('speech-draft-textarea')
      await draft.fill('已有草稿，')
      await expect(page.getByTestId('speech-attachment-tray')).toContainText('语音验收清单.md')

      const composerBarBefore = await composerBar.boundingBox()
      await page.getByTestId('speech-record-start-btn').click()
      await expect(page.getByTestId('speech-recording-bar')).toBeVisible()
      await expect(page.getByTestId('speech-waveform')).toBeVisible()
      await expect(page.getByTestId('speech-recording-duration')).toContainText('00:14 / 02:00')
      await saveShot(page, `speech-${theme}-${viewport.name}-03-recording.png`, inputCard)

      // 录音期间继续编辑草稿
      await draft.fill('已有草稿，录音期间补充一句，')
      await page.getByTestId('speech-record-stop-btn').click()
      await expect(page.getByTestId('speech-transcribing-bar')).toBeVisible()
      await page.getByTestId('speech-transcribe-cancel-btn').click()
      await expect(page.getByTestId('speech-transcribing-bar')).toHaveCount(0)
      await expect(draft).toHaveValue('已有草稿，录音期间补充一句，')
      await expect(page.getByTestId('speech-attachment-tray')).toContainText('语音验收清单.md')

      // 再次录音并等待真实异步转写完成，无损插入最新草稿
      await page.getByTestId('speech-record-start-btn').click()
      await page.getByTestId('speech-record-stop-btn').click()
      await expect(page.getByTestId('speech-transcribing-bar')).toBeVisible()
      await expect(draft).toHaveValue('已有草稿，录音期间补充一句，顺便核对一下 DeepSeek 语音连接和草稿保留。')
      await expect(page.getByTestId('speech-attachment-tray')).toContainText('语音验收清单.md')
      const composerBarAfter = await composerBar.boundingBox()
      expect(Math.abs((composerBarAfter?.height ?? 0) - (composerBarBefore?.height ?? 0))).toBeLessThanOrEqual(4)

      // 模拟到 2 分钟上限 -> 放弃回到待机
      await page.getByTestId('speech-sim-limit-btn').click()
      await expect(page.getByTestId('speech-limit-confirm-notice')).toBeVisible()
      await page.getByTestId('speech-discard-limit-btn').click()
      await expect(page.getByTestId('speech-record-start-btn')).toBeVisible()

      // 5. 切朗读方式为 DeepSeek -> 授权确认 -> 展开云端音色与自动朗读 -> 试听 -> 切伙伴停旧播
      await settingsCard.getByRole('group', { name: '伙伴朗读方式' }).getByRole('button', { name: 'DeepSeek' }).click()
      await expect(modal).toBeVisible()
      await expect(modal).toContainText('按字符单独计费')
      await modal.getByRole('button', { name: '启用云端朗读' }).click()
      await expect(page.getByTestId('speech-cloud-options')).toBeVisible()
      const ttsModeGroup = settingsCard.getByRole('group', { name: '伙伴朗读方式' })
      await expect(ttsModeGroup.getByRole('button', { name: 'DeepSeek' })).toHaveAttribute('aria-pressed', 'true')
      await expect(ttsModeGroup.getByRole('button', { name: '系统' })).toHaveAttribute('aria-pressed', 'false')
      await saveShot(page, `speech-${theme}-${viewport.name}-04-cloud-expanded.png`)

      await page.getByTestId('speech-audition-btn').click()
      await expect(playbackCard).toContainText('试听中 · 海星')

      // 切伙伴覆盖音色（小航默认暗潮）自动停止原试听
      await page.getByTestId('speech-role-select').selectOption('hang')
      await expect(playbackCard).toContainText('未朗读')
      await expect(advanced).toContainText('小航当前使用：暗潮')

      // 6. 自动朗读持续计费确认 -> 流式朗读严格从 1/3 起步 -> 下一段 2/3 -> 喇叭互斥手动朗读 -> 开始录音打断 -> 切会话 B 清理
      await page.getByTestId('speech-autoread-switch').click()
      await expect(modal).toBeVisible()
      await expect(modal).toContainText('持续产生费用')
      await modal.getByRole('button', { name: '开启自动朗读' }).click()
      await expect(page.getByTestId('speech-autoread-switch')).toHaveAttribute('aria-checked', 'true')

      await page.getByTestId('speech-auto-stream-btn').click()
      await expect(playbackCard).toContainText('流式朗读 1/3')
      await page.getByTestId('speech-sim-next-segment-btn').click()
      await expect(playbackCard).toContainText('流式朗读 2/3')

      await page.getByTestId('speech-message-speaker-btn').click()
      await expect(playbackCard).toContainText('云端朗读 · 暗潮')

      // 开始录音立刻打断朗读（录播互斥）
      await page.getByTestId('speech-record-start-btn').click()
      await expect(playbackCard).toContainText('未朗读')
      await expect(page.getByTestId('speech-recording-bar')).toBeVisible()

      // 切到会话 B 清理录音任务
      await page.getByTestId('speech-simulator-bar').getByRole('group', { name: '模拟当前会话' }).getByRole('button', { name: '会话 B' }).click()
      await expect(page.getByTestId('speech-recording-bar')).toHaveCount(0)
      await expect(playbackCard).toContainText('未朗读')

      // 7. 撤销云端授权：回退系统朗读、云端音色与自动朗读收起、输入关闭
      await page.getByTestId('speech-revoke-consents').click()
      await expect(page.getByTestId('speech-cloud-options')).toHaveCount(0)
      await expect(page.getByTestId('speech-input-switch')).toHaveAttribute('aria-checked', 'false')
      await expect(page.getByTestId('speech-revoke-consents')).toBeDisabled()

      // 8. 四态 + 处理中三子态 + 全部 6 类异常子场景（零状态码/黑话）+ 恢复 + 无横向溢出
      await page.getByTestId('speech-scene-loading').click()
      await expect(page.getByTestId('speech-transcribing-bar')).toBeVisible()
      await page.getByTestId('speech-loading-limit-confirm').click()
      await expect(page.getByTestId('speech-limit-confirm-notice')).toBeVisible()
      await page.getByTestId('speech-loading-auto-streaming').click()
      await expect(playbackCard).toContainText('流式朗读 1/3')
      await expect(page.getByTestId('speech-auto-stream-btn')).toBeEnabled()
      await page.getByTestId('speech-auto-stream-btn').click()
      await expect(playbackCard).toContainText('未朗读')

      await page.getByTestId('speech-scene-empty').click()
      await expect(page.getByTestId('speech-empty-official-connection')).toBeVisible()
      await expect(page.getByTestId('speech-cloud-options')).toHaveCount(0)
      await expect(page.getByTestId('speech-record-start-btn')).toBeDisabled()
      // 空态仍可免费使用系统朗读，绝不提示 DeepSeek 云端
      await page.getByTestId('speech-message-speaker-btn').click()
      await expect(playbackCard).toContainText('系统朗读中')
      await expect(playbackCard).not.toContainText('DeepSeek')
      await page.getByTestId('speech-stop-all-btn').click()
      await expect(playbackCard).toContainText('未朗读')
      await expect(ttsModeGroup.getByRole('button', { name: '系统' })).toHaveAttribute('aria-pressed', 'true')
      await expect(ttsModeGroup.getByRole('button', { name: 'DeepSeek' })).toBeDisabled()
      await saveShot(page, `speech-${theme}-${viewport.name}-05-empty.png`)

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
        // 核对不暴露 HTTP 状态码与工程黑话
        expect(panelText).not.toMatch(/429|PCM WAV|api\.deepseek\.com|跨域重定向|双端/)
        if (errId === 'mic-denied' || errId === 'mic-missing' || errId === 'mic-disconnected' || errId === 'non-official-blocked') {
          await expect(page.getByTestId('speech-record-start-btn')).toBeDisabled()
        }
      }
      await expect(ttsModeGroup.getByRole('button', { name: '系统' })).toHaveAttribute('aria-pressed', 'true')
      await expect(ttsModeGroup.getByRole('button', { name: 'DeepSeek' })).toBeDisabled()
      await expect(page.getByTestId('speech-input-switch')).toHaveAttribute('aria-checked', 'false')
      await expect(page.getByTestId('speech-input-switch')).toBeDisabled()
      await saveShot(page, `speech-${theme}-${viewport.name}-06-error.png`)

      // 点击恢复按钮回到正常态
      await page.getByTestId('speech-error-recover').click()
      await expect(candidate).toHaveAttribute('data-speech-scene', 'ready')
      await expect(errorPanel).toHaveCount(0)

      // 核对无横向溢出
      const overflow = await stage.evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      }))
      expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 2)

      // 9. 严格验证零真实副作用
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
