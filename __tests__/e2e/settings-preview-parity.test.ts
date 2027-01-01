import { test, expect, type Locator, type Page } from '@playwright/test'

const SECTIONS = ['appearance', 'companion', 'model', 'memory', 'skills', 'mcp', 'permissions', 'data', 'about'] as const
type SectionId = typeof SECTIONS[number]

interface SectionStructureSignature {
  headerTitle: string
  headerDesc: string
  headerActions: string[]
  headings: string[]
  summaries: string[]
  buttons: string[]
  switches: string[]
  fields: string[]
}

/**
 * 提取单个设置分区（排除框外 Playground 控制器与动态内容值）的结构签名，
 * 用于在相同状态下自动比对正式设置与 Playground 预览的标题、字段、按钮、开关与顺序。
 */
async function captureSectionSignature(panel: Locator): Promise<SectionStructureSignature> {
  return panel.evaluate((root) => {
    const norm = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim()
    const visible = (el: Element) => {
      const style = getComputedStyle(el)
      if (style.display === 'none' || style.visibility === 'hidden') return false
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }
    const header = root.querySelector(':scope > header')
    const headerTitle = norm(header?.querySelector('h2')?.textContent)
    const headerDesc = norm(header?.querySelector('p')?.textContent)
    const headerActions = Array.from(header?.querySelectorAll('button') ?? [])
      .filter(visible)
      .map((btn) => norm(btn.getAttribute('aria-label') || btn.textContent))
    const body = header?.nextElementSibling ?? root

    const headings = Array.from(body.querySelectorAll('h3, h4'))
      .filter(visible)
      .map((el) => norm(el.textContent))

    const summaries = Array.from(body.querySelectorAll('summary'))
      .filter(visible)
      .map((el) => norm(el.textContent))

    const normalizeControlLabel = (raw: string) =>
      raw
        .replace(/（[^）]*）/g, '')
        .replace(/\(\d+\)/g, '(N)')
        .replace(/\b\d+\s*条/g, 'N 条')
        .replace(/当前\s+[^，。]+/g, '当前 X')
        .trim()

    const buttons = Array.from(body.querySelectorAll('button:not([role="switch"])'))
      .filter(visible)
      .filter((el) => !el.closest('[data-testid="memory-list-scroll"]'))
      .map((el) => normalizeControlLabel(norm(el.getAttribute('aria-label') || el.textContent)))
      .filter(Boolean)

    const switches = Array.from(body.querySelectorAll('[role="switch"]'))
      .filter(visible)
      .map((el) => normalizeControlLabel(norm(el.getAttribute('aria-label') || el.textContent)))
      .filter(Boolean)

    const fields = Array.from(body.querySelectorAll('input:not([type="checkbox"]), select, textarea'))
      .filter(visible)
      .map((el) => normalizeControlLabel(norm(el.getAttribute('aria-label') || el.getAttribute('placeholder'))))
      .filter(Boolean)

    return { headerTitle, headerDesc, headerActions, headings, summaries, buttons, switches, fields }
  })
}

async function selectSettingsSection(container: Locator, prefix: string, section: SectionId, width: number) {
  if (width >= 768) {
    await container.getByTestId(`${prefix}-nav-${section}`).click()
  } else {
    await container.getByTestId(`${prefix}-mobile-nav`).getByRole('tab').nth(SECTIONS.indexOf(section)).click()
  }
}

/**
 * 为正式设置页注入与 Playground 九区同态的受控 electronAPI stub（零真实磁盘/联网/付费/外链），
 * 同时记录每一次真实设置保存调用以验证正式保存与失败恢复。
 */
async function installControlledFormalElectronStub(page: Page, opts?: { failNextSet?: boolean }) {
  await page.addInitScript((options) => {
    const store: Record<string, string> = {
      llmTemperature: '0.7',
      llmTopP: '1',
      llmMaxTokens: '',
      activeRoleId: 'lin',
      executionMode: 'auto',
      userExpertiseLevel: 'auto',
      companionMomentTipsMuted: 'false',
      companionMomentTipsQuietStart: '22',
      companionMomentTipsQuietEnd: '8',
      companionMomentTipsMaxPerDay: '3',
      companionMomentCadence: 'regular',
      companionMomentVisibility: 'ai',
      companionChatBackdropEnabled: 'true',
      companionChatBackdropOpacity: '12',
      companionMomentMaxPerDay: '1',
      companionMomentCooldownMinutes: '720',
      companionMomentPostingQuietStart: '23',
      companionMomentPostingQuietEnd: '8',
      companionMomentImagePolicy: 'never',
      companionMomentImageMaxPerDay: '1',
      companionMomentInteractionPolicy: 'occasional',
      companionProactiveGreetingEnabled: 'false',
      sessionTokenBudget: '0',
      dailyTokenBudget: '0',
      permissionRules: '[]',
      developerMode: 'false',
      appIconTooltip: '',
      closeToTray: 'true',
      autoStartOnLogin: 'false',
      sendShortcut: 'enter',
      globalWakeShortcut: 'CommandOrControl+Shift+A',
      customShortcuts: '{}',
      appHealthMonitoringEnabled: 'true',
      appHealthProactiveTipsEnabled: 'true',
      modelConnections: '[]',
      modelRoutes: '[]',
      webSearchProvider: 'deepseek',
      webSearchApiKeyConfigured: 'false',
      mcpServers: '[]',
      speechConnectionId: '',
      speechInputEnabled: 'false',
      speechInputMode: 'segmented',
      speechInputCloudConsent: 'false',
      speechInputSegmentedConsent: 'false',
      speechTtsMode: 'system',
      speechTtsCloudConsent: 'false',
      speechAutoReadEnabled: 'false',
      speechAutoReadConsent: 'false',
      speechDefaultVoice: 'stella',
      speechVoiceByRole: '{}',
    }
    const setLog: Array<{ key: string; value: string; failed: boolean }> = []
    let failSet = Boolean(options?.failNextSet)
    const w = window as unknown as Record<string, unknown>
    w.__formalSettingsSetLog = setLog
    w.__setFormalFailNextSet = (flag: boolean) => { failSet = flag }

    const noop = () => {}
    w.electronAPI = {
      settings: {
        get: async () => ({ ...store }),
        set: async (key: string, value: string) => {
          if (failSet) {
            setLog.push({ key, value, failed: true })
            throw new Error('synthetic-save-failure')
          }
          store[key] = value
          setLog.push({ key, value, failed: false })
        },
        getAppIconStatus: async () => ({
          isCustom: false,
          sourceLabel: '小林 · 当前伙伴头像',
          dataUrl: null,
          tooltip: 'OpenMigo',
        }),
        getRuntimeSummary: async () => ({
          appVersion: '0.1.12',
          isPackaged: false,
          dataDir: '示例路径/OpenMigo',
          dailyUsed: 128400,
        }),
        openDataDir: async () => ({ ok: true }),
        pickAppIcon: async () => ({ ok: true, cancelled: true }),
        resetAppIcon: async () => ({ ok: true }),
        testConnection: async () => ({ ok: true, model: 'deepseek-chat', ms: 40 }),
        fetchModels: async () => ({ ok: true, models: ['deepseek-chat'] }),
        saveModelConfiguration: async ({ connections, routes }: { connections: string; routes: string }) => {
          store.modelConnections = connections
          store.modelRoutes = routes
        },
        testWebSearch: async () => ({ ok: true, provider: 'deepseek', keyless: true, resultCount: 3, ms: 45 }),
      },
      companion: {
        listProtagonists: async () => [{ id: 'lin', name: '小林', description: '安静细心、记得你偏好的日常伙伴' }],
        getActive: async () => ({ id: 'lin', name: '小林', description: '安静细心、记得你偏好的日常伙伴', themeColor: '#D97706' }),
        listUniverses: async () => [{ id: 'u1', title: '日常手记世界', version: 1, defaultProtagonistId: 'lin', active: true }],
        getRoster: async () => ({ cast: [] }),
        getContacts: async () => ({ roleId: 'lin', people: [], relations: [], experiences: [] }),
        getAssets: async () => ({ roleId: 'lin', items: [] }),
        getMoments: async () => ({ roleId: 'lin', items: [] }),
        getTodayTimeline: async () => ({ roleId: 'lin', theme: '', currentSlotIndex: 0, slots: [] }),
        catchupStatus: async () => ({ roleId: 'lin', presence: '' }),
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
      memory: {
        list: async () => [],
      },
      skills: {
        list: async () => [{
          name: 'code-review',
          description: '对代码改动进行系统化审查',
          when_to_use: '代码评审时',
          author: 'OpenMigo',
          version: '1.0.0',
          source: 'builtin',
          enabled: true,
        }],
        reload: async () => ({ success: true }),
        get: async () => '---\nname: code-review\n---\n# Code Review',
        setEnabled: async (_name: string, enabled: boolean) => ({ success: true, enabled }),
      },
      mcp: {
        status: async () => [],
        listTools: async () => [],
        onStatusChanged: () => noop,
        cancelLogin: async () => ({ ok: true }),
      },
      data: {
        getStorageOverview: async () => ({
          databaseBytes: 4_820_000,
          cleanableBytes: 1_240_000,
          updatedAt: Date.now(),
          categories: [
            { id: 'llm_debug_logs', label: 'LLM 调用诊断日志', description: '调试工作台保存的模型请求元数据、工具摘要与错误记录，不影响正式对话历史。', count: 142, estimatedBytes: 860_000 },
            { id: 'diagnostic_history', label: '历史调用链快照', description: '跨重启保存的运行 Span 与生活推进元数据，不影响当前记忆与日程。', count: 380, estimatedBytes: 290_000 },
            { id: 'asset_usage', label: '资产调用关联索引', description: '提示词、工具与技能的历史命中关联记录，清理后不影响实际资产定义。', count: 96, estimatedBytes: 90_000 },
          ],
        }),
        clearStorageCache: async () => ({ ok: true, clearedCategories: [], deletedRows: 0, freedBytes: 0, databaseBytesAfter: 0 }),
        export: async () => ({ success: false, error: 'cancelled' }),
        import: async () => ({ success: false, error: 'cancelled' }),
      },
      health: {
        getSummary: async () => ({
          schemaVersion: 1,
          scope: 'last_5m',
          monitoringStatus: 'active',
          severity: 'normal',
          relativeWindowSec: 300,
          appVersion: '0.1.12',
          osPlatform: 'darwin',
          osMajorVersion: '15',
          processArch: 'arm64',
          translationStatus: 'native',
          gpuCompositing: 'enabled',
          startupStage: 'ready',
          uncoveredStartupWindowMs: 420,
          processMetrics: [],
          mainEventLoop: { lagP50Ms: 4, lagP95Ms: 12, lagMaxMs: 22, blockingEventCount: 0 },
          rendererMetrics: {
            capabilityAvailable: true, longTaskCount: 0, longTaskP95Ms: null, longTaskMaxMs: null,
            inputDelayP50Ms: 8, inputDelayP95Ms: 18, inputDelayMaxMs: 26, paintDelayP95Ms: 14,
            blockingIncidentCount: 0, coldStartFirstClickMs: 80,
          },
          ipcMetrics: [],
          historyProjection: {
            state: 'ready', windowSec: 300, llmRequestCount: 0, llmErrorCount: 0,
            llmDurationP50Ms: null, llmDurationP95Ms: null, toolCallCount: 0, toolErrorCount: 0,
            toolDurationP95Ms: null, compressCount: 0,
          },
          memoryTrend: { status: 'stable', comparableIdleWindows: 6, firstMedianMiB: 300, latestMedianMiB: 305, deltaMiB: 5, deltaPercent: 1.6 },
          diagnosis: { observedFacts: [{ code: 'no_recent_blocking' }], possibleCauses: [], missingEvidence: [], suggestions: [] },
          bufferStats: { usedBytes: 4000, maxBytes: 262144, sampleCount: 42, evictedCount: 0, sampleIntervalMs: 5000 },
        }),
        clearSamples: async () => ({ ok: true }),
      },
      updater: {
        check: async () => ({ available: false }),
        download: async () => {},
        install: async () => {},
        onAvailable: () => noop,
        onProgress: () => noop,
        onDownloaded: () => noop,
      },
      session: {
        list: async () => [],
        get: async () => ({ id: 'e2e-parity-session', title: '新对话', createdAt: Date.now(), updatedAt: Date.now(), messages: [], roleId: 'lin' }),
        create: async () => ({ id: 'e2e-parity-session', title: '新对话', createdAt: Date.now(), updatedAt: Date.now(), messages: [], roleId: 'lin' }),
        delete: async () => ({ success: true }),
        rename: async () => ({ success: true }),
        getMessages: async () => [],
        onFileChange: () => noop,
        listFileChanges: async () => [],
        getFileChangeDiff: async () => ({ diff: '' }),
        clearFileChanges: async () => ({ success: true }),
      },
      project: {
        get: async () => null,
        list: async () => [],
      },
      tasks: {
        sync: async () => ({ active: [], pendingNotify: [] }),
        onEvent: () => noop,
      },
      chat: {
        send: async () => {},
        onEvent: () => noop,
        onConfirmRequest: () => noop,
        confirmResponse: () => {},
      },
      debug: {
        tools: async () => [],
      },
      speech: {
        getStatus: async () => ({
          ready: false,
          connectionId: store.speechConnectionId || '',
          connectionName: '',
          officialConnections: [],
          reason: 'unselected',
          inputEnabled: store.speechInputEnabled === 'true',
          inputMode: store.speechInputMode === 'whole' ? 'whole' : 'segmented',
          inputCloudConsent: store.speechInputCloudConsent === 'true',
          inputSegmentedConsent: store.speechInputSegmentedConsent === 'true',
          ttsMode: (store.speechTtsMode || 'system') as 'system' | 'deepseek' | 'off',
          ttsCloudConsent: store.speechTtsCloudConsent === 'true',
          autoReadEnabled: store.speechAutoReadEnabled === 'true',
          autoReadConsent: store.speechAutoReadConsent === 'true',
          defaultVoice: store.speechDefaultVoice === 'tide' ? 'tide' : 'stella',
          voiceByRole: JSON.parse(store.speechVoiceByRole || '{}'),
        }),
        getMicPermission: async () => ({ platform: 'darwin', status: 'granted', canRequest: true }),
        prepareMicCapture: async () => ({ platform: 'darwin', status: 'granted', canRequest: true, armed: false, error: '未开启语音输入' }),
        asr: async () => ({ ok: false, taskId: 'stub', sessionId: 'stub', code: 'UNCONFIGURED', error: '未配置' }),
        tts: async () => ({ ok: false, taskId: 'stub', sessionId: 'stub', code: 'UNCONFIGURED', error: '未配置' }),
        cancel: async () => ({ ok: true, cancelledTaskIds: [] }),
        onTtsEvent: () => noop,
      },
    }
  }, opts ?? {})
}

test('九区正式设置与 Playground 预览在相同状态下字段、按钮、顺序与条件显示严格一致', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 })
  await installControlledFormalElectronStub(page)
  await page.goto('/')

  // 1. 采集正式设置九区结构签名
  await page.getByTestId('navigation-rail').getByRole('button', { name: '设置', exact: true }).click()
  const formalRoot = page.getByTestId('settings-panel')
  await expect(formalRoot).toBeVisible()

  const formalSignatures = {} as Record<SectionId, SectionStructureSignature>
  for (const section of SECTIONS) {
    await selectSettingsSection(formalRoot, 'settings', section, 1280)
    const content = formalRoot.getByTestId('settings-content')
    await expect(content.locator(':scope > header h2')).toBeVisible()
    // 模型页与数据页等待异步统计/子卡片稳定
    if (section === 'data') await expect(content.getByTestId('storage-maintenance')).toContainText('LLM 调用诊断日志')
    if (section === 'about') await expect(content.getByTestId('about-health-status-badge')).toBeVisible()
    formalSignatures[section] = await captureSectionSignature(content)
  }

  // 验证条件显示在正式页：开发者模式开启后「技术细节」出现，但因未注入 onOpenHealthDebug（取决于 App.tsx 已注入），核对按钮变化
  await formalRoot.getByTestId('settings-developer-mode').click()
  await expect(formalRoot.getByTestId('about-health-open-debug')).toBeVisible()
  await formalRoot.getByTestId('settings-developer-mode').click()
  await expect(formalRoot.getByTestId('about-health-open-debug')).toHaveCount(0)

  // 返回聊天并进入 Playground → 设置（九区同源）
  await formalRoot.getByTestId('settings-back').click()
  await page.getByTestId('navigation-rail').getByRole('button', { name: 'Playground', exact: true }).click()
  await page.getByTestId('playground-nav').getByRole('button', { name: '设置', exact: true }).click()

  const previewRoot = page.getByTestId('settings-candidate')
  await expect(previewRoot).toBeVisible()
  // 外观页绝不再混入未验收的对话显示实验卡片
  await expect(previewRoot.getByTestId('chat-display-candidate')).toHaveCount(0)

  const previewSignatures = {} as Record<SectionId, SectionStructureSignature>
  for (const section of SECTIONS) {
    await selectSettingsSection(previewRoot, 'settings-candidate', section, 1280)
    const controls = page.getByTestId('settings-candidate-controls')
    // 对齐相同测试状态：模型切到空态、记忆切到空态、权限切到默认空规则（与 formal stub 完全一致）
    if (section === 'model') {
      await controls.getByTestId('settings-candidate-model-state-empty').click()
    } else if (section === 'memory') {
      await controls.getByRole('tablist', { name: '记忆页面场景' }).getByRole('tab', { name: '空态', exact: true }).click()
    } else if (section === 'permissions') {
      await controls.getByRole('tab', { name: '默认空规则', exact: true }).click()
    }
    const content = previewRoot.getByTestId('settings-candidate-content')
    await expect(content.locator(':scope > header h2')).toBeVisible()
    if (section === 'about') {
      await expect(previewRoot.getByTestId('app-health-candidate')).toHaveCount(0)
      await expect(content.getByTestId('settings-candidate-about-health-status-badge')).toBeVisible()
    }
    previewSignatures[section] = await captureSectionSignature(content)
  }

  for (const section of SECTIONS) {
    expect(previewSignatures[section], `分区 ${section} 与正式设置结构不一致`).toEqual(formalSignatures[section])
  }

  // 验证条件显示同步：外观自定义图标/隐藏壁纸、伙伴静默隐藏勿扰、关于开发者模式显示技术细节
  await selectSettingsSection(previewRoot, 'settings-candidate', 'appearance', 1280)
  await expect(previewRoot.getByTestId('settings-candidate-settings-app-icon-reset')).toHaveCount(0)
  await previewRoot.getByTestId('settings-candidate-settings-app-icon-pick').click()
  await expect(previewRoot.getByTestId('settings-candidate-settings-app-icon-reset')).toBeVisible()
  await previewRoot.getByTestId('settings-candidate-settings-switch-chat-backdrop').click()
  await expect(previewRoot.getByTestId('settings-candidate-settings-range-chat-backdrop-opacity')).toHaveCount(0)

  await selectSettingsSection(previewRoot, 'settings-candidate', 'companion', 1280)
  await previewRoot.getByTestId('settings-candidate-settings-proactive-mode-silent').click()
  await expect(previewRoot.getByLabel('勿扰开始', { exact: true })).toHaveCount(0)

  await selectSettingsSection(previewRoot, 'settings-candidate', 'about', 1280)
  await expect(previewRoot.getByTestId('settings-candidate-about-health-open-debug')).toHaveCount(0)
  await previewRoot.getByTestId('settings-candidate-settings-developer-mode').click()
  await expect(previewRoot.getByTestId('settings-candidate-about-health-open-debug')).toBeVisible()
})

test('Playground 设置九区与独立实验入口严格隔离：零真实副作用、零外链、零存储写入，退出不影响正式环境', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 })
  await page.addInitScript(() => {
    localStorage.setItem('theme', 'porcelain-blue')
    localStorage.setItem('uiFontScale', 'md')
    const log = {
      electronCalls: [] as string[],
      openCalls: [] as string[],
      clipboardCalls: [] as string[],
      fetchCalls: [] as string[],
      storageWrites: [] as Array<{ key: string; value: string }>,
    }
    const w = window as unknown as Record<string, unknown>
    w.__isolationSpy = log
    w.__isolationArmed = false

    const origSetItem = Storage.prototype.setItem
    Storage.prototype.setItem = function patchedSetItem(key: string, value: string) {
      if (w.__isolationArmed && key !== 'playground.active-tab') {
        log.storageWrites.push({ key, value })
      }
      return origSetItem.call(this, key, value)
    }

    const origOpen = window.open
    window.open = function patchedOpen(...args: Parameters<typeof window.open>) {
      if (w.__isolationArmed) {
        log.openCalls.push(String(args[0] ?? ''))
        return null
      }
      return origOpen.apply(window, args)
    }

    const origFetch = window.fetch
    window.fetch = function patchedFetch(input: RequestInfo | URL, init?: RequestInit) {
      if (w.__isolationArmed) {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (!url.startsWith('http://127.0.0.1:5174') && !url.startsWith('http://localhost:5174')) {
          log.fetchCalls.push(url)
        }
      }
      return origFetch.call(window, input, init)
    }

    try {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            if (w.__isolationArmed) log.clipboardCalls.push(text)
          },
        },
      })
    } catch { /* ignore */ }

    const createRecorderProxy = (prefix: string): unknown => new Proxy({}, {
      get(_target, prop: string) {
        const path = `${prefix}.${prop}`
        if (prop.startsWith('on')) return () => () => {}
        return (..._args: unknown[]) => {
          if (w.__isolationArmed) log.electronCalls.push(path)
          return Promise.resolve(undefined)
        }
      },
    })
    // 仅在 armed 后通过 Proxy 捕获任何对 electronAPI 命名空间的非法调用
    w.__armElectronProxy = () => {
      w.electronAPI = new Proxy({}, {
        get(_t, ns: string) {
          return createRecorderProxy(ns)
        },
      })
      w.__isolationArmed = true
    }
    w.__disarmElectronProxy = () => {
      w.__isolationArmed = false
      w.electronAPI = undefined
    }
  })

  await page.goto('/')
  await page.getByTestId('navigation-rail').getByRole('button', { name: 'Playground', exact: true }).click()
  // 设置首屏挂载也可能发起读取。进入展厅后、点击设置前启用探针，覆盖首次渲染且排除应用启动请求。
  await page.evaluate(() => {
    (window as unknown as { __armElectronProxy: () => void }).__armElectronProxy()
  })

  await page.getByTestId('playground-nav').getByRole('button', { name: '设置', exact: true }).click()
  const preview = page.getByTestId('settings-candidate')
  await expect(preview).toBeVisible()

  // 1. 外观：切主题、字号、换图标、改托盘与发送快捷键
  await preview.getByTestId('settings-candidate-theme-yao-stone').click()
  await preview.getByTestId('settings-candidate-font-lg').click()
  await preview.getByTestId('settings-candidate-settings-app-icon-pick').click()
  await preview.getByTestId('settings-candidate-settings-send-shortcut-ctrl-enter').click()
  await preview.getByTestId('settings-candidate-settings-switch-close-to-tray').click()

  // 2. 伙伴：切保存失败并重试 + 打开角色架切换角色并返回
  await selectSettingsSection(preview, 'settings-candidate', 'companion', 1280)
  await page.getByTestId('settings-candidate-controls').getByRole('tab', { name: '保存失败', exact: true }).click()
  await preview.getByRole('button', { name: '重试保存', exact: true }).click()
  await preview.getByTestId('settings-candidate-open-role-shelf').click()
  const roleShelf = preview.getByTestId('settings-candidate-role-shelf')
  await expect(roleShelf).toBeVisible()
  await roleShelf.getByTestId('settings-candidate-role-pack-export-btn').click()
  await roleShelf.getByRole('button', { name: '关闭角色架', exact: true }).click()
  await expect(roleShelf).toHaveCount(0)

  // 3. 模型：空态点外链不跳走 + 多连接测试 + 联网搜索保存/测试
  await selectSettingsSection(preview, 'settings-candidate', 'model', 1280)
  await page.getByTestId('settings-candidate-controls').getByTestId('settings-candidate-model-state-empty').click()
  await preview.getByRole('link', { name: '获取 Key ↗' }).click()
  await expect(preview.getByText(/预览模式不打开外部链接/)).toBeVisible()
  await page.getByTestId('settings-candidate-controls').getByTestId('settings-candidate-model-state-two').click()
  await preview.getByTestId('settings-candidate-model-advanced-toggle').click()
  await preview.getByTestId('settings-candidate-model-test').click()
  await expect(preview.getByTestId('settings-candidate-model-status')).toContainText('连接测试通过')
  await preview.getByTestId('web-search-test-btn').click()
  await expect(preview.getByTestId('web-search-test-result')).toContainText('搜索正常')

  // 4. 记忆：切加载中 / 读取失败并点重新读取
  await selectSettingsSection(preview, 'settings-candidate', 'memory', 1280)
  await page.getByTestId('settings-candidate-controls').getByRole('tab', { name: '读取失败', exact: true }).click()
  await preview.getByRole('button', { name: '重新读取', exact: true }).click()
  await expect(preview.getByTestId('memory-list-scroll')).toContainText('正在做一款人格化桌面 Agent')

  // 5. Skills：点页头刷新、进详情并返回
  await selectSettingsSection(preview, 'settings-candidate', 'skills', 1280)
  await preview.getByTestId('settings-candidate-skills-refresh').click()
  await page.getByTestId('settings-candidate-controls').getByRole('tab', { name: '详情', exact: true }).click()
  await expect(preview.getByTestId('settings-candidate-skill-detail')).toBeVisible()
  await expect(preview.getByTestId('settings-candidate-skills-refresh')).toHaveCount(0)
  await preview.getByTestId('settings-candidate-skill-back').click()
  await expect(preview.getByTestId('settings-candidate-skills-refresh')).toBeVisible()

  // 6. MCP：点页头添加连接、取消、切多服务并删除一项
  await selectSettingsSection(preview, 'settings-candidate', 'mcp', 1280)
  await preview.getByTestId('settings-candidate-mcp-add').click()
  await expect(preview.getByTestId('mcp-connection-form')).toBeVisible()
  await preview.getByRole('button', { name: '取消', exact: true }).click()
  await page.getByTestId('settings-candidate-controls').getByRole('tab', { name: '2 个 MCP', exact: true }).click()
  await preview.getByRole('button', { name: '删除文档服务', exact: true }).click()
  await expect(preview.getByTestId('settings-candidate-mcp-server-docs')).toHaveCount(0)

  // 7. 数据：导出、打开目录、确认清理缓存
  await selectSettingsSection(preview, 'settings-candidate', 'data', 1280)
  await preview.getByTestId('settings-candidate-export').click()
  await preview.getByTestId('settings-candidate-open-data-dir').click()
  await preview.getByTestId('settings-candidate-clear-cache-btn').click()
  await preview.getByTestId('settings-candidate-confirm-clear-cache-btn').click()
  await expect(preview.getByText(/清理完成/)).toBeVisible()

  // 8. 关于：检查更新、复制诊断、提 Issue、打开报告弹窗并点复制与打开草稿
  await selectSettingsSection(preview, 'settings-candidate', 'about', 1280)
  await preview.getByTestId('settings-candidate-about-check-update').click()
  await preview.getByTestId('settings-candidate-about-copy-diagnostics').click()
  await preview.getByTestId('settings-candidate-about-report-issue').click()
  await preview.getByTestId('settings-candidate-about-health-open-preview').click()
  const modal = page.getByTestId('app-health-preview-modal')
  await expect(modal).toBeVisible()
  await modal.getByTestId('app-health-preview-copy').click()
  await modal.getByTestId('app-health-preview-open-github').click()
  await page.keyboard.press('Escape')
  await expect(modal).toHaveCount(0)

  // 9. 独立实验入口：对话显示实验与卡顿诊断场景同样零副作用
  await page.getByTestId('settings-experience-mode-chat-display').click()
  await expect(page.getByTestId('chat-display-candidate')).toBeVisible()
  await page.getByTestId('settings-experience-mode-app-health').click()
  await expect(page.getByTestId('app-health-candidate')).toBeVisible()

  const spy = await page.evaluate(() => {
    const w = window as unknown as {
      __isolationSpy: {
        electronCalls: string[]
        openCalls: string[]
        clipboardCalls: string[]
        fetchCalls: string[]
        storageWrites: Array<{ key: string; value: string }>
      }
      __disarmElectronProxy: () => void
    }
    const snapshot = structuredClone(w.__isolationSpy)
    w.__disarmElectronProxy()
    return {
      ...snapshot,
      themeAfter: localStorage.getItem('theme'),
      fontScaleStorageAfter: localStorage.getItem('uiFontScale'),
      fontScaleDomAfter: document.documentElement.dataset.fontScale ?? '',
    }
  })

  expect(spy.electronCalls).toEqual([])
  expect(spy.openCalls).toEqual([])
  expect(spy.clipboardCalls).toEqual([])
  expect(spy.fetchCalls).toEqual([])
  expect(spy.storageWrites).toEqual([])
  expect(spy.themeAfter).toBe('porcelain-blue')
  expect(spy.fontScaleStorageAfter).toBe('md')
  expect(spy.fontScaleDomAfter).not.toBe('lg')

  // 退出 Playground 返回正式设置确认未受污染
  await page.getByTestId('playground-back').click()
  await page.getByTestId('navigation-rail').getByRole('button', { name: '设置', exact: true }).click()
  const formal = page.getByTestId('settings-panel')
  await expect(formal.getByTestId('settings-theme-porcelain-blue')).toHaveAttribute('aria-pressed', 'true')
  await expect(formal.getByTestId('settings-font-md')).toHaveAttribute('aria-pressed', 'true')
})

test('正式设置页自动保存及失败恢复回归', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 })
  await installControlledFormalElectronStub(page, { failNextSet: true })
  await page.goto('/')
  await page.getByTestId('navigation-rail').getByRole('button', { name: '设置', exact: true }).click()
  const formal = page.getByTestId('settings-panel')
  await expect(formal).toBeVisible()

  // 切到伙伴页并修改回答方式触发自动保存（此时 mock 强制失败）
  await formal.getByTestId('settings-nav-companion').click()
  await formal.getByRole('button', { name: /极简直给/ }).click()
  await expect(formal.getByTestId('settings-save-status')).toContainText('修改尚未保存，请重试', { timeout: 3000 })

  // 恢复保存能力并点击重试保存，草稿保留且成功落盘
  await page.evaluate(() => {
    (window as unknown as { __setFormalFailNextSet: (flag: boolean) => void }).__setFormalFailNextSet(false)
  })
  await formal.getByRole('button', { name: '重试保存', exact: true }).click()
  await expect(formal.getByTestId('settings-save-status')).not.toContainText('修改尚未保存')

  const log = await page.evaluate(() => (window as unknown as { __formalSettingsSetLog: Array<{ key: string; value: string; failed: boolean }> }).__formalSettingsSetLog)
  expect(log.some((entry) => entry.key === 'userExpertiseLevel' && entry.value === 'expert' && entry.failed)).toBe(true)
  expect(log.some((entry) => entry.key === 'userExpertiseLevel' && entry.value === 'expert' && !entry.failed)).toBe(true)

  // 返回聊天正常放行
  await formal.getByTestId('settings-back').click()
  await expect(formal).toHaveCount(0)
})

for (const [theme, width, height] of [
  ['porcelain-blue', 1280, 860],
  ['yao-stone', 1280, 860],
  ['porcelain-blue', 746, 720],
  ['yao-stone', 746, 720],
] as const) {
  test(`九区同源明暗宽窄截图与无溢出键盘验收 ${theme} ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height })
    await page.addInitScript((selectedTheme) => localStorage.setItem('theme', selectedTheme), theme)
    await page.goto('/')
    await page.getByTestId('navigation-rail').getByRole('button', { name: 'Playground', exact: true }).click()
    await page.getByTestId('playground-nav').getByRole('button', { name: '设置', exact: true }).click()

    const preview = page.getByTestId('settings-candidate')
    await preview.getByTestId(`settings-candidate-theme-${theme}`).click()

    for (const section of SECTIONS) {
      await selectSettingsSection(preview, 'settings-candidate', section, width)
      const panel = preview.getByTestId('settings-candidate-content')
      await expect(panel.locator(':scope > header h2')).toBeVisible()
      const overflow = await panel.evaluate((el) => el.scrollWidth > el.clientWidth + 1)
      expect(overflow, `${theme} ${width} 分区 ${section} 发生横向溢出`).toBe(false)
      if (['appearance', 'model', 'data', 'about'].includes(section)) {
        const shotPath = `var/verification/settings-preview-parity/parity-${theme}-${width}-${section}.png`
        await preview.screenshot({ path: shotPath })
        await info.attach(`parity-${theme}-${width}-${section}.png`, { path: shotPath, contentType: 'image/png' })
      }
    }

    // 键盘切换检验：聚焦导航项通过 Enter 回到外观页
    const targetNav = width >= 768
      ? preview.getByTestId('settings-candidate-nav-appearance')
      : preview.getByTestId('settings-candidate-mobile-nav').getByRole('tab').first()
    await targetNav.focus()
    await page.keyboard.press('Enter')
    await expect(preview.getByTestId('settings-candidate-section-appearance')).toBeVisible()
  })
}
