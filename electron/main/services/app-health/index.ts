/**
 * 应用健康监测服务的主进程运行时装配入口。
 *
 * 背景：主进程入口、IPC、工具端口与 Companion 切角通知需要共享同一个单例健康监测器、
 *       冻结预览管理器与主动轻提示协调器，同时保证测试可独立实例化各子组件。
 * 设计意图：在此集中绑定 Electron 宿主 API（`app.getAppMetrics`、`powerMonitor`、窗口生命周期、
 *           设置存储、受控外链与 IPC 耗时观察者），并对工具层仅通过 `tools/app-health-port.ts` 暴露能力。
 * 关键约束：
 * - 严格遵守分层：不向 `tools/builtins/` 反向导出；通过 `configureAppHealthPort` 注入端口。
 * - 支持 `OPENMIGO_APP_HEALTH_MONITOR=0|1` 环境变量覆盖，便于隔离 Electron 开关对照基准测试。
 */

import os from 'node:os'
import { app, BrowserWindow, powerMonitor, shell } from 'electron'
import {
  isAllowedPerformanceIssueUrl,
  type AppHealthProactiveReminderPayload,
  type AppHealthScope,
  type AppHealthStartupStage,
  type AppHealthSummary,
  type AppHealthTranslationStatus,
  type FrozenFeedbackPreview,
  type OpenFeedbackDraftResult,
} from '../../../../src/shared/app-health'
import * as settings from '../../storage/settings-store'
import { tryReserveCompanionProactiveBudget } from '../../companion/application/proactive-budget'
import {
  MOMENT_TIPS_MAX_PER_DAY_KEY,
  MOMENT_TIPS_MUTED_KEY,
  MOMENT_TIPS_QUIET_END_KEY,
  MOMENT_TIPS_QUIET_START_KEY,
} from '../../companion/life/proactive-settings'
import { queryDiagnosticHistory } from '../../debug/diagnostic-history-service'
import { configureAppHealthPort, resetAppHealthPort } from '../../tools/app-health-port'
import { createLogger } from '../../utils/logger'
import { AppHealthMonitor } from './monitor'
import { HealthFeedbackPreviewService } from './feedback-preview'
import { HealthProactiveReminderCoordinator } from './proactive-reminder'

const log = createLogger('AppHealthService')

let monitor: AppHealthMonitor | null = null
let previewService: HealthFeedbackPreviewService | null = null
let reminderCoordinator: HealthProactiveReminderCoordinator | null = null
let activeWindow: BrowserWindow | null = null
let unsubscribeCompanionSelection: (() => void) | null = null
let powerMonitorBound = false
let proactiveCheckTimer: ReturnType<typeof setTimeout> | null = null
let chatGeneratingCheck: () => boolean = () => false
let roleSwitchingCheck: () => boolean = () => false

function detectTranslationStatus(): AppHealthTranslationStatus {
  try {
    if (process.platform === 'darwin') {
      return app.runningUnderARM64Translation ? 'rosetta2' : 'native'
    }
    if (process.platform === 'win32') {
      if (process.arch === 'ia32' && Boolean(process.env.PROCESSOR_ARCHITEW6432)) return 'wow64'
      return 'native'
    }
    return 'native'
  } catch {
    return 'unknown'
  }
}

function getOrCreateMonitor(): AppHealthMonitor {
  if (monitor) return monitor
  monitor = new AppHealthMonitor({
    getProcessMetrics: () => {
      try {
        return app.getAppMetrics().map((item) => ({
          type: item.type,
          cpuPercent: item.cpu?.percentCPUUsage ?? 0,
          workingSetSizeKiB: item.memory?.workingSetSize ?? 0,
        }))
      } catch {
        return []
      }
    },
    getEnvironmentMeta: () => {
      let gpuCompositing = 'unknown'
      try {
        const status = app.getGPUFeatureStatus()
        if (typeof status?.gpu_compositing === 'string') gpuCompositing = status.gpu_compositing
      } catch {
        gpuCompositing = 'unknown'
      }
      return {
        appVersion: app.getVersion(),
        osPlatform: process.platform,
        osRelease: os.release(),
        processArch: process.arch,
        translationStatus: detectTranslationStatus(),
        gpuCompositing,
      }
    },
    getActiveRoleId: () => {
      try {
        return settings.getAllSettingsReadOnly().activeRoleId || 'default'
      } catch {
        return 'default'
      }
    },
    isChatGenerating: () => chatGeneratingCheck(),
    isRoleSwitching: () => roleSwitchingCheck(),
    queryDiagnosticHistory: (fromEpochMs) => {
      try {
        return queryDiagnosticHistory({ kind: 'span', from: fromEpochMs, limit: 100 })
      } catch {
        return null
      }
    },
    onBlockingRecorded: () => {
      scheduleProactiveCheck()
    },
  })
  return monitor
}

function getOrCreatePreviewService(): HealthFeedbackPreviewService {
  if (previewService) return previewService
  previewService = new HealthFeedbackPreviewService({
    openExternal: async (url) => {
      if (!isAllowedPerformanceIssueUrl(url)) {
        throw new Error('Rejected disallowed performance issue URL')
      }
      await shell.openExternal(url)
    },
  })
  return previewService
}

async function consumeCompanionBudget(roleId: string, nowEpochMs: number, maxPerDay: number): Promise<boolean> {
  return tryReserveCompanionProactiveBudget(roleId, nowEpochMs, maxPerDay)
}

function hasDispatchableMainWindow(): boolean {
  const win = activeWindow
  if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized()) return false
  const wc = win.webContents
  return !wc.isDestroyed() && !wc.isLoadingMainFrame()
}

function dispatchReminderToMainWindow(payload: AppHealthProactiveReminderPayload): { sent: boolean; senderId?: number } {
  const win = activeWindow
  if (!hasDispatchableMainWindow() || !win) return { sent: false }
  const wc = win.webContents
  try {
    wc.send('health:proactive-reminder', payload)
    return { sent: true, senderId: wc.id }
  } catch {
    return { sent: false }
  }
}

function getOrCreateReminderCoordinator(): HealthProactiveReminderCoordinator {
  if (reminderCoordinator) return reminderCoordinator
  reminderCoordinator = new HealthProactiveReminderCoordinator({
    getSettings: async () => {
      const [
        monitoringRaw,
        tipsRaw,
        mutedRaw,
        quietStartRaw,
        quietEndRaw,
        maxPerDayRaw,
      ] = await Promise.all([
        settings.getSetting('appHealthMonitoringEnabled'),
        settings.getSetting('appHealthProactiveTipsEnabled'),
        settings.getSetting(MOMENT_TIPS_MUTED_KEY),
        settings.getSetting(MOMENT_TIPS_QUIET_START_KEY),
        settings.getSetting(MOMENT_TIPS_QUIET_END_KEY),
        settings.getSetting(MOMENT_TIPS_MAX_PER_DAY_KEY),
      ])
      return {
        monitoringEnabled: resolveEffectiveMonitoringSetting(monitoringRaw),
        proactiveTipsEnabled: tipsRaw === 'true',
        momentTipsMuted: ['1', 'true', 'yes'].includes(mutedRaw.trim().toLowerCase()),
        quietStartHourRaw: quietStartRaw,
        quietEndHourRaw: quietEndRaw,
        maxTipsPerDayRaw: maxPerDayRaw,
      }
    },
    canDispatchToWindow: hasDispatchableMainWindow,
    tryConsumeCompanionBudget: consumeCompanionBudget,
    dispatchToWindow: dispatchReminderToMainWindow,
  })
  return reminderCoordinator
}

function scheduleProactiveCheck(): void {
  if (proactiveCheckTimer) clearTimeout(proactiveCheckTimer)
  proactiveCheckTimer = setTimeout(() => {
    proactiveCheckTimer = null
    const mon = monitor
    const coord = reminderCoordinator
    if (!mon || !coord || !mon.isEnabled()) return
    const ctx = mon.getProactiveRuntimeContext()
    void coord.evaluateAndMaybeDispatch(ctx.rawEvents, ctx).catch(() => {
      log.warn('Health proactive reminder evaluation failed')
    })
  }, 2_200)
  proactiveCheckTimer.unref?.()
}

function resolveEffectiveMonitoringSetting(storedRaw: string): boolean {
  if (process.env.OPENMIGO_APP_HEALTH_MONITOR === '0') return false
  if (process.env.OPENMIGO_APP_HEALTH_MONITOR === '1') return true
  return storedRaw === 'true'
}

export function bindHealthActivityCheckers(checkers: {
  isChatGenerating: () => boolean
  isRoleSwitching?: () => boolean
}): void {
  chatGeneratingCheck = checkers.isChatGenerating
  if (checkers.isRoleSwitching) roleSwitchingCheck = checkers.isRoleSwitching
}

/** 启动主进程应用健康监测服务并注入工具端口与白名单 IPC 计时器。 */
export async function startAppHealthService(): Promise<void> {
  const mon = getOrCreateMonitor()
  getOrCreatePreviewService()
  const coord = getOrCreateReminderCoordinator()

  configureAppHealthPort({
    isMonitoringEnabled: () => mon.isEnabled(),
    getSummary: (scope) => mon.getSummary(scope),
  })

  if (!unsubscribeCompanionSelection) {
    unsubscribeCompanionSelection = settings.subscribeCompanionSelectionCommitted(() => {
      try {
        const roleId = settings.getAllSettingsReadOnly().activeRoleId || 'default'
        mon.onRoleChanged(roleId)
        coord.onRoleChanged(roleId)
      } catch {
        // 忽略读取异常
      }
    })
  }

  if (!powerMonitorBound) {
    powerMonitorBound = true
    powerMonitor.on('suspend', () => mon.onSystemSuspend())
    powerMonitor.on('lock-screen', () => mon.onSystemSuspend())
    powerMonitor.on('resume', () => mon.onSystemResume())
    powerMonitor.on('unlock-screen', () => mon.onSystemResume())
  }

  let enabled = false
  try {
    enabled = resolveEffectiveMonitoringSetting(await settings.getSetting('appHealthMonitoringEnabled'))
  } catch {
    enabled = process.env.OPENMIGO_APP_HEALTH_MONITOR === '1'
  }
  mon.setEnabled(enabled)
}

export function bindAppHealthWindow(win: BrowserWindow): void {
  activeWindow = win
  const mon = getOrCreateMonitor()
  const senderId = win.webContents.id
  win.on('show', () => mon.onWindowVisibilityChanged(true))
  win.on('focus', () => mon.onWindowVisibilityChanged(true))
  win.on('hide', () => mon.onWindowVisibilityChanged(false))
  win.on('minimize', () => mon.onWindowVisibilityChanged(false))
  win.on('blur', () => mon.onWindowVisibilityChanged(false))
  win.once('closed', () => {
    if (activeWindow === win) activeWindow = null
    mon.onWindowDestroyed(senderId)
  })
}

export function markAppHealthStartupStage(stage: AppHealthStartupStage): void {
  getOrCreateMonitor().markStartupStage(stage)
}

export function applyAppHealthMonitoringSetting(enabled: boolean): void {
  const effective = process.env.OPENMIGO_APP_HEALTH_MONITOR === '0'
    ? false
    : process.env.OPENMIGO_APP_HEALTH_MONITOR === '1'
      ? true
      : enabled
  getOrCreateMonitor().setEnabled(effective)
  if (!effective) {
    previewService?.clear()
  }
}

export function ingestRendererHealthMetrics(senderId: number, payload: unknown): { accepted: boolean; reason?: string } {
  return getOrCreateMonitor().ingestRendererSample(senderId, payload)
}

export function getAppHealthSummary(scope: AppHealthScope = 'last_5m'): AppHealthSummary {
  return getOrCreateMonitor().getSummary(scope)
}

export function clearAppHealthSamples(): void {
  getOrCreateMonitor().clearSamples()
  previewService?.clear()
}

export function prepareHealthFeedbackPreview(scope: AppHealthScope = 'last_5m'): FrozenFeedbackPreview {
  const summary = getOrCreateMonitor().getSummary(scope)
  return getOrCreatePreviewService().createPreview(summary)
}

export async function openHealthFeedbackDraft(input: unknown): Promise<OpenFeedbackDraftResult> {
  if (!getOrCreateMonitor().isEnabled()) {
    return {
      ok: false,
      opened: false,
      status: 'open_failed',
      message: '本地性能监测当前未启用，已禁用外发草稿。',
      fallbackCopyAvailable: true,
    }
  }
  return getOrCreatePreviewService().openDraft(input)
}

export function acknowledgeHealthReminderReceipt(senderId: number, receipt: unknown): { accepted: boolean } {
  return getOrCreateReminderCoordinator().acknowledgeReceipt(senderId, receipt)
}

export function recordAppHealthIpcTiming(channel: string, durationMs: number): boolean {
  return monitor ? monitor.recordIpcTiming(channel, durationMs) : false
}

export function stopAppHealthService(): void {
  if (proactiveCheckTimer) {
    clearTimeout(proactiveCheckTimer)
    proactiveCheckTimer = null
  }
  resetAppHealthPort()
  unsubscribeCompanionSelection?.()
  unsubscribeCompanionSelection = null
  monitor?.stopAndClear()
  previewService?.clear()
  reminderCoordinator?.reset()
  activeWindow = null
}
