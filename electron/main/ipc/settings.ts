import { registerSecureIpcHandler } from './ipc-security'
import { requestInAppConfirm } from './in-app-confirm'
import { compileConnectionRequest } from '../prompts/registered-request'
import os from 'node:os'
import { app, BrowserWindow, dialog, nativeTheme, shell } from 'electron'
import * as settings from '../storage/settings-store'
import type { AppSettings } from '../storage/settings-store'
import { applyAppIconChange, getAppIconStatus, syncAppIcon } from '../services/app-icon-service'
import { applyGlobalWakeShortcut } from '../services/global-shortcut-service'
import { applyAppHealthMonitoringSetting } from '../services/app-health'
import { speechService } from '../services/speech-service'
import { clearAllMicrophoneCaptureLeases } from '../services/speech-permissions'
import { isValidCustomShortcutsJson, isValidShortcutAccelerator } from '../../../src/shared/shortcuts'
import { getDailyUsage } from '../agent/token-budget'
import { loadRules, validatePermissionRules } from '../sandbox/permission-engine'
import { getOsSandboxCapability } from '../sandbox/os-sandbox'
import { getRuntimeArchitectureInfo } from '../services/runtime-architecture'
import { normalizeAppVersion } from '../../../src/shared/app-health'
import { chatComplete, LLMError } from '../llm/index'
import { loadMainLLMConfig } from '../llm/aux-config'
import { sameConnectionEndpoint, validateLLMConnectionTestInput } from '../../../src/shared/llm-connection-test'
import { MODEL_FETCH_MESSAGES, normalizeConnectionModels, validateLLMModelFetchInput } from '../../../src/shared/llm-model-fetch'
import { fetchRemoteModels } from '../llm/model-discovery'
import type { LLMConnectionTestInput, LLMConnectionTestResult, LLMModelFetchInput, LLMModelFetchResult, RendererSettings, WebSearchTestInput, WebSearchTestResult } from '../../../src/shared/types'
import { executeWebSearchQuery, normalizeWebSearchProvider, resolveStoredDeepSeekApiKey, WEB_SEARCH_PROVIDERS } from '../tools/builtins/web-search'
import { redactMcpConfigsForRenderer, hasNewOrChangedEnabledMcpConfig, mergeMcpConfigListSecrets, parseStoredMcpConfigs } from '../mcp/config-security'
import { withMcpConfigLock } from '../mcp/config-lock'
import { z } from 'zod'
import { hasLLMAuthentication } from '../../../src/shared/llm-connection-test'
import { modelParameterError } from '../../../src/shared/model-parameters'
import { validateChatDisplayPreferencesJson } from '../../../src/shared/chat-display'
import { isThinkingEffort } from '../../../src/shared/model-thinking'

import { isValidDeepSeekSpeechVoice, isValidSpeechInputMode, isValidSpeechTtsMode, isValidSpeechVoiceOverridesJson } from '../../../src/shared/speech'
import { beginModelDiagnostic } from './model-diagnostic-operation'

const modelConfigurationSchema = z.object({
  connections: z.string().max(settings.MAX_SETTING_VALUE_LENGTH),
  routes: z.string().max(settings.MAX_SETTING_VALUE_LENGTH),
})
const connectionListSchema = z.array(z.object({
  id: z.string().min(1).max(256), name: z.string().max(1024), baseUrl: z.string().max(8192),
  model: z.string().max(1024), enabled: z.boolean(), apiKey: z.string().max(65536).optional(),
  models: z.array(z.object({
    id: z.string().min(1).max(1024),
    enabled: z.boolean(),
    contextWindow: z.number().int().positive().optional(),
    maxOutputTokens: z.number().int().positive().optional(),
  })).max(2000).optional(),
  provider: z.enum(['auto', 'openai', 'anthropic', 'gemini']).optional(),
  source: z.enum(['official', 'coding', 'relay', 'local', 'custom']).optional(), presetId: z.string().max(256).optional(),
})).max(1000)
const routeListSchema = z.array(z.object({
  purpose: z.enum(['primary', 'auxiliary', 'image']), connectionId: z.string().min(1).max(256),
  model: z.string().max(1024), enabled: z.boolean(),
})).max(3000)
let modelConfigurationWrites: Promise<void> = Promise.resolve()

/** 同组配置包含凭据读改写；按请求顺序串行且失败释放，错误仍通过原 Promise 返回调用方。 */
function withModelConfigurationWrite(action: () => Promise<void>): Promise<void> {
  const next = modelConfigurationWrites.then(action)
  modelConfigurationWrites = next.then(() => undefined, () => undefined)
  return next
}

/** 判断路由集合中是否包含至少一条启用且指向有效连接的生图路由。 */
function hasEnabledImageRoute(
  routesInput: unknown,
  connections?: ReadonlyArray<{ id: string; enabled: boolean; baseUrl: string; model: string }>,
): boolean {
  let routes: unknown = routesInput
  if (typeof routes === 'string') {
    try { routes = JSON.parse(routes) } catch { return false }
  }
  if (!Array.isArray(routes)) return false
  return routes.some((item) => {
    if (!item || typeof item !== 'object') return false
    const route = item as Record<string, unknown>
    if (route.purpose !== 'image' || route.enabled !== true || typeof route.connectionId !== 'string' || !route.connectionId.trim()) {
      return false
    }
    if (!connections) return true
    const conn = connections.find((c) => c.id === route.connectionId)
    if (!conn || !conn.enabled || !conn.baseUrl.trim()) return false
    const modelId = typeof route.model === 'string' && route.model.trim() ? route.model.trim() : conn.model.trim()
    return Boolean(modelId)
  })
}

const RENDERER_BLOCKED_SETTING_KEYS = new Set<keyof AppSettings>(['currentProject', 'recentProjects', 'mcpOAuthTokens'])

function mergeModelConnectionSecrets(nextRaw: string, previousRaw: string): string {
  let next: unknown
  let previous: unknown
  try { next = JSON.parse(nextRaw); previous = JSON.parse(previousRaw) } catch { throw new Error('模型连接配置无效') }
  if (!Array.isArray(next) || !Array.isArray(previous)) throw new Error('模型连接配置无效')
  const oldById = new Map(previous.filter((item) => item && typeof item === 'object').map((item) => [String((item as Record<string, unknown>).id), item as Record<string, unknown>]))
  return JSON.stringify(next.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item
    const connection = item as Record<string, unknown>
    const old = oldById.get(String(connection.id))
    const apiKey = typeof connection.apiKey === 'string' && connection.apiKey.trim()
      ? connection.apiKey
      : old && sameConnectionEndpoint(old, connection) && typeof old.apiKey === 'string' ? old.apiKey : ''
    const { hasApiKey: _hasApiKey, ...rest } = connection
    const models = normalizeConnectionModels({ model: typeof rest.model === 'string' ? rest.model : '', models: Array.isArray(rest.models) ? rest.models as Array<{ id?: string; enabled?: boolean }> : [] })
    return { ...rest, apiKey, models, model: models[0]?.id ?? (typeof rest.model === 'string' ? rest.model : '') }
  }))
}

export function isRendererWritableSettingKey(value: unknown): value is keyof AppSettings {
  return typeof value === 'string' && settings.isAppSettingKey(value)
    && !RENDERER_BLOCKED_SETTING_KEYS.has(value as keyof AppSettings)
}

/**
 * 主进程向 Renderer 暴露的设置安全视图。
 *
 * 背景：设置存储层必须能解密 API Key/MCP env 供生产调用，但 Renderer 可能被 XSS、
 * 恶意插件或不受信任的 Markdown 影响，不能因此获得长期凭据原文。
 * 设计意图：保留 UI 所需的普通设置和“是否已配置”状态；敏感值只返回空串/脱敏哨兵。
 * 关键约束：任何新增敏感设置都必须在这里显式脱敏，而不是直接返回 getAllSettings()。
 */
export async function getRendererSettings(): Promise<RendererSettings> {
  const stored = await settings.getAllSettings()
  const mainConfig = await loadMainLLMConfig()
  let modelConnections = '[]'
  try {
    const parsed = JSON.parse(stored.modelConnections)
    if (Array.isArray(parsed)) {
      modelConnections = JSON.stringify(parsed.map((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return item
        const connection = item as Record<string, unknown>
        const hasApiKey = typeof connection.apiKey === 'string' && Boolean(connection.apiKey.trim())
        return { ...connection, apiKey: '', hasApiKey }
      }))
    }
  } catch {
    modelConnections = '[]'
  }
  return {
    ...stored,
    llmApiKey: '',
    llmApiKeyConfigured: stored.llmApiKey.trim() ? 'true' : 'false',
    llmConnectionReady: hasLLMAuthentication(mainConfig) && Boolean(mainConfig.model?.trim()) ? 'true' : 'false',
    llmEffectiveModel: mainConfig.model,
    llmEffectiveBaseUrl: mainConfig.baseUrl,
    mcpServers: redactMcpConfigsForRenderer(stored.mcpServers),
    mcpOAuthTokens: '',
    modelConnections,
    webSearchProvider: normalizeWebSearchProvider(stored.webSearchProvider),
    webSearchApiKey: '',
    webSearchApiKeyConfigured: typeof stored.webSearchApiKey === 'string' && stored.webSearchApiKey.trim() ? 'true' : 'false',
  }
}

async function confirmHighRiskSettingChange(
  title: string,
  message: string,
  confirmLabel: string,
): Promise<boolean> {
  const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0]
  if (!win) return false
  return requestInAppConfirm(win, {
    title,
    message,
    confirmLabel,
    cancelLabel: '取消',
    tone: 'danger',
  })
}

export function registerSettingsIPC(): void {
  registerSecureIpcHandler('settings:get', async () => getRendererSettings())
  registerSecureIpcHandler('settings:sync-native-theme', (_event, mode: unknown) => {
    if (mode !== 'light' && mode !== 'dark') throw new Error('无效的窗口主题')
    // Windows 原生标题栏读不到页面样式。只同步明暗，避免另存一份偏好或改变其他平台的原生外观。
    if (process.platform === 'win32' && nativeTheme.themeSource !== mode) nativeTheme.themeSource = mode
  })

  registerSecureIpcHandler('settings:save-model-configuration', async (_event, input: unknown) => {
    const parsed = modelConfigurationSchema.safeParse(input)
    if (!parsed.success) throw new Error('模型配置无效或超出长度限制')
    let connections: unknown, routes: unknown
    try { connections = JSON.parse(parsed.data.connections); routes = JSON.parse(parsed.data.routes) }
    catch { throw new Error('模型配置格式无效') }
    const checkedConnections = connectionListSchema.safeParse(connections)
    const checkedRoutes = routeListSchema.safeParse(routes)
    if (!checkedConnections.success || !checkedRoutes.success
      || new Set(checkedConnections.data.map((item) => item.id)).size !== checkedConnections.data.length) {
      throw new Error('模型连接或用途路由无效')
    }
    return withModelConfigurationWrite(async () => {
      const nextHasImageRoute = hasEnabledImageRoute(checkedRoutes.data, checkedConnections.data)
      const previousRoutesRaw = nextHasImageRoute ? await settings.getSetting('modelRoutes') : ''
      const merged = mergeModelConnectionSecrets(JSON.stringify(checkedConnections.data), await settings.getSetting('modelConnections'))
      await settings.saveModelConfiguration({ connections: merged, routes: JSON.stringify(checkedRoutes.data) })
      // 背景：用户显式配置生图模型（冷启动或设置页首次绑定 image 路由）时，
      //       companionMomentImagePolicy 默认为 'never'，会导致伙伴永远不会自动发带图朋友圈。
      // 设计意图：仅在「此前无可用 image 路由 → 本次新增有效 image 路由」且当前配图策略仍为默认 'never' 时，
      //           自动切换为 'generated'（默认每天最多 1 张控费）；不覆盖用户后续手动改回 'never' 或 'existing' 的选择。
      // 关键约束：仅在 nextHasImageRoute 为真时才多读 modelRoutes，不改变无生图路由时的读写次数与串行语义。
      if (nextHasImageRoute && !hasEnabledImageRoute(previousRoutesRaw)) {
        const currentPolicy = await settings.getSetting('companionMomentImagePolicy')
        if (!currentPolicy || currentPolicy === 'never') {
          await settings.setSetting('companionMomentImagePolicy', 'generated')
        }
      }
    })
  })

  registerSecureIpcHandler('settings:set', async (_event, key: string, value: string) => {
    if (!isRendererWritableSettingKey(key)) {
      throw new Error('无效的设置项')
    }
    if (typeof value !== 'string' || value.length > settings.MAX_SETTING_VALUE_LENGTH) {
      throw new Error('设置值无效或超出长度限制')
    }
    const parameterError = modelParameterError(key, value)
    if (parameterError) throw new Error(parameterError)
    if (key === 'executionMode' && value === 'full-access') {
      const previous = await settings.getSetting('executionMode')
      if (previous !== 'full-access' && !await confirmHighRiskSettingChange(
        '启用完全访问？',
        '启用后，工具将跳过逐次审批，直接执行文件修改与命令等高风险操作。',
        '启用完全访问',
      )) {
        throw new Error('用户取消高风险设置变更')
      }
    }

    if (key === 'mcpServers') {
      // 整表保存与向导新增、工具许可共用锁；解密合并到写盘必须在同一临界区，旧快照冲突另行处理。
      return withMcpConfigLock(async () => {
        const previousRaw = await settings.getSetting('mcpServers')
        const merged = mergeMcpConfigListSecrets(value, previousRaw)
        if (!merged.ok) throw new Error(merged.error)
        const previousList = parseStoredMcpConfigs(previousRaw)
        if (hasNewOrChangedEnabledMcpConfig(previousList, merged.configs)
          && !await confirmHighRiskSettingChange(
            '保存并启用 MCP 服务？',
            '启用的 MCP 服务可能启动本地进程、访问文件或联网，请仅启用信任的配置。',
            '保存并启用',
          )) throw new Error('用户取消高风险设置变更')
        await settings.setSetting('mcpServers', merged.json)
      })
    }
    if (key === 'modelConnections' || key === 'modelRoutes') {
      return withModelConfigurationWrite(async () => {
        if (key === 'modelConnections') value = mergeModelConnectionSecrets(value, await settings.getSetting('modelConnections'))
        await settings.setSetting(key, value)
      })
    }

    if (key === 'permissionRules') validatePermissionRules(value || '[]')
    if (key === 'closeToTray' && value !== 'true' && value !== 'false') {
      throw new Error('关闭窗口行为设置值无效')
    }
    if (key === 'autoStartOnLogin' && value !== 'true' && value !== 'false') {
      throw new Error('开机自启动设置值无效')
    }
    if (key === 'sendShortcut' && value !== 'enter' && value !== 'ctrl-enter') {
      throw new Error('发送快捷键设置值无效')
    }
    if (key === 'globalWakeShortcut' && !isValidShortcutAccelerator(value)) {
      throw new Error('全局唤出快捷键设置值无效')
    }
    if (key === 'customShortcuts' && !isValidCustomShortcutsJson(value)) {
      throw new Error('自定义快捷键设置值无效')
    }
    if (key === 'webSearchProvider' && !(WEB_SEARCH_PROVIDERS as readonly string[]).includes(value)) {
      throw new Error('联网搜索服务商设置值无效')
    }
    if (key === 'companionAutonomousLifeEnabled' && value !== 'true' && value !== 'false') {
      throw new Error('后台自主生活开关设置值无效')
    }
    if (key === 'companionAutonomousLifeDecision' && value !== '' && value !== 'enabled' && value !== 'paused') {
      throw new Error('后台自主生活授权状态无效')
    }
    if (key === 'companionWorldDailyAuxBudget') {
      const n = Number.parseInt(value, 10)
      if (!Number.isFinite(n) || String(n) !== value.trim() || n < 0 || n > 50) {
        throw new Error('每日辅助模型调用上限需为 0–50 之间的整数')
      }
    }
    if (key === 'appHealthMonitoringEnabled' && value !== 'true' && value !== 'false') {
      throw new Error('本地性能监测开关设置值无效')
    }
    if (key === 'appHealthProactiveTipsEnabled' && value !== 'true' && value !== 'false') {
      throw new Error('卡顿主动提醒开关设置值无效')
    }
    if (key === 'llmGenerationParamsEnabled' && value !== 'true' && value !== 'false') {
      throw new Error('自定义生成参数开关设置值无效')
    }
    if (key === 'llmThinkingEffortEnabled' && value !== 'true' && value !== 'false') {
      throw new Error('自定义思考强度开关设置值无效')
    }
    if (key === 'llmThinkingEffort' && !isThinkingEffort(value)) {
      throw new Error('默认思考强度设置值无效')
    }
    if (key === 'chatDisplayPreferences') {
      const displayErr = validateChatDisplayPreferencesJson(value)
      if (displayErr) throw new Error(displayErr)
    }
    if (key === 'macArchPromptDismissedVersion') {
      const trimmed = value.trim()
      if (value !== trimmed || (trimmed !== '' && normalizeAppVersion(trimmed) !== trimmed)) {
        throw new Error('架构提示关闭版本号格式无效')
      }
    }
    if (key === 'speechConnectionId') {
      if (value !== value.trim() || value.length > 256) {
        throw new Error('语音连接 ID 格式无效')
      }
    }
    if (
      (key === 'speechInputEnabled'
        || key === 'speechInputCloudConsent'
        || key === 'speechInputSegmentedConsent'
        || key === 'speechTtsCloudConsent'
        || key === 'speechAutoReadEnabled'
        || key === 'speechAutoReadConsent')
      && value !== 'true' && value !== 'false'
    ) {
      throw new Error('语音开关设置值无效')
    }
    if (key === 'speechInputMode' && !isValidSpeechInputMode(value)) {
      throw new Error('语音输入模式设置值无效')
    }
    if (key === 'speechTtsMode' && !isValidSpeechTtsMode(value)) {
      throw new Error('朗读方式设置值无效')
    }
    if (key === 'speechDefaultVoice' && !isValidDeepSeekSpeechVoice(value)) {
      throw new Error('默认语音音色设置值无效')
    }
    if (key === 'speechVoiceByRole' && !isValidSpeechVoiceOverridesJson(value)) {
      throw new Error('伙伴音色覆盖配置格式无效')
    }

    // API Key/MCP secret 只在主进程处理；Renderer 永远只能收到安全视图或脱敏哨兵。
    await settings.setSetting(key as keyof AppSettings, value)
    // 自定义权限规则热更新 → 立即刷入责任链第一层
    if (key === 'permissionRules') {
      loadRules(value || '[]')
    }
    if (key === 'appIconTooltip') {
      void syncAppIcon()
    }
    if (key === 'globalWakeShortcut') {
      applyGlobalWakeShortcut(value)
    }
    if (key === 'appHealthMonitoringEnabled') {
      applyAppHealthMonitoringSetting(value === 'true')
    }
    // 取消授权、关闭语音开关、切换输入模式或变更绑定连接时，立即中止对应在途语音请求并撤销麦克风租约。
    if (
      ((key === 'speechInputEnabled' || key === 'speechInputCloudConsent' || key === 'speechInputSegmentedConsent') && value !== 'true')
      || key === 'speechInputMode'
    ) {
      clearAllMicrophoneCaptureLeases()
      speechService.cancelAllByKind('asr')
    }
    if (
      (key === 'speechTtsMode' && value !== 'deepseek')
      || ((key === 'speechTtsCloudConsent' || key === 'speechAutoReadEnabled' || key === 'speechAutoReadConsent') && value !== 'true')
    ) {
      speechService.cancelAllByKind('tts')
    }
    if (key === 'speechConnectionId') {
      clearAllMicrophoneCaptureLeases()
      speechService.cancelAllByKind('all')
    }
    if (key === 'autoStartOnLogin' && app.isPackaged) {
      try {
        app.setLoginItemSettings({ openAtLogin: value === 'true' })
      } catch {
        // 平台不支持或权限受限时保留设置值，不阻断保存
      }
    }
  })

  registerSecureIpcHandler('settings:get-runtime-summary', async () => {
    const dailyBudgetRaw = await settings.getSetting('dailyTokenBudget')
    const rawUserData = app.getPath('userData')
    const home = os.homedir()
    const displayDataDir = home && rawUserData.toLowerCase().startsWith(home.toLowerCase())
      ? `~${rawUserData.slice(home.length)}`
      : rawUserData
    return {
      dailyUsed: getDailyUsage(),
      dailyBudget: Number.parseInt(dailyBudgetRaw || '0', 10) || 0,
      appVersion: app.getVersion(),
      isPackaged: app.isPackaged,
      dataDir: displayDataDir,
      osSandbox: getOsSandboxCapability(),
      runtimeArch: getRuntimeArchitectureInfo(),
    }
  })

  registerSecureIpcHandler('settings:get-app-icon-status', async () => getAppIconStatus())

  registerSecureIpcHandler('settings:pick-app-icon', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
    const opts: Electron.OpenDialogOptions = {
      title: '选择应用图标图片',
      properties: ['openFile'],
      filters: [{ name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'webp', 'ico', 'bmp'] }],
    }
    const picked = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (picked.canceled || !picked.filePaths[0]) {
      return { ok: false, cancelled: true, summary: '' }
    }
    const result = await applyAppIconChange({ mode: 'file', target: picked.filePaths[0] })
    const status = await getAppIconStatus()
    return { ...result, status }
  })

  registerSecureIpcHandler('settings:reset-app-icon', async () => {
    const result = await applyAppIconChange({ mode: 'companion', tooltip: '' })
    const status = await getAppIconStatus()
    return { ...result, status }
  })

  registerSecureIpcHandler('settings:open-data-dir', async () => {
    const dir = app.getPath('userData')
    const err = await shell.openPath(dir)
    if (err) {
      return { ok: false, error: '无法打开本机数据目录，请稍后重试。' }
    }
    return { ok: true, path: dir }
  })

  registerSecureIpcHandler('settings:test-connection', async (event, input: LLMConnectionTestInput): Promise<LLMConnectionTestResult> => {
    const validated = validateLLMConnectionTestInput(input)
    if (!validated.ok) return validated

    const cancelled = { ok: false as const, error: '连接测试已取消，请重新发起' }
    const operation = beginModelDiagnostic(event)
    if (!operation) return cancelled
    const startedAt = Date.now()
    try {
      const storedKey = validated.value.useStoredApiKey
        ? await resolveStoredConnectionApiKey(validated.value)
        : ''
      if (!operation.isActive()) return cancelled
      const config = await loadMainLLMConfig({
        apiKey: validated.value.apiKey || storedKey,
        baseUrl: validated.value.baseUrl,
        model: validated.value.model,
        ...(validated.value.provider ? { provider: validated.value.provider } : {}),
      })
      if (!operation.isActive()) return cancelled
      if (!hasLLMAuthentication(config)) return { ok: false, error: '请先配置 API Key' }
      await chatComplete({
        config: {
          ...config,
          temperature: 0,
          maxTokens: 32,
        },
        request: compileConnectionRequest(),
        caller: 'connection-test',
        timeoutMs: 15_000,
        signal: operation.signal,
      })
      if (!operation.isActive()) return cancelled
      return { ok: true, model: config.model, ms: Date.now() - startedAt }
    } catch (error) {
      if (!operation.isActive()) return cancelled
      return { ok: false, error: connectionTestError(error) }
    } finally {
      operation.finish()
    }
  })

  registerSecureIpcHandler('settings:fetch-models', async (event, input: LLMModelFetchInput): Promise<LLMModelFetchResult> => {
    const validated = validateLLMModelFetchInput(input)
    if (!validated.ok) return { ok: false, error: validated.error, reason: validated.reason, retryable: validated.reason !== 'missing-key' }
    const cancelled: LLMModelFetchResult = { ok: false, error: '获取模型已取消，请重新发起', reason: 'network', retryable: true }
    const operation = beginModelDiagnostic(event)
    if (!operation) return cancelled
    try {
      const storedKey = validated.value.useStoredApiKey
        ? await resolveStoredConnectionApiKey(validated.value)
        : ''
      if (!operation.isActive()) return cancelled
      const config = await loadMainLLMConfig({
        apiKey: validated.value.apiKey || storedKey,
        ...(validated.value.provider ? { provider: validated.value.provider } : {}),
        baseUrl: validated.value.baseUrl,
      })
      if (!operation.isActive()) return cancelled
      if (!hasLLMAuthentication(config)) return { ok: false, error: MODEL_FETCH_MESSAGES.missingKey, reason: 'missing-key', retryable: false }
      const result = await fetchRemoteModels(config, { signal: operation.signal })
      return operation.isActive() ? result : cancelled
    } catch {
      return operation.isActive() ? { ok: false, error: MODEL_FETCH_MESSAGES.network, reason: 'network', retryable: true } : cancelled
    } finally {
      operation.finish()
    }
  })

  registerSecureIpcHandler('settings:test-web-search', async (_event, input?: WebSearchTestInput): Promise<WebSearchTestResult> => {
    const startedAt = Date.now()
    const storedProvider = normalizeWebSearchProvider(await settings.getSetting('webSearchProvider'))
    const provider = input?.provider ? normalizeWebSearchProvider(input.provider) : storedProvider
    const draftKey = typeof input?.apiKey === 'string' ? input.apiKey.trim() : ''
    const storedKey = !draftKey && input?.useStoredApiKey !== false
      ? (await settings.getSetting('webSearchApiKey')).trim()
      : ''
    const effectiveKey = draftKey || storedKey || (provider === 'deepseek' && input?.useStoredApiKey !== false ? await resolveStoredDeepSeekApiKey() : '')
    const outcome = await executeWebSearchQuery({
      query: 'OpenMigo',
      maxResults: 1,
      provider,
      apiKey: effectiveKey,
    })
    if (!outcome.ok) return { ok: false, error: outcome.error }
    return {
      ok: true,
      provider: outcome.provider,
      resultCount: outcome.results.length,
      ms: Date.now() - startedAt,
      keyless: outcome.keyless,
    }
  })
}

/**
 * 按连接读取已存密钥，供测试连接和模型发现使用。
 *
 * 背景：Renderer 只能看到 hasApiKey，不能拿回密钥原文；正式页又必须能测未保存草稿和已保存连接。
 * 设计意图：草稿 Key 优先由调用方传入；已存 Key 同时核对 connectionId、端点与协议，不用全局 llmApiKey 冒充该连接。
 * 关键约束：缺少身份、找不到连接或端点 / 协议变化均返回空串，阻止编辑表单将旧凭据发往新供应商。
 */
async function resolveStoredConnectionApiKey(input: Pick<LLMModelFetchInput, 'connectionId' | 'baseUrl' | 'provider'>): Promise<string> {
  const { connectionId } = input
  if (!connectionId) return ''
  const stored = await settings.getAllSettings()
  try {
    const parsed = JSON.parse(stored.modelConnections)
    if (!Array.isArray(parsed)) return ''
    const match = parsed.find((item) => item && typeof item === 'object' && String((item as Record<string, unknown>).id) === connectionId && sameConnectionEndpoint(item as Record<string, unknown>, input))
    return typeof match?.apiKey === 'string' ? match.apiKey.trim() : ''
  } catch {
    return ''
  }
}

export function connectionTestError(error: unknown): string {
  if (error instanceof LLMError) {
    if (error.status === 401 || error.status === 403) return 'API Key 无效或没有权限'
    if (error.status === 404) return 'Base URL 或模型名不存在'
    if (error.status === 429) return '请求过于频繁，请稍后再试'
  }
  return '连接失败，请检查网络、Base URL、模型名和 API Key'
}
