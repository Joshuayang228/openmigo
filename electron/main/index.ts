import { app, BrowserWindow, shell, Tray, Menu, globalShortcut, nativeImage, powerMonitor, protocol, session } from 'electron'
import { bindAppIconTargets, syncAppIcon } from './services/app-icon-service'
import { bindWakeShortcutHandler, syncGlobalWakeShortcut } from './services/global-shortcut-service'
import { getRuntimeArchitectureInfo, openOfficialReleaseDownload } from './services/runtime-architecture'
import {
  evaluateMacUpdateSelection,
  installMacExecuteDownloadGuard,
  type GuardableUpdaterLike,
  type MinimalUpdateInfo,
} from './services/mac-update-guard'
import type { MacUpdateGuardDecision } from '../../src/shared/mac-architecture'
import { autoUpdater } from 'electron-updater'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'
import { config } from 'dotenv'
import { ToolRegistry } from './tools/registry'
import { builtinTools } from './tools/builtins/index'
import { configurePreviewEngine, disposePreviewEngine } from './tools/preview-engine-port'
import { ElectronPreviewEngine } from './preview/electron-preview-engine'
import { createLogger, hashForLog } from './utils/logger'
import { mark, setLLMTraceSink } from './utils/tracer'
import { setAssetUsageResolver, setAssetUsageSink } from './utils/asset-usage'
import { closeDatabase, getDatabase } from './storage/database'
import { pruneEmptyDraftSessions } from './storage/session-store'
import { startDiagnosticHistory, stopDiagnosticHistory } from './debug/diagnostic-history-service'
import { startProactiveEvidence, stopProactiveEvidence, registerProactiveGreetingWindow } from './companion/adapters/proactive-evidence'
import { recoverPendingBackupMedia } from './storage/backup-recovery'
import { llmDebugStore } from './storage/llm-debug-store'
import { assetUsageStore } from './storage/asset-usage-store'
import { createModelContextAssetResolver } from './debug/model-context-assets'
import { isTrustedMainWindowDocument, registerSecureIpcHandler, registerTrustedIpcWindow, setIpcTimingObserver } from './ipc/ipc-security'
import { handleStagedPreviewProtocolRequest, isStagedHtmlPreviewEntryUrl } from './ipc/browser'
import { hasAnyActiveChatSession } from './ipc/chat'
import { isCompanionRoleSwitching } from './ipc/companion'
import { registerAllIPC } from './ipc/index'
import {
  bindAppHealthWindow,
  bindHealthActivityCheckers,
  markAppHealthStartupStage,
  recordAppHealthIpcTiming,
  startAppHealthService,
  stopAppHealthService,
} from './services/app-health'
import { shutdownAllTerminalRuns } from './ipc/terminal'
import { closeAllProjectWatchers } from './ipc/project'
import { shutdownDebugEvalRunner } from './ipc/debug'
import { initializeAgentHost, registerAgentHostTools, syncAgentHostSkills } from './agent-host/host'
import { mcpManager } from './mcp/client'
import { syncMcpToolsToRegistry } from './mcp/bridge'
import { parseStoredMcpConfigs } from './mcp/config-security'
import { mcpOAuthSessions } from './mcp/oauth'
import { createSettingsMcpOAuthTokenStore } from './mcp/oauth-token-store'
import { getLoadedSkills, initSkillSystem } from './skills/registry'
import { runtime } from './agent/runtime'
import { startLifeTicker, stopLifeTicker } from './agent/companion-life-ticker'
import { recoverCompanionFollowups } from './companion/application/companion-followups'
import * as settings from './storage/settings-store'
import { initScheduler, shutdownScheduler } from './scheduler/index'
import { registerHostPresenceIdleReader } from './companion/life/host-presence'
import { normalizeDevServerUrl } from './utils/dev-server-url'
import { createQuitCoordinator } from './utils/quit-coordinator'
import { startExternalEvalController } from './debug/external-controller'
import { speechService } from './services/speech-service'
import { clearAllMicrophoneCaptureLeases, installSpeechMediaPermissionHandlers } from './services/speech-permissions'

const log = createLogger('Main')
mark('imports_done')
markAppHealthStartupStage('imports_done')

const __dirname = path.dirname(fileURLToPath(import.meta.url))

process.env.APP_ROOT = path.join(__dirname, '..')

// 背景：本地开发目录存在 .env 默认 API Key，调试冷启新用户流程时需要跳过自动注入以复现零配置首开态。
// 设计意图：仅在显式设置 OPENMIGO_IGNORE_DOTENV=1 时跳过 .env 读取；常规开发与打包行为保持不变。
// 关键约束：不修改或删除磁盘上的 .env 文件，确保用户现有本地配置零风险。
if (process.env.OPENMIGO_IGNORE_DOTENV !== '1') {
  config({ path: path.join(process.env.APP_ROOT, '.env') })
}

export const MAIN_DIST = path.join(process.env.APP_ROOT, 'dist-electron')
export const RENDERER_DIST = path.join(process.env.APP_ROOT, 'dist')
export const VITE_DEV_SERVER_URL = normalizeDevServerUrl(process.env.VITE_DEV_SERVER_URL)

process.env.VITE_PUBLIC = VITE_DEV_SERVER_URL
  ? path.join(process.env.APP_ROOT, 'public')
  : RENDERER_DIST

if (VITE_DEV_SERVER_URL) {
  // 仅开发模式启用 CDP，且明确绑定本机，避免把带有 preload/调试能力的窗口暴露到局域网。
  app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1')
  app.commandLine.appendSwitch('remote-debugging-port', '9222')
  log.info('Remote debugging enabled on localhost:9222')
}

const isExternalEvalHeadlessMode =
  process.env.MY_AGENT_EVAL_CONTROLLER === '1' && process.env.MY_AGENT_EVAL_HEADLESS === '1'

// 背景：用户桌面可能已打开正常的 My Agent 单实例窗口；外部评测需要无窗口并行拉起独立本机 Controller。
// 设计意图：仅在显式开启 MY_AGENT_EVAL_CONTROLLER=1 且 MY_AGENT_EVAL_HEADLESS=1 时跳过单实例锁。
// 关键约束：普通桌面模式仍强制单实例锁，避免多窗口并发写库与快捷键冲突。
if (!isExternalEvalHeadlessMode && !app.requestSingleInstanceLock()) {
  app.quit()
  process.exit(0)
}

let win: BrowserWindow | null = null
let tray: Tray | null = null
let windowReady = false
const preload = path.join(__dirname, 'index.cjs')
const indexHtml = path.join(RENDERER_DIST, 'index.html')
const STARTUP_BACKGROUND_COLOR = '#f7f6f2'

// 背景：本地 HTML 预览此前依赖 iframe srcDoc，被迫继承宿主 index.html 的严格 script-src 'self' CSP，导致图表与交互脚本黑屏。
// 设计意图：在 app.whenReady() 前注册独立标准安全协议 myagent-preview，由隔离响应头承载内联与 CDN 脚本权限，不放松主窗口 CSP。
// 关键约束：iframe 渲染层仍强制保持 sandbox="allow-scripts"（无 allow-same-origin），绝不授予预加载或宿主 DOM 访问权。
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'myagent-preview',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
    },
  },
])

async function createWindow() {
  windowReady = false
  win = new BrowserWindow({
    title: 'OpenMigo',
    width: 1200,
    height: 800,
    icon: path.join(process.env.VITE_PUBLIC, 'favicon.ico'),
    autoHideMenuBar: true,
    // 首帧完成前隐藏窗口，避免 Chromium/Electron 默认白底闪现。
    show: false,
    backgroundColor: STARTUP_BACKGROUND_COLOR,
    webPreferences: {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
      // 显式固定 Renderer 沙箱，避免 Electron 默认值变化导致 preload 边界回退。
      sandbox: true,
      // 允许受控右侧工作区浏览器使用隔离 <webview> 容器（由 will-attach-webview 剥离 preload 并限定 partition）。
      webviewTag: true,
    },
  })

  const currentWindow = win
  registerTrustedIpcWindow(currentWindow, VITE_DEV_SERVER_URL ?? pathToFileURL(indexHtml).href)
  registerProactiveGreetingWindow(currentWindow)
  bindAppHealthWindow(currentWindow)
  bindAppIconTargets({
    getWindow: () => win,
    getTray: () => tray,
    fallbackIconPath: path.join(process.env.VITE_PUBLIC, 'favicon.ico'),
  })
  // 首次启动时紧随其后的 createTray() 会统一执行一次 syncAppIcon()；仅在重建窗口时补同步，避免启动期双次解码头像。
  if (tray) void syncAppIcon()
  // 模型草稿可取消退出；恢复托盘关闭语义并显示已有留页提示，不能强制放行卸载。
  // 后台停止必须等 will-quit，before-quit 并不表示应用最终会退出。
  currentWindow.webContents.on('will-prevent-unload', () => {
    isQuitting = false
    showWindow()
  })
  currentWindow.once('ready-to-show', () => {
    if (currentWindow.isDestroyed() || win !== currentWindow) return
    windowReady = true
    currentWindow.show()
    mark('window_shown')
    markAppHealthStartupStage('window_shown')
    if (VITE_DEV_SERVER_URL) currentWindow.webContents.openDevTools()
  })

  if (VITE_DEV_SERVER_URL) {
    void win.loadURL(VITE_DEV_SERVER_URL).catch(err => log.warn('Window loadURL failed', { error: String(err) }))
  } else {
    void win.loadFile(indexHtml).catch(err => log.warn('Window loadFile failed', { error: String(err) }))
  }

  currentWindow.webContents.on('will-attach-webview', (event, webPreferences, params) => {
    delete webPreferences.preload
    webPreferences.nodeIntegration = false
    webPreferences.contextIsolation = true
    webPreferences.sandbox = true
    webPreferences.webSecurity = true

    let allowedSrc = false
    try {
      const parsed = new URL(params.src || '')
      allowedSrc = parsed.protocol === 'http:' || parsed.protocol === 'https:'
    } catch {
      allowedSrc = false
    }
    if (params.partition !== 'persist:workspace-browser' || !allowedSrc) {
      event.preventDefault()
      log.warn('Blocked unauthorized webview attach', { urlHash: hashForLog(params.src || '') })
    }
  })

  // 只允许当前应用页面继续导航；否则恶意 Markdown/外部内容若触发同窗导航，
  // 新页面可能继承 preload，从而获得全部 IPC 能力。外链统一交给系统浏览器。
  win.webContents.on('will-navigate', (event, url) => {
    const allowedOrigin = VITE_DEV_SERVER_URL ? new URL(VITE_DEV_SERVER_URL).origin : null
    const sameDevOrigin = allowedOrigin ? (() => {
      try { return new URL(url).origin === allowedOrigin } catch { return false }
    })() : false
    if (!sameDevOrigin) {
      event.preventDefault()
      log.warn('Blocked renderer navigation', { urlHash: hashForLog(url) })
    }
  })

  // 阻断预览 iframe 等子帧经由 <a href> 或脚本跳转到外网、file: 或其他本地文档；
  // 仅放行空白帧、当前已暂存的 HTML 预览入口与非预览来源的同源开发壳层。
  win.webContents.on('will-frame-navigate', (details) => {
    if (details.isMainFrame) return
    const navUrl = details.url
    if (navUrl === 'about:blank' || navUrl === 'about:srcdoc') return
    if (isStagedHtmlPreviewEntryUrl(navUrl)) return
    const sourceFrameUrl = details.frame?.url || ''
    const isFromPreviewFrame = sourceFrameUrl.startsWith('myagent-preview:')
    if (!isFromPreviewFrame) {
      const allowedOrigin = VITE_DEV_SERVER_URL ? new URL(VITE_DEV_SERVER_URL).origin : null
      const sameDevOrigin = allowedOrigin ? (() => {
        try { return new URL(navUrl).origin === allowedOrigin } catch { return false }
      })() : false
      if (sameDevOrigin) return
    }
    details.preventDefault()
    log.warn('Blocked subframe navigation', { urlHash: hashForLog(navUrl) })
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const externalUrl = new URL(url)
      if (externalUrl.protocol === 'https:' && !externalUrl.username && !externalUrl.password) {
        void shell.openExternal(externalUrl.toString())
      }
    } catch {
      log.warn('Blocked malformed external URL', { urlHash: hashForLog(url) })
    }
    return { action: 'deny' }
  })
}

// ── 工具注册 ──

initializeAgentHost()
configurePreviewEngine(new ElectronPreviewEngine())

const toolRegistry = new ToolRegistry()
for (const tool of builtinTools) {
  toolRegistry.register(tool)
  log.info(`Tool registered: ${tool.name}`)
}
registerAgentHostTools(toolRegistry)
mark('tools_ready')
markAppHealthStartupStage('tools_ready')

// 注入 registry 给 delegate_task 工具（子 Agent 需要访问父注册表）
const delegateTool = toolRegistry.get('delegate_task')
if (delegateTool) {
  (delegateTool as unknown as Record<string, unknown>)._registry = toolRegistry
}

// ── IPC 注册 ──

// Debug 正文持久化挂到现有 tracer Span；不另建 LLM 调用生命周期。
setLLMTraceSink(llmDebugStore)
setAssetUsageSink(assetUsageStore)
setAssetUsageResolver(createModelContextAssetResolver(toolRegistry))
registerAllIPC(toolRegistry)

// ── 启动时并发恢复 MCP 连接（单服 15s 超时隔离 + OAuth 安全持久化恢复） ──

const MCP_RESTORE_TIMEOUT_MS = 15_000

async function restoreMcpConnections() {
  try {
    mcpOAuthSessions.setTokenStore(createSettingsMcpOAuthTokenStore())
    const json = await settings.getSetting('mcpServers')
    const configs = parseStoredMcpConfigs(json).filter(config => config.enabled)
    await Promise.allSettled(configs.map(async (config) => {
      try {
        if (config.oauth) {
          const restored = await mcpOAuthSessions.restore(config, AbortSignal.timeout(MCP_RESTORE_TIMEOUT_MS))
          if (!restored) {
            log.info('MCP OAuth server awaiting login', { nameHash: hashForLog(config.name), nameLength: config.name.length })
            return
          }
        }
        await mcpManager.connect(config, { signal: AbortSignal.timeout(MCP_RESTORE_TIMEOUT_MS) })
        syncMcpToolsToRegistry(toolRegistry, config.id)
        log.info('MCP server restored', { nameHash: hashForLog(config.name), nameLength: config.name.length })
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err)
        log.warn('Failed to restore MCP server', { nameHash: hashForLog(config.name), nameLength: config.name.length, errorType: err instanceof Error ? err.name : 'unknown', errorLength: errorMessage.length })
      }
    }))
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err)
    log.warn('Failed to restore MCP connections', { errorType: err instanceof Error ? err.name : 'unknown', errorLength: errorMessage.length })
  }
}

// ── System Tray ──

function createTrayIcon(): ReturnType<typeof nativeImage.createFromBuffer> {
  const size = 16
  const canvas = Buffer.alloc(size * size * 4)
  for (let i = 0; i < size * size; i++) {
    const x = i % size, y = Math.floor(i / size)
    const inset = x >= 2 && x < 14 && y >= 2 && y < 14
    canvas[i * 4] = inset ? 0x06 : 0x00     // R
    canvas[i * 4 + 1] = inset ? 0xb6 : 0x00 // G
    canvas[i * 4 + 2] = inset ? 0xd4 : 0x00 // B
    canvas[i * 4 + 3] = inset ? 0xff : 0x00  // A
  }
  return nativeImage.createFromBuffer(canvas, { width: size, height: size })
}

function createTray() {
  tray = new Tray(createTrayIcon())
  tray.setToolTip('OpenMigo')

  const contextMenu = Menu.buildFromTemplate([
    {
      label: '显示窗口',
      click: () => showWindow(),
    },
    { type: 'separator' },
    {
      label: '退出',
      click: () => {
        isQuitting = true
        app.quit()
      },
    },
  ])
  tray.setContextMenu(contextMenu)
  tray.on('double-click', () => showWindow())
  void syncAppIcon()
}

function showWindow() {
  if (!win || win.isDestroyed()) {
    void createWindow().catch(err => log.warn('Recreate window failed', { error: String(err) }))
    return
  }
  if (!windowReady) return
  if (!win.isVisible()) win.show()
  if (win.isMinimized()) win.restore()
  win.focus()
}

let isQuitting = false

// ── Auto Update ──

function setupAutoUpdater() {
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = true

  let activeMacUpdateGuardDecision: MacUpdateGuardDecision | null = null
  let activeMacUpdateInfo: MinimalUpdateInfo | null = null
  let activeMacUpdateAvailable: boolean | null = null
  const { installed: hasMacExecuteDownloadGuard } = installMacExecuteDownloadGuard(
    autoUpdater as unknown as GuardableUpdaterLike,
    {
      getRuntimeArch: () => getRuntimeArchitectureInfo(),
      getActiveDecision: () => activeMacUpdateGuardDecision,
      getActiveUpdateInfo: () => activeMacUpdateInfo,
    },
  )

  const evaluateCurrentGuard = (updateInfo: MinimalUpdateInfo | null | undefined, isUpdateAvailable: boolean): MacUpdateGuardDecision => {
    const normalizedInfo = updateInfo ?? null
    if (
      activeMacUpdateGuardDecision
      && activeMacUpdateAvailable === isUpdateAvailable
      && normalizedInfo !== null
      && activeMacUpdateInfo === normalizedInfo
    ) {
      return activeMacUpdateGuardDecision
    }
    const runtimeArch = getRuntimeArchitectureInfo()
    const decision = evaluateMacUpdateSelection({
      runtimeArch,
      updateInfo: normalizedInfo,
      isUpdateAvailable,
      hasRuntimeDownloadGuard: hasMacExecuteDownloadGuard,
    })
    activeMacUpdateGuardDecision = decision
    activeMacUpdateInfo = isUpdateAvailable ? normalizedInfo : null
    activeMacUpdateAvailable = isUpdateAvailable
    return decision
  }

  const clearGuardState = () => {
    activeMacUpdateGuardDecision = null
    activeMacUpdateInfo = null
    activeMacUpdateAvailable = null
  }

  autoUpdater.on('checking-for-update', () => {
    clearGuardState()
  })

  autoUpdater.on('update-available', (info) => {
    if (!info?.version) return
    const decision = evaluateCurrentGuard(info as MinimalUpdateInfo, true)
    log.info('Update available', {
      version: info.version,
      guardMode: decision.mode,
      guardReason: decision.reason,
      targetArch: decision.targetArch ?? 'none',
    })
    win?.webContents.send('updater:available', {
      version: info.version,
      releaseNotes: info.releaseNotes,
      manualDownloadOnly: decision.mode === 'require_manual_download',
      manualDownloadUrl: decision.manualDownloadUrl,
      manualReleasePageUrl: decision.manualReleasePageUrl,
      targetArch: decision.targetArch,
      guardReason: decision.reason,
      guardMessage: decision.userMessage,
    })
  })

  autoUpdater.on('update-not-available', () => {
    clearGuardState()
    log.debug('No update available')
  })

  autoUpdater.on('download-progress', (progress) => {
    win?.webContents.send('updater:progress', { percent: Math.round(progress.percent) })
  })

  autoUpdater.on('update-downloaded', (info) => {
    log.info('Update downloaded', { version: info.version })
    win?.webContents.send('updater:downloaded', { version: info.version })
  })

  autoUpdater.on('error', (err) => {
    log.warn('Auto-update error', { error: err.message })
  })

  registerSecureIpcHandler('updater:get-runtime-arch', () => {
    return getRuntimeArchitectureInfo()
  })

  registerSecureIpcHandler('updater:open-manual-download', async (_event, input: unknown) => {
    return openOfficialReleaseDownload(input)
  })

  registerSecureIpcHandler('updater:check', async () => {
    clearGuardState()
    try {
      const result = await autoUpdater.checkForUpdates()
      const remoteVersion = result?.updateInfo?.version
      // 插件同时校验预发布版本、系统要求和灰度范围。手动检查必须沿用其结论，
      // 即使响应携带更高版本号，也不能把不可下载的更新展示为可用。
      const available = result?.isUpdateAvailable === true
      const decision = evaluateCurrentGuard(result?.updateInfo as MinimalUpdateInfo | undefined, available)
      if (decision.mode === 'passthrough_non_mac') {
        return { available, version: remoteVersion }
      }
      return {
        available,
        version: remoteVersion,
        manualDownloadOnly: available && decision.mode === 'require_manual_download',
        manualDownloadUrl: decision.manualDownloadUrl,
        manualReleasePageUrl: decision.manualReleasePageUrl,
        targetArch: decision.targetArch,
        guardReason: decision.reason,
        guardMessage: decision.userMessage,
      }
    } catch (err) {
      clearGuardState()
      log.warn('Auto-update check failed', { errorType: err instanceof Error ? err.name : 'unknown' })
      return { available: false, error: '检查更新失败，请检查网络连接或稍后重试。' }
    }
  })

  registerSecureIpcHandler('updater:download', async () => {
    const runtimeArch = getRuntimeArchitectureInfo()
    if (runtimeArch.osPlatform === 'darwin') {
      const decision = activeMacUpdateGuardDecision
      if (!decision || decision.mode !== 'allow_auto_download') {
        const message = decision?.userMessage
          ?? '无法确认更新包与当前 Mac 架构一致，已停止自动下载；请前往官方 Release 页面手动下载对应安装包。'
        throw new Error(message)
      }
    }
    await autoUpdater.downloadUpdate()
  })

  registerSecureIpcHandler('updater:install', () => {
    isQuitting = true
    autoUpdater.quitAndInstall()
  })
}

// ── App 生命周期 ──

app.whenReady().then(async () => {
  // 统一收敛默认会话与工作区浏览器分区的媒体权限：仅放行受信任主窗口顶层页面用户触发的音频采集，拒绝摄像头/webview/子框架/预览协议。
  installSpeechMediaPermissionHandlers(
    session.defaultSession,
    session.fromPartition('persist:workspace-browser'),
    isTrustedMainWindowDocument,
  )
  // 受控隔离协议仅回放主进程暂存的本地 HTML 预览及其授权项目内受控静态子资源；
  // 独占 origin 离线 CSP 绝不放开外网、file:、越界/符号链接逃逸，也不继承或放宽主窗口 CSP。
  protocol.handle('myagent-preview', (request) => handleStagedPreviewProtocolRequest(request))

  // 限制工作区内置 <webview> 只能访问 HTTP(S)，新开窗口统一留在当前 webview 内，禁止拉起任意外部协议。
  // 背景：Electron <webview> 必须配合渲染侧 allowpopups 才会把 target="_blank" / window.open 交给 setWindowOpenHandler；
  // 设计意图：此处固定返回 deny 禁止真正弹窗，只把合法 HTTP(S) 链接在当前 webview 原地打开；
  // 关键约束：绝不可返回 allow，也不可放行非 http/https 协议。
  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() !== 'webview') return
    const guardWebviewUrl = (navEvent: Electron.Event, navUrl: string) => {
      try {
        const parsed = new URL(navUrl)
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          navEvent.preventDefault()
        }
      } catch {
        navEvent.preventDefault()
      }
    }
    contents.on('will-navigate', guardWebviewUrl)
    contents.on('will-redirect', guardWebviewUrl)
    contents.setWindowOpenHandler(({ url }) => {
      try {
        const parsed = new URL(url)
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          void contents.loadURL(parsed.toString()).catch(() => {})
        }
      } catch { /* ignore */ }
      return { action: 'deny' }
    })
  })
  const database = await getDatabase()
  startDiagnosticHistory(database)
  if (isExternalEvalHeadlessMode) {
    initSkillSystem(toolRegistry).then(() => {
      syncAgentHostSkills(getLoadedSkills())
    }).catch(err => log.warn('Skill init failed', { error: String(err) }))
    try {
      const { loadRules } = await import('./sandbox/permission-engine')
      const rulesJson = await settings.getSetting('permissionRules')
      loadRules(rulesJson || '[]')
    } catch (err) {
      log.warn('Permission rules load failed', { error: String(err) })
    }
    startExternalEvalController()
    log.info('External eval headless controller ready')
    return
  }
  startExternalEvalController()
  registerHostPresenceIdleReader(() => powerMonitor.getSystemIdleTime())
  startProactiveEvidence(database)
  try { recoverPendingBackupMedia(database, app.getPath('userData')) }
  catch { log.warn('Backup media startup reconciliation deferred') }
  try { await pruneEmptyDraftSessions() }
  catch (err) { log.warn('Failed to prune empty draft sessions', { errorType: err instanceof Error ? err.name : 'unknown' }) }
  bindHealthActivityCheckers({
    isChatGenerating: hasAnyActiveChatSession,
    isRoleSwitching: isCompanionRoleSwitching,
  })
  setIpcTimingObserver(recordAppHealthIpcTiming)
  await startAppHealthService().catch(err => log.warn('App health service startup deferred', { errorType: err instanceof Error ? err.name : 'unknown' }))
  await createWindow()
  createTray()
  setupAutoUpdater()
  markAppHealthStartupStage('ready')

  bindWakeShortcutHandler(() => showWindow())
  void syncGlobalWakeShortcut()

  win!.on('close', (e) => {
    if (!isQuitting) {
      let closeToTray = true
      try {
        closeToTray = settings.getAllSettingsReadOnly().closeToTray !== 'false'
      } catch {
        closeToTray = true
      }
      if (closeToTray) {
        e.preventDefault()
        win?.hide()
      } else {
        isQuitting = true
      }
    }
  })

  initSkillSystem(toolRegistry).then(() => {
    syncAgentHostSkills(getLoadedSkills())
  }).catch(err => log.warn('Skill init failed', { error: String(err) }))
  restoreMcpConnections()
    .then(() => mark('mcp_ready'))
    .catch(err => log.warn('MCP restore failed', { error: String(err) }))
  initScheduler().catch(err => log.warn('Scheduler init failed', { error: String(err) }))

  // 加载持久审批记录（sandbox approval-store）
  const { loadPersistentApprovals } = await import('./sandbox/approval-store')
  loadPersistentApprovals().catch(err => log.warn('Persistent approvals load failed', { error: String(err) }))

  // 自定义权限规则 → permission-engine 第一层（settings.permissionRules JSON）
  try {
    const { loadRules } = await import('./sandbox/permission-engine')
    const rulesJson = await settings.getSetting('permissionRules')
    loadRules(rulesJson || '[]')
  } catch (err) {
    log.warn('Permission rules load failed', { error: String(err) })
  }

  // M11：恢复上次崩溃中断的后台任务（从 SQLite background_tasks 表重载 pending 状态）
  const { taskQueue } = await import('./services/task-queue')
  taskQueue.recoverPendingTasks().catch(err => log.warn('Task recovery failed', { error: String(err) }))
  void recoverCompanionFollowups()

  // W2：活跃主角生活世界 tick（非活跃不推进）
  startLifeTicker()

  if (!VITE_DEV_SERVER_URL) {
    setTimeout(() => { void autoUpdater.checkForUpdates().catch(() => {}) }, 3000)
  }
}).catch(err => {
  log.error('App bootstrap failed', { error: String(err) })
})

app.on('before-quit', () => {
  isQuitting = true
})

const quitCoordinator = createQuitCoordinator({
  runSyncCleanup() {
    setIpcTimingObserver(null)
    stopAppHealthService()
    stopDiagnosticHistory()
    stopProactiveEvidence()
    globalShortcut.unregisterAll()
    shutdownScheduler()
    stopLifeTicker()
    closeAllProjectWatchers()
    shutdownDebugEvalRunner()
    clearAllMicrophoneCaptureLeases()
    speechService.shutdown()
  },
  async runAsyncCleanup() {
    await shutdownAllTerminalRuns().catch(() => {})
    await disposePreviewEngine().catch((err) => {
      log.warn('Failed to dispose preview engine on quit', { errorType: err instanceof Error ? err.name : 'unknown' })
    })
    await runtime.shutdown().catch(() => {})
    await mcpManager.disconnectAll().catch(() => {})
  },
  finalize() {
    closeDatabase()
  },
  requestQuit() {
    app.quit()
  },
})

app.on('will-quit', (event) => {
  quitCoordinator.handleWillQuit(event)
})

app.on('window-all-closed', () => {
  // 有 Tray 时不退出，只在 macOS 以外 + 真正退出时 quit
  if (process.platform !== 'darwin' && isQuitting) app.quit()
})

app.on('second-instance', () => {
  showWindow()
})

app.on('activate', () => {
  showWindow()
})
