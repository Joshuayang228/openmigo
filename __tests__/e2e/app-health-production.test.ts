/**
 * 应用卡顿诊断与伙伴反馈：正式 UI 生产回流 E2E 验收测试。
 *
 * 背景：P1 回流后，设置关于页双开关、真实冻结预览确认弹窗、伙伴独立卡顿轻提示、
 *       `app_diagnostics` 首次审批本地查看入口与 Debug 系统页技术细节均走正式 IPC 路径。
 * 设计意图：通过受控 `window.electronAPI` 替身验证正式入口、明暗主题、窄宽无溢出、
 *           过期重预览、打开失败手动复制、取消零外发、不改写消息流、拒绝切角残留及只读 Debug。
 * 关键约束：绝不创建真实 GitHub Issue，绝不发起付费模型调用。
 */

import { expect, test, type Page } from '@playwright/test'
import {
  APP_DIAGNOSTICS_FIRST_USE_CONSENT_NOTICE,
  APP_HEALTH_GITHUB_DISCLOSURE,
  APP_HEALTH_GITHUB_REPO,
  APP_HEALTH_LIMITS,
  formatPerformanceFeedbackMarkdown,
  type AppHealthProactiveReminderPayload,
  type AppHealthScope,
  type AppHealthSummary,
} from '../../src/shared/app-health'

function createSampleSummary(
  scope: AppHealthScope = 'last_5m',
  monitoringStatus: AppHealthSummary['monitoringStatus'] = 'active',
): AppHealthSummary {
  const isDisabled = monitoringStatus === 'disabled'
  return {
    schemaVersion: 1,
    scope,
    monitoringStatus,
    severity: isDisabled ? 'insufficient_data' : 'severe',
    relativeWindowSec: scope === 'last_10m' ? 600 : scope === 'last_2m' ? 120 : 300,
    appVersion: '0.1.12',
    osPlatform: 'darwin',
    osMajorVersion: '15',
    processArch: 'arm64',
    translationStatus: 'native',
    gpuCompositing: 'enabled',
    startupStage: 'ready',
    uncoveredStartupWindowMs: 420,
    processMetrics: isDisabled ? [] : [
      { category: 'browser', sampleCount: 12, cpuPercentP50: 1.5, cpuPercentP95: 4.2, cpuPercentMax: 6.1, memoryMiBP50: 145, memoryMiBP95: 156, memoryMiBMax: 160 },
      { category: 'renderer', sampleCount: 12, cpuPercentP50: 3.0, cpuPercentP95: 8.5, cpuPercentMax: 14.2, memoryMiBP50: 224, memoryMiBP95: 240, memoryMiBMax: 246 },
    ],
    mainEventLoop: isDisabled
      ? { lagP50Ms: null, lagP95Ms: null, lagMaxMs: null, blockingEventCount: 0 }
      : { lagP50Ms: 12, lagP95Ms: 140, lagMaxMs: 1_240, blockingEventCount: 2 },
    rendererMetrics: isDisabled
      ? {
          capabilityAvailable: false,
          longTaskCount: 0,
          longTaskP95Ms: null,
          longTaskMaxMs: null,
          inputDelayP50Ms: null,
          inputDelayP95Ms: null,
          inputDelayMaxMs: null,
          paintDelayP95Ms: null,
          blockingIncidentCount: 0,
          coldStartFirstClickMs: null,
        }
      : {
          capabilityAvailable: true,
          longTaskCount: 5,
          longTaskP95Ms: 1_120,
          longTaskMaxMs: 1_680,
          inputDelayP50Ms: 48,
          inputDelayP95Ms: 1_320,
          inputDelayMaxMs: 1_890,
          paintDelayP95Ms: 220,
          blockingIncidentCount: 3,
          coldStartFirstClickMs: 1_890,
        },
    ipcMetrics: isDisabled ? [] : [
      { category: 'session_io', count: 10, durationP50Ms: 14, durationP95Ms: 280, durationMaxMs: 440, slowCount: 2 },
    ],
    historyProjection: isDisabled
      ? { state: 'unavailable', windowSec: 300, llmRequestCount: 0, llmErrorCount: 0, llmDurationP50Ms: null, llmDurationP95Ms: null, toolCallCount: 0, toolErrorCount: 0, toolDurationP95Ms: null, compressCount: 0 }
      : { state: 'ready', windowSec: 300, llmRequestCount: 2, llmErrorCount: 0, llmDurationP50Ms: 1_200, llmDurationP95Ms: 1_800, toolCallCount: 1, toolErrorCount: 0, toolDurationP95Ms: 85, compressCount: 0 },
    memoryTrend: {
      status: isDisabled ? 'insufficient_data' : 'stable',
      comparableIdleWindows: isDisabled ? 0 : 6,
      firstMedianMiB: isDisabled ? null : 360,
      latestMedianMiB: isDisabled ? null : 368,
      deltaMiB: isDisabled ? null : 8,
      deltaPercent: isDisabled ? null : 2.2,
    },
    diagnosis: isDisabled
      ? {
          observedFacts: [{ code: 'monitoring_disabled' }],
          possibleCauses: [{ code: 'insufficient_evidence_to_locate', relation: 'suspected', confidence: 'low' }],
          missingEvidence: ['monitoring_paused_or_disabled'],
          suggestions: ['enable_monitoring_to_diagnose'],
        }
      : {
          observedFacts: [
            { code: 'renderer_input_blocking_observed', count: 3, durationMs: 1_890 },
            { code: 'main_loop_blocking_observed', count: 2, durationMs: 1_240 },
          ],
          possibleCauses: [
            { code: 'renderer_main_thread_busy', relation: 'correlated', confidence: 'medium' },
            { code: 'main_thread_contention', relation: 'correlated', confidence: 'medium' },
          ],
          missingEvidence: ['early_startup_gap'],
          suggestions: ['share_sanitized_github_report'],
        },
    bufferStats: {
      usedBytes: isDisabled ? 0 : 24_576,
      maxBytes: APP_HEALTH_LIMITS.maxRingBufferBytes,
      sampleCount: isDisabled ? 0 : 32,
      evictedCount: 0,
      sampleIntervalMs: APP_HEALTH_LIMITS.defaultProcessSampleIntervalMs,
    },
  }
}

async function installHealthProductionStub(page: Page, theme: string) {
  const activeSummary = createSampleSummary('last_5m', 'active')
  const disabledSummary = createSampleSummary('last_5m', 'disabled')
  const sampleMarkdown = formatPerformanceFeedbackMarkdown(activeSummary)

  await page.addInitScript(({ theme, activeSummary, disabledSummary, sampleMarkdown, repo, disclosure, privacyNotice }) => {
    localStorage.setItem('theme', theme)
    const noop = () => {}
    const state = {
      settings: {
        llmApiKeyConfigured: 'true',
        llmConnectionReady: 'true',
        llmModel: 'e2e-model',
        executionMode: 'confirm-all',
        developerMode: 'true',
        pinnedSessions: '[]',
        appHealthMonitoringEnabled: 'true',
        appHealthProactiveTipsEnabled: 'true',
      } as Record<string, string>,
      settingsSetCalls: [] as Array<{ key: string; value: string }>,
      settingsSetFail: false,
      summaryCalls: [] as string[],
      summaryFail: false,
      samplesCleared: false,
      clearFail: false,
      clearCalls: 0,
      clipboardMode: 'ok' as 'ok' | 'fail',
      copiedTexts: [] as string[],
      previewSeq: 0,
      openDraftCalls: [] as Array<{ previewId: string; fingerprint: string }>,
      openDraftMode: 'opened_draft' as 'opened_draft' | 'expired' | 'open_failed',
      receiptCalls: [] as Array<{ attemptId: string; receiptToken: string; action: string }>,
      confirmResponses: [] as Array<{ requestId: string; approved: boolean }>,
      reminderListeners: [] as Array<(payload: AppHealthProactiveReminderPayload) => void>,
      chatEventListeners: [] as Array<(ev: { type: string; sessionId?: string }) => void>,
      confirmListeners: [] as Array<(req: { sessionId: string; requestId: string; name: string; args: Record<string, unknown> }) => void>,
    }

    ;(window as unknown as { __healthProdStub: typeof state }).__healthProdStub = state
    ;(window as unknown as { __emitHealthReminder: (p: AppHealthProactiveReminderPayload) => void }).__emitHealthReminder = (payload) => {
      for (const fn of state.reminderListeners) fn(payload)
    }
    try {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            if (state.clipboardMode === 'fail') throw new Error('clipboard denied')
            state.copiedTexts.push(text)
          },
        },
      })
    } catch {
      // ignore if environment restricts overriding navigator.clipboard
    }

    ;(window as unknown as { electronAPI: unknown }).electronAPI = {
      session: {
        list: async () => [],
        get: async () => ({ id: 'e2e-health-session', title: '新对话', createdAt: Date.now(), updatedAt: Date.now(), messages: [], roleId: 'lin' }),
        create: async () => ({ id: 'e2e-health-session', title: '新对话', createdAt: Date.now(), updatedAt: Date.now(), messages: [], roleId: 'lin' }),
        delete: async () => ({ success: true }),
        rename: async () => ({ success: true }),
        onFileChange: () => noop,
        listFileChanges: async () => [],
        getFileChangeDiff: async () => ({ diff: '' }),
        clearFileChanges: async () => ({ success: true }),
      },
      settings: {
        get: async () => ({ ...state.settings }),
        set: async (key: string, value: string) => {
          if (state.settingsSetFail) throw new Error('settings save failed')
          state.settings[key] = value
          state.settingsSetCalls.push({ key, value })
          return { success: true }
        },
        saveModelConfiguration: async () => {},
        getRuntimeSummary: async () => ({
          dailyUsed: 0,
          dailyBudget: 0,
          appVersion: '0.1.12',
          isPackaged: false,
          dataDir: '~/openmigo-e2e',
        }),
      },
      companion: {
        getActive: async () => ({ id: 'lin', name: '小林', description: '测试伙伴' }),
        listProtagonists: async () => [],
        getRoster: async () => ({ cast: [] }),
        getContacts: async () => ({ roleId: 'lin', people: [], relations: [], experiences: [] }),
        getAssets: async () => ({ roleId: 'lin', items: [] }),
        getMoments: async () => ({ roleId: 'lin', items: [] }),
        getTodayTimeline: async () => ({ roleId: 'lin', theme: '', currentSlotIndex: 0, slots: [] }),
        onTimelineUpdated: () => noop,
        catchupStatus: async () => ({ roleId: 'lin', presence: '' }),
      },
      project: {
        get: async () => null,
        list: async () => [],
      },
      tasks: { sync: async () => ({ active: [], pendingNotify: [] }), onEvent: () => noop },
      chat: {
        send: async (sessionId: string) => {
          setTimeout(() => {
            for (const fn of state.confirmListeners) {
              fn({
                sessionId,
                requestId: 'req-diag-1',
                name: 'app_diagnostics',
                args: { scope: 'last_5m', _privacyNotice: privacyNotice },
              })
            }
          }, 20)
        },
        onEvent: (cb: (ev: { type: string; sessionId?: string }) => void) => {
          state.chatEventListeners.push(cb)
          return () => { state.chatEventListeners = state.chatEventListeners.filter((item) => item !== cb) }
        },
        onConfirmRequest: (cb: (req: { sessionId: string; requestId: string; name: string; args: Record<string, unknown> }) => void) => {
          state.confirmListeners.push(cb)
          return () => { state.confirmListeners = state.confirmListeners.filter((item) => item !== cb) }
        },
        confirmResponse: (requestId: string, approved: boolean) => {
          state.confirmResponses.push({ requestId, approved })
          setTimeout(() => {
            for (const fn of state.chatEventListeners) fn({ type: 'done', sessionId: 'e2e-health-session' })
          }, 10)
        },
      },
      debug: {
        companionEvidenceScope: async () => ({ roles: [{ id: 'lin', name: '小林' }], activeRoleId: 'lin' }),
        modelContextAssets: async () => [],
        assetUsageQuery: async () => ({ records: [], total: 0 }),
        systemInfo: async () => ({
          appVersion: '0.1.12',
          platform: 'darwin',
          arch: 'arm64',
          electron: '42.0.0',
          node: '24.0.0',
          chrome: '136.0.0',
          uptime: 180,
          memoryUsage: { rss: 200 * 1048576, heapUsed: 80 * 1048576, heapTotal: 120 * 1048576 },
          settings: {
            model: 'e2e-model',
            baseUrl: 'https://api.example.com/v1',
            hasApiKey: true,
            executionMode: 'confirm-all',
            sandboxMode: 'workspace-write',
            sessionTokenBudget: 0,
            dailyTokenBudget: 0,
            activeRoleId: 'lin',
            hasCustomPrompt: false,
          },
          toolCount: 12,
          skills: { total: 2 },
          permissionRules: { enabled: 0, total: 0 },
          mcp: [],
        }),
        tools: async () => [],
        traces: async () => ({ spans: [], callerStats: {} }),
        llmLogs: async () => ({ records: [], total: 0 }),
        llmLogsQuery: async () => ({ records: [], total: 0 }),
      },
      mcp: {},
      health: {
        reportRendererMetrics: async () => ({ accepted: true }),
        getSummary: async (scope: AppHealthScope = 'last_5m') => {
          state.summaryCalls.push(scope)
          if (state.summaryFail) throw new Error('summary unavailable')
          const base = state.settings.appHealthMonitoringEnabled === 'false' ? disabledSummary : activeSummary
          return {
            ...base,
            scope,
            bufferStats: state.samplesCleared
              ? { ...base.bufferStats, usedBytes: 0, sampleCount: 0 }
              : base.bufferStats,
          }
        },
        prepareFeedbackPreview: async (scope: AppHealthScope = 'last_5m') => {
          state.previewSeq += 1
          const summary = { ...activeSummary, scope }
          return {
            previewId: `hpv_e2e_preview_${String(state.previewSeq).padStart(4, '0')}`,
            fingerprint: `abcdef0123456789abcdef01234567${String(state.previewSeq).padStart(2, '0')}`,
            generatedAt: Date.now(),
            expiresAt: Date.now() + 300_000,
            targetRepo: repo,
            disclosure,
            summary,
            markdown: sampleMarkdown,
            githubUrl: `https://github.com/${repo}/issues/new?title=test`,
            urlTooLong: false,
          }
        },
        openFeedbackDraft: async (input: { previewId: string; fingerprint: string }) => {
          state.openDraftCalls.push(input)
          if (state.openDraftMode === 'expired') {
            return {
              ok: false,
              opened: false,
              status: 'expired',
              message: '当前性能报告预览已过期，为确保发送内容准确，请重新生成预览。',
              fallbackCopyAvailable: true,
            }
          }
          if (state.openDraftMode === 'open_failed') {
            return {
              ok: false,
              opened: false,
              status: 'open_failed',
              message: '无法在系统浏览器打开 GitHub 草稿页，可先复制脱敏报告手动提交；尚未提交。',
              fallbackCopyAvailable: true,
            }
          }
          return {
            ok: true,
            opened: true,
            status: 'opened_draft',
            message: '已在系统浏览器打开 GitHub Issue 草稿页（尚未提交，请在页面核对后手动提交）。',
            fallbackCopyAvailable: true,
          }
        },
        clearSamples: async () => {
          if (state.clearFail) throw new Error('clear failed')
          state.clearCalls += 1
          state.samplesCleared = true
          return { ok: true }
        },
        acknowledgeReminder: async (receipt: { attemptId: string; receiptToken: string; action: string }) => {
          state.receiptCalls.push(receipt)
          return { accepted: true }
        },
        onProactiveReminder: (cb: (payload: AppHealthProactiveReminderPayload) => void) => {
          state.reminderListeners.push(cb)
          return () => { state.reminderListeners = state.reminderListeners.filter((item) => item !== cb) }
        },
      },
    }
  }, {
    theme,
    activeSummary,
    disabledSummary,
    sampleMarkdown,
    repo: APP_HEALTH_GITHUB_REPO,
    disclosure: APP_HEALTH_GITHUB_DISCLOSURE,
    privacyNotice: APP_DIAGNOSTICS_FIRST_USE_CONSENT_NOTICE,
  })
}

for (const [theme, width] of [['porcelain-blue', 1200], ['yao-stone', 760]] as const) {
  test(`应用卡顿诊断正式 UI 回流全链路 ${theme} ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 920 })
    await installHealthProductionStub(page, theme)
    await page.goto('/')

    // 1. 伙伴独立卡顿轻提示：忽略非当前角色、自然简短文案保留真实伙伴名与指标、窄屏上下排布、正常呈现发 presented 回执、不改写聊天消息流
    await page.evaluate(() => {
      ;(window as unknown as { __emitHealthReminder: (p: AppHealthProactiveReminderPayload) => void }).__emitHealthReminder({
        attemptId: 'health-other-role-01',
        receiptToken: 'tok-other-role-01',
        roleId: 'other-role',
        severity: 'severe',
        incidentCount: 3,
        windowSec: 60,
        maxBlockingMs: 1400,
        headline: '不应展示的跨角色提醒',
        factSummary: '不应出现',
        createdAt: Date.now(),
      })
    })
    await expect(page.getByTestId('app-health-proactive-banner')).toHaveCount(0)

    await page.evaluate(() => {
      ;(window as unknown as { __emitHealthReminder: (p: AppHealthProactiveReminderPayload) => void }).__emitHealthReminder({
        attemptId: 'health-lin-attempt-01',
        receiptToken: 'tok-lin-receipt-01',
        roleId: 'lin',
        severity: 'severe',
        incidentCount: 3,
        windowSec: 60,
        maxBlockingMs: 1890,
        headline: '刚才界面有点卡顿，我已经记下了这段本地性能摘要。',
        factSummary: '最近 60 秒前台出现 3 次独立 1 秒以上阻塞（峰值约 1890 ms），仅保存在本地内存，你可以查看脱敏报告或忽略。',
        createdAt: Date.now(),
      })
    })
    const banner = page.getByTestId('app-health-proactive-banner')
    await expect(banner).toBeVisible()
    await expect(banner).toContainText('小林：刚才卡了 3 次')
    await expect(banner).toContainText('1.9 秒')
    expect(await banner.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    if (width < 1024) {
      const textBox = await banner.getByTestId('app-health-banner-text').boundingBox()
      const actionsBox = await banner.getByTestId('app-health-banner-actions').boundingBox()
      expect(textBox && actionsBox && actionsBox.y >= textBox.y + textBox.height - 2).toBe(true)
    }
    await banner.screenshot({ path: info.outputPath(`formal-health-banner-${theme}-${width}.png`) })
    // 独立于消息流：chat-messages 内不存在该提醒元素
    await expect(page.getByTestId('chat-messages').getByTestId('app-health-proactive-banner')).toHaveCount(0)
    await expect.poll(async () => page.evaluate(() => (window as unknown as { __healthProdStub: { receiptCalls: Array<{ action: string }> } }).__healthProdStub.receiptCalls.map((r) => r.action)))
      .toContain('presented')

    // 点击「查看报告」→ 回传 opened_report 并打开真实冻结预览弹窗（常驻隐私披露 + 无多余状态条 + 人话结论优先 + 原文单层滚动）
    await banner.getByTestId('app-health-banner-open-preview').click()
    await expect(banner).toHaveCount(0)
    const modal = page.getByTestId('app-health-preview-modal')
    await expect(modal).toBeVisible()
    await expect(modal.getByTestId('app-health-preview-disclosure')).toContainText('GitHub')
    await expect(modal.getByTestId('app-health-preview-disclosure')).toContainText('应用不会自动提交')
    await expect(modal.locator('[role="status"], [role="alert"]')).toHaveCount(0)
    // 可外发时点击复制：仅 1 条状态提示，且常驻隐私外发披露不被替换
    await modal.getByTestId('app-health-preview-copy').click()
    await expect(modal.getByTestId('app-health-modal-status')).toContainText('已复制完整脱敏报告')
    await expect(modal.getByTestId('app-health-preview-disclosure')).toBeVisible()
    await expect(modal.locator('[role="status"], [role="alert"]')).toHaveCount(1)
    await expect(modal.getByTestId('app-health-preview-plain-summary')).toContainText('近期出现 3 次明显界面卡顿')
    await expect(modal.getByTestId('app-health-preview-plain-summary')).toContainText('建议优先尝试')
    await expect(modal.getByTestId('app-health-preview-markdown')).toHaveCount(0)
    await modal.getByTestId('app-health-preview-raw-toggle').click()
    const rawPre = modal.getByTestId('app-health-preview-markdown')
    await expect(rawPre).toContainText('OpenMigo 性能诊断报告')
    expect(await rawPre.evaluate((el) => getComputedStyle(el).overflowY)).toBe('visible')
    // Escape 取消绝不调用 openFeedbackDraft
    await page.keyboard.press('Escape')
    await expect(modal).toHaveCount(0)
    expect(await page.evaluate(() => (window as unknown as { __healthProdStub: { openDraftCalls: unknown[] } }).__healthProdStub.openDraftCalls.length)).toBe(0)

    // 再发一次验证「今日不再提醒」回传 dismissed
    await page.evaluate(() => {
      ;(window as unknown as { __emitHealthReminder: (p: AppHealthProactiveReminderPayload) => void }).__emitHealthReminder({
        attemptId: 'health-lin-attempt-02',
        receiptToken: 'tok-lin-receipt-02',
        roleId: 'lin',
        severity: 'severe',
        incidentCount: 3,
        windowSec: 60,
        maxBlockingMs: 1500,
        headline: '刚才界面有点卡顿。',
        factSummary: '本地摘要已记录。',
        createdAt: Date.now(),
      })
    })
    await page.getByTestId('app-health-banner-dismiss').click()
    await expect.poll(async () => page.evaluate(() => (window as unknown as { __healthProdStub: { receiptCalls: Array<{ action: string }> } }).__healthProdStub.receiptCalls.map((r) => r.action)))
      .toEqual(['presented', 'opened_report', 'presented', 'dismissed'])

    // 2. app_diagnostics 首次审批弹窗：完整隐私披露 + 调用参数 JSON 默认折叠并剥离 _privacyNotice + 本地查看直接拒绝发给模型并打开本地预览
    const chatInput = page.locator('textarea:visible').first()
    await chatInput.fill('刚才界面好卡，发生了什么')
    await chatInput.press('Enter')
    const confirmCard = page.getByTestId('permission-confirm-card')
    await expect(confirmCard).toBeVisible()
    await expect(confirmCard).toContainText('最近 5 分钟的脱敏性能摘要')
    await expect(confirmCard.getByTestId('permission-confirm-privacy-notice')).toContainText('随本次对话历史保存在本地')
    await expect(confirmCard.getByTestId('permission-confirm-json')).toHaveCount(0)
    await confirmCard.screenshot({ path: info.outputPath(`formal-health-confirm-${theme}-${width}.png`) })
    await confirmCard.getByTestId('permission-confirm-json-toggle').click()
    await expect(confirmCard.getByTestId('permission-confirm-json')).toContainText('"scope": "last_5m"')
    await expect(confirmCard.getByTestId('permission-confirm-json')).not.toContainText('_privacyNotice')
    await confirmCard.getByTestId('permission-confirm-view-local').click()
    await expect(confirmCard).toHaveCount(0)
    expect(await page.evaluate(() => (window as unknown as { __healthProdStub: { confirmResponses: Array<{ requestId: string; approved: boolean }> } }).__healthProdStub.confirmResponses))
      .toEqual([{ requestId: 'req-diag-1', approved: false }])
    await expect(modal).toBeVisible()
    await modal.getByTestId('app-health-preview-cancel').click()
    await expect(modal).toHaveCount(0)

    // 3. 正式 Settings -> 关于 OpenMigo：设置简明并分离清空、不含 Playground 切换器
    await page.getByTestId('navigation-rail').getByRole('button', { name: '设置', exact: true }).click()
    const settingsPanel = page.getByTestId('settings-panel')
    await (width >= 768
      ? settingsPanel.getByTestId('settings-nav-about')
      : settingsPanel.getByTestId('settings-mobile-nav').getByRole('tab').last()
    ).click()

    const healthCard = settingsPanel.getByTestId('about-health-card')
    await expect(healthCard).toBeVisible()
    await expect(healthCard.locator('[data-playground-switcher]')).toHaveCount(0)
    expect(await healthCard.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    const openBtnBox = await healthCard.getByTestId('about-health-open-preview').boundingBox()
    const clearRowBox = await healthCard.getByTestId('about-health-clear-row').boundingBox()
    expect(openBtnBox && clearRowBox && clearRowBox.y >= openBtnBox.y + openBtnBox.height - 1).toBe(true)
    await healthCard.screenshot({ path: info.outputPath(`formal-health-settings-${theme}-${width}.png`) })

    // 4. 640×400 极窄矮屏正式弹窗验收：无重复过期标题 + 常驻隐私披露不被替换 + 过期复制成功/失败均可见 + 单一状态槽 + 零悬浮 Toast + 底栏不裁切
    await page.setViewportSize({ width: 640, height: 400 })
    await healthCard.getByTestId('about-health-open-preview').click()
    await expect(modal).toBeVisible()
    // 过期态：顶栏不重复“已过期”，单一状态提示，零 Toast 堆叠，底栏不裁切
    await page.evaluate(() => { (window as unknown as { __healthProdStub: { openDraftMode: string } }).__healthProdStub.openDraftMode = 'expired' })
    await modal.getByTestId('app-health-preview-open-github').click()
    await expect(modal.getByTestId('app-health-preview-open-github')).toBeDisabled()
    await expect(modal.getByTestId('app-health-preview-header')).not.toContainText('已过期')
    await expect(modal.getByTestId('app-health-modal-status')).toContainText('已过期')
    await expect(modal.locator('[role="status"], [role="alert"]')).toHaveCount(1)
    await expect(page.getByRole('button', { name: '关闭通知' })).toHaveCount(0)
    const expiredFooterBox = await modal.getByTestId('app-health-preview-footer').boundingBox()
    expect(expiredFooterBox && expiredFooterBox.y + expiredFooterBox.height <= 400.5).toBe(true)
    expect(await modal.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.screenshot({ path: info.outputPath(`formal-health-modal-640x400-expired-${theme}.png`) })

    // 过期后复制成功与复制失败均在单一状态槽清晰可见，且不误报「已提交」
    await page.evaluate(() => { (window as unknown as { __healthProdStub: { clipboardMode: string } }).__healthProdStub.clipboardMode = 'ok' })
    await modal.getByTestId('app-health-preview-copy').click()
    await expect(modal.getByTestId('app-health-modal-status')).toContainText('已复制完整脱敏报告')
    await expect(modal.getByTestId('app-health-modal-status')).toContainText('当前预览已过期')
    await expect(modal.getByTestId('app-health-modal-status')).toContainText('尚未提交')
    await expect(modal.getByTestId('app-health-modal-status')).not.toContainText('已提交')
    await expect(modal.locator('[role="status"], [role="alert"]')).toHaveCount(1)
    await expect(modal.getByTestId('app-health-preview-open-github')).toBeDisabled()

    await page.evaluate(() => { (window as unknown as { __healthProdStub: { clipboardMode: string } }).__healthProdStub.clipboardMode = 'fail' })
    await modal.getByTestId('app-health-preview-copy').click()
    await expect(modal.getByTestId('app-health-modal-status')).toContainText('剪贴板暂不可用')
    await expect(modal.getByTestId('app-health-modal-status')).toContainText('当前预览已过期')
    await expect(modal.getByTestId('app-health-modal-status')).not.toContainText('已提交')
    await expect(modal.locator('[role="status"], [role="alert"]')).toHaveCount(1)
    await page.evaluate(() => { (window as unknown as { __healthProdStub: { clipboardMode: string } }).__healthProdStub.clipboardMode = 'ok' })

    // 重新生成预览后验证 open_failed（640×400）：失败提示不替换常驻隐私外发披露，单一状态，零 Toast，底栏完整可见
    await modal.getByTestId('app-health-preview-refresh').click()
    await expect(modal.getByTestId('app-health-preview-open-github')).toBeEnabled()
    await page.evaluate(() => { (window as unknown as { __healthProdStub: { openDraftMode: string } }).__healthProdStub.openDraftMode = 'open_failed' })
    await modal.getByTestId('app-health-preview-open-github').click()
    await expect(modal.getByTestId('app-health-preview-disclosure')).toBeVisible()
    await expect(modal.getByTestId('app-health-preview-disclosure')).toContainText('GitHub')
    await expect(modal.getByTestId('app-health-modal-status')).toContainText('尚未提交')
    await expect(modal.locator('[role="status"], [role="alert"]')).toHaveCount(1)
    await expect(page.getByRole('button', { name: '关闭通知' })).toHaveCount(0)
    const failedFooterBox = await modal.getByTestId('app-health-preview-footer').boundingBox()
    expect(failedFooterBox && failedFooterBox.y + failedFooterBox.height <= 400.5).toBe(true)
    await page.screenshot({ path: info.outputPath(`formal-health-modal-640x400-open-failed-${theme}.png`) })

    // 正常 opened_draft：只说尚未提交、隐私披露仍可见、单一状态槽、零 Toast 堆叠
    await page.evaluate(() => { (window as unknown as { __healthProdStub: { openDraftMode: string } }).__healthProdStub.openDraftMode = 'opened_draft' })
    await modal.getByTestId('app-health-preview-open-github').click()
    await expect(modal.getByTestId('app-health-preview-disclosure')).toBeVisible()
    await expect(modal.getByTestId('app-health-modal-status')).toContainText('尚未提交')
    await expect(modal.locator('[role="status"], [role="alert"]')).toHaveCount(1)
    await expect(page.getByRole('button', { name: '关闭通知' })).toHaveCount(0)
    await modal.getByTestId('app-health-preview-cancel').click()
    await expect(modal).toHaveCount(0)

    await page.setViewportSize({ width, height: 920 })

    // 清除记录 & 连续切换开关：无成功 Toast 堆叠（以记录数/按钮与开关自身状态反馈），但失败仍保留错误反馈
    await expect(healthCard.getByTestId('about-health-clear-row')).toContainText('32 条记录')
    await healthCard.getByTestId('about-health-clear-samples').click()
    expect(await page.evaluate(() => (window as unknown as { __healthProdStub: { clearCalls: number } }).__healthProdStub.clearCalls)).toBe(1)
    await expect(healthCard.getByTestId('about-health-clear-row')).toContainText('暂无记录')
    await expect(healthCard.getByTestId('about-health-clear-samples')).toBeDisabled()
    await expect(page.getByRole('button', { name: '关闭通知' })).toHaveCount(0)

    await healthCard.getByTestId('settings-app-health-proactive').click()
    await expect(healthCard.getByTestId('settings-app-health-proactive')).toHaveAttribute('aria-checked', 'false')
    await healthCard.getByTestId('settings-app-health-proactive').click()
    await expect(healthCard.getByTestId('settings-app-health-proactive')).toHaveAttribute('aria-checked', 'true')
    await healthCard.getByTestId('settings-app-health-monitoring').click()
    await expect(healthCard.getByTestId('about-health-open-preview')).toBeDisabled()
    await expect(healthCard.getByTestId('about-health-status-badge')).toContainText('已关闭')
    await healthCard.getByTestId('settings-app-health-monitoring').click()
    await expect(healthCard.getByTestId('settings-app-health-monitoring')).toHaveAttribute('aria-checked', 'true')
    // 连续多次切换与清理后零成功 Toast 堆叠
    await expect(page.getByRole('button', { name: '关闭通知' })).toHaveCount(0)

    // 保存失败时仍保留明确错误 Toast 反馈
    await page.evaluate(() => { (window as unknown as { __healthProdStub: { settingsSetFail: boolean } }).__healthProdStub.settingsSetFail = true })
    await healthCard.getByTestId('settings-app-health-proactive').click()
    await expect(page.getByRole('button', { name: '关闭通知' })).toHaveCount(1)
    await expect(page.getByText('性能监测设置保存失败，请重试')).toBeVisible()
    await page.getByRole('button', { name: '关闭通知' }).click()
    await page.evaluate(() => { (window as unknown as { __healthProdStub: { settingsSetFail: boolean } }).__healthProdStub.settingsSetFail = false })

    // 通过「技术细节」直达 Debug 系统页
    await healthCard.getByTestId('about-health-open-debug').click()

    // 5. Debug 系统状态页只读技术细节 + 时间窗切换 + 读取失败保留旧快照
    const debugHealth = page.getByTestId('debug-app-health-section')
    await expect(debugHealth).toBeVisible()
    await expect(debugHealth.getByTestId('debug-app-health-diagnosis')).toContainText('前台交互出现 3 次独立阻塞')
    expect(await debugHealth.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)

    await debugHealth.getByRole('button', { name: '10 分钟', exact: true }).click()
    await expect.poll(async () => page.evaluate(() => (window as unknown as { __healthProdStub: { summaryCalls: string[] } }).__healthProdStub.summaryCalls.at(-1)))
      .toBe('last_10m')

    await page.evaluate(() => { (window as unknown as { __healthProdStub: { summaryFail: boolean } }).__healthProdStub.summaryFail = true })
    await debugHealth.getByRole('button', { name: '最近异常', exact: true }).click()
    await expect(debugHealth.getByTestId('debug-app-health-error')).toBeVisible()
    // 失败时仍保留上次已读结果
    await expect(debugHealth.getByTestId('debug-app-health-diagnosis')).toContainText('前台交互出现 3 次独立阻塞')
  })
}
