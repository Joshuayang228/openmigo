/**
 * 渲染侧应用健康轻提示与本地报告预览全局宿主。
 *
 * 背景：主进程在连续严重卡顿恢复后会向主窗口推送一次性 `health:proactive-reminder` 事件，
 *       同时 `app_diagnostics` 首次隐私审批弹窗也需要提供「本地查看摘要（不发给模型）」入口。
 * 设计意图：将事件订阅、当前角色一致性守卫、一次性回执发送、自定义跨视图事件（关闭监测清空提示、
 *           打开本地性能预览）收敛至独立组件，保持 `App.tsx` 行数稳定且提示完全独立于对话消息流。
 * 关键约束：
 * - 切角或关闭本地监测时立即清除残留轻提示，绝不跨角色补发或残留。
 * - 绝不改写任何会话消息、工作计时器、工具结果或附件；绝不触发任何模型请求。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { AppHealthProactiveReminderPayload, AppHealthScope } from '../../shared/app-health'
import { LAYOUT_CLASSES } from '../../shared/content-layout'
import { HealthProactiveReminderBanner } from './HealthProactiveReminderBanner'
import { RealHealthFeedbackPreviewModal } from './RealHealthFeedbackPreviewModal'

export const APP_HEALTH_MONITORING_CHANGED_EVENT = 'app-health:monitoring-changed'
export const APP_HEALTH_OPEN_LOCAL_PREVIEW_EVENT = 'app-health:open-local-preview'

export function dispatchAppHealthMonitoringChanged(enabled: boolean): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent<{ enabled: boolean }>(APP_HEALTH_MONITORING_CHANGED_EVENT, { detail: { enabled } }))
}

export function dispatchOpenLocalHealthPreview(scope: AppHealthScope = 'last_5m'): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent<{ scope: AppHealthScope }>(APP_HEALTH_OPEN_LOCAL_PREVIEW_EVENT, { detail: { scope } }))
}

export interface AppHealthReminderHostProps {
  activeRoleId: string
  companionName: string
  visible: boolean
}

export function AppHealthReminderHost({
  activeRoleId,
  companionName,
  visible,
}: AppHealthReminderHostProps) {
  const [reminder, setReminder] = useState<AppHealthProactiveReminderPayload | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewScope, setPreviewScope] = useState<AppHealthScope>('last_incident')
  const activeRoleIdRef = useRef(activeRoleId)
  const presentedAttemptRef = useRef<string | null>(null)
  activeRoleIdRef.current = activeRoleId

  // 切角时立即清除任何未关闭的卡顿轻提示，防止旧角色提醒跨角色残留
  useEffect(() => {
    setReminder((current) => (current && current.roleId !== activeRoleId ? null : current))
  }, [activeRoleId])

  useEffect(() => {
    const unsub = window.electronAPI?.health?.onProactiveReminder?.((payload) => {
      if (!payload || payload.roleId !== activeRoleIdRef.current) return
      presentedAttemptRef.current = null
      setReminder(payload)
    })

    const onMonitoringChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ enabled?: boolean }>).detail
      if (detail?.enabled === false) {
        setReminder(null)
        setPreviewOpen(false)
      }
    }

    const onOpenLocalPreview = (event: Event) => {
      const detail = (event as CustomEvent<{ scope?: AppHealthScope }>).detail
      setPreviewScope(detail?.scope ?? 'last_5m')
      setPreviewOpen(true)
    }

    window.addEventListener(APP_HEALTH_MONITORING_CHANGED_EVENT, onMonitoringChanged)
    window.addEventListener(APP_HEALTH_OPEN_LOCAL_PREVIEW_EVENT, onOpenLocalPreview)
    return () => {
      unsub?.()
      window.removeEventListener(APP_HEALTH_MONITORING_CHANGED_EVENT, onMonitoringChanged)
      window.removeEventListener(APP_HEALTH_OPEN_LOCAL_PREVIEW_EVENT, onOpenLocalPreview)
    }
  }, [])

  // 轻提示真实可见呈现时回传一次性 presented 回执
  useEffect(() => {
    if (!visible || !reminder) return
    if (presentedAttemptRef.current === reminder.attemptId) return
    presentedAttemptRef.current = reminder.attemptId
    void window.electronAPI?.health?.acknowledgeReminder?.({
      attemptId: reminder.attemptId,
      receiptToken: reminder.receiptToken,
      action: 'presented',
    }).catch(() => {})
  }, [visible, reminder])

  const handleOpenReport = useCallback(() => {
    const current = reminder
    setReminder(null)
    setPreviewScope('last_incident')
    setPreviewOpen(true)
    if (current) {
      void window.electronAPI?.health?.acknowledgeReminder?.({
        attemptId: current.attemptId,
        receiptToken: current.receiptToken,
        action: 'opened_report',
      }).catch(() => {})
    }
  }, [reminder])

  const handleDismiss = useCallback(() => {
    const current = reminder
    setReminder(null)
    if (current) {
      void window.electronAPI?.health?.acknowledgeReminder?.({
        attemptId: current.attemptId,
        receiptToken: current.receiptToken,
        action: 'dismissed',
      }).catch(() => {})
    }
  }, [reminder])

  return (
    <>
      {visible && reminder && (
        <div
          className={`relative z-[var(--z-floating)] shrink-0 ${LAYOUT_CLASSES.gutter} pt-14`}
          data-testid="app-health-proactive-host"
        >
          <div className="mx-auto w-full" style={{ maxWidth: 'var(--layout-width)' }}>
            <HealthProactiveReminderBanner
              companionName={companionName}
              incidentCount={reminder.incidentCount}
              maxBlockingMs={reminder.maxBlockingMs}
              headline={reminder.headline}
              factSummary={reminder.factSummary}
              onOpenReport={handleOpenReport}
              onDismiss={handleDismiss}
            />
          </div>
        </div>
      )}
      <RealHealthFeedbackPreviewModal
        open={previewOpen}
        scope={previewScope}
        onClose={() => setPreviewOpen(false)}
      />
    </>
  )
}
