/**
 * 定向前端量化审计与回归 E2E（ab672b23 + 13a6ad63）：
 * 覆盖聊天过程/ChatProcessRow/思考快捷、外观与高级模型设置、右侧预览与文件删除交互，
 * 在深浅主题 × 宽窄视口 × 200% 缩放下验证七公理、布局稳定性、键盘焦点、点击热区、长文、
 * 加载/空/错/取消/防重/恢复路径，并输出 AFTER 证据与截图。
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test, expect, type Page } from '@playwright/test'

const SCREENSHOT_DIR = path.resolve('var/verification/integrated-audit-screenshots/after')

async function installIntegratedAuditStub(page: Page, theme: string) {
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
        model: 'gpt-4o',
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
        tools: true,
        usage: true,
        cost: true,
        model: true,
        shortcut: true,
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

    const sessionId = 'session-audit-1'
    const sessionMessages: Array<Record<string, unknown>> = [
      { id: 'u1', role: 'user', content: '请检查并整理这份超长项目报告和页面原型', timestamp: Date.now() - 60_000 },
    ]

    let chatListener: ((ev: Record<string, unknown>) => void) | null = null
    let pendingSendResolve: (() => void) | null = null
    const fileListeners = new Set<(ev: { filePath: string; kind: 'changed' | 'deleted'; mtimeMs: number }) => void>()
    let testConnectionCount = 0
    let pendingTestResolve: ((res: { ok: boolean; model?: string; error?: string; ms?: number }) => void) | null = null
    let pendingStageResolve: ((res: { ok: boolean; url?: string; error?: string }) => void) | null = null
    let failSettingsWrite = false
    let settingsWriteDelayMs = 0
    let failForceWriteOnce = false

    const projectRoot = 'C:\\audit-project'
    const longPyPath = `${projectRoot}\\very-long-quarterly-architecture-review-report-2026-final-draft.py`
    const longPyPath2 = `${projectRoot}\\second-deleted-draft-for-guard-save-verification.py`
    const longPyPath3 = `${projectRoot}\\third-reappeared-draft-conflict-protection.py`
    const htmlPath = `${projectRoot}\\preview-demo.html`
    const emptyHtmlPath = `${projectRoot}\\empty-page.html`
    const outsidePath = 'C:\\outside\\secret.txt'

    const fileContents: Record<string, { content: string; mtimeMs: number; languageHint: string; deleted?: boolean }> = {
      [longPyPath]: { content: 'def run():\n    return "v1"\n', mtimeMs: 1001, languageHint: 'python' },
      [longPyPath2]: { content: 'def check():\n    return "v1"\n', mtimeMs: 1004, languageHint: 'python' },
      [longPyPath3]: { content: 'def guard():\n    return "v1"\n', mtimeMs: 1005, languageHint: 'python' },
      [htmlPath]: {
        content: '<!doctype html><html><body><main><h1>项目预览页</h1><button id="cta">立即体验</button></main></body></html>',
        mtimeMs: 1002,
        languageHint: 'html',
      },
      [emptyHtmlPath]: { content: '   ', mtimeMs: 1003, languageHint: 'html' },
    }
    const writeLog: Array<{ filePath: string; force?: boolean; recreateIfMissing?: boolean; ok: boolean; code?: string }> = []

    const w = window as unknown as Record<string, unknown>
    w.__auditHarness = {
      longPyPath,
      longPyPath2,
      longPyPath3,
      htmlPath,
      emptyHtmlPath,
      outsidePath,
      writeLog,
      getFileContent: (target: string) => fileContents[target]?.content ?? null,
      getTestConnectionCount: () => testConnectionCount,
      resolveTestConnection: (res: { ok: boolean; model?: string; error?: string; ms?: number }) => {
        const fn = pendingTestResolve
        pendingTestResolve = null
        fn?.(res)
      },
      resolveStageHtml: (res: { ok: boolean; url?: string; error?: string }) => {
        const fn = pendingStageResolve
        pendingStageResolve = null
        fn?.(res)
      },
      setFailSettingsWrite: (fail: boolean, delayMs = 0) => {
        failSettingsWrite = fail
        settingsWriteDelayMs = delayMs
      },
      setFailForceWriteOnce: (val: boolean) => { failForceWriteOnce = val },
      emitChatEvent: (ev: Record<string, unknown>) => chatListener?.({ ...ev, sessionId }),
      finishSend: () => {
        const fn = pendingSendResolve
        pendingSendResolve = null
        fn?.()
      },
      appendMessage: (msg: Record<string, unknown>) => sessionMessages.push(msg),
      deleteDiskFile: (target: string) => {
        if (fileContents[target]) fileContents[target].deleted = true
        fileListeners.forEach((fn) => fn({ filePath: target, kind: 'deleted', mtimeMs: 0 }))
      },
      restoreDiskFile: (target: string, content: string) => {
        if (fileContents[target]) {
          fileContents[target].deleted = false
          fileContents[target].content = content
          fileContents[target].mtimeMs += 10
        }
      },
    }

    const noop = () => {}
    w.electronAPI = {
      settings: {
        get: async () => ({ ...settingsStore }),
        set: async (key: string, value: string) => {
          if (settingsWriteDelayMs > 0) {
            await new Promise((r) => setTimeout(r, settingsWriteDelayMs))
          }
          if (failSettingsWrite) throw new Error('disk full')
          settingsStore[key] = value
        },
        saveModelConfiguration: async ({ connections: c, routes: r }: { connections: string; routes: string }) => {
          settingsStore.modelConnections = c
          settingsStore.modelRoutes = r
        },
        syncNativeTheme: async () => {},
        getAppIconStatus: async () => ({ isCustom: false, sourceLabel: '小林', dataUrl: null, tooltip: 'OpenMigo' }),
        getRuntimeSummary: async () => ({ appVersion: '0.1.14', isPackaged: false, dataDir: '~/OpenMigo', dailyUsed: 4200 }),
        testConnection: async () => {
          testConnectionCount++
          return new Promise((resolve) => {
            pendingTestResolve = resolve
          })
        },
        fetchModels: async () => ({ ok: true, models: ['deepseek-reasoner', 'deepseek-chat'] }),
        testWebSearch: async () => ({ ok: true, provider: 'deepseek', keyless: true, resultCount: 2, ms: 20 }),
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
        getTodayTimeline: async () => ({ roleId: 'lin', date: '2026-12-31', theme: '', slots: [], currentSlotIndex: 0 }),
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
        list: async () => [{ id: sessionId, title: '审计会话', createdAt: Date.now() - 60_000, updatedAt: Date.now(), messageCount: sessionMessages.length, roleId: 'lin', sessionKind: 'main' }],
        get: async () => ({ id: sessionId, messages: [...sessionMessages], createdAt: Date.now() - 60_000, roleId: 'lin', sessionKind: 'main' }),
        create: async () => ({ id: sessionId, messages: [], createdAt: Date.now(), roleId: 'lin', sessionKind: 'main' }),
        delete: async () => {},
        rename: async () => {},
        deleteMessage: async () => {},
        onFileChange: () => noop,
        listFileChanges: async () => [],
        clearFileChanges: async () => ({ ok: true }),
      },
      chat: {
        send: async (_sid: string, msg: Record<string, unknown>) => {
          sessionMessages.push(msg)
          return new Promise<void>((resolve) => { pendingSendResolve = resolve })
        },
        abort: async () => {},
        onEvent: (cb: (ev: Record<string, unknown>) => void) => {
          chatListener = cb
          return () => { if (chatListener === cb) chatListener = null }
        },
        onConfirmRequest: () => noop,
        confirmResponse: () => {},
      },
      project: {
        get: async () => ({ path: projectRoot, name: 'audit-project' }),
        list: async () => [{ path: projectRoot, name: 'audit-project' }],
        listFiles: async () => [
          { name: 'very-long-quarterly-architecture-review-report-2026-final-draft.py', path: longPyPath, isDir: false },
          { name: 'second-deleted-draft-for-guard-save-verification.py', path: longPyPath2, isDir: false },
          { name: 'third-reappeared-draft-conflict-protection.py', path: longPyPath3, isDir: false },
          { name: 'preview-demo.html', path: htmlPath, isDir: false },
          { name: 'empty-page.html', path: emptyHtmlPath, isDir: false },
          { name: 'outside-secret.txt', path: outsidePath, isDir: false },
        ],
        readFile: async (target: string) => {
          if (target === outsidePath) {
            return { error: '文件不在当前项目内', errorCode: 'OUTSIDE_PROJECT' }
          }
          const rec = fileContents[target]
          if (!rec || rec.deleted) {
            return { error: '文件已被删除或移走', errorCode: 'NOT_FOUND' }
          }
          return { kind: 'text', content: rec.content, languageHint: rec.languageHint, size: rec.content.length, mtimeMs: rec.mtimeMs }
        },
        writeFile: async (input: { filePath: string; content: string; expectedMtimeMs?: number; force?: boolean; recreateIfMissing?: boolean }) => {
          const rec = fileContents[input.filePath]
          if (!rec) {
            writeLog.push({ filePath: input.filePath, force: input.force, recreateIfMissing: input.recreateIfMissing, ok: false, code: 'OUTSIDE_PROJECT' })
            return { ok: false, code: 'OUTSIDE_PROJECT', error: '文件不在当前项目内' }
          }
          if ((input.force || input.recreateIfMissing) && failForceWriteOnce) {
            failForceWriteOnce = false
            writeLog.push({ filePath: input.filePath, force: input.force, recreateIfMissing: input.recreateIfMissing, ok: false, code: 'LOCKED' })
            return { ok: false, code: 'LOCKED', error: '目标文件正被外部进程占用，请关闭占用程序后重试写回原路径。' }
          }
          if (rec.deleted && !input.force && !input.recreateIfMissing) {
            writeLog.push({ filePath: input.filePath, force: input.force, recreateIfMissing: input.recreateIfMissing, ok: false, code: 'NOT_FOUND' })
            return { ok: false, code: 'NOT_FOUND', error: '原文件已被外部删除或移走，点击“重新保存”可将当前内容写回原路径' }
          }
          if (!rec.deleted && input.recreateIfMissing && !input.force) {
            writeLog.push({ filePath: input.filePath, force: input.force, recreateIfMissing: input.recreateIfMissing, ok: false, code: 'CONFLICT' })
            return {
              ok: false,
              code: 'CONFLICT',
              error: '原路径已重新出现新文件，未自动覆盖，请先决定加载磁盘最新或强制覆盖',
              currentMtimeMs: rec.mtimeMs,
            }
          }
          rec.deleted = false
          rec.content = input.content
          rec.mtimeMs += 10
          writeLog.push({ filePath: input.filePath, force: input.force, recreateIfMissing: input.recreateIfMissing, ok: true })
          return { ok: true, mtimeMs: rec.mtimeMs, size: rec.content.length }
        },
        watchFile: async () => ({ ok: true }),
        unwatchFile: async () => ({ ok: true }),
        onFileChanged: (fn: (ev: { filePath: string; kind: 'changed' | 'deleted'; mtimeMs: number }) => void) => {
          fileListeners.add(fn)
          return () => fileListeners.delete(fn)
        },
        openExternal: async () => ({ ok: true }),
      },
      browser: {
        stageHtmlPreview: async () => new Promise((resolve) => {
          pendingStageResolve = resolve
        }),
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

const MATRIX = [
  { label: 'light-wide-1280', theme: 'porcelain-blue', width: 1280, height: 860, dpr: 1 },
  { label: 'dark-narrow-640', theme: 'yao-stone', width: 640, height: 760, dpr: 1 },
  { label: 'light-zoom200-640x430', theme: 'porcelain-blue', width: 640, height: 430, dpr: 2 },
] as const

test('综合定向回归（ChatProcessRow、思考快捷、外观/高级设置、右侧预览与文件删除）', async ({ browser }) => {
  mkdirSync(SCREENSHOT_DIR, { recursive: true })
  const snapshots: Array<Record<string, unknown>> = []

  for (const cfg of MATRIX) {
    const context = await browser.newContext({
      viewport: { width: cfg.width, height: cfg.height },
      deviceScaleFactor: cfg.dpr,
    })
    const page = await context.newPage()
    await installIntegratedAuditStub(page, cfg.theme)
    await page.goto('/')

    // ========== 区域 1：ChatProcessRow & ChatThinkingEffortControl ==========
    if (cfg.width < 768) {
      const reopen = page.getByTestId('sidebar-reopen')
      if (await reopen.isVisible()) await reopen.click()
    }
    await page.getByText('审计会话').first().click()
    await expect(page.getByText('请检查并整理这份超长项目报告和页面原型')).toBeVisible()
    await expect(page.getByTestId('chat-composer')).toBeVisible()

    // 1.1 ChatThinkingEffortControl：点击热区、无重叠、浮层在视口内、Esc 关闭
    const effortSel = page.getByTestId('chat-thinking-effort-select')
    await expect(effortSel).toBeVisible()
    const effortRect = (await effortSel.boundingBox())!
    expect(effortRect.height).toBeGreaterThanOrEqual(26)
    await effortSel.click()
    const popover = page.getByTestId('select-field-popover')
    await expect(popover).toBeVisible()
    const popBox = (await popover.boundingBox())!
    expect(popBox.x).toBeGreaterThanOrEqual(0)
    expect(popBox.y).toBeGreaterThanOrEqual(0)
    expect(popBox.x + popBox.width).toBeLessThanOrEqual(cfg.width + 1)
    expect(popBox.y + popBox.height).toBeLessThanOrEqual(cfg.height + 1)
    await page.keyboard.press('Escape')
    await expect(popover).toHaveCount(0)

    // 1.2 ChatProcessRow：canExpand=false -> true 布局稳定、公理4图标14px、aria-controls、首行换行错误不丢失、长文无横向溢出、hover变色、键盘展开
    const input = page.getByLabel('消息', { exact: true })
    await input.fill('测试过程行布局与错误')
    await input.press('Enter')

    const statusNode = page.getByTestId('chat-process-row-status').last()
    await expect(statusNode).toBeVisible()
    const statusBox = (await statusNode.boundingBox())!
    expect(statusBox.height).toBeGreaterThanOrEqual(26)

    await page.evaluate(() => {
      const h = (window as any).__auditHarness
      h.emitChatEvent({ type: 'thinking', content: '第一段思考内容：https://example.com/' + 'very-long-unbroken-segment-'.repeat(8) })
      h.emitChatEvent({ type: 'tool_calls', calls: [{ id: 'tc-err-1', name: 'shell_exec', arguments: '{"command":"run"}' }] })
      h.emitChatEvent({ type: 'tool_start', callId: 'tc-err-1', name: 'shell_exec', args: { command: 'run' } })
      h.emitChatEvent({
        type: 'tool_end',
        callId: 'tc-err-1',
        name: 'shell_exec',
        result: '\n错误：路径 C:\\very\\long\\unbroken\\directory\\structure\\without\\any\\spaces\\whatsoever\\target-file-name-2026.ts 执行失败',
        isError: true,
      })
    })

    const toggleNode = page.getByTestId('chat-process-row-toggle').last()
    await expect(toggleNode).toBeVisible()
    const toggleBox = (await toggleNode.boundingBox())!
    expect(Math.abs(toggleBox.height - statusBox.height)).toBeLessThanOrEqual(1)
    expect(toggleBox.height).toBeGreaterThanOrEqual(26)

    const processCheck = await page.evaluate(() => {
      const btn = document.querySelector('[data-testid="chat-process-row-toggle"]') as HTMLElement
      const errBlock = document.querySelector('[data-testid="chat-process-tool-errors"]') as HTMLElement
      const svg = btn.querySelector('svg')
      const errSvg = errBlock.querySelector('svg')
      return {
        ariaControls: btn.getAttribute('aria-controls'),
        inlineColor: btn.style.color,
        chevronSize: svg?.getAttribute('width'),
        errorIconSize: errSvg?.getAttribute('width'),
        errorText: errBlock.textContent?.trim() ?? '',
        docOverflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      }
    })
    expect(processCheck.ariaControls).toBeTruthy()
    expect(processCheck.inlineColor).toBe('')
    expect(processCheck.chevronSize).toBe('14')
    expect(processCheck.errorIconSize).toBe('14')
    expect(processCheck.errorText).toContain('未能执行：错误：路径 target-file-name-2026.ts 执行失败')
    expect(processCheck.errorText).not.toContain('C:\\very\\long')
    expect(processCheck.docOverflowX).toBe(false)

    // 键盘 Enter 展开并验证 details id === aria-controls 且无横向溢出
    await toggleNode.focus()
    await page.keyboard.press('Enter')
    const detailsEl = page.getByTestId('chat-process-row-details').last()
    await expect(detailsEl).toBeVisible()
    expect(await detailsEl.getAttribute('id')).toBe(processCheck.ariaControls)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
    await expect.poll(() => detailsEl.evaluate((el) => Number.parseFloat(getComputedStyle(el).opacity))).toBeGreaterThanOrEqual(0.99)
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, `1-chat-process-${cfg.label}.png`), animations: 'disabled' })
    // 键盘 Space 收起
    await toggleNode.focus()
    await page.keyboard.press('Space')
    await expect(detailsEl).toHaveCount(0)

    // 完成流式并校验完成态 hover 颜色真实提亮
    await page.evaluate(() => {
      const h = (window as any).__auditHarness
      h.emitChatEvent({ type: 'text', content: '已完成排查。' })
      h.appendMessage({
        id: 'a-done-1',
        role: 'assistant',
        content: '已完成排查。',
        timestamp: Date.now(),
        toolCalls: [{ id: 'tc-err-1', name: 'shell_exec', arguments: '{"command":"run"}' }],
        displayMeta: {
          model: 'deepseek-reasoner',
          elapsedMs: 14000,
          usage: { promptTokens: 800, completionTokens: 120 },
          reasoning: '超长无空格思考链接：https://example.com/' + 'segment-'.repeat(20),
        },
      })
      h.appendMessage({
        id: 't-err-1',
        role: 'tool',
        toolCallId: 'tc-err-1',
        content: '\n错误：路径 C:\\very\\long\\unbroken\\directory\\structure\\without\\any\\spaces\\whatsoever\\target-file-name-2026.ts 执行失败',
        timestamp: Date.now(),
      })
      h.emitChatEvent({ type: 'done', reason: 'completed' })
      h.finishSend()
    })
    const doneToggle = page.getByTestId('chat-process-row-toggle').last()
    await expect(doneToggle).toBeVisible()
    const colorBeforeHover = await doneToggle.evaluate((el) => getComputedStyle(el).color)
    await doneToggle.hover()
    const colorAfterHover = await doneToggle.evaluate((el) => getComputedStyle(el).color)
    expect(colorAfterHover).not.toBe(colorBeforeHover)

    // ========== 区域 3：右侧预览与文件删除交互 ==========
    await page.getByRole('button', { name: '打开工作区', exact: true }).click()
    const dock = page.getByTestId('chat-right-dock')
    await expect(dock).toBeVisible()

    // 3.1 HTML 异步加载态 -> srcDoc 降级 -> 设备预览不溢出 -> 键盘 Enter 批注 -> 空 HTML 恢复源码
    await dock.getByRole('button', { name: 'preview-demo.html', exact: true }).click()
    await expect(dock.getByTestId('html-annotate-loading')).toBeVisible()
    await expect(dock.getByTestId('html-annotate-loading')).toHaveAttribute('role', 'status')
    await page.evaluate(() => (window as any).__auditHarness.resolveStageHtml({ ok: false, error: 'fallback' }))
    await expect(dock.getByTestId('html-annotate-iframe')).toBeVisible()

    await dock.getByRole('button', { name: '设备预览', exact: true }).click()
    expect(await dock.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    const htmlSubtoolbarOverflow = await dock.locator('[data-testid="html-annotate-preview"] [data-foundation="workspace-subtoolbar"]').evaluate((el) => el.scrollWidth > el.clientWidth + 1)
    expect(htmlSubtoolbarOverflow).toBe(false)

    await dock.getByTestId('workspace-annotate-toggle').click()
    const pickOverlay = dock.getByTestId('html-annotate-pick-overlay')
    await expect(pickOverlay).toBeVisible()
    await pickOverlay.focus()
    await page.keyboard.press('Enter')
    const htmlAnnBar = dock.getByTestId('html-annotation-bar')
    await expect(htmlAnnBar).toHaveAttribute('data-state', 'prompt')
    const dockBounds = (await dock.boundingBox())!
    const promptBox = (await htmlAnnBar.boundingBox())!
    expect(promptBox.x).toBeGreaterThanOrEqual(dockBounds.x - 1)
    expect(promptBox.x + promptBox.width).toBeLessThanOrEqual(dockBounds.x + dockBounds.width + 1)
    await htmlAnnBar.getByRole('button', { name: /提出修改要求/ }).click()
    await expect(htmlAnnBar).toHaveAttribute('data-state', 'expanded')
    const annInput = htmlAnnBar.getByRole('textbox')
    await expect(annInput).toBeVisible()
    await annInput.fill('键盘定位批注测试')
    const expandedBox = (await htmlAnnBar.boundingBox())!
    expect(expandedBox.x).toBeGreaterThanOrEqual(dockBounds.x - 1)
    expect(expandedBox.x + expandedBox.width).toBeLessThanOrEqual(dockBounds.x + dockBounds.width + 1)
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, `3a-dock-html-${cfg.label}.png`) })
    await page.keyboard.press('Escape')

    // 空 HTML 态与恢复源码
    await dock.getByTestId('workspace-directory-toggle').click()
    await dock.getByTestId('workspace-file-tree-drawer').getByRole('button', { name: 'empty-page.html', exact: true }).click()
    await expect(dock.getByTestId('html-annotate-empty')).toBeVisible()
    await dock.getByRole('button', { name: '切换到源码', exact: true }).click()
    await expect(dock.getByTestId('codemirror-editor')).toBeVisible()

    // 3.2 脏文件磁盘删除：通知条可读不截成"文..."、role="alert"、保存失败反馈与重试恢复
    await dock.getByTestId('workspace-directory-toggle').click()
    await dock.getByTestId('workspace-file-tree-drawer').getByRole('button', { name: 'very-long-quarterly-architecture-review-report-2026-final-draft.py', exact: true }).click()
    await expect(dock.getByTestId('codemirror-editor').last()).toBeVisible()
    await dock.locator('.cm-content').last().click()
    await page.keyboard.type('# unsaved edit\n')
    await page.evaluate(() => {
      const h = (window as any).__auditHarness
      h.setFailForceWriteOnce(true)
      h.deleteDiskFile(h.longPyPath)
    })
    const extNotice = dock.getByTestId('workspace-external-file-notice')
    await expect(extNotice).toBeVisible()
    await expect(extNotice).toHaveAttribute('role', 'alert')
    const noticeLayout = await extNotice.evaluate((el) => {
      const textBox = el.querySelector('div')?.getBoundingClientRect()
      return {
        overflowX: el.scrollWidth > el.clientWidth + 1,
        textWidth: textBox ? Math.round(textBox.width) : 0,
      }
    })
    expect(noticeLayout.overflowX).toBe(false)
    expect(noticeLayout.textWidth).toBeGreaterThanOrEqual(150)
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, `3b-dock-dirty-deleted-${cfg.label}.png`) })

    // 首次点击「保存回原路径」模拟被占用失败 -> 通知条展示错误 -> 再次点击成功恢复并消除通知
    await extNotice.getByRole('button', { name: '保存回原路径', exact: true }).click()
    await expect(extNotice).toContainText('目标文件正被外部进程占用')
    await extNotice.getByRole('button', { name: '保存回原路径', exact: true }).click()
    await expect(extNotice).toHaveCount(0)

    // 3.3 脏文件磁盘删除后点击「关闭标签」-> 取消 -> 再次点「关闭标签」-> 「保存并继续」以 recreateIfMissing（非 force）安全重建并关闭！
    await dock.getByTestId('workspace-directory-toggle').click()
    await dock.getByTestId('workspace-file-tree-drawer').getByRole('button', { name: 'second-deleted-draft-for-guard-save-verification.py', exact: true }).click()
    await dock.locator('.cm-content').last().click()
    await page.keyboard.type('# guard save\n')
    await page.evaluate(() => {
      const h = (window as any).__auditHarness
      h.deleteDiskFile(h.longPyPath2)
    })
    await expect(extNotice).toBeVisible()
    await extNotice.getByRole('button', { name: '关闭标签', exact: true }).click()
    const unsavedModal = page.getByTestId('unsaved-changes-modal')
    await expect(unsavedModal).toBeVisible()
    await unsavedModal.getByRole('button', { name: '取消', exact: true }).click()
    await expect(unsavedModal).toHaveCount(0)
    await extNotice.getByRole('button', { name: '关闭标签', exact: true }).click()
    await expect(unsavedModal).toBeVisible()
    await unsavedModal.getByRole('button', { name: '保存并继续', exact: true }).click()
    await expect(unsavedModal).toHaveCount(0)
    const lastWrite = await page.evaluate(() => (window as any).__auditHarness.writeLog.at(-1))
    expect(lastWrite).toMatchObject({ force: false, recreateIfMissing: true, ok: true })

    // 3.3b 文件删除后外部重现同名新文件：点击「关闭标签 -> 保存并继续」必须拒绝静默覆盖（CONFLICT）并完好保留磁盘新内容
    await dock.getByTestId('workspace-directory-toggle').click()
    await dock.getByTestId('workspace-file-tree-drawer').getByRole('button', { name: 'third-reappeared-draft-conflict-protection.py', exact: true }).click()
    await dock.locator('.cm-content').last().click()
    await page.keyboard.type('# stale draft must not overwrite\n')
    await page.evaluate(() => {
      const h = (window as any).__auditHarness
      h.deleteDiskFile(h.longPyPath3)
      h.restoreDiskFile(h.longPyPath3, '# brand-new disk file\n')
    })
    await expect(extNotice).toBeVisible()
    await extNotice.getByRole('button', { name: '关闭标签', exact: true }).click()
    await expect(unsavedModal).toBeVisible()
    await unsavedModal.getByRole('button', { name: '保存并继续', exact: true }).click()
    await expect(unsavedModal).toBeVisible()
    await expect(unsavedModal).toContainText('原路径已重新出现新文件')
    expect(await page.evaluate(() => (window as any).__auditHarness.getFileContent((window as any).__auditHarness.longPyPath3))).toBe('# brand-new disk file\n')
    await unsavedModal.getByRole('button', { name: '放弃修改', exact: true }).click()
    await expect(unsavedModal).toHaveCount(0)

    // 3.4 越界文件 OUTSIDE_PROJECT 与 200% 缩放可滚动性
    await dock.getByTestId('workspace-directory-toggle').click()
    await dock.getByTestId('workspace-file-tree-drawer').getByRole('button', { name: 'outside-secret.txt', exact: true }).click()
    const errPanel = dock.getByTestId('file-preview-error')
    await expect(errPanel).toBeVisible()
    await expect(errPanel).toHaveAttribute('data-error-code', 'OUTSIDE_PROJECT')
    expect(await errPanel.evaluate((el) => getComputedStyle(el).overflowY)).toBe('auto')
    await expect(errPanel.getByText('文件不在当前项目内')).toBeVisible()
    await errPanel.getByRole('button', { name: '关闭标签', exact: true }).click()

    // ========== 区域 2：外观与高级模型设置 ==========
    await page.getByTestId('navigation-rail').getByRole('button', { name: '设置', exact: true }).click()
    const settingsRoot = page.getByTestId('settings-panel')
    await expect(settingsRoot).toBeVisible()

    // 2.1 对话显示卡片：真实 Tab 键盘焦点环可见、标题切换「自定义」不引发相对卡片跳动
    const displayCard = settingsRoot.getByTestId('settings-chat-display')
    await expect(displayCard).toBeVisible()
    const segCtrl = displayCard.locator('[data-foundation="segmented-control"]')
    const relYBefore = await displayCard.evaluate((card) => {
      const seg = card.querySelector('[data-foundation="segmented-control"]')!
      return Math.round(seg.getBoundingClientRect().top - card.getBoundingClientRect().top)
    })
    await displayCard.getByTestId('settings-switch-display-cost').click()
    await expect(displayCard).toContainText('对话显示 · 自定义')
    const relYAfter = await displayCard.evaluate((card) => {
      const seg = card.querySelector('[data-foundation="segmented-control"]')!
      return Math.round(seg.getBoundingClientRect().top - card.getBoundingClientRect().top)
    })
    expect(Math.abs(relYAfter - relYBefore)).toBeLessThanOrEqual(1)

    // 用真实键盘 Tab 聚焦 SegmentedControl 第一颗按钮并验证焦点环
    const firstSegBtn = segCtrl.locator('button').first()
    await firstSegBtn.scrollIntoViewIfNeeded()
    await settingsRoot.getByTestId('settings-switch-chat-backdrop').focus()
    // 通过键盘 Tab 向前到达分段按钮以触发真实 :focus-visible
    for (let i = 0; i < 6; i++) {
      const isFocused = await firstSegBtn.evaluate((el) => document.activeElement === el)
      if (isFocused) break
      await page.keyboard.press('Tab')
    }
    const segFocusVisibleShadow = await firstSegBtn.evaluate((el) => ({
      active: document.activeElement === el,
      focusVisible: el.matches(':focus-visible'),
      boxShadow: getComputedStyle(el).boxShadow,
    }))
    expect(segFocusVisibleShadow.active).toBe(true)
    expect(segFocusVisibleShadow.focusVisible).toBe(true)
    expect(segFocusVisibleShadow.boxShadow).not.toBe('none')
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, `2a-settings-appearance-${cfg.label}.png`) })

    // 2.2 模型 → 高级设置：展开/收起、测试连接防重、失败 InlineNotice、保存失败 InlineNotice + 重试防重恢复
    if (cfg.width >= 768) {
      await settingsRoot.getByTestId('settings-nav-model').click()
    } else {
      await settingsRoot.getByTestId('settings-mobile-nav').getByRole('tab', { name: '模型', exact: true }).click()
    }
    const adv = settingsRoot.getByTestId('settings-model-advanced')
    const advToggle = adv.getByTestId('settings-model-advanced-toggle')
    const advPanelId = await advToggle.getAttribute('aria-controls')
    expect(advPanelId).toBeTruthy()
    await advToggle.click()
    await expect(adv.locator(`#${advPanelId}`)).toBeVisible()

    const testBtn = adv.getByTestId('settings-model-test')
    const testBtnBefore = (await testBtn.boundingBox())!
    await testBtn.click()
    await testBtn.click({ force: true })
    const testBtnLoading = (await testBtn.boundingBox())!
    expect(Math.abs(testBtnLoading.width - testBtnBefore.width)).toBeLessThanOrEqual(1)
    expect(await page.evaluate(() => (window as any).__auditHarness.getTestConnectionCount())).toBe(1)
    await page.evaluate(() => (window as any).__auditHarness.resolveTestConnection({ ok: false, error: '接口返回 401，请检查 API Key 是否有效并重试。' }))
    await expect(adv.getByTestId('settings-model-status')).toContainText('401')

    // 触发保存失败 -> 验证 InlineNotice -> 恢复写盘并验证重试保存成功消除错误
    await page.evaluate(() => (window as any).__auditHarness.setFailSettingsWrite(true))
    await adv.getByTestId('settings-custom-effort').click()
    const saveFailedNotice = adv.getByTestId('settings-model-save-failed')
    await expect(saveFailedNotice).toBeVisible({ timeout: 3000 })
    await expect(saveFailedNotice).toHaveAttribute('role', 'alert')
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, `2b-settings-model-advanced-${cfg.label}.png`) })

    await page.evaluate(() => (window as any).__auditHarness.setFailSettingsWrite(false, 120))
    const retryBtn = saveFailedNotice.getByRole('button', { name: '重试保存', exact: true })
    await retryBtn.click()
    await expect(saveFailedNotice).toHaveCount(0, { timeout: 3000 })
    expect(await settingsRoot.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)

    snapshots.push({
      viewport: cfg.label,
      theme: cfg.theme,
      processRowHeightDelta: Number((toggleBox.height - statusBox.height).toFixed(2)),
      processRowToggleHeight: Math.round(toggleBox.height),
      processRowAriaControls: processCheck.ariaControls,
      processRowErrorText: processCheck.errorText,
      noticeTextWidth: noticeLayout.textWidth,
      segFocusShadow: segFocusVisibleShadow.boxShadow,
      segRelativeYDelta: relYAfter - relYBefore,
      testBtnWidthDelta: Number((testBtnLoading.width - testBtnBefore.width).toFixed(2)),
    })
    await context.close()
  }

  writeFileSync(path.join(SCREENSHOT_DIR, 'audit-after.json'), JSON.stringify(snapshots, null, 2), 'utf-8')
})
