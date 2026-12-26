/**
 * 应用健康监测与脱敏反馈预览 IPC 处理器。
 *
 * 背景：渲染进程需要按秒上报受控性能桶、本地查询脱敏摘要、生成并确认冻结的 GitHub Issue
 *       草稿预览、手动清空样本以及回报主动轻提示呈现/拒绝回执。
 * 设计意图：全部通道通过 `registerSecureIpcHandler` 校验已登记主窗口与主文档来源，并在入口做
 *           严格枚举/模式校验，把业务委派给 `services/app-health/`。
 * 关键约束：
 * - 四处同步：`src/shared/types.ts`、`electron/preload/index.ts`、本文件、`src/vite-env.d.ts`。
 * - 绝不接收任意 URL、SQL、命令或自由日志正文。
 */

import { APP_HEALTH_SCOPES, type AppHealthScope } from '../../../src/shared/app-health'
import { registerSecureIpcHandler } from './ipc-security'
import {
  acknowledgeHealthReminderReceipt,
  clearAppHealthSamples,
  getAppHealthSummary,
  ingestRendererHealthMetrics,
  openHealthFeedbackDraft,
  prepareHealthFeedbackPreview,
} from '../services/app-health'

function parseScope(raw: unknown): AppHealthScope {
  if (raw === undefined) return 'last_5m'
  if (typeof raw === 'string' && (APP_HEALTH_SCOPES as readonly string[]).includes(raw)) {
    return raw as AppHealthScope
  }
  throw new Error('无效的诊断时间范围。')
}

export function registerHealthIPC(): void {
  registerSecureIpcHandler('health:report-renderer-metrics', (event, payload: unknown) => {
    return ingestRendererHealthMetrics(event.sender.id, payload)
  })

  registerSecureIpcHandler('health:get-summary', (_event, scope?: unknown) => {
    return getAppHealthSummary(parseScope(scope))
  })

  registerSecureIpcHandler('health:prepare-feedback-preview', (_event, scope?: unknown) => {
    return prepareHealthFeedbackPreview(parseScope(scope))
  })

  registerSecureIpcHandler('health:open-feedback-draft', async (_event, input: unknown) => {
    return openHealthFeedbackDraft(input)
  })

  registerSecureIpcHandler('health:clear-samples', () => {
    clearAppHealthSamples()
    return { ok: true }
  })

  registerSecureIpcHandler('health:acknowledge-reminder', (event, receipt: unknown) => {
    return acknowledgeHealthReminderReceipt(event.sender.id, receipt)
  })
}
