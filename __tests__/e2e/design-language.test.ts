import { test, expect } from '@playwright/test'

for (const theme of ['porcelain-blue', 'yao-stone']) for (const width of [1096, 746]) {
  test(`正式设置九区页头 ${theme} ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 480 })
    await page.addInitScript(theme => localStorage.setItem('theme', theme), theme)
    await page.goto('/')
    await page.getByTestId('navigation-rail').getByRole('button', { name: '设置', exact: true }).click()
    const settings = page.getByTestId('settings-panel')
    await expect(settings.getByTestId('settings-main')).toHaveCSS('scrollbar-gutter', 'stable')
    const sections = ['appearance', 'companion', 'model', 'memory', 'skills', 'mcp', 'permissions', 'data', 'about']
    let typography: string[] | undefined
    let absoluteLeft: number | undefined
    for (const section of sections) {
      await (width >= 768 ? settings.getByTestId(`settings-nav-${section}`) : settings.getByTestId('settings-mobile-nav').getByRole('tab').nth(sections.indexOf(section))).click()
      const panel = settings.getByTestId('settings-content')
      await expect(panel.locator(':scope > header h2')).toHaveCount(1)
      await expect(panel.getByText('伙伴设置', { exact: true })).toHaveCount(0)
      await expect(settings.getByText('仅供预览', { exact: true })).toHaveCount(0)
      const geometry = await panel.evaluate(el => {
        const header = el.querySelector(':scope > header')!, heading = header.querySelector('h2')!, body = header.nextElementSibling!
        const p = el.getBoundingClientRect(), r = heading.getBoundingClientRect(), style = getComputedStyle(heading)
        return { absoluteLeft: r.left, left: r.left - p.left, top: r.top - p.top, bodyLeft: body.getBoundingClientRect().left - p.left,
          gap: body.getBoundingClientRect().top - header.getBoundingClientRect().bottom,
          typography: [style.fontSize, style.fontWeight, style.lineHeight], overflow: el.scrollWidth > el.clientWidth }
      })
      expect(Math.abs(geometry.left)).toBeLessThanOrEqual(2)
      expect(Math.abs(geometry.top)).toBeLessThanOrEqual(2)
      expect(Math.abs(geometry.bodyLeft)).toBeLessThanOrEqual(2)
      absoluteLeft ??= geometry.absoluteLeft
      expect(Math.abs(geometry.absoluteLeft - absoluteLeft)).toBeLessThanOrEqual(2)
      expect(geometry.gap).toBeCloseTo(16, 0)
      typography ??= geometry.typography
      expect(geometry.typography).toEqual(typography)
      expect(geometry.overflow).toBe(false)
      await page.screenshot({ path: info.outputPath(`production-${section}.png`) })
    }
  })
}

for (const theme of ['porcelain-blue', 'yao-stone']) for (const width of [1096, 746]) {
  test(`正式生活面读取错误一致 ${theme} ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 704 })
    await page.addInitScript(theme => localStorage.setItem('theme', theme), theme)
    await page.goto('/')
    await page.getByTestId('navigation-rail').getByRole('button', { name: '朋友圈', exact: true }).click()
    let baseline: { x: number; y: number; font: string; line: string } | undefined
    for (const tab of ['moments', 'wardrobe', 'culture', 'home', 'cast', 'footprints']) {
      await page.getByTestId(`world-tab-${tab}`).click()
      const panel = page.locator(`#world-panel-${tab}`)
      const alert = panel.getByRole('alert').first()
      await expect(alert).toBeVisible()
      if (tab === 'wardrobe') {
        await expect(panel.getByText('衣柜未能读取', { exact: true })).toBeVisible()
        await expect(alert).toHaveText('衣柜需要桌面连接，请重新打开应用后重试。')
        await expect(panel.getByText(/物什/)).toHaveCount(0)
      }
      const geometry = await alert.evaluate(el => {
        const r = el.closest('section')!.getBoundingClientRect(), p = el.closest('[role="tabpanel"]')!.getBoundingClientRect(), s = getComputedStyle(el)
        return { x: r.left - p.left, y: r.top - p.top, font: s.fontSize, line: s.lineHeight }
      })
      baseline ??= geometry
      if (width < 1000) expect(Math.abs(geometry.x - baseline.x)).toBeLessThanOrEqual(2)
      expect(Math.abs(geometry.y - baseline.y)).toBeLessThanOrEqual(2)
      expect(geometry.font).toEqual(baseline.font)
      expect(geometry.line).toEqual(baseline.line)
      const retry = panel.getByRole('button', { name: /重新读取|重试生活面/ }).first()
      await expect(retry).toBeEnabled()
      await retry.click()
      await expect(alert).toBeVisible()
      if (tab === 'wardrobe') {
        await page.evaluate(() => {
          const host = window as unknown as { electronAPI: unknown }
          host.electronAPI = { companion: {
            getActive: async () => { throw new Error('synthetic read failure') },
            getAssets: async () => null,
            getMoments: async () => null,
          } }
        })
        await retry.click()
        await expect(alert).toHaveText('衣柜暂时无法加载，请重试。')
        await expect(panel.getByText(/物什/)).toHaveCount(0)
        await page.evaluate(() => { (window as unknown as { electronAPI: unknown }).electronAPI = undefined })
      }
      expect(await panel.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(false)
      await page.screenshot({ path: info.outputPath(`world-${tab}-error.png`) })
    }
  })
}

for (const theme of ['porcelain-blue', 'yao-stone']) for (const width of [1096, 746]) {
  test(`设置九区页头候选 ${theme} ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 704 })
    await page.goto('/')
    await page.getByTestId('navigation-rail').getByRole('button', { name: 'Playground', exact: true }).click()
    await page.getByTestId('playground-nav').getByRole('button', { name: '设置', exact: true }).click()
    const candidate = page.getByTestId('settings-candidate')
    await candidate.getByTestId(`settings-candidate-theme-${theme}`).click()
    const sections = ['appearance', 'companion', 'model', 'memory', 'skills', 'mcp', 'permissions', 'data', 'about']
    let typography: string[] | undefined
    for (const section of sections) {
      const nav = width >= 768 ? candidate.getByTestId(`settings-candidate-nav-${section}`) : candidate.getByTestId('settings-candidate-mobile-nav').getByRole('tab').nth(sections.indexOf(section))
      await nav.click()
      const panel = candidate.getByTestId('settings-candidate-content')
      const heading = panel.locator(':scope > header h2')
      await expect(heading).toHaveCount(1)
      await expect(panel.getByText('设置样张', { exact: true })).toHaveCount(0)
      await expect(panel.getByText('伙伴设置', { exact: true })).toHaveCount(0)
      const geometry = await panel.evaluate(el => {
        const header = el.querySelector(':scope > header')!, h = header.querySelector('h2')!, body = header.nextElementSibling!
        const p = el.getBoundingClientRect(), r = h.getBoundingClientRect(), s = getComputedStyle(h)
        return { left: r.left - p.left, top: r.top - p.top, bodyLeft: body.getBoundingClientRect().left - p.left,
          gap: body.getBoundingClientRect().top - header.getBoundingClientRect().bottom,
          typography: [s.fontSize, s.fontWeight, s.lineHeight], overflow: el.scrollWidth > el.clientWidth }
      })
      expect(Math.abs(geometry.left)).toBeLessThanOrEqual(2)
      expect(Math.abs(geometry.top)).toBeLessThanOrEqual(2)
      expect(Math.abs(geometry.bodyLeft)).toBeLessThanOrEqual(2)
      expect(geometry.gap).toBeCloseTo(16, 0)
      typography ??= geometry.typography
      expect(geometry.typography).toEqual(typography)
      expect(geometry.overflow).toBe(false)
      await heading.scrollIntoViewIfNeeded()
      await page.screenshot({ path: info.outputPath(`settings-${section}.png`) })
      if (section === 'model') {
        const controls = page.getByTestId('settings-candidate-controls')
        await controls.getByTestId('settings-candidate-model-state-empty').click()
        await expect(controls.getByTestId('settings-candidate-model-state-empty')).toHaveAttribute('aria-selected', 'true')
      } else if (section === 'memory') {
        await page.getByTestId('settings-candidate-controls').getByRole('tablist', { name: '记忆页面场景' }).getByRole('tab', { name: '空态', exact: true }).click()
        await expect(panel.getByText('还没有任何记忆。', { exact: true })).toBeVisible()
      } else if (section === 'skills') {
        const controls = page.getByTestId('settings-candidate-controls')
        await controls.getByTestId('settings-candidate-skills-states').getByRole('tab', { name: '详情', exact: true }).click()
        await expect(candidate.getByTestId('settings-candidate-skill-detail')).toBeVisible()
        await candidate.getByTestId('settings-candidate-skill-back').click()
        await expect(candidate.getByTestId('settings-candidate-skill-detail')).toHaveCount(0)
      } else if (section === 'mcp') {
        await page.getByTestId('settings-candidate-controls').getByRole('tablist', { name: 'MCP 样张场景' }).getByRole('tab', { name: '连接失败', exact: true }).click()
        const service = panel.getByTestId('settings-candidate-mcp-server-files')
        await expect(service.getByRole('status')).toHaveText('连接失败')
        await service.getByRole('button', { name: '重试', exact: true }).click()
        await expect(service.getByRole('status')).toHaveText('连接中')
      }
      await expect(heading).toHaveCount(1)
      expect(await panel.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(false)
    }
    await expect(page.getByTestId('settings-candidate-preview-label')).toHaveCount(0)
    await expect(candidate.getByText('仅供预览', { exact: true })).toHaveCount(0)
  })
}

for (const theme of ['porcelain-blue', 'yao-stone']) for (const width of [1096, 746]) {
  test(`正式设置返回 ${theme} ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 704 })
    await page.addInitScript(theme => localStorage.setItem('theme', theme), theme)
    await page.goto('/')
    await page.getByTestId('navigation-rail').getByRole('button', { name: '设置', exact: true }).click()
    const settings = page.getByTestId('settings-panel')
    await expect(settings.getByRole('heading', { name: '设置', exact: true })).toHaveCount(0)
    const back = settings.getByTestId(width >= 768 ? 'settings-back' : 'settings-back-mobile')
    await expect(back).toBeVisible()
    await expect(back).toHaveClass(/foundation-action-button/)
    await page.screenshot({ path: info.outputPath('production-settings-back.png'), fullPage: true })
    await back.click()
    await expect(settings).toHaveCount(0)
    await expect(page.getByRole('textbox', { name: '消息', exact: true })).toBeVisible()
    await expect(page.getByTestId('playground-nav')).toHaveCount(0)
  })
}

for (const theme of ['porcelain-blue', 'yao-stone']) for (const width of [1096, 746]) {
  test(`设置样张返回 ${theme} ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 704 })
    await page.addInitScript(theme => localStorage.setItem('theme', theme), theme)
    await page.goto('/')
    await page.getByTestId('navigation-rail').getByRole('button', { name: 'Playground', exact: true }).click()
    await page.getByTestId('playground-nav').getByRole('button', { name: '设置', exact: true }).click()
    const candidate = page.getByTestId('settings-candidate')
    await expect(candidate.getByRole('heading', { name: '设置', exact: true })).toHaveCount(0)
    const back = candidate.getByTestId(width >= 768 ? 'settings-back' : 'settings-back-mobile')
    await expect(back).toBeVisible()
    await expect(back).toHaveClass(/foundation-action-button/)
    await page.screenshot({ path: info.outputPath('settings-back.png'), fullPage: true })
    await back.click()
    await expect(candidate).toHaveCount(0)
    await expect(page.getByTestId('chat-surface-scroll')).toBeVisible()
    await expect(page.getByTestId('playground-nav')).toBeVisible()
    await expect(page.getByTestId('playground-main').getByRole('heading', { name: 'Chat', exact: true })).toBeVisible()
  })
}

for (const theme of ['porcelain-blue', 'yao-stone']) for (const width of [1096, 746]) {
  test(`输入边界候选 ${theme} ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 704 })
    await page.addInitScript(theme => localStorage.setItem('theme', theme), theme)
    await page.goto('/')
    await page.getByTestId('navigation-rail').getByRole('button', { name: 'Playground', exact: true }).click()
    const nav = page.getByTestId('playground-nav')
    await expect(page.getByTestId('playground-product-nav')).toHaveCount(0)
    await expect(nav.getByText('产品入口', { exact: true })).toHaveCount(0)
    await nav.getByRole('button', { name: '人物世界', exact: true }).click()
    await expect(page.getByTestId('world-tab-wardrobe')).toBeVisible()
    await nav.getByRole('button', { name: '设置', exact: true }).click()
    await expect(page.getByTestId('settings-main')).toBeVisible()
    await nav.getByRole('button', { name: '基础组件', exact: true }).click()
    await page.getByRole('tab', { name: '按钮', exact: true }).click()
    for (const selector of ['.foundation-action-button', '.foundation-button', '.foundation-icon-button']) {
      const button = page.locator(selector).filter({ visible: true }).first()
      await button.scrollIntoViewIfNeeded()
      await expect(button).toHaveCSS('border-radius', '10px')
      const before = await button.boundingBox()
      await button.hover()
      await button.focus()
      expect(await button.boundingBox()).toEqual(before)
    }
    await expect(page.locator('.playground-story-block').first()).toHaveCSS('border-radius', '16px')
    await page.getByRole('tab', { name: '卡片', exact: true }).click()
    for (const card of await page.locator('[data-shape="card"]').all()) await expect(card).toHaveCSS('border-radius', '16px')
    await page.getByRole('tab', { name: '弹层', exact: true }).click()
    await page.getByRole('button', { name: '打开对话框', exact: true }).click()
    await expect(page.getByRole('dialog', { name: '确认清理样张' })).toHaveCSS('border-radius', '22px')
    await page.getByRole('button', { name: '关闭对话框', exact: true }).click()
    await page.getByRole('tab', { name: '输入与表单', exact: true }).click()
    const fields = ['基础输入默认', '超长内容输入', '带图标输入', '显示名称', '错误字段']
    for (const name of fields) {
      const scope = ['显示名称', '错误字段'].includes(name) ? page.getByTestId('foundation-story-form-field') : page
      const field = scope.getByRole('textbox', { name, exact: true })
      await field.scrollIntoViewIfNeeded()
      await field.blur()
      const radius = await field.evaluate(node => getComputedStyle(node).getPropertyValue('--radius-input').trim())
      await expect(field).toHaveCSS('border-top-width', '1px')
      await expect(field).toHaveCSS('border-top-left-radius', radius)
      const before = await field.boundingBox()
      await field.hover()
      expect(await field.boundingBox()).toEqual(before)
      await field.focus()
      await expect(field).toHaveCSS('box-shadow', 'none')
      expect(await field.boundingBox()).toEqual(before)
      await field.fill('测试输入')
      await expect(field).toHaveValue('测试输入')
      await field.evaluate(node => (node as HTMLInputElement).disabled = true)
      expect(await field.boundingBox()).toEqual(before)
      await field.evaluate(node => (node as HTMLInputElement).disabled = false)
    }
    const form = page.getByTestId('foundation-story-form-field')
    const error = form.getByRole('textbox', { name: '错误字段', exact: true })
    await error.blur()
    const errorColor = await error.evaluate(node => getComputedStyle(node).borderColor)
    await error.focus()
    await expect(error).toHaveCSS('border-color', errorColor)
    expect(errorColor).not.toBe(await form.getByRole('textbox', { name: '显示名称', exact: true }).evaluate(node => getComputedStyle(node).borderColor))
    await error.evaluate(node => (node as HTMLElement).style.setProperty('--radius-input', '18px'))
    await expect(error).toHaveCSS('border-radius', '18px')
    await error.evaluate(node => (node as HTMLElement).style.removeProperty('--radius-input'))
    await page.screenshot({ path: info.outputPath('input-fields.png'), fullPage: true })
    await page.getByRole('tab', { name: '标签与选择', exact: true }).click()
    await expect(page.getByRole('combobox', { name: '搜索伙伴' })).toHaveCSS('border-top-width', '1px')
    await page.getByRole('tab', { name: '菜单与提示', exact: true }).click()
    const embedded = page.getByRole('textbox', { name: '搜索动作', exact: true })
    await embedded.scrollIntoViewIfNeeded()
    await embedded.focus()
    await expect(embedded).toHaveCSS('border-top-width', '0px')
    await expect(embedded).toHaveCSS('box-shadow', 'none')
    await embedded.fill('打开')
    await expect(embedded).toHaveValue('打开')
    expect(await page.getByTestId('playground-main').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
    await nav.getByRole('button', { name: '返回', exact: true }).click()
    await expect(page.getByTestId('primary-sidebar')).toBeVisible()
  })
}

for (const width of [640, 1096]) test(`产品体验共享间距 ${width}`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 704 })
  await page.goto('/')
  await page.getByTestId('navigation-rail').getByRole('button', { name: 'Playground', exact: true }).click()
  const nav = page.getByTestId('playground-nav')
  await nav.getByRole('button', { name: 'Chat', exact: true }).click()
  const chat = page.getByTestId('surface-baseline-panel')
  const messages = page.getByTestId('chat-surface-scroll')
  const composer = page.getByTestId('chat-surface-composer-area')
  await expect(messages).toHaveCSS('padding-left', '24px')
  await expect(composer).toHaveCSS('padding-left', '24px')
  await chat.evaluate(node => (node as HTMLElement).style.setProperty('--layout-gutter-large', '31px'))
  await expect(messages).toHaveCSS('padding-left', '31px')
  await expect(composer).toHaveCSS('padding-left', '31px')
  await chat.evaluate(node => (node as HTMLElement).style.removeProperty('--layout-gutter-large'))
  await nav.getByRole('button', { name: '设置', exact: true }).click()
  await expect(page.getByTestId('settings-main')).toHaveCSS('padding-left', '24px')
  const card = page.locator('[data-layout-card="settings"]').first()
  await expect(card).toHaveCSS('padding-left', '20px')
  await page.getByTestId('settings-candidate').evaluate(node => (node as HTMLElement).style.setProperty('--layout-card-large', '29px'))
  await expect(card).toHaveCSS('padding-left', '29px')
  await nav.getByRole('button', { name: '人物世界', exact: true }).click()
  await expect(page.getByTestId('moments-content-scroll')).toHaveCSS('padding-left', '16px')
  await page.getByTestId('world-tab-wardrobe').click()
  await expect(page.getByTestId('wardrobe-content-scroll')).toHaveCSS('padding-left', '16px')
  await page.screenshot({ path: info.outputPath('product-spacing.png'), fullPage: true })
  await nav.getByRole('button', { name: '工作区', exact: true }).click()
  const workspaceTabs = page.getByRole('tablist', { name: '工作区功能' })
  await workspaceTabs.getByRole('tab', { name: '终端', exact: true }).click()
  await expect(page.getByTestId('workspace-terminal-output')).toHaveCSS('padding-left', '16px')
  await workspaceTabs.getByRole('tab', { name: '侧边聊天', exact: true }).click()
  await expect(page.getByTestId('workspace-sidechat-messages')).toHaveCSS('padding-left', '16px')
})

for (const theme of ['porcelain-blue', 'yao-stone']) for (const width of [1096, 746]) {
  test(`设计语言布局与透明度 ${theme} ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 704 })
    await page.addInitScript(theme => localStorage.setItem('theme', theme), theme)
    await page.goto('/')
    await page.getByTestId('navigation-rail').getByRole('button', { name: 'Playground', exact: true }).click()
    await page.getByTestId('playground-nav').getByRole('button', { name: '设计语言', exact: true }).click()
    const tabs = page.getByRole('tablist', { name: '设计语言分类' })
    const tabFrame = tabs.locator('[role="presentation"]').first()
    await expect(tabFrame).toHaveCSS('border-top-width', '1px')
    await expect(tabFrame).toHaveCSS('border-radius', '10px')
    const tabBounds = await tabFrame.boundingBox()
    await tabFrame.hover()
    await tabs.getByRole('tab').first().focus()
    expect(await tabFrame.boundingBox()).toEqual(tabBounds)
    await tabs.getByRole('tab').nth(1).click()
    expect(await tabFrame.boundingBox()).toEqual(tabBounds)
    await tabs.getByRole('tab', { name: '布局与间距' }).click()
    const samples = page.getByTestId('layout-language-samples')
    await expect(page.getByRole('button', { name: '重置布局参数', exact: true })).toHaveCSS('border-radius', '10px')
    const densityTabs = page.getByRole('tablist', { name: '布局密度' })
    await expect(densityTabs.getByRole('tab')).toHaveText(['紧凑', '标准', '宽松'])
    await expect(samples.getByRole('heading', { level: 3 })).toHaveText(['文字', '图片与统一图框档位（MEDIA_FRAME_PRESETS）', '图文组合', '模块', '边界与对齐'])
    await expect(samples.getByRole('heading', { name: '独立布局契约' })).toHaveCount(0)
    await expect(samples.getByRole('heading', { name: '布局稳定性' })).toHaveCount(0)
    for (const [label, gutter, section] of [['紧凑', 12, 12], ['标准', 16, 20], ['宽松', 24, 24]] as const) {
      await densityTabs.getByRole('tab', { name: label, exact: true }).click()
      await expect(page.getByTestId('layout-align-left')).toHaveCSS('padding-left', `${gutter}px`)
      await expect(page.getByTestId('layout-module-grid')).toHaveCSS('gap', `${section}px`)
      await expect(page.getByTestId('layout-module-single')).toHaveCSS('padding-left', `${gutter}px`)
      for (const card of await page.getByTestId('layout-module-card').all()) await expect(card).toHaveCSS('padding-left', `${gutter}px`)
      expect(await samples.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
    }
    await densityTabs.getByRole('tab', { name: '标准', exact: true }).click()
    for (const heading of await samples.getByRole('heading', { level: 3 }).all()) await expect(heading).toHaveCSS('font-weight', '700')
    for (const example of await samples.locator('[data-testid="layout-section-text"] .border, [data-testid="layout-section-images"] figure, [data-testid="layout-section-combinations"] > div > .border').all()) await expect(example).toHaveCSS('border-top-width', '1px')
    const gutterInput = page.getByRole('spinbutton', { name: '页面边距数值', exact: true })
    await gutterInput.fill('31')
    await expect(page.getByRole('slider', { name: '页面边距', exact: true })).toHaveValue('31')
    await expect(page.getByTestId('layout-preview-gutter')).toHaveCSS('padding-left', '31px')
    await expect(page.getByTestId('layout-custom-label')).toHaveText('自定义')
    await gutterInput.fill('')
    await gutterInput.blur()
    await expect(gutterInput).toHaveValue('31')
    await gutterInput.fill('999')
    await gutterInput.press('Enter')
    await expect(gutterInput).toHaveValue('48')
    await gutterInput.fill('-5')
    await gutterInput.blur()
    await expect(gutterInput).toHaveValue('0')
    for (const [label, value, target, property] of [
      ['内容宽度', 400, 'layout-preview-width', 'max-width'],
      ['区块间距', 33, 'layout-module-grid', 'gap'],
      ['卡片内边距', 27, 'layout-module-single', 'padding-left'],
    ] as const) {
      const input = page.getByRole('spinbutton', { name: `${label}数值`, exact: true })
      await input.fill(String(value))
      await input.press('Enter')
      await expect(page.getByTestId(target)).toHaveCSS(property, `${value}px`)
      const slider = page.getByRole('slider', { name: label, exact: true })
      await expect(slider).toHaveValue(String(value))
      await slider.focus()
      await slider.press('ArrowRight')
      await expect(input).toHaveValue(String(value + 1))
    }
    await page.getByRole('spinbutton', { name: '内容宽度数值' }).fill('240')
    await page.getByRole('spinbutton', { name: '卡片内边距数值' }).fill('48')
    expect(await samples.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
    for (const sample of await samples.locator('section').all()) expect(await sample.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
    await page.getByRole('button', { name: '重置布局参数', exact: true }).click()
    await expect(gutterInput).toHaveValue('16')
    await expect(page.getByRole('spinbutton', { name: '内容宽度数值' })).toHaveValue('672')
    await expect(page.getByRole('spinbutton', { name: '区块间距数值' })).toHaveValue('20')
    await expect(page.getByRole('spinbutton', { name: '卡片内边距数值' })).toHaveValue('16')
    await expect(page.getByTestId('layout-custom-label')).toHaveText('')
    await expect(densityTabs.getByRole('tab', { name: '标准', exact: true })).toHaveAttribute('aria-selected', 'true')
    for (const [index, ratio] of [4 / 3, 3 / 4, 16 / 9].entries()) {
      const media = page.getByTestId('layout-ratio-image').nth(index)
      expect(await media.evaluate(node => (node as HTMLImageElement).complete && (node as HTMLImageElement).naturalWidth > 0)).toBe(true)
      const box = (await media.boundingBox())!
      expect(Math.abs(box.width / box.height - ratio)).toBeLessThan(0.01)
    }
    for (const sample of await samples.locator('section').all()) {
      await expect(sample).toHaveCSS('overflow-y', 'visible')
      expect(await sample.evaluate(node => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(1)
    }
    const left = (await page.getByTestId('layout-align-left').boundingBox())!
    const readingLeft = (await page.getByTestId('layout-reading-left').boundingBox())!
    expect(Math.abs(readingLeft.x - left.x - 17)).toBeLessThanOrEqual(2)
    const center = (await page.getByTestId('layout-align-center').boundingBox())!
    const readingCenter = (await page.getByTestId('layout-reading-center').boundingBox())!
    expect(Math.abs(readingCenter.x + readingCenter.width / 2 - center.x - center.width / 2)).toBeLessThanOrEqual(2)
    const row = page.getByTestId('layout-module-action-row')
    await row.scrollIntoViewIfNeeded()
    await page.mouse.move(0, 0)
    const before = await row.boundingBox()
    const action = page.getByTestId('layout-module-action')
    const actionBefore = await action.boundingBox()
    await row.hover()
    expect(await row.boundingBox()).toEqual(before)
    expect(await action.boundingBox()).toEqual(actionBefore)
    await expect(action).toHaveCSS('opacity', '1')
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await action.click()
    await expect(samples.getByRole('status')).toHaveText('已复制')
    expect(await row.boundingBox()).toEqual(before)
    expect(await action.boundingBox()).toEqual(actionBefore)
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('午后的光映在水面上')
    await page.evaluate(() => { Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async () => { throw new Error('fixture denied') } }) })
    await action.click()
    await expect(samples.getByRole('status')).toHaveText('复制未成功，请重试。')
    expect(await row.boundingBox()).toEqual(before)
    await densityTabs.scrollIntoViewIfNeeded()
    await page.screenshot({ path: info.outputPath('layout.png'), fullPage: true })
    await tabs.getByRole('tab', { name: '透明度', exact: true }).click()
    const surface = page.getByTestId('opacity-surface')
    const initial = await surface.evaluate(node => getComputedStyle(node).backgroundColor)
    const textSurface = page.getByTestId('opacity-text-surface')
    await expect(textSurface).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await expect(page.getByRole('heading', { name: '表面透明度', exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: '80%', exact: true }).click()
    await expect(page.locator('output')).toHaveText('80%')
    expect(await surface.evaluate(node => getComputedStyle(node).backgroundColor)).not.toBe(initial)
    await expect(textSurface).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await expect(textSurface).toHaveCSS('opacity', '1')
    await page.getByRole('slider', { name: '表面透明度' }).focus()
    await page.keyboard.press('ArrowLeft')
    await expect(page.locator('output')).toHaveText('75%')
    await expect(textSurface).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await expect(surface).toHaveCSS('opacity', '1')
    await page.screenshot({ path: info.outputPath('opacity.png'), fullPage: true })
    await page.getByTestId('design-system-panel').evaluate(node => { (node as HTMLElement).style.zoom = '2' })
    expect(await page.getByTestId('design-system-panel').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
    await tabs.getByRole('tab', { name: '透明度', exact: true }).focus()
    await page.keyboard.press('ArrowLeft')
    await expect(tabs.getByRole('tab', { name: '布局与间距' })).toHaveAttribute('aria-selected', 'true')
    await page.getByTestId('design-system-panel').evaluate(node => { (node as HTMLElement).style.zoom = '1' })
    await tabs.getByRole('tab', { name: '形态与动效', exact: true }).click()
    const roles = page.getByTestId('radius-role-grid').locator(':scope > div')
    for (const [index, radius] of ['10px', '10px', '16px', '22px', '9999px'].entries()) {
      await expect(roles.nth(index).locator(':scope > div').first()).toHaveCSS('border-radius', radius)
      await expect(roles.nth(index)).toContainText(radius)
    }
    await page.screenshot({ path: info.outputPath('shape-language.png'), fullPage: true })
  })
}

for (const [theme, width] of [['porcelain-blue', 1200], ['yao-stone', 746]] as const) {
  test(`对话显示候选 ${theme}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 960 })
    await page.goto('/')
    await page.getByTestId('navigation-rail').getByRole('button', { name: 'Playground', exact: true }).click()
    await page.getByTestId('playground-nav').getByRole('button', { name: '设置', exact: true }).click()
    await page.getByTestId('settings-experience-mode-chat-display').click()
    await page.getByTestId(`settings-experiment-theme-${theme}`).click()
    const card = page.getByTestId('chat-display-candidate')
    const preview = card.getByTestId('chat-display-preview')
    const click = (name: string) => card.getByRole('button', { name, exact: true }).click()
    const scene = preview.getByLabel('消息场景')
    const quick = preview.getByLabel('本次对话思考强度')
    await expect(card.locator('[role=switch][aria-checked=true]')).toHaveCount(2)
    await card.screenshot({ path: info.outputPath('standard.png') })
    await click('沉浸')
    await expect(preview).not.toContainText('用时')
    await expect(preview).toContainText('周报.md')
    for (const [state, text] of [['等待审批', '等待你确认'], ['失败', '写入失败'], ['思考', '思考中'], ['执行', '正在整理文件']]) {
      await scene.selectOption(state)
      await expect(preview).toContainText(text)
    }
    await click('专业')
    await card.screenshot({ path: info.outputPath('working.png') })
    await click('正在整理文件 · 1分12秒')
    await expect(preview).toContainText('读取文件')
    await scene.selectOption('完成')
    await expect(preview).toContainText('输出 320')
    await card.getByTestId('display-cost').click()
    await expect(card).toContainText('显示模式 · 自定义')
    await expect(preview).not.toContainText('¥')
    await quick.selectOption('高')
    await click('模型高级')
    await card.getByTestId('custom-effort').click()
    await card.getByLabel('默认强度').selectOption('低')
    await expect(card).toContainText('高（会话指定）')
    await click('不支持')
    await expect(quick).toHaveCount(0)
    await expect(card.getByTestId('custom-effort')).toBeDisabled()
    await click('可调强度')
    await quick.selectOption('')
    await expect(card).toContainText('本次对话 · 低')
    await card.getByTestId('custom-generation').click()
    const temp = card.getByRole('spinbutton', { name: /Temperature/ })
    await temp.fill('3')
    await expect(card.getByRole('alert')).toBeVisible()
    await temp.fill('0')
    await card.getByTestId('custom-generation').click()
    await expect(temp).toHaveCount(0)
    await card.getByTestId('custom-generation').click()
    await expect(temp).toHaveValue('0')
    await card.screenshot({ path: info.outputPath('advanced.png') })
    expect(await card.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(false)
    await click('对话显示')
    await click('标准')
    await click('模型高级')
    await expect(card).toContainText('本次对话 · 低')
  })
}

for (const theme of ['porcelain-blue', 'yao-stone']) {
  test(`Playground 工作区 HTML 适应画幅 ${theme}`, async ({ page }, info) => {
    await page.setViewportSize({ width: 1280, height: 1500 })
    await page.addInitScript((selectedTheme) => {
      if (window.top === window) localStorage.setItem('theme', selectedTheme)
    }, theme)
    await page.goto('/')

    await page.getByTestId('navigation-rail').getByRole('button', { name: 'Playground', exact: true }).click()
    await page.getByTestId('playground-nav').getByRole('button', { name: '工作区', exact: true }).click()
    await page.getByRole('tablist', { name: '工作区功能' }).getByRole('tab', { name: '文件', exact: true }).click()
    await page.getByRole('tablist', { name: '工作区形态样张' }).getByRole('tab', { name: 'HTML 适应画幅', exact: true }).click()

    const sample = page.getByTestId('html-preview-playground-sample')
    await expect(sample).toBeVisible()

    // 切至 510×1323 窄栏舞台，验证单源复用的正式 HtmlAnnotatePreview 渲染 1200×675 全屏 slice SVG 四角完整可见
    await sample.getByTestId('html-sample-stage-narrow-510').click()
    const frame = sample.getByTestId('html-sample-frame')
    const frameBox = (await frame.boundingBox())!
    expect(Math.round(frameBox.width)).toBe(510)
    expect(Math.round(frameBox.height)).toBe(1323)

    const preview = sample.getByTestId('html-annotate-preview')
    const stage = preview.getByTestId('html-annotate-stage')
    await expect(stage).toHaveAttribute('data-matched-svg', 'true')
    await expect(stage).toHaveAttribute('data-virtual-width', '1200')
    await expect(stage).toHaveAttribute('data-virtual-height', '675')
    await expect.poll(async () => Number(await stage.getAttribute('data-scale'))).toBeLessThan(0.5)
    const scaleValue = Number(await stage.getAttribute('data-scale'))
    expect(scaleValue).toBeGreaterThan(0.3)
    expect(scaleValue).toBeLessThan(0.5)

    const iframeEl = preview.getByTestId('html-annotate-iframe')
    await expect(iframeEl).toHaveAttribute('sandbox', 'allow-scripts')
    const svgFrame = page.frameLocator('[data-testid="html-annotate-iframe"]')
    const stageBox = (await stage.boundingBox())!
    const iframeBox = (await iframeEl.boundingBox())!
    expect(iframeBox.x).toBeGreaterThanOrEqual(stageBox.x - 1)
    expect(iframeBox.x + iframeBox.width).toBeLessThanOrEqual(stageBox.x + stageBox.width + 1)
    expect(iframeBox.y).toBeGreaterThanOrEqual(stageBox.y - 1)
    expect(iframeBox.y + iframeBox.height).toBeLessThanOrEqual(stageBox.y + stageBox.height + 1)
    expect(iframeBox.width / iframeBox.height).toBeCloseTo(1200 / 675, 1)

    for (const cornerId of ['#corner-top-left', '#corner-top-right', '#corner-bottom-left', '#corner-bottom-right']) {
      const corner = svgFrame.locator(cornerId)
      await expect(corner).toBeVisible()
      const innerRect = await corner.evaluate((el) => {
        const r = el.getBoundingClientRect()
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
      })
      expect(innerRect.width).toBeGreaterThan(80)
      expect(innerRect.height).toBeGreaterThan(30)
      expect(innerRect.left).toBeGreaterThanOrEqual(0)
      expect(innerRect.right).toBeLessThanOrEqual(1200)
      expect(innerRect.top).toBeGreaterThanOrEqual(0)
      expect(innerRect.bottom).toBeLessThanOrEqual(675)
      const mappedLeft = iframeBox.x + (innerRect.left / 1200) * iframeBox.width
      const mappedRight = iframeBox.x + (innerRect.right / 1200) * iframeBox.width
      const mappedTop = iframeBox.y + (innerRect.top / 675) * iframeBox.height
      const mappedBottom = iframeBox.y + (innerRect.bottom / 675) * iframeBox.height
      expect(mappedLeft).toBeGreaterThanOrEqual(stageBox.x - 1)
      expect(mappedRight).toBeLessThanOrEqual(stageBox.x + stageBox.width + 1)
      expect(mappedTop).toBeGreaterThanOrEqual(stageBox.y - 1)
      expect(mappedBottom).toBeLessThanOrEqual(stageBox.y + stageBox.height + 1)
    }
    await frame.screenshot({ path: `var/verification/html-preview-playground-${theme}.png` })
    await frame.screenshot({ path: info.outputPath(`html-fit-510x1323-${theme}.png`) })

    // 切源码视图验证原文件 preserveAspectRatio="xMidYMid slice" 未被篡改
    const viewGroup = preview.getByRole('group', { name: 'HTML 视图切换' })
    await viewGroup.getByRole('button', { name: '源码', exact: true }).click()
    await expect(preview.locator('.cm-content')).toContainText('preserveAspectRatio="xMidYMid slice"')
    await expect(preview.locator('.cm-content')).toContainText('viewBox="0 0 1200 675"')
    await viewGroup.getByRole('button', { name: '预览', exact: true }).click()

    // 实际尺寸模式：1:1 渲染且舞台可横向滚动
    const modeGroup = preview.getByRole('group', { name: 'HTML 画幅模式' })
    await modeGroup.getByRole('button', { name: '实际尺寸', exact: true }).click()
    await expect(stage).toHaveAttribute('data-scale', '1')
    await expect(stage).toHaveAttribute('data-virtual-width', '1200')
    expect(await stage.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)

    // 设备预览模式：切换桌面/平板/手机
    await modeGroup.getByRole('button', { name: '设备预览', exact: true }).click()
    const deviceBar = preview.getByTestId('html-annotate-device-bar')
    await expect(deviceBar).toBeVisible()
    await deviceBar.getByRole('button', { name: '平板 768×1024', exact: true }).click()
    await expect(stage).toHaveAttribute('data-virtual-width', '768')
    await expect(stage).toHaveAttribute('data-virtual-height', '1024')
    await deviceBar.getByRole('button', { name: '手机 390×844', exact: true }).click()
    await expect(stage).toHaveAttribute('data-virtual-width', '390')
    await expect(stage).toHaveAttribute('data-virtual-height', '844')

    // 切回适应窗口，点击缩放画布右下角角标验证标注定位、尺寸变更清选区与同版本记录
    await modeGroup.getByRole('button', { name: '适应窗口', exact: true }).click()
    await expect(stage).toHaveAttribute('data-matched-svg', 'true')
    const heroVersion = (await frame.getAttribute('data-file-version'))!
    await preview.getByTestId('workspace-annotate-toggle').click()
    const refreshedIframeBox = (await iframeEl.boundingBox())!
    const refreshedBrInner = await svgFrame.locator('#corner-bottom-right').evaluate((el) => {
      const r = el.getBoundingClientRect()
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
    })
    const brHostCenter = {
      x: refreshedIframeBox.x + (((refreshedBrInner.left + refreshedBrInner.right) / 2) / 1200) * refreshedIframeBox.width,
      y: refreshedIframeBox.y + (((refreshedBrInner.top + refreshedBrInner.bottom) / 2) / 675) * refreshedIframeBox.height,
    }
    await page.mouse.click(brHostCenter.x, brHostCenter.y)
    const annBar = preview.getByTestId('html-annotation-bar')
    await expect(annBar).toBeVisible()
    await expect(annBar).toHaveAttribute('data-placement', 'anchored')
    const annPromptBox = (await annBar.boundingBox())!
    expect(Math.abs(annPromptBox.y + annPromptBox.height - brHostCenter.y)).toBeLessThan(80)
    // 切换舞台尺寸应立即清除旧选区，防止锚点错位
    await sample.getByTestId('html-sample-stage-standard').click()
    await expect(annBar).toHaveCount(0)
    await sample.getByTestId('html-sample-stage-narrow-510').click()
    await expect.poll(async () => (await iframeEl.boundingBox())?.width).toEqual(refreshedIframeBox.width)
    await iframeEl.scrollIntoViewIfNeeded()
    const restored = (await iframeEl.boundingBox())!
    await page.mouse.click(brHostCenter.x + restored.x - refreshedIframeBox.x, brHostCenter.y + restored.y - refreshedIframeBox.y)
    await expect(annBar).toHaveAttribute('data-placement', 'anchored')
    await preview.getByTestId('html-annotation-bar-trigger').click()
    await annBar.getByLabel('批注内容').fill('确认右下角角标完整可见')
    await preview.getByTestId('html-annotation-bar-queue').click()
    const annList = sample.getByTestId('html-sample-annotation-list')
    await expect(annList).toContainText(heroVersion)
    const annText = (await annList.textContent()) ?? ''
    const coordMatch = /viewport\((\d+),(\d+)\)/.exec(annText)
    expect(coordMatch).not.toBeNull()
    expect(Number(coordMatch![1])).toBeGreaterThan(1000)
    expect(Number(coordMatch![2])).toBeGreaterThan(580)

    // 验证加载、空白、失败及失败恢复边缘态
    await sample.getByTestId('html-sample-state-loading').click()
    await expect(sample.getByTestId('html-sample-loading')).toBeVisible()
    await sample.getByTestId('html-sample-state-empty').click()
    await expect(preview.getByTestId('html-annotate-empty')).toContainText('HTML 文件为空')
    await sample.getByTestId('html-sample-state-ready').click()
    await expect(stage).toBeVisible()
    await sample.getByTestId('html-sample-stage-standard').click()
    await expect.poll(async () => (await iframeEl.boundingBox())?.width).not.toBe(refreshedIframeBox.width)
    await sample.getByTestId('html-sample-stage-narrow-510').click()
    await expect.poll(async () => (await iframeEl.boundingBox())?.width).toBe(refreshedIframeBox.width)
    await sample.getByTestId('html-sample-state-error').click()
    await expect(sample.getByTestId('html-sample-error')).toContainText('无法读取文件')
    await sample.getByRole('button', { name: '重试渲染', exact: true }).click()
    await expect(stage).toBeVisible()

    // 切到普通响应式网页：不强制画幅匹配，原生交互与纵向滚动直通，旧文件批注不串扰
    await sample.getByTestId('html-sample-file-preview-landing-page-html').click()
    await expect(frame).toHaveAttribute('data-file-path', 'preview/landing-page.html')
    await expect(sample.getByTestId('html-sample-annotation-list')).toHaveCount(0)
    await expect(stage).toHaveAttribute('data-matched-svg', 'false')
    await expect(stage).toHaveAttribute('data-responsive-fill', 'true')
    await expect(stage).toHaveAttribute('data-scale', '1')
    const landingFrame = page.frameLocator('[data-testid="html-annotate-iframe"]')
    await landingFrame.locator('#interactive-summary').click()
    await expect(landingFrame.locator('#interactive-detail-body')).toBeVisible()
    const scrolledY = await landingFrame.locator('html').evaluate((el) => {
      window.scrollTo(0, 180)
      return window.scrollY || el.scrollTop
    })
    expect(scrolledY).toBeGreaterThan(0)

    // 快速连续换文件：多 SVG -> 全屏 SVG -> 普通网页 -> 多 SVG，核对文件与内容同版本一致
    await sample.getByTestId('html-sample-file-preview-multi-svg-html').click()
    await sample.getByTestId('html-sample-file-preview-hero-svg-html').click()
    await sample.getByTestId('html-sample-file-preview-landing-page-html').click()
    await sample.getByTestId('html-sample-file-preview-multi-svg-html').click()

    await expect(frame).toHaveAttribute('data-file-path', 'preview/multi-svg.html')
    await expect(stage).toHaveAttribute('data-matched-svg', 'false')
    await expect(stage).toHaveAttribute('data-responsive-fill', 'true')
    await expect(page.frameLocator('[data-testid="html-annotate-iframe"]').locator('#multi-svg-title')).toHaveText('多 SVG 组合页（保持响应式）')
  })
}

for (const [theme, width] of [['porcelain-blue', 1200], ['yao-stone', 746]] as const) {
  test(`应用卡顿诊断候选 ${theme}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 960 })
    await page.addInitScript(() => {
      const calls: string[] = []
      ;(window as unknown as { __interceptedHealthUrls?: string[] }).__interceptedHealthUrls = calls
      ;(window as unknown as { __candidateClipboardMode?: 'ok' | 'fail' }).__candidateClipboardMode = 'ok'
      ;(window as unknown as { __appHealthOpenExternalInterceptor?: (url: string) => Promise<{ ok: boolean }> }).__appHealthOpenExternalInterceptor = async (url: string) => {
        calls.push(url)
        return { ok: true }
      }
      try {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            writeText: async () => {
              if ((window as unknown as { __candidateClipboardMode?: string }).__candidateClipboardMode === 'fail') {
                throw new Error('clipboard denied')
              }
            },
          },
        })
      } catch {
        // ignore if restricted
      }
    })
    await page.goto('/')
    await page.getByTestId('navigation-rail').getByRole('button', { name: 'Playground', exact: true }).click()
    await page.getByTestId('playground-nav').getByRole('button', { name: '设置', exact: true }).click()
    await page.getByTestId('settings-experience-mode-app-health').click()
    await page.getByTestId(`settings-experiment-theme-${theme}`).click()

    const healthCard = page.getByTestId('app-health-candidate')
    await expect(healthCard).toBeVisible()
    expect(await healthCard.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)

    // 1. 正常态 + 设置简明且「清空样本」与主反馈入口分离
    await expect(healthCard.getByTestId('app-health-scene-normal')).toHaveAttribute('aria-selected', 'true')
    await expect(healthCard.getByTestId('app-health-plain-verdict')).toContainText('运行平稳')
    const openBtnBox = await healthCard.getByTestId('app-health-open-preview').boundingBox()
    const clearRowBox = await healthCard.getByTestId('app-health-clear-row').boundingBox()
    expect(openBtnBox && clearRowBox && clearRowBox.y >= openBtnBox.y + openBtnBox.height - 1).toBe(true)
    await healthCard.getByTestId('app-health-clear-samples').click()
    await expect(healthCard.getByTestId('app-health-clear-samples')).toBeDisabled()

    // 2. 证据不足态
    await healthCard.getByTestId('app-health-scene-insufficient').click()
    await expect(healthCard.getByTestId('app-health-diagnosis-grid')).toContainText('当前可核实证据不足')

    // 3. 严重卡顿态：伙伴自然简短轻提示（窄屏上下排布不挤压文案） + 首次授权完整隐私披露/本地查看/默认折叠 JSON
    await healthCard.getByTestId('app-health-scene-severe_lag').click()
    const banner = healthCard.getByTestId('app-health-proactive-banner')
    await expect(banner).toBeVisible()
    await expect(banner).toContainText('小林：刚才卡了 4 次')
    const evidence = healthCard.getByTestId('app-health-evidence')
    if (width < 768) {
      expect(await evidence.evaluate(el => el.children[1].getBoundingClientRect().top >= el.children[0].getBoundingClientRect().bottom)).toBe(true)
    }
    expect(await banner.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    if (width < 1024) {
      const textBox = await banner.getByTestId('app-health-banner-text').boundingBox()
      const actionsBox = await banner.getByTestId('app-health-banner-actions').boundingBox()
      expect(textBox && actionsBox && actionsBox.y >= textBox.y + textBox.height - 2).toBe(true)
    }
    await banner.screenshot({ path: info.outputPath(`app-health-banner-${theme}-${width}.png`) })

    await healthCard.getByTestId('app-health-toggle-consent-preview').click()
    const consentCard = healthCard.getByTestId('app-health-consent-card')
    await expect(consentCard).toBeVisible()
    await expect(consentCard.getByTestId('permission-confirm-privacy-notice')).toContainText('随本次对话历史保存在本地')
    // 调用参数 JSON 默认折叠，可按需展开核对（复用正式 PermissionConfirmCard）
    await expect(consentCard.getByTestId('permission-confirm-json')).toHaveCount(0)
    await consentCard.getByTestId('permission-confirm-json-toggle').click()
    await expect(consentCard.getByTestId('permission-confirm-json')).toContainText('"scope": "last_5m"')
    await page.screenshot({ path: info.outputPath(`app-health-candidate-${theme}-${width}.png`) })

    // 点击「本地查看（不发给模型）」直接打开本地预览弹窗且不触发外发
    await consentCard.getByTestId('permission-confirm-view-local').click()
    const modal = page.getByTestId('app-health-preview-modal')
    await expect(modal).toBeVisible()
    // 常驻隐私外发披露在初始态与复制后均保持可见；报告人话结论与建议优先，完整脱敏原文默认折叠、可一键展开且与正文共用单层滚动
    await expect(modal.getByTestId('app-health-preview-disclosure')).toContainText('GitHub')
    await expect(modal.locator('[role="status"], [role="alert"]')).toHaveCount(0)
    await modal.getByTestId('app-health-preview-copy').click()
    await expect(modal.getByTestId('app-health-preview-disclosure')).toBeVisible()
    await expect(modal.getByTestId('app-health-modal-status')).toContainText('已复制完整脱敏报告')
    await expect(modal.locator('[role="status"], [role="alert"]')).toHaveCount(1)
    await expect(modal.getByTestId('app-health-preview-plain-summary')).toContainText('建议优先尝试')
    await expect(modal.getByTestId('app-health-preview-markdown')).toHaveCount(0)
    await modal.getByTestId('app-health-preview-raw-toggle').click()
    const rawPre = modal.getByTestId('app-health-preview-markdown')
    await expect(rawPre).toContainText('OpenMigo 性能诊断报告')
    expect(await rawPre.evaluate((el) => getComputedStyle(el).overflowY)).toBe('visible')
    await expect(page.locator('[data-testid="app-health-feedback-notice"]')).toHaveCount(0)

    // 键盘 Escape 取消绝不触发外发拦截器
    await page.keyboard.press('Escape')
    await expect(modal).toHaveCount(0)
    expect(await page.evaluate(() => (window as unknown as { __interceptedHealthUrls: string[] }).__interceptedHealthUrls.length)).toBe(0)

    // 再次打开 → 取消按钮不触发拦截器
    await healthCard.getByTestId('app-health-banner-open-preview').click()
    await expect(modal).toBeVisible()
    await modal.getByTestId('app-health-preview-cancel').click()
    await expect(modal).toHaveCount(0)
    expect(await page.evaluate(() => (window as unknown as { __interceptedHealthUrls: string[] }).__interceptedHealthUrls.length)).toBe(0)

    // 4. 640×400 极窄矮屏验收：单层滚动、固定操作区不裁切、无重复过期标题、过期复制成功/失败可见、打开失败保留隐私披露
    await page.setViewportSize({ width: 640, height: 400 })
    await healthCard.getByTestId('app-health-open-preview').click()
    await expect(modal).toBeVisible()

    // 过期态：顶栏不重复“已过期” + 单一状态提示 + 外发禁用 + 固定底栏完整留在 400px 视口内
    await modal.getByTestId('app-health-preview-expire-toggle').click()
    await expect(modal.getByTestId('app-health-preview-open-github')).toBeDisabled()
    await expect(modal.getByTestId('app-health-preview-header')).not.toContainText('已过期')
    await expect(modal.getByTestId('app-health-modal-status')).toContainText('已过期')
    await expect(modal.locator('[role="status"], [role="alert"]')).toHaveCount(1)
    const expiredFooterBox = await modal.getByTestId('app-health-preview-footer').boundingBox()
    expect(expiredFooterBox && expiredFooterBox.y + expiredFooterBox.height <= 400.5).toBe(true)
    expect(await modal.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.screenshot({ path: info.outputPath(`app-health-modal-640x400-expired-${theme}.png`) })

    // 过期后复制成功与复制失败均在单一状态槽清晰可见，且不误报「已提交」
    await modal.getByTestId('app-health-preview-copy').click()
    await expect(modal.getByTestId('app-health-modal-status')).toContainText('已复制完整脱敏报告')
    await expect(modal.getByTestId('app-health-modal-status')).toContainText('当前预览已过期')
    await expect(modal.getByTestId('app-health-modal-status')).not.toContainText('已提交')
    await expect(modal.locator('[role="status"], [role="alert"]')).toHaveCount(1)

    await page.evaluate(() => { (window as unknown as { __candidateClipboardMode?: string }).__candidateClipboardMode = 'fail' })
    await modal.getByTestId('app-health-preview-copy').click()
    await expect(modal.getByTestId('app-health-modal-status')).toContainText('剪贴板暂不可用')
    await expect(modal.getByTestId('app-health-modal-status')).toContainText('当前预览已过期')
    await expect(modal.getByTestId('app-health-modal-status')).not.toContainText('已提交')
    await expect(modal.locator('[role="status"], [role="alert"]')).toHaveCount(1)
    await page.evaluate(() => { (window as unknown as { __candidateClipboardMode?: string }).__candidateClipboardMode = 'ok' })

    // 重新生成预览后通过拦截器打开草稿（只提示尚未提交，且隐私披露保持可见）
    await modal.getByTestId('app-health-preview-expire-toggle').click()
    await expect(modal.getByTestId('app-health-preview-open-github')).toBeEnabled()
    await modal.getByTestId('app-health-preview-open-github').click()
    const intercepted = await page.evaluate(() => (window as unknown as { __interceptedHealthUrls: string[] }).__interceptedHealthUrls)
    expect(intercepted).toHaveLength(1)
    expect(intercepted[0]).toMatch(/^https:\/\/github\.com\/Joshuayang228\/openmigo\/issues\/new\?/)
    await expect(modal.getByTestId('app-health-preview-disclosure')).toBeVisible()
    await expect(modal.getByTestId('app-health-modal-status')).toContainText('尚未提交')

    // 打开失败态（640×400）：失败提示不替换常驻隐私外发披露 + 单一错误提示 + 固定底栏可点 + 不声称已提交
    await modal.getByTestId('app-health-preview-cancel').click()
    await healthCard.getByTestId('app-health-scene-open_failed').click()
    await expect(modal).toBeVisible()
    await expect(modal.getByTestId('app-health-preview-disclosure')).toBeVisible()
    await expect(modal.getByTestId('app-health-modal-status')).toContainText('未提交')
    await expect(modal.locator('[role="status"], [role="alert"]')).toHaveCount(1)
    const failedFooterBox = await modal.getByTestId('app-health-preview-footer').boundingBox()
    expect(failedFooterBox && failedFooterBox.y + failedFooterBox.height <= 400.5).toBe(true)
    await page.screenshot({ path: info.outputPath(`app-health-modal-640x400-open-failed-${theme}.png`) })
    await modal.getByTestId('app-health-preview-open-github').click()
    await expect(modal.getByTestId('app-health-preview-disclosure')).toBeVisible()
    await expect(modal.getByTestId('app-health-modal-status')).toContainText('尚未提交')
    await modal.getByTestId('app-health-preview-cancel').click()
    await expect(modal).toHaveCount(0)
  })
}

for (const [theme, width, height] of [
  ['porcelain-blue', 1280, 860],
  ['yao-stone', 640, 720],
] as const) {
  test(`Mac 架构引导候选 ${theme} ${width}：四态对照、更新互斥、关闭去重、官方白名单外链与零真实副作用`, async ({ page }, info) => {
    await page.setViewportSize({ width, height })
    await page.addInitScript(() => {
      const intercepted: string[] = []
      const sideEffects = { openCalls: [] as string[], clipboardCalls: [] as string[], storageWrites: [] as string[] }
      const w = window as unknown as Record<string, unknown>
      w.__interceptedMacArchUrls = intercepted
      w.__macArchSideEffects = sideEffects
      w.__macArchIsolationArmed = false
      w.__macArchOpenExternalInterceptor = async (url: string) => {
        intercepted.push(url)
        return { ok: true }
      }
      const origOpen = window.open
      window.open = function patchedOpen(...args: Parameters<typeof window.open>) {
        if (w.__macArchIsolationArmed) {
          sideEffects.openCalls.push(String(args[0] ?? ''))
          return null
        }
        return origOpen.apply(window, args)
      }
      const origSetItem = Storage.prototype.setItem
      Storage.prototype.setItem = function patchedSetItem(key: string, value: string) {
        if (w.__macArchIsolationArmed && key !== 'playground.active-tab') {
          sideEffects.storageWrites.push(`${key}=${value}`)
        }
        return origSetItem.call(this, key, value)
      }
      try {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            writeText: async (text: string) => {
              if (w.__macArchIsolationArmed) sideEffects.clipboardCalls.push(text)
            },
          },
        })
      } catch { /* ignore */ }
    })

    await page.goto('/')
    await page.getByTestId('navigation-rail').getByRole('button', { name: 'Playground', exact: true }).click()
    await page.getByTestId('playground-nav').getByRole('button', { name: '设置', exact: true }).click()
    await page.evaluate(() => { (window as unknown as { __macArchIsolationArmed: boolean }).__macArchIsolationArmed = true })
    await page.getByTestId('settings-experience-mode-mac-architecture').click()
    await page.getByTestId(`settings-experiment-theme-${theme}`).click()

    const card = page.getByTestId('mac-arch-candidate')
    await expect(card).toBeVisible()
    expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)

    // 1. 错装态（默认）：非阻塞启动轻提示可见、与更新提示互斥合并、仅点击后触发固定官方 arm64 DMG 链接
    await expect(card.getByTestId('mac-arch-scene-mismatched')).toHaveAttribute('aria-selected', 'true')
    await expect(card.getByTestId('mac-arch-startup-banner')).toBeVisible()
    await expect(card.getByTestId('mac-arch-hardware-value')).toContainText('arm64')
    await expect(card.getByTestId('mac-arch-process-value')).toContainText('x64')
    await expect(card.getByTestId('mac-arch-translation-value')).toContainText('Rosetta 2 转译')
    expect(await page.evaluate(() => (window as unknown as { __interceptedMacArchUrls: string[] }).__interceptedMacArchUrls.length)).toBe(0)

    // 更新提示互斥/合并：开启后启动架构提示让位，不双弹叠加
    await card.getByTestId('mac-arch-toggle-update-coexist').click()
    await expect(card.getByTestId('mac-arch-startup-banner')).toHaveCount(0)
    await expect(card.getByTestId('mac-arch-merged-update-banner')).toBeVisible()
    await card.getByTestId('mac-arch-toggle-update-coexist').click()
    await expect(card.getByTestId('mac-arch-startup-banner')).toBeVisible()

    // 展开手动替换说明与脱敏诊断枚举预览（零外链）
    await card.getByTestId('mac-arch-banner-steps-toggle').click()
    await expect(card.getByTestId('mac-arch-manual-steps-panel')).toContainText('核对官方来源后重新下载')
    await expect(card.getByTestId('mac-arch-manual-steps-panel')).not.toContainText('xattr')
    await card.getByTestId('mac-arch-toggle-diagnostic-preview').click()
    await expect(card.getByTestId('mac-arch-diagnostic-preview')).toContainText('硬件架构')
    await expect(card.getByTestId('mac-arch-diagnostic-preview')).toContainText('运行架构')
    await expect(card.getByTestId('mac-arch-diagnostic-preview')).toContainText('转译状态')
    expect(await page.evaluate(() => (window as unknown as { __interceptedMacArchUrls: string[] }).__interceptedMacArchUrls.length)).toBe(0)

    // 点击下载 Apple 芯片版：精确拦截官方同版本 arm64 DMG
    await card.getByTestId('mac-arch-banner-download').click()
    const urlsAfterBanner = await page.evaluate(() => (window as unknown as { __interceptedMacArchUrls: string[] }).__interceptedMacArchUrls)
    expect(urlsAfterBanner).toEqual([
      'https://github.com/Joshuayang228/openmigo/releases/download/v0.1.13/OpenMigo_0.1.13_arm64.dmg',
    ])
    await page.screenshot({ path: info.outputPath(`mac-arch-mismatched-${theme}-${width}.png`) })

    // 点击「本版本不再提示」：启动轻提示关闭，关于页入口仍保留
    await card.getByTestId('mac-arch-banner-dismiss').click()
    await expect(card.getByTestId('mac-arch-startup-banner')).toHaveCount(0)
    await expect(card.getByTestId('mac-arch-about-download')).toBeVisible()

    // 2. 关闭态：同版本免打扰，模拟升级到 v0.1.14 后重新出现启动轻提示
    await card.getByTestId('mac-arch-scene-dismissed').click()
    await expect(card.getByTestId('mac-arch-startup-banner')).toHaveCount(0)
    await expect(card.getByTestId('mac-arch-startup-silent')).toContainText('不再打扰')
    await expect(card.getByTestId('mac-arch-about-download')).toBeVisible()
    await card.getByTestId('mac-arch-toggle-version').click()
    await expect(card.getByTestId('mac-arch-startup-banner')).toBeVisible()

    // 3. 正常态（原生 arm64）：无启动提示、无更换按钮
    await card.getByTestId('mac-arch-scene-normal').click()
    await expect(card.getByTestId('mac-arch-startup-banner')).toHaveCount(0)
    await expect(card.getByTestId('mac-arch-about-download')).toHaveCount(0)
    await expect(card.getByTestId('mac-arch-hardware-value')).toContainText('arm64')
    await expect(card.getByTestId('mac-arch-translation-value')).toContainText('原生运行')

    // 4. 异常态：状态未知不猜测硬件；缺包/打开失败给出官方手动链接与复制兜底
    await card.getByTestId('mac-arch-scene-abnormal').click()
    await expect(card.getByTestId('mac-arch-startup-banner')).toHaveCount(0)
    await expect(card.getByTestId('mac-arch-hardware-value')).toHaveText('未知')
    await expect(card.getByTestId('mac-arch-translation-value')).toHaveText('未知')
    await card.getByTestId('mac-arch-about-open-releases').click()
    const urlsAfterUnknown = await page.evaluate(() => (window as unknown as { __interceptedMacArchUrls: string[] }).__interceptedMacArchUrls)
    expect(urlsAfterUnknown.at(-1)).toBe('https://github.com/Joshuayang228/openmigo/releases')

    await card.getByRole('button', { name: '缺包 / 打开失败', exact: true }).click()
    await card.getByTestId('mac-arch-about-download').click()
    await expect(card.getByTestId('mac-arch-action-feedback')).toContainText('无法拉起系统浏览器')
    await card.getByTestId('mac-arch-copy-url').click()
    await expect(card.getByTestId('mac-arch-action-feedback')).toContainText('不写入系统剪贴板')
    expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.screenshot({ path: info.outputPath(`mac-arch-abnormal-${theme}-${width}.png`) })

    // 零真实副作用校验
    const sideEffects = await page.evaluate(() => (window as unknown as {
      __macArchSideEffects: { openCalls: string[]; clipboardCalls: string[]; storageWrites: string[] }
    }).__macArchSideEffects)
    expect(sideEffects.openCalls).toEqual([])
    expect(sideEffects.clipboardCalls).toEqual([])
    expect(sideEffects.storageWrites).toEqual([])
  })
}
