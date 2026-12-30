/**
 * 正式对话显示与模型自定义 P1 回流 UI E2E（深浅双主题 × 宽窄视口）。
 *
 * 覆盖：
 * 1. 正式「设置 → 外观与界面」三预设（沉浸/标准/专业）与七开关双向推导、持久化且不改模型参数；
 * 2. 正式「设置 → 模型 → 高级设置」思考强度开关、不支持模型回退与自定义生成参数校验/关闭保留数值；
 * 3. 正式 Chat 移除右上计时胶囊与重复思考/尾标进度、正文左对齐单一可展开过程行（默认折叠）、
 *    伙伴独立回复/审批/错误/文件始终可见、执行结束才出现消息操作、实际用量展示与缺失不推算、费用缺单价隐藏；
 * 4. 会话思考强度快捷覆盖发送透传、隐藏快捷入口保留选择、切换不支持模型时自动隐藏并回退默认。
 */

import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { test, expect, type Page } from '@playwright/test'

const SCREENSHOT_DIR = path.resolve('var/verification/chat-display-screenshots')

async function installChatDisplayFormalStub(page: Page, theme: string) {
  await page.addInitScript((selectedTheme) => {
    localStorage.setItem('theme', selectedTheme)
    const connections = [
      {
        id: 'ds-conn',
        name: 'DeepSeek',
        baseUrl: 'https://api.deepseek.com',
        provider: 'openai',
        model: 'deepseek-reasoner',
        hasApiKey: true,
        apiKey: '',
        enabled: true,
        models: [
          { id: 'deepseek-reasoner', enabled: true },
          { id: 'deepseek-chat', enabled: true },
        ],
      },
      {
        id: 'openai-conn',
        name: 'OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        provider: 'openai',
        model: 'gpt-5',
        hasApiKey: true,
        apiKey: '',
        enabled: true,
        models: [
          { id: 'gpt-5', enabled: true },
          { id: 'gpt-4o', enabled: true },
        ],
      },
    ]
    const routes = [
      { purpose: 'primary', connectionId: 'ds-conn', model: 'deepseek-reasoner', enabled: true },
      { purpose: 'primary', connectionId: 'openai-conn', model: 'gpt-5', enabled: true },
      { purpose: 'primary', connectionId: 'openai-conn', model: 'gpt-4o', enabled: true },
    ]
    const settingsStore: Record<string, string> = {
      llmConnectionReady: 'true',
      llmEffectiveModel: 'deepseek-reasoner',
      llmEffectiveBaseUrl: 'https://api.deepseek.com',
      modelConnections: JSON.stringify(connections),
      modelRoutes: JSON.stringify(routes),
      llmTemperature: '0.7',
      llmTopP: '1',
      llmMaxTokens: '',
      llmGenerationParamsEnabled: 'false',
      llmThinkingEffortEnabled: 'false',
      llmThinkingEffort: 'medium',
      chatDisplayPreferences: JSON.stringify({
        reasoning: true,
        elapsed: true,
        tools: false,
        usage: false,
        cost: false,
        model: false,
        shortcut: false,
      }),
      sessionTokenBudget: '0',
      dailyTokenBudget: '0',
      activeRoleId: 'lin',
      executionMode: 'auto',
      userExpertiseLevel: 'auto',
      developerMode: 'false',
      closeToTray: 'true',
      autoStartOnLogin: 'false',
      sendShortcut: 'enter',
      globalWakeShortcut: 'CommandOrControl+Shift+A',
      customShortcuts: '{}',
      appHealthMonitoringEnabled: 'true',
      appHealthProactiveTipsEnabled: 'true',
      mcpServers: '[]',
      permissionRules: '[]',
      webSearchProvider: 'deepseek',
      webSearchApiKeyConfigured: 'false',
    }

    const sessionId = 'session-display-p1'
    const sessionMessages: Array<Record<string, unknown>> = [
      {
        id: 'hist-user-1',
        role: 'user',
        content: '之前那条历史消息',
        timestamp: Date.now() - 120_000,
      },
      {
        id: 'hist-assistant-1',
        role: 'assistant',
        content: '这是一条不带用量字段的旧历史回复。',
        timestamp: Date.now() - 110_000,
      },
    ]

    let chatListener: ((ev: Record<string, unknown>) => void) | null = null
    let confirmListener: ((data: Record<string, unknown>) => void) | null = null
    const sentContexts: Array<Record<string, unknown> | undefined> = []
    const settingsWrites: Array<{ key: string; value: string }> = []
    let pendingSendResolve: (() => void) | null = null

    const w = window as unknown as Record<string, unknown>
    w.__chatDisplayHarness = {
      sentContexts,
      settingsWrites,
      getSettings: () => ({ ...settingsStore }),
      emitChatEvent: (ev: Record<string, unknown>) => chatListener?.({ ...ev, sessionId }),
      emitConfirm: (data: Record<string, unknown>) => confirmListener?.({ ...data, sessionId }),
      finishSend: () => {
        const resolve = pendingSendResolve
        pendingSendResolve = null
        resolve?.()
      },
      appendPersistedAssistant: (msg: Record<string, unknown>) => {
        sessionMessages.push(msg)
      },
    }

    const noop = () => {}
    w.electronAPI = {
      settings: {
        get: async () => {
          const parsedRoutes = JSON.parse(settingsStore.modelRoutes || '[]') as Array<{ purpose: string; connectionId: string; model: string; enabled: boolean }>
          const primaryRoute = parsedRoutes.find((r) => r.purpose === 'primary' && r.enabled)
          const parsedConns = JSON.parse(settingsStore.modelConnections || '[]') as Array<{ id: string; baseUrl: string }>
          const primaryConn = parsedConns.find((c) => c.id === primaryRoute?.connectionId)
          return {
            ...settingsStore,
            llmEffectiveModel: primaryRoute?.model || '',
            llmEffectiveBaseUrl: primaryConn?.baseUrl || '',
          }
        },
        set: async (key: string, value: string) => {
          settingsStore[key] = value
          settingsWrites.push({ key, value })
        },
        saveModelConfiguration: async ({ connections: nextConns, routes: nextRoutes }: { connections: string; routes: string }) => {
          settingsStore.modelConnections = nextConns
          settingsStore.modelRoutes = nextRoutes
        },
        syncNativeTheme: async () => {},
        getAppIconStatus: async () => ({ isCustom: false, sourceLabel: '小林', dataUrl: null, tooltip: 'OpenMigo' }),
        getRuntimeSummary: async () => ({ appVersion: '0.1.14', isPackaged: false, dataDir: '~/OpenMigo', dailyUsed: 4200 }),
        testConnection: async () => ({ ok: true, model: 'deepseek-reasoner', ms: 35 }),
        fetchModels: async () => ({ ok: true, models: ['deepseek-reasoner', 'deepseek-chat'] }),
        testWebSearch: async () => ({ ok: true, provider: 'deepseek', keyless: true, resultCount: 3, ms: 40 }),
        openDataDir: async () => ({ ok: true }),
        pickAppIcon: async () => ({ ok: true, cancelled: true }),
        resetAppIcon: async () => ({ ok: true }),
      },
      companion: {
        listProtagonists: async () => [{ id: 'lin', name: '小林', description: '日常伙伴' }],
        getActive: async () => ({ id: 'lin', name: '小林', description: '日常伙伴', themeColor: '#0D9488' }),
        listUniverses: async () => [{ id: 'default', title: '默认世界', version: 1, defaultProtagonistId: 'lin', active: true }],
        getMoments: async () => ({ roleId: 'lin', items: [], socialByMomentId: {} }),
        getAssets: async () => ({ roleId: 'lin', items: [] }),
        getContacts: async () => ({ roleId: 'lin', people: [], relations: [], experiences: [] }),
        getTodayTimeline: async () => ({ roleId: 'lin', date: '2026-12-30', theme: '', slots: [], currentSlotIndex: 0 }),
        catchupStatus: async () => ({ roleId: 'lin', pausedAt: null, catchupSummary: '', lastTickAt: Date.now(), presence: '' }),
        claimFirstContact: async () => false,
        onTimelineUpdated: () => noop,
        onRoleChanged: () => noop,
        onStatusChanged: () => noop,
        onMomentsUpdated: () => noop,
        onMomentUpdated: () => noop,
        onAssetUpdated: () => noop,
        onVisualsUpdated: () => noop,
        onProactiveGreeting: () => noop,
        onMoodChanged: () => noop,
        onProactiveReminder: () => noop,
      },
      session: {
        list: async () => [{ id: sessionId, title: '整理周报', createdAt: Date.now() - 120_000, updatedAt: Date.now() - 10_000, messageCount: sessionMessages.length, roleId: 'lin', sessionKind: 'main' }],
        get: async () => ({ id: sessionId, messages: [...sessionMessages], createdAt: Date.now() - 120_000, roleId: 'lin', sessionKind: 'main' }),
        create: async () => ({ id: sessionId, messages: [], createdAt: Date.now(), roleId: 'lin', sessionKind: 'main' }),
        delete: async () => {},
        rename: async () => {},
        deleteMessage: async () => {},
        onFileChange: () => noop,
        listFileChanges: async () => [],
        clearFileChanges: async () => ({ ok: true }),
      },
      chat: {
        send: async (_sid: string, msg: Record<string, unknown>, context?: Record<string, unknown>) => {
          sentContexts.push(context)
          sessionMessages.push(msg)
          return new Promise<void>((resolve) => {
            pendingSendResolve = resolve
          })
        },
        abort: async () => {},
        onEvent: (cb: (ev: Record<string, unknown>) => void) => {
          chatListener = cb
          return () => { if (chatListener === cb) chatListener = null }
        },
        onConfirmRequest: (cb: (data: Record<string, unknown>) => void) => {
          confirmListener = cb
          return () => { if (confirmListener === cb) confirmListener = null }
        },
        confirmResponse: () => {},
      },
      project: {
        get: async () => ({ path: 'D:/demo-project', name: 'demo-project' }),
        list: async () => [],
        readFile: async () => ({ kind: 'text', content: '# 周报' }),
      },
      skills: { list: async () => [] },
      memory: { list: async () => [] },
      mcp: { status: async () => [], listTools: async () => [], onStatusChanged: () => noop },
      tasks: { sync: async () => ({ active: [], pendingNotify: [] }), onEvent: () => noop },
      updater: { check: async () => ({ available: false }), onAvailable: () => noop, onProgress: () => noop, onDownloaded: () => noop },
      health: { getSummary: async () => null, onProactiveReminder: () => noop },
      debug: { tools: async () => [] },
    }
  }, theme)
}

for (const [theme, width, height] of [
  ['porcelain-blue', 1280, 860],
  ['yao-stone', 640, 760],
] as const) {
  test(`正式对话显示与模型自定义 P1 回流 ${theme} ${width}x${height}`, async ({ page }) => {
    mkdirSync(SCREENSHOT_DIR, { recursive: true })
    await page.setViewportSize({ width, height })
    await installChatDisplayFormalStub(page, theme)
    await page.goto('/')

    // 1. 进入正式设置 → 外观与界面：验证三预设七开关双向推导与持久化
    await page.getByTestId('navigation-rail').getByRole('button', { name: '设置', exact: true }).click()
    const settingsRoot = page.getByTestId('settings-panel')
    await expect(settingsRoot).toBeVisible()

    const displayCard = settingsRoot.getByTestId('settings-chat-display')
    await expect(displayCard).toBeVisible()
    await expect(displayCard.locator('[role="switch"][aria-checked="true"]')).toHaveCount(2)
    await expect(displayCard).toContainText('对话显示')
    await expect(displayCard).not.toContainText('对话显示 · 自定义')

    // 切换专业预设 -> 全部 7 项打开
    await displayCard.getByRole('button', { name: '专业', exact: true }).click()
    await expect(displayCard.locator('[role="switch"][aria-checked="true"]')).toHaveCount(7)

    // 单点关闭费用 -> 标题变为「对话显示 · 自定义」，再点回打开自动回到「专业」
    await displayCard.getByTestId('settings-switch-display-cost').click()
    await expect(displayCard).toContainText('对话显示 · 自定义')
    await displayCard.getByTestId('settings-switch-display-cost').click()
    await expect(displayCard).not.toContainText('对话显示 · 自定义')

    expect(await settingsRoot.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, `formal-settings-appearance-${theme}-${width}.png`) })

    // 2. 切换「模型」→ 展开「高级设置」：验证思考强度自定义、生成参数开关、非法值与关闭后保留
    if (width >= 768) {
      await settingsRoot.getByTestId('settings-nav-model').click()
    } else {
      await settingsRoot.getByTestId('settings-mobile-nav').getByRole('tab', { name: '模型', exact: true }).click()
    }
    const advanced = settingsRoot.getByTestId('settings-model-advanced')
    await advanced.getByTestId('settings-model-advanced-toggle').click()

    const customEffort = advanced.getByTestId('settings-custom-effort')
    await expect(customEffort).toBeEnabled()
    await expect(customEffort).toHaveAttribute('aria-checked', 'false')
    await customEffort.click()
    const defaultEffortSelect = advanced.getByTestId('settings-model-thinking-effort')
    await expect(defaultEffortSelect).toBeVisible()
    // DeepSeek 只展示关/低/高/最大档，历史默认 medium 自动映射为 high
    expect(await defaultEffortSelect.locator('option').evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value))).toEqual(['off', 'low', 'high', 'max'])
    await expect(defaultEffortSelect).toHaveValue('high')
    await defaultEffortSelect.selectOption('low')

    const customGen = advanced.getByTestId('settings-custom-generation')
    await expect(customGen).toHaveAttribute('aria-checked', 'false')
    await expect(advanced.getByLabel('Temperature', { exact: true })).toHaveCount(0)
    await customGen.click()
    const tempField = advanced.getByLabel('Temperature', { exact: true })
    await expect(tempField).toBeVisible()
    await tempField.fill('3')
    await expect(advanced.getByRole('alert').first()).toBeVisible()
    await tempField.fill('0')
    await customGen.click()
    await expect(tempField).toHaveCount(0)
    await customGen.click()
    await expect(tempField).toHaveValue('0')
    await customGen.click()

    expect(await settingsRoot.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, `formal-settings-model-advanced-${theme}-${width}.png`) })

    const clickSettingsBack = async () => {
      await settingsRoot.getByTestId(width >= 768 ? 'settings-back' : 'settings-back-mobile').click()
    }

    // 返回正式 Chat，等待设置自动保存完成
    await clickSettingsBack()
    await expect(page.getByTestId('chat-composer')).toBeVisible()

    // 打开历史会话，确认旧历史消息缺少用量时不推算
    if (width < 768) {
      const reopen = page.getByTestId('sidebar-reopen')
      if (await reopen.isVisible()) await reopen.click()
    }
    await page.getByText('整理周报').first().click()
    await expect(page.getByText('这是一条不带用量字段的旧历史回复。')).toBeVisible()
    await expect(page.getByTestId('chat-message-usage')).toHaveCount(0)

    // 3. 专业模式下验证会话思考强度快捷覆盖：DeepSeek 只展示关/低/高/最大档，选择「高」并发送，且窄屏工具条无元素重叠
    const effortSelect = page.getByTestId('chat-thinking-effort-select')
    await expect(effortSelect).toBeVisible()
    expect(await effortSelect.locator('option').evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value))).toEqual(['', 'off', 'low', 'high', 'max'])
    await effortSelect.selectOption('high')
    const toolbarOverlap = await page.evaluate(() => {
      const toolbar = document.querySelector('[data-testid="chat-composer-toolbar"]')
      const effort = document.querySelector('[data-testid="chat-thinking-effort-select"]')
      const modelBtn = document.querySelector('[data-testid="chat-current-model"]')
      const approvalBtn = toolbar?.querySelector('button[aria-haspopup="menu"]:nth-of-type(1)')
        ?? toolbar?.querySelectorAll('button')[1]
      if (!toolbar || !effort || !modelBtn || !approvalBtn) return { ok: false, reason: 'missing-node' }
      const overlaps = (a: DOMRect, b: DOMRect) =>
        a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1
      const rEffort = effort.getBoundingClientRect()
      const rModel = modelBtn.getBoundingClientRect()
      const rApproval = approvalBtn.getBoundingClientRect()
      const rToolbar = toolbar.getBoundingClientRect()
      return {
        ok:
          !overlaps(rEffort, rApproval) &&
          !overlaps(rEffort, rModel) &&
          rModel.width > 20 &&
          rEffort.right <= rToolbar.right + 1 &&
          rModel.right <= rToolbar.right + 1,
        rEffort: { l: rEffort.left, r: rEffort.right, t: rEffort.top, b: rEffort.bottom },
        rApproval: { l: rApproval.left, r: rApproval.right, t: rApproval.top, b: rApproval.bottom },
        rModel: { l: rModel.left, r: rModel.right, w: rModel.width },
      }
    })
    expect(toolbarOverlap.ok, JSON.stringify(toolbarOverlap)).toBe(true)

    const input = page.getByLabel('消息', { exact: true })
    await input.fill('帮我整理这周笔记并生成周报')
    await input.press('Enter')

    // 流式执行中：推送思考、工具调用、审批弹窗与失败工具
    await page.evaluate(() => {
      const h = (window as any).__chatDisplayHarness
      h.emitChatEvent({ type: 'thinking', content: '先读取本周笔记，再整理周报要点。' })
      h.emitChatEvent({ type: 'tool_calls', calls: [{ id: 'tc-read', name: 'file_read', arguments: '{"path":"本周笔记.md"}' }, { id: 'tc-write', name: 'file_write', arguments: '{"path":"周报.md","content":"# 周报"}' }, { id: 'tc-fail', name: 'shell_exec', arguments: '{"command":"rm -rf"}' }] })
      h.emitChatEvent({ type: 'tool_start', callId: 'tc-read', name: 'file_read', args: { path: '本周笔记.md' } })
      h.emitChatEvent({ type: 'tool_end', callId: 'tc-read', name: 'file_read', result: '周一完成接口，周二完成测试' })
      h.emitChatEvent({ type: 'tool_start', callId: 'tc-write', name: 'file_write', args: { path: '周报.md', content: '# 周报' } })
      h.emitChatEvent({ type: 'tool_end', callId: 'tc-write', name: 'file_write', result: '文件写入成功：周报.md' })
      h.emitChatEvent({ type: 'tool_start', callId: 'tc-fail', name: 'shell_exec', args: { command: 'rm -rf' } })
      h.emitChatEvent({ type: 'tool_end', callId: 'tc-fail', name: 'shell_exec', result: '用户拒绝执行。', isError: true })
      h.emitChatEvent({ type: 'text', content: '整理好了，未完成事项放在最后一节。' })
      h.emitConfirm({ requestId: 'req-1', name: 'file_write', args: { path: '周报.md' } })
    })

    // 断言：无右上计时胶囊、无底部尾标进度、单一左对齐过程行默认折叠、执行中不出现助手消息操作栏、审批弹窗可见
    await expect(page.getByTestId('working-timer-badge')).toHaveCount(0)
    await expect(page.getByTestId('streaming-tail-status')).toHaveCount(0)
    const processToggle = page.getByTestId('chat-process-row-toggle').last()
    await expect(processToggle).toBeVisible()
    await expect(processToggle).toHaveAttribute('aria-expanded', 'false')
    await expect(page.getByTestId('permission-confirm-card')).toBeVisible()
    await expect(page.getByTestId('permission-confirm-card')).toContainText('操作确认')
    // 最后一条正在流式的助手消息不渲染消息操作栏
    const lastAssistantFrame = page.locator('[data-testid="chat-message-frame"][data-role="assistant"]').last()
    await expect(lastAssistantFrame.getByTestId('chat-message-actions')).toHaveCount(0)

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, `formal-chat-streaming-${theme}-${width}.png`) })

    // 关闭审批并完成流式执行，推送实际用量（无可靠单价 -> 不显示费用）
    await page.getByRole('button', { name: '允许' }).click()
    await page.evaluate(() => {
      const h = (window as any).__chatDisplayHarness
      h.emitChatEvent({ type: 'usage', promptTokens: 1280, completionTokens: 320, model: 'deepseek-reasoner' })
      h.appendPersistedAssistant({
        id: 'live-assistant-done',
        role: 'assistant',
        content: '整理好了，未完成事项放在最后一节。',
        timestamp: Date.now(),
        toolCalls: [
          { id: 'tc-read', name: 'file_read', arguments: '{"path":"本周笔记.md"}' },
          { id: 'tc-write', name: 'file_write', arguments: '{"path":"周报.md","content":"# 周报"}' },
          { id: 'tc-fail', name: 'shell_exec', arguments: '{"command":"rm -rf"}' },
        ],
        displayMeta: {
          model: 'deepseek-reasoner',
          elapsedMs: 12000,
          usage: { promptTokens: 1280, completionTokens: 320 },
          reasoning: '先读取本周笔记，再整理周报要点。',
        },
      })
      h.appendPersistedAssistant({ id: 'tool-tc-read', role: 'tool', toolCallId: 'tc-read', content: '周一完成接口，周二完成测试', timestamp: Date.now() })
      h.appendPersistedAssistant({ id: 'tool-tc-write', role: 'tool', toolCallId: 'tc-write', content: '文件写入成功：周报.md', timestamp: Date.now() })
      h.appendPersistedAssistant({ id: 'tool-tc-fail', role: 'tool', toolCallId: 'tc-fail', content: '用户拒绝执行。', timestamp: Date.now() })
      h.emitChatEvent({ type: 'done', reason: 'completed' })
      h.finishSend()
    })

    // 执行结束：消息操作栏出现、模型名与实际用量出现、费用因缺可靠单价隐藏、文件产物可见、展开过程可见思考与工具
    await expect(lastAssistantFrame.getByTestId('chat-message-actions')).toHaveCount(1)
    await expect(lastAssistantFrame.getByTestId('chat-message-model')).toContainText('deepseek-reasoner')
    await expect(lastAssistantFrame.getByTestId('chat-message-usage')).toContainText('输入 1,280 · 输出 320 Token')
    await expect(lastAssistantFrame.getByTestId('chat-message-usage')).not.toContainText('¥')
    await expect(lastAssistantFrame.getByTestId('chat-file-artifact-card')).toContainText('周报.md')

    // 展开单一过程行查看思考与工具：折叠态下失败工具错误仍直接可见，展开后转由工具列表呈现不重复
    const doneToggle = lastAssistantFrame.getByTestId('chat-process-row-toggle')
    await expect(doneToggle).toHaveAttribute('aria-expanded', 'false')
    await expect(lastAssistantFrame.getByTestId('chat-process-tool-errors')).toContainText('已拒绝执行')
    await doneToggle.click()
    await expect(lastAssistantFrame.getByTestId('chat-process-tool-errors')).toHaveCount(0)
    await expect(lastAssistantFrame.getByTestId('chat-process-reasoning')).toContainText('先读取本周笔记')
    await expect(lastAssistantFrame.getByTestId('tool-callback-list')).toContainText('本周笔记.md')

    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, `formal-chat-completed-pro-${theme}-${width}.png`) })

    // 验证会话覆盖确实在首次发送时透传给了 chat.send
    expect(await page.evaluate(() => (window as any).__chatDisplayHarness.sentContexts[0])).toEqual({ thinkingEffort: 'high' })

    // 4. 回到设置切换「沉浸」预设（隐藏快捷入口与工具详情），返回 Chat 验证：
    //    - 快捷入口隐藏，但再次发送仍保留会话覆盖 'high'
    //    - 文件卡片与失败工具错误仍然可见！
    await page.getByTestId('navigation-rail').getByRole('button', { name: '设置', exact: true }).click()
    await settingsRoot.getByTestId('settings-chat-display').getByRole('button', { name: '沉浸', exact: true }).click()
    await clickSettingsBack()

    await expect(page.getByTestId('chat-thinking-effort-select')).toHaveCount(0)
    await expect(lastAssistantFrame.getByTestId('chat-file-artifact-card')).toContainText('周报.md')
    await expect(lastAssistantFrame.getByTestId('chat-process-tool-errors')).toContainText('已拒绝执行')
    await expect(lastAssistantFrame.getByTestId('chat-message-usage')).toHaveCount(0)

    await input.fill('继续补充下周计划')
    await input.press('Enter')
    await page.evaluate(() => {
      const h = (window as any).__chatDisplayHarness
      h.emitChatEvent({ type: 'text', content: '好的，已补充。' })
      h.emitChatEvent({ type: 'done', reason: 'completed' })
      h.finishSend()
    })
    expect(await page.evaluate(() => (window as any).__chatDisplayHarness.sentContexts[1])).toEqual({ thinkingEffort: 'high' })

    // 5. 切回「专业」：先切到初版 gpt-5 验证仅展示低/中/高（无 off 与 max），再切到不支持调节的 gpt-4o 验证隐藏且不透传 thinkingEffort
    await page.getByTestId('navigation-rail').getByRole('button', { name: '设置', exact: true }).click()
    await settingsRoot.getByTestId('settings-chat-display').getByRole('button', { name: '专业', exact: true }).click()
    await clickSettingsBack()
    await expect(page.getByTestId('chat-thinking-effort-select')).toBeVisible()

    await page.getByTestId('chat-current-model').click()
    await page.getByRole('menuitem', { name: /gpt-5/ }).click()
    await expect(page.getByTestId('chat-thinking-effort-select')).toBeVisible()
    expect(await page.getByTestId('chat-thinking-effort-select').locator('option').evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value))).toEqual(['', 'low', 'medium', 'high'])

    await page.getByTestId('chat-current-model').click()
    await page.getByRole('menuitem', { name: /gpt-4o/ }).click()
    await expect(page.getByTestId('chat-thinking-effort-select')).toHaveCount(0)

    await input.fill('用普通模型回一句')
    await input.press('Enter')
    await page.evaluate(() => {
      const h = (window as any).__chatDisplayHarness
      h.emitChatEvent({ type: 'text', content: '收到。' })
      h.emitChatEvent({ type: 'done', reason: 'completed' })
      h.finishSend()
    })
    expect(await page.evaluate(() => (window as any).__chatDisplayHarness.sentContexts[2])).toBeUndefined()
  })
}
