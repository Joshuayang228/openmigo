/**
 * 应用严重卡顿恢复后的伙伴主动轻提示协调器。
 *
 * 背景：当应用在前台 60 秒内连续出现 3 次以上独立的 1 秒+ 交互阻塞并在随后恢复时，
 *       需要由当前伙伴发出一次克制、可核实、零额外模型调用的本地轻提示，提供查看脱敏报告入口。
 * 设计意图：复用既有静音、勿扰、伙伴每日提醒额度与一次性窗口呈现回执边界；严格隔离输入中、
 *           生成中与切角场景，绝不跨角色补发，也不改写任何对话消息、计时、工具结果或附件。
 * 关键约束：
 * - 零 LLM 调用：提示文案完全由本地可核实事实模板构造。
 * - 每天最多提示 1 次；用户拒绝/关闭后当日不再提醒。
 * - 内存趋势本身不触发本提醒。
 */

import { randomUUID } from 'node:crypto'
import {
  APP_HEALTH_LIMITS,
  healthReminderReceiptSchema,
  type AppHealthProactiveReminderPayload,
  type HealthReminderReceipt,
} from '../../../../src/shared/app-health'
import { toLocalDateString } from '../../companion/life/dates'
import {
  DEFAULT_MAX_TIPS_PER_DAY,
  DEFAULT_QUIET_END_HOUR,
  DEFAULT_QUIET_START_HOUR,
  isInQuietHours,
  parseHourSetting,
  parseMaxPerDay,
} from '../../companion/life/proactive-settings'
import { mergeIndependentBlockingIncidents, type RawBlockingEvent } from './analyzer'

export interface HealthProactiveSettingsSnapshot {
  monitoringEnabled: boolean
  proactiveTipsEnabled: boolean
  momentTipsMuted: boolean
  quietStartHourRaw: string
  quietEndHourRaw: string
  maxTipsPerDayRaw: string
}

export interface HealthProactiveRuntimeState {
  isForeground: boolean
  isSuspended: boolean
  activeRoleId: string
  isUserTyping: boolean
  isChatGenerating: boolean
  isRoleSwitching: boolean
  startupGraceUntilMs: number
  resumeGraceUntilMs: number
  lastBaselineResetAtMs: number
}

export interface HealthProactiveReminderDeps {
  nowEpochMs?: () => number
  nowMonotonicMs?: () => number
  getSettings: () => Promise<HealthProactiveSettingsSnapshot>
  /** 预检是否存在已登记且可见的受信任主窗口；无可用窗口时不消耗伙伴每日预算。 */
  canDispatchToWindow?: () => boolean
  /** 尝试消耗一次既有伙伴主动提醒每日预算（与 companion_proactive_budget 共享上限）。 */
  tryConsumeCompanionBudget: (roleId: string, nowEpochMs: number, maxPerDay: number) => Promise<boolean>
  /** 将一次性轻提示派发到已登记的受信任主窗口，返回是否成功投递给至少一个可见窗口。 */
  dispatchToWindow: (payload: AppHealthProactiveReminderPayload) => { sent: boolean; senderId?: number }
}

interface PendingReceipt {
  attemptId: string
  receiptToken: string
  senderId: number
  roleId: string
  localDay: string
  expiresAtEpochMs: number
}

const RECEIPT_TTL_MS = 30_000

export class HealthProactiveReminderCoordinator {
  private readonly deps: HealthProactiveReminderDeps
  private readonly nowEpochMs: () => number
  private readonly nowMonotonicMs: () => number
  private lastPresentedDay: string | null = null
  private dismissedDay: string | null = null
  private pendingReceipt: PendingReceipt | null = null
  private lastRoleId: string | null = null
  private inFlight = false

  constructor(deps: HealthProactiveReminderDeps) {
    this.deps = deps
    this.nowEpochMs = deps.nowEpochMs ?? (() => Date.now())
    this.nowMonotonicMs = deps.nowMonotonicMs ?? (() => performance.now())
  }

  /** 切角时立刻清理未确认凭据并阻断跨角色补发。 */
  onRoleChanged(nextRoleId: string): void {
    if (this.lastRoleId !== null && this.lastRoleId !== nextRoleId) {
      this.pendingReceipt = null
    }
    this.lastRoleId = nextRoleId
  }

  /** 评估当前阻塞窗口并在全部门禁满足时派发一次零模型调用的本地轻提示。 */
  async evaluateAndMaybeDispatch(
    rawEvents: readonly RawBlockingEvent[],
    runtimeState: HealthProactiveRuntimeState,
  ): Promise<{
    dispatched: boolean
    reason:
      | 'dispatched'
      | 'in_flight'
      | 'monitoring_disabled'
      | 'tips_disabled'
      | 'not_foreground'
      | 'busy_interacting'
      | 'muted_or_quiet'
      | 'daily_cap_reached'
      | 'dismissed_today'
      | 'below_threshold'
      | 'not_recovered_yet'
      | 'role_mismatch'
      | 'budget_exhausted'
      | 'no_window'
  }> {
    if (this.inFlight) return { dispatched: false, reason: 'in_flight' }
    this.inFlight = true
    try {
      const nowEpoch = this.nowEpochMs()
      const nowMono = this.nowMonotonicMs()
      const localDay = toLocalDateString(nowEpoch)

      if (this.lastRoleId && this.lastRoleId !== runtimeState.activeRoleId) {
        this.pendingReceipt = null
      }
      this.lastRoleId = runtimeState.activeRoleId

      const cfg = await this.deps.getSettings()
      if (!cfg.monitoringEnabled) return { dispatched: false, reason: 'monitoring_disabled' }
      if (!cfg.proactiveTipsEnabled) return { dispatched: false, reason: 'tips_disabled' }
      if (!runtimeState.isForeground || runtimeState.isSuspended) {
        return { dispatched: false, reason: 'not_foreground' }
      }
      if (runtimeState.isUserTyping || runtimeState.isChatGenerating || runtimeState.isRoleSwitching) {
        return { dispatched: false, reason: 'busy_interacting' }
      }

      if (cfg.momentTipsMuted) return { dispatched: false, reason: 'muted_or_quiet' }
      const quietStart = parseHourSetting(cfg.quietStartHourRaw, DEFAULT_QUIET_START_HOUR)
      const quietEnd = parseHourSetting(cfg.quietEndHourRaw, DEFAULT_QUIET_END_HOUR)
      if (isInQuietHours(new Date(nowEpoch).getHours(), quietStart, quietEnd)) {
        return { dispatched: false, reason: 'muted_or_quiet' }
      }

      if (this.dismissedDay === localDay) {
        return { dispatched: false, reason: 'dismissed_today' }
      }
      if (this.lastPresentedDay === localDay) {
        return { dispatched: false, reason: 'daily_cap_reached' }
      }
      if (this.pendingReceipt && nowEpoch < this.pendingReceipt.expiresAtEpochMs) {
        return { dispatched: false, reason: 'daily_cap_reached' }
      }

      const ignoreBeforeMs = Math.max(
        nowMono - APP_HEALTH_LIMITS.proactiveWindowMs,
        runtimeState.startupGraceUntilMs,
        runtimeState.resumeGraceUntilMs,
        runtimeState.lastBaselineResetAtMs,
      )

      const roleScopedEvents = rawEvents.filter((event) => event.roleId === runtimeState.activeRoleId)
      if (rawEvents.length > 0 && roleScopedEvents.length === 0) {
        return { dispatched: false, reason: 'role_mismatch' }
      }

      const incidents = mergeIndependentBlockingIncidents(roleScopedEvents, {
        thresholdMs: APP_HEALTH_LIMITS.proactiveBlockingThresholdMs,
        debounceMergeMs: APP_HEALTH_LIMITS.incidentDebounceMergeMs,
        ignoreBeforeMs,
      })

      if (incidents.length < APP_HEALTH_LIMITS.proactiveMinIncidents) {
        return { dispatched: false, reason: 'below_threshold' }
      }

      // 必须在严重卡顿恢复（静默确认窗口内无新阻塞）后再提示，避免卡死瞬间雪上加霜
      const latestIncident = incidents[incidents.length - 1]
      if (nowMono - latestIncident.endTsMs < APP_HEALTH_LIMITS.proactiveRecoverySettleMs) {
        return { dispatched: false, reason: 'not_recovered_yet' }
      }

      if (this.deps.canDispatchToWindow && !this.deps.canDispatchToWindow()) {
        return { dispatched: false, reason: 'no_window' }
      }

      const maxPerDay = parseMaxPerDay(cfg.maxTipsPerDayRaw, DEFAULT_MAX_TIPS_PER_DAY)
      const budgetOk = await this.deps.tryConsumeCompanionBudget(runtimeState.activeRoleId, nowEpoch, maxPerDay)
      if (!budgetOk) return { dispatched: false, reason: 'budget_exhausted' }

      const maxBlockingMs = Math.round(Math.max(...incidents.map((item) => item.maxDurationMs)))
      const attemptId = `health-${randomUUID()}`
      const receiptToken = randomUUID().replace(/-/g, '')
      const payload: AppHealthProactiveReminderPayload = {
        attemptId,
        receiptToken,
        roleId: runtimeState.activeRoleId,
        severity: 'severe',
        incidentCount: incidents.length,
        windowSec: Math.round(APP_HEALTH_LIMITS.proactiveWindowMs / 1_000),
        maxBlockingMs,
        headline: '刚才界面有点卡顿，我已经记下了这段本地性能摘要。',
        factSummary: `最近 60 秒前台出现 ${incidents.length} 次独立 1 秒以上阻塞（峰值约 ${maxBlockingMs} ms），仅保存在本地内存，你可以查看脱敏报告或忽略。`,
        createdAt: nowEpoch,
      }

      const dispatched = this.deps.dispatchToWindow(payload)
      if (!dispatched.sent || dispatched.senderId === undefined) {
        return { dispatched: false, reason: 'no_window' }
      }

      this.pendingReceipt = {
        attemptId,
        receiptToken,
        senderId: dispatched.senderId,
        roleId: runtimeState.activeRoleId,
        localDay,
        expiresAtEpochMs: nowEpoch + RECEIPT_TTL_MS,
      }
      // 发出即占用当日唯一名额（与既有 proactive-evidence 保守消费语义一致，避免超时重弹）
      this.lastPresentedDay = localDay
      return { dispatched: true, reason: 'dispatched' }
    } finally {
      this.inFlight = false
    }
  }

  /** 校验一次性窗口呈现/拒绝回执。 */
  acknowledgeReceipt(senderId: number, rawReceipt: unknown): { accepted: boolean } {
    const parsed = healthReminderReceiptSchema.safeParse(rawReceipt)
    if (!parsed.success) return { accepted: false }
    const receipt: HealthReminderReceipt = parsed.data
    const pending = this.pendingReceipt
    if (!pending) return { accepted: false }
    const nowEpoch = this.nowEpochMs()
    if (
      pending.attemptId !== receipt.attemptId
      || pending.receiptToken !== receipt.receiptToken
      || pending.senderId !== senderId
    ) {
      return { accepted: false }
    }
    if (receipt.action === 'presented' && nowEpoch >= pending.expiresAtEpochMs) {
      this.pendingReceipt = null
      return { accepted: false }
    }
    if (receipt.action === 'dismissed') {
      this.dismissedDay = pending.localDay
      this.pendingReceipt = null
    } else if (receipt.action === 'opened_report') {
      this.pendingReceipt = null
    }
    return { accepted: true }
  }

  /** 仅用于测试和关闭监测时清理运行时瞬态状态。 */
  reset(): void {
    this.lastPresentedDay = null
    this.dismissedDay = null
    this.pendingReceipt = null
    this.lastRoleId = null
  }

  getStateSnapshot(): { lastPresentedDay: string | null; dismissedDay: string | null; hasPendingReceipt: boolean } {
    return {
      lastPresentedDay: this.lastPresentedDay,
      dismissedDay: this.dismissedDay,
      hasPendingReceipt: this.pendingReceipt !== null,
    }
  }
}
