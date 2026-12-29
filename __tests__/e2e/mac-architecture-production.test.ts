/**
 * Mac 架构识别、更新选包保护与原生版引导：正式 UI 生产回流 E2E 验收测试。
 *
 * 背景：步骤 3 已将启动轻提示、关于页运行架构与官方下载入口及更新弹窗手动回退正式回流。
 * 设计意图：在深浅主题与宽窄视口（porcelain-blue 1280×860、yao-stone 640×720）下验证：
 *   1. Rosetta 误装首屏非阻塞轻提示、同版本持久关闭重启去重、升级版本自动恢复；
 *   2. 关于页始终可查看架构与下载、点击后走受控主进程白名单、打开失败可复制链接、未点击零外链；
 *   3. 诊断信息复制分别标注硬件/运行/转译枚举且不泄露凭据或机器标识；
 *   4. 更新提示互斥与合并、缺包/守卫阻断（manualDownloadOnly）仅提供手动下载、运行期下载失败回退手动入口；
 *   5. 非 Mac（Windows）完全保持既有界面与自动更新行为不变。
 * 关键约束：全部外链均被受控 stub 拦截，绝不拉起真实浏览器或发起网络下载。
 */

import { expect, test, type Page } from '@playwright/test'
import {
  resolveRuntimeArchitecture,
  type OpenOfficialReleaseInput,
  type RuntimeArchitectureInfo,
} from '../../src/shared/mac-architecture'

interface StubConfig {
  arch: RuntimeArchitectureInfo
  initialDismissedVersion?: string
  openManualShouldFail?: boolean
  downloadShouldFailMessage?: string | null
  checkResult?: {
    available: boolean
    version?: string
    manualDownloadOnly?: boolean
    manualDownloadUrl?: string
    manualReleasePageUrl?: string
    targetArch?: 'arm64' | 'x64' | null
    guardReason?: string
    guardMessage?: string
  }
}

async function installFormalMacArchStub(page: Page, config: StubConfig) {
  await page.addInitScript((cfg) => {
    const persistKey = '__macArchE2ePersistedSettings'
    const persistedRaw = sessionStorage.getItem(persistKey)
    const store: Record<string, string> = persistedRaw
      ? JSON.parse(persistedRaw)
      : {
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
          companionChatBackdropEnabled: 'false',
          companionChatBackdropOpacity: '12',
          companionProactiveGreetingEnabled: 'false',
          permissionRules: '[]',
          developerMode: 'false',
          closeToTray: 'true',
          autoStartOnLogin: 'false',
          sendShortcut: 'enter',
          globalWakeShortcut: 'CommandOrControl+Shift+A',
          customShortcuts: '{}',
          appHealthMonitoringEnabled: 'false',
          appHealthProactiveTipsEnabled: 'false',
          macArchPromptDismissedVersion: cfg.initialDismissedVersion ?? '',
          modelConnections: '[]',
          modelRoutes: '[]',
          webSearchProvider: 'deepseek',
          webSearchApiKeyConfigured: 'false',
          mcpServers: '[]',
        }
    sessionStorage.setItem(persistKey, JSON.stringify(store))

    const w = window as unknown as Record<string, unknown>
    const manualCalls: Array<OpenOfficialReleaseInput> = []
    const downloadCalls: number[] = []
    const setLog: Array<{ key: string; value: string }> = []
    const windowOpenCalls: string[] = []
    const copiedTexts: string[] = []
    const availableListeners: Array<(info: Record<string, unknown>) => void> = []
    let openManualShouldFail = Boolean(cfg.openManualShouldFail)
    let downloadFailMsg: string | null = cfg.downloadShouldFailMessage ?? null

    w.__macArchManualCalls = manualCalls
    w.__macArchDownloadCalls = downloadCalls
    w.__macArchSetLog = setLog
    w.__macArchWindowOpenCalls = windowOpenCalls
    w.__macArchCopiedTexts = copiedTexts
    w.__setOpenManualFail = (flag: boolean) => { openManualShouldFail = flag }
    w.__setDownloadFailMsg = (msg: string | null) => { downloadFailMsg = msg }
    w.__emitUpdaterAvailable = (payload: Record<string, unknown>) => {
      for (const cb of [...availableListeners]) cb(payload)
    }
    w.__overrideRuntimeArchVersion = (nextVersion: string) => {
      sessionStorage.setItem('__macArchE2eVersionOverride', nextVersion)
    }

    const versionOverride = sessionStorage.getItem('__macArchE2eVersionOverride')
    const activeArch: RuntimeArchitectureInfo = versionOverride
      ? {
          ...cfg.arch,
          appVersion: versionOverride,
          sameVersionReleasePageUrl: `https://github.com/Joshuayang228/openmigo/releases/tag/v${versionOverride}`,
          sameVersionArm64DmgUrl: `https://github.com/Joshuayang228/openmigo/releases/download/v${versionOverride}/OpenMigo_${versionOverride}_arm64.dmg`,
          sameVersionX64DmgUrl: `https://github.com/Joshuayang228/openmigo/releases/download/v${versionOverride}/OpenMigo_${versionOverride}_x64.dmg`,
        }
      : cfg.arch

    const origOpen = window.open
    window.open = function patchedOpen(...args: Parameters<typeof window.open>) {
      windowOpenCalls.push(String(args[0] ?? ''))
      return null
    }
    void origOpen

    try {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            copiedTexts.push(text)
          },
        },
      })
    } catch { /* ignore */ }

    const noop = () => {}
    w.electronAPI = {
      settings: {
        get: async () => ({ ...store }),
        set: async (key: string, value: string) => {
          store[key] = value
          sessionStorage.setItem(persistKey, JSON.stringify(store))
          setLog.push({ key, value })
        },
        getAppIconStatus: async () => ({ isCustom: false, sourceLabel: '小林', dataUrl: null, tooltip: 'OpenMigo' }),
        getRuntimeSummary: async () => ({
          appVersion: activeArch.appVersion,
          isPackaged: true,
          dataDir: '~/Library/Application Support/OpenMigo',
          dailyUsed: 0,
          dailyBudget: 0,
          runtimeArch: activeArch,
        }),
        openDataDir: async () => ({ ok: true }),
      },
      updater: {
        getRuntimeArch: async () => activeArch,
        openManualDownload: async (input: OpenOfficialReleaseInput) => {
          manualCalls.push(input)
          const ver = input.version || activeArch.appVersion
          const url = input.target === 'arm64_dmg'
            ? `https://github.com/Joshuayang228/openmigo/releases/download/v${ver}/OpenMigo_${ver}_arm64.dmg`
            : input.target === 'x64_dmg'
              ? `https://github.com/Joshuayang228/openmigo/releases/download/v${ver}/OpenMigo_${ver}_x64.dmg`
              : 'https://github.com/Joshuayang228/openmigo/releases'
          if (openManualShouldFail) {
            return {
              ok: false,
              opened: false,
              url,
              message: '无法拉起系统浏览器打开官方下载地址，可复制链接后在浏览器手动下载。',
              fallbackCopyAvailable: true,
            }
          }
          return {
            ok: true,
            opened: true,
            url,
            message: '已在系统浏览器打开 OpenMigo 官方下载页面。',
            fallbackCopyAvailable: true,
          }
        },
        check: async () => cfg.checkResult ?? { available: false },
        download: async () => {
          downloadCalls.push(Date.now())
          if (downloadFailMsg) {
            throw new Error(downloadFailMsg)
          }
        },
        install: async () => {},
        onAvailable: (cb: (info: Record<string, unknown>) => void) => {
          availableListeners.push(cb)
          return () => {
            const idx = availableListeners.indexOf(cb)
            if (idx >= 0) availableListeners.splice(idx, 1)
          }
        },
        onProgress: () => noop,
        onDownloaded: () => noop,
      },
      companion: {
        listProtagonists: async () => [{ id: 'lin', name: '小林', description: '日常伙伴' }],
        getActive: async () => ({ id: 'lin', name: '小林', description: '日常伙伴', themeColor: '#D97706' }),
        listUniverses: async () => [{ id: 'u1', title: '日常世界', version: 1, defaultProtagonistId: 'lin', active: true }],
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
      memory: { list: async () => [] },
      skills: { list: async () => [] },
      mcp: { status: async () => [], listTools: async () => [], onStatusChanged: () => noop },
      data: {
        getStorageOverview: async () => ({ databaseBytes: 1024, cleanableBytes: 0, updatedAt: Date.now(), categories: [] }),
        clearStorageCache: async () => ({ ok: true, clearedCategories: [], deletedRows: 0, freedBytes: 0, databaseBytesAfter: 1024 }),
      },
      health: {
        getSummary: async () => ({
          schemaVersion: 1,
          scope: 'last_5m',
          monitoringStatus: 'disabled',
          severity: 'insufficient_data',
          relativeWindowSec: 0,
          appVersion: activeArch.appVersion,
          osPlatform: activeArch.osPlatform,
          osMajorVersion: '15',
          hardwareArch: activeArch.hardwareArch,
          processArch: activeArch.processArch,
          translationStatus: activeArch.translationStatus,
          gpuCompositing: 'unknown',
          startupStage: 'ready',
          uncoveredStartupWindowMs: null,
          processMetrics: [],
          mainEventLoop: { lagP50Ms: null, lagP95Ms: null, lagMaxMs: null, blockingEventCount: 0 },
          rendererMetrics: {
            capabilityAvailable: false, longTaskCount: 0, longTaskP95Ms: null, longTaskMaxMs: null,
            inputDelayP50Ms: null, inputDelayP95Ms: null, inputDelayMaxMs: null, paintDelayP95Ms: null,
            blockingIncidentCount: 0, coldStartFirstClickMs: null,
          },
          ipcMetrics: [],
          historyProjection: {
            state: 'unavailable', windowSec: 300, llmRequestCount: 0, llmErrorCount: 0,
            llmDurationP50Ms: null, llmDurationP95Ms: null, toolCallCount: 0, toolErrorCount: 0,
            toolDurationP95Ms: null, compressCount: 0,
          },
          memoryTrend: { status: 'insufficient_data', comparableIdleWindows: 0, firstMedianMiB: null, latestMedianMiB: null, deltaMiB: null, deltaPercent: null },
          diagnosis: { observedFacts: [{ code: 'monitoring_disabled' }], possibleCauses: [], missingEvidence: [], suggestions: [] },
          bufferStats: { usedBytes: 0, maxBytes: 1048576, sampleCount: 0, evictedCount: 0, sampleIntervalMs: 5000 },
        }),
        clearSamples: async () => ({ ok: true }),
        onProactiveReminder: () => noop,
      },
      session: {
        list: async () => [],
        get: async () => ({ id: 'e2e-mac-arch', title: '新对话', createdAt: Date.now(), updatedAt: Date.now(), messages: [], roleId: 'lin' }),
        create: async () => ({ id: 'e2e-mac-arch', title: '新对话', createdAt: Date.now(), updatedAt: Date.now(), messages: [], roleId: 'lin' }),
        delete: async () => ({ success: true }),
        rename: async () => ({ success: true }),
        getMessages: async () => [],
        onFileChange: () => noop,
        listFileChanges: async () => [],
        getFileChangeDiff: async () => ({ diff: '' }),
        clearFileChanges: async () => ({ success: true }),
      },
      project: { get: async () => null, list: async () => [] },
      tasks: { sync: async () => ({ active: [], pendingNotify: [] }), onEvent: () => noop },
      chat: { send: async () => {}, onEvent: () => noop, onConfirmRequest: () => noop, confirmResponse: () => {} },
      debug: { tools: async () => [] },
    }
  }, config)
}

for (const [theme, width, height] of [
  ['porcelain-blue', 1280, 860],
  ['yao-stone', 640, 720],
] as const) {
  test(`Mac 架构正式回流 ${theme} ${width}：重启去重、更新互斥、手动与失败回退、关于页与报告隐私`, async ({ page }, info) => {
    await page.setViewportSize({ width, height })
    await page.addInitScript((selectedTheme) => localStorage.setItem('theme', selectedTheme), theme)

    const rosettaArch = resolveRuntimeArchitecture({
      appVersion: '0.1.13',
      platform: 'darwin',
      processArch: 'x64',
      runningUnderARM64Translation: true,
    })

    await installFormalMacArchStub(page, {
      arch: rosettaArch,
      downloadShouldFailMessage: '自动更新实际选中的文件或 SHA512 与已核验的 arm64 更新包不一致，已拦截下载；请前往官方 Release 页面手动下载对应安装包。',
      checkResult: {
        available: true,
        version: '0.1.15',
        manualDownloadOnly: true,
        targetArch: 'arm64',
        guardReason: 'missing_target_zip',
        guardMessage: '当前更新清单缺少 Apple 芯片（arm64）自动更新包，已停止自动下载；请前往官方 Release 页面手动下载 arm64 安装包。',
      },
    })

    await page.goto('/')

    // 1. 首屏就绪后非阻塞展示 Rosetta 启动轻提示：标题右侧可聚焦 X（带 aria-label 与 tooltip）、未点击零外链、无横向溢出
    const startupHost = page.getByTestId('mac-arch-startup-host')
    await expect(startupHost).toBeVisible()
    const startupBanner = startupHost.getByTestId('mac-arch-startup-banner')
    await expect(startupBanner).toContainText('Rosetta 2 转译')
    expect(await startupHost.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    expect(await page.evaluate(() => (window as unknown as { __macArchManualCalls: unknown[] }).__macArchManualCalls.length)).toBe(0)

    const dismissBtn = startupBanner.getByTestId('mac-arch-banner-dismiss')
    await expect(dismissBtn).toHaveAttribute('aria-label', '本版本不再提示')
    const bannerBox = await startupBanner.boundingBox()
    const dismissBox = await dismissBtn.boundingBox()
    expect(bannerBox).not.toBeNull()
    expect(dismissBox).not.toBeNull()
    // 关闭图标按钮位于标题行右侧，不独占底部第三行
    expect(dismissBox!.y - bannerBox!.y).toBeLessThan(28)
    await dismissBtn.focus()
    await expect(startupBanner.getByRole('tooltip')).toBeVisible()
    await expect(startupBanner.getByRole('tooltip')).toContainText('本版本不再提示')
    await page.locator('body').click({ position: { x: 4, y: 4 } })

    const bannerShot = `var/verification/mac-architecture/formal-startup-banner-${theme}-${width}.png`
    await page.screenshot({ path: bannerShot })
    await info.attach(`formal-startup-banner-${theme}-${width}.png`, { path: bannerShot, contentType: 'image/png' })

    // 短窗（640×480）下启动条不遮挡且不挤出聊天输入框；点击「替换说明」以模态框展示并在矮窗可完整查看，按 Esc 关闭
    await page.setViewportSize({ width: 640, height: 480 })
    const shortStartupCheck = await page.evaluate(() => {
      const host = document.querySelector('[data-testid="mac-arch-startup-host"]') as HTMLElement | null
      const textarea = document.querySelector('textarea') as HTMLElement | null
      if (!host || !textarea) return null
      const hostRect = host.getBoundingClientRect()
      const inputRect = textarea.getBoundingClientRect()
      const centerHit = document.elementFromPoint(inputRect.left + inputRect.width / 2, inputRect.top + inputRect.height / 2)
      return {
        hostBottom: hostRect.bottom,
        inputTop: inputRect.top,
        inputBottom: inputRect.bottom,
        occludedByHost: Boolean(centerHit && host.contains(centerHit)),
      }
    })
    expect(shortStartupCheck).not.toBeNull()
    expect(shortStartupCheck!.occludedByHost).toBe(false)
    expect(shortStartupCheck!.hostBottom).toBeLessThanOrEqual(shortStartupCheck!.inputTop + 1)
    expect(shortStartupCheck!.inputBottom).toBeLessThanOrEqual(482)
    await page.setViewportSize({ width, height })

    await startupBanner.getByTestId('mac-arch-banner-steps-toggle').click()
    const stepsModal = page.getByTestId('mac-arch-steps-modal')
    await expect(stepsModal).toBeVisible()
    await expect(stepsModal.getByTestId('mac-arch-manual-steps-panel')).toBeVisible()
    await page.setViewportSize({ width: 640, height: 420 })
    const stepsModalFooter = await stepsModal.getByTestId('mac-arch-steps-modal-footer').boundingBox()
    expect(stepsModalFooter).not.toBeNull()
    expect(stepsModalFooter!.y + stepsModalFooter!.height).toBeLessThanOrEqual(421)
    await page.setViewportSize({ width, height })
    await page.keyboard.press('Escape')
    await expect(stepsModal).toHaveCount(0)

    // 失败保留可选可复制完整地址，复制成功后隐藏裸 URL 且可独立收起反馈不永久隐藏启动条
    await page.evaluate(() => { (window as unknown as { __setOpenManualFail: (f: boolean) => void }).__setOpenManualFail(true) })
    await startupBanner.getByTestId('mac-arch-banner-download').click()
    await expect(startupHost.getByTestId('mac-arch-banner-feedback')).toContainText('无法拉起系统浏览器')
    await expect(startupHost.getByTestId('mac-arch-banner-feedback-url')).toContainText('OpenMigo_0.1.13_arm64.dmg')
    await startupHost.getByTestId('mac-arch-banner-copy-url').click()
    await expect(startupHost.getByTestId('mac-arch-banner-feedback')).toContainText('已复制官方下载链接')
    await expect(startupHost.getByTestId('mac-arch-banner-feedback-url')).toHaveCount(0)
    await startupHost.getByTestId('mac-arch-banner-feedback-dismiss').click()
    await expect(startupHost.getByTestId('mac-arch-banner-feedback')).toHaveCount(0)
    await expect(startupBanner).toBeVisible()
    await page.evaluate(() => { (window as unknown as { __setOpenManualFail: (f: boolean) => void }).__setOpenManualFail(false) })

    // 2. 更新提示互斥与合并：收到 updater:available 后启动轻提示自动让位，直述芯片适用性及下一步（不说「已合并原生版引导」）
    await page.evaluate(() => {
      (window as unknown as { __emitUpdaterAvailable: (p: Record<string, unknown>) => void }).__emitUpdaterAvailable({
        version: '0.1.14',
        releaseNotes: '<p>支持原生 Apple 芯片自动更新</p>',
        manualDownloadOnly: false,
        targetArch: 'arm64',
      })
    })
    const updateModal = page.getByTestId('app-update-modal')
    await expect(updateModal).toBeVisible()
    await expect(updateModal.getByTestId('app-update-modal-header')).toContainText('Apple 芯片')
    await expect(updateModal.getByTestId('app-update-modal-header')).not.toContainText('已合并')
    await expect(startupHost).toHaveCount(0)

    // 运行期下载失败（如被守卫拦截）回退官方手动下载入口：主按钮为「前往官方下载」，保留错误原因且不重复副标题
    await page.evaluate(() => { (window as unknown as { __setOpenManualFail: (f: boolean) => void }).__setOpenManualFail(true) })
    await updateModal.getByTestId('app-update-download').click()
    await expect(updateModal.getByTestId('app-update-error')).toContainText('已拦截下载')
    await expect(updateModal.getByTestId('app-update-modal-header')).not.toContainText('已合并')
    const manualBtn = updateModal.getByTestId('app-update-manual-download')
    const retryBtn = updateModal.getByTestId('app-update-download')
    await expect(manualBtn).toBeVisible()
    await expect(retryBtn).toBeVisible()
    // 操作层级回归：macOS 下载拦截后主实心按钮必须是官方手动下载，而非重试下载
    const hierarchy = await page.evaluate(() => {
      const m = document.querySelector('[data-testid="app-update-manual-download"]') as HTMLElement | null
      const r = document.querySelector('[data-testid="app-update-download"]') as HTMLElement | null
      return {
        manualBg: m ? getComputedStyle(m).backgroundColor : '',
        retryBg: r ? getComputedStyle(r).backgroundColor : '',
      }
    })
    expect(hierarchy.manualBg).not.toBe('rgba(0, 0, 0, 0)')
    expect(hierarchy.retryBg).toBe('rgba(0, 0, 0, 0)')

    // 打开浏览器失败时保留完整可选可复制 URL；复制成功后隐藏裸 URL
    await manualBtn.click()
    await expect(updateModal.getByTestId('app-update-manual-feedback')).toContainText('无法拉起系统浏览器')
    await expect(updateModal.getByTestId('app-update-error')).toHaveCount(0)
    await expect(updateModal.getByTestId('app-update-manual-feedback-url')).toContainText('OpenMigo_0.1.14_arm64.dmg')
    const modalShot = `var/verification/mac-architecture/formal-update-fallback-${theme}-${width}.png`
    await page.screenshot({ path: modalShot })
    await info.attach(`formal-update-fallback-${theme}-${width}.png`, { path: modalShot, contentType: 'image/png' })

    await updateModal.getByTestId('app-update-copy-manual-url').click()
    await expect(updateModal.getByTestId('app-update-manual-feedback')).toContainText('已复制官方下载链接')
    await expect(updateModal.getByTestId('app-update-manual-feedback-url')).toHaveCount(0)

    // 窄矮视口（640×420）展开弹窗内联手动替换说明：固定顶底栏不裁切、正文单层滚动、零横向溢出
    await updateModal.getByTestId('app-update-manual-steps-toggle').click()
    await expect(updateModal.getByTestId('app-update-manual-steps')).toBeVisible()
    await page.setViewportSize({ width: 640, height: 420 })
    const shortModalCheck = await page.evaluate(() => {
      const header = document.querySelector('[data-testid="app-update-modal-header"]')?.getBoundingClientRect()
      const body = document.querySelector('[data-testid="app-update-modal-body"]') as HTMLElement | null
      const footer = document.querySelector('[data-testid="app-update-modal-footer"]')?.getBoundingClientRect()
      return {
        headerTop: header?.top ?? -1,
        footerBottom: footer?.bottom ?? 9999,
        bodyOverflowX: body ? body.scrollWidth <= body.clientWidth + 1 : false,
      }
    })
    expect(shortModalCheck.headerTop).toBeGreaterThanOrEqual(0)
    expect(shortModalCheck.footerBottom).toBeLessThanOrEqual(420.5)
    expect(shortModalCheck.bodyOverflowX).toBe(true)
    await page.setViewportSize({ width, height })

    // 取消/关闭更新弹窗后不反弹重复启动轻提示，且缺包 manualDownloadOnly 场景下不渲染自动下载按钮、不重复副标题与告警
    await updateModal.getByTestId('app-update-dismiss').click()
    await expect(updateModal).toHaveCount(0)
    await expect(startupHost).toHaveCount(0)
    await page.evaluate(() => {
      (window as unknown as { __setOpenManualFail: (f: boolean) => void }).__setOpenManualFail(false)
      ;(window as unknown as { __emitUpdaterAvailable: (p: Record<string, unknown>) => void }).__emitUpdaterAvailable({
        version: '0.1.15',
        manualDownloadOnly: true,
        targetArch: 'arm64',
        guardReason: 'missing_target_zip',
        guardMessage: '当前更新清单缺少 Apple 芯片（arm64）自动更新包，已停止自动下载；请前往官方 Release 页面手动下载 arm64 安装包。',
      })
    })
    await expect(updateModal).toBeVisible()
    await expect(updateModal.getByTestId('app-update-download')).toHaveCount(0)
    await expect(updateModal.getByTestId('app-update-manual-download')).toBeVisible()
    await expect(updateModal.getByTestId('app-update-manual-only-notice')).toContainText('缺少 Apple 芯片')
    await expect(updateModal.getByTestId('app-update-modal-header')).not.toContainText('当前更新清单缺少')
    await updateModal.getByTestId('app-update-dismiss').click()
    await expect(updateModal).toHaveCount(0)

    // 3. 刷新后重新验证启动轻提示「本版本不再提示」持久化去重 & 升级新版本自动恢复
    await page.reload()
    await expect(page.getByTestId('mac-arch-startup-host')).toBeVisible()
    await page.getByTestId('mac-arch-banner-dismiss').click()
    await expect(page.getByTestId('mac-arch-startup-host')).toHaveCount(0)
    const setLog = await page.evaluate(() => (window as unknown as { __macArchSetLog: Array<{ key: string; value: string }> }).__macArchSetLog)
    expect(setLog).toContainEqual({ key: 'macArchPromptDismissedVersion', value: '0.1.13' })

    // 同版本重启：不再打扰
    await page.reload()
    await expect(page.getByTestId('navigation-rail')).toBeVisible()
    await expect(page.getByTestId('mac-arch-startup-host')).toHaveCount(0)

    // 4. 关闭启动轻提示后，正式设置「关于 OpenMigo」依然可见架构与下载入口，且复制诊断含三项枚举不含凭据
    await page.getByTestId('navigation-rail').getByRole('button', { name: '设置', exact: true }).click()
    const settingsPanel = page.getByTestId('settings-panel')
    await expect(settingsPanel).toBeVisible()
    if (width >= 768) {
      await settingsPanel.getByTestId('settings-nav-about').click()
    } else {
      await settingsPanel.getByTestId('settings-mobile-nav').getByRole('tab').last().click()
    }

    // 关于页顶卡「软件更新」触发手动回退与打开失败：失败展示完整地址，复制成功后隐藏裸 URL
    await settingsPanel.getByTestId('about-check-update').click()
    await expect(settingsPanel.getByTestId('about-update-notice')).toContainText('缺少 Apple 芯片')
    await page.evaluate(() => { (window as unknown as { __setOpenManualFail: (f: boolean) => void }).__setOpenManualFail(true) })
    await settingsPanel.getByTestId('about-manual-download-update').click()
    await expect(settingsPanel.getByTestId('about-update-manual-feedback')).toContainText('无法拉起系统浏览器')
    await expect(settingsPanel.getByTestId('about-update-manual-feedback-url')).toContainText('OpenMigo_0.1.15_arm64.dmg')
    await settingsPanel.getByTestId('about-update-copy-manual-url').click()
    await expect(settingsPanel.getByTestId('about-update-manual-feedback')).toContainText('已复制官方下载链接')
    await expect(settingsPanel.getByTestId('about-update-manual-feedback-url')).toHaveCount(0)
    await page.evaluate(() => { (window as unknown as { __setOpenManualFail: (f: boolean) => void }).__setOpenManualFail(false) })

    const aboutCard = settingsPanel.getByTestId('mac-arch-about-card')
    await expect(aboutCard).toBeVisible()
    await expect(aboutCard).not.toContainText('仅打开官方 Release')
    await expect(aboutCard.getByTestId('mac-arch-hardware-value')).toContainText('arm64')
    await expect(aboutCard.getByTestId('mac-arch-process-value')).toHaveText('x64')
    await expect(aboutCard.getByTestId('mac-arch-translation-value')).toHaveText('Rosetta 2 转译')
    expect(await settingsPanel.getByTestId('settings-content').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)

    // 宽屏 1280 下「更换原生 Apple 芯片版」按钮同行右对齐，不再折到描述下方
    if (width >= 1024) {
      const rowBox = await aboutCard.getByTestId('mac-arch-about-action-row').boundingBox()
      const btnBox = await aboutCard.getByTestId('mac-arch-about-download').boundingBox()
      expect(rowBox).not.toBeNull()
      expect(btnBox).not.toBeNull()
      expect(btnBox!.y - rowBox!.y).toBeLessThan(24)
    }

    // 成功打开官方下载后隐藏裸 URL
    await aboutCard.getByTestId('mac-arch-about-download').click()
    const manualCalls = await page.evaluate(() => (window as unknown as { __macArchManualCalls: OpenOfficialReleaseInput[] }).__macArchManualCalls)
    expect(manualCalls.at(-1)).toEqual({ target: 'arm64_dmg', version: '0.1.13' })
    await expect(aboutCard.getByTestId('mac-arch-action-feedback')).toContainText('已在系统浏览器打开')
    await expect(aboutCard.getByTestId('mac-arch-action-feedback-url')).toHaveCount(0)

    const aboutShot = `var/verification/mac-architecture/formal-about-${theme}-${width}.png`
    await page.screenshot({ path: aboutShot })
    await info.attach(`formal-about-${theme}-${width}.png`, { path: aboutShot, contentType: 'image/png' })

    await settingsPanel.getByTestId('about-copy-diagnostics').click()
    const copied = await page.evaluate(() => (window as unknown as { __macArchCopiedTexts: string[] }).__macArchCopiedTexts)
    const lastReport = copied.at(-1) ?? ''
    expect(lastReport).toContain('硬件架构')
    expect(lastReport).toContain('arm64')
    expect(lastReport).toContain('运行架构')
    expect(lastReport).toContain('x64')
    expect(lastReport).toContain('Rosetta 2 转译')
    expect(lastReport).not.toMatch(/sk-|ghp_|Bearer /i)

    // 5. 模拟升级至 v0.1.14 后重启，启动轻提示自动恢复
    await page.evaluate(() => {
      (window as unknown as { __overrideRuntimeArchVersion: (v: string) => void }).__overrideRuntimeArchVersion('0.1.14')
    })
    await page.reload()
    await expect(page.getByTestId('mac-arch-startup-host')).toBeVisible()

    // 零 window.open 越权外链副作用
    const openCalls = await page.evaluate(() => (window as unknown as { __macArchWindowOpenCalls: string[] }).__macArchWindowOpenCalls)
    expect(openCalls).toEqual([])
  })
}

test('非 Mac（Windows x64）保持既有行为不变：无启动轻提示、关于页无 Mac 架构换包区、自动更新弹窗不变', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 })
  const winArch = resolveRuntimeArchitecture({
    appVersion: '0.1.13',
    platform: 'win32',
    processArch: 'x64',
    isWow64: false,
  })
  await installFormalMacArchStub(page, { arch: winArch })
  await page.goto('/')

  await expect(page.getByTestId('navigation-rail')).toBeVisible()
  await expect(page.getByTestId('mac-arch-startup-host')).toHaveCount(0)

  // Windows 更新弹窗沿用既有下载体验，不出现 Mac 手动替换说明
  await page.evaluate(() => {
    (window as unknown as { __emitUpdaterAvailable: (p: Record<string, unknown>) => void }).__emitUpdaterAvailable({
      version: '0.1.14',
      releaseNotes: '<p>Windows 常规更新</p>',
    })
  })
  const updateModal = page.getByTestId('app-update-modal')
  await expect(updateModal).toBeVisible()
  await expect(updateModal).toContainText('建议更新以获得最新功能优化与稳定性修复')
  await expect(updateModal.getByTestId('app-update-download')).toBeVisible()
  await expect(updateModal.getByTestId('app-update-manual-download')).toHaveCount(0)
  await updateModal.getByTestId('app-update-dismiss').click()

  // 关于页不显示 Mac 运行架构换包卡片
  await page.getByTestId('navigation-rail').getByRole('button', { name: '设置', exact: true }).click()
  await page.getByTestId('settings-panel').getByTestId('settings-nav-about').click()
  await expect(page.getByTestId('settings-panel').getByTestId('section-about')).toBeVisible()
  await expect(page.getByTestId('mac-arch-about-card')).toHaveCount(0)
})
