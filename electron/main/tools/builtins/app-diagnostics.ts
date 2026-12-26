/**
 * `app_diagnostics` 内置只读工具：查询最近一次异常或最近数分钟的严格脱敏本地性能摘要。
 *
 * 背景：用户向伙伴询问「刚才怎么卡住了」「是不是内存涨了」时，模型此前只能猜测，
 *       缺少进程、事件循环、渲染长任务、白名单 IPC 与历史分位等本地事实。
 * 设计意图：只接受固定 `scope` 枚举，不接受 SQL、命令、路径、URL 或自由日志查询；
 *           通过依赖反转端口读取主进程内存环形缓冲摘要，并用统一 Zod 白名单与固定中文模板格式化返回。
 * 关键约束：
 * - 首次调用需经过权限引擎与用户审批，明确告知摘要将进入模型请求与对话历史。
 * - 监测关闭或无端口时诚实说明未开启，不返回伪造指标。
 * - 返回文本严格不超过 `APP_HEALTH_LIMITS.maxToolOutputBytes`（6 KiB）。
 */

import { z } from 'zod'
import {
  APP_HEALTH_SCOPES,
  formatAppHealthToolText,
  type AppHealthScope,
} from '../../../../src/shared/app-health'
import { buildTool } from '../builder'
import { toolError, toolOk } from '../result'
import { getAppHealthPort } from '../app-health-port'

const appDiagnosticsInputSchema = z.object({
  scope: z.enum(APP_HEALTH_SCOPES).optional(),
}).strict()

export const appDiagnosticsTool = buildTool({
  name: 'app_diagnostics',
  description: '读取当前应用的严格脱敏本地性能诊断摘要，用于排查界面卡顿、输入延迟、慢 IPC 或内存持续增长。仅支持固定时间范围枚举，不读取对话、密钥、路径、堆栈或原始日志。',
  parameters: {
    type: 'object',
    properties: {
      scope: {
        type: 'string',
        enum: [...APP_HEALTH_SCOPES],
        description: '固定查询范围：last_incident（最近一次异常窗口）、last_2m（最近 2 分钟）、last_5m（最近 5 分钟，默认）、last_10m（最近 10 分钟）。',
      },
    },
  },
  metadata: {
    isReadOnly: true,
    isDestructive: false,
    isConcurrencySafe: true,
  },
  inputExamples: [
    { scope: 'last_incident' },
    { scope: 'last_5m' },
  ],
  async execute(args) {
    const parsed = appDiagnosticsInputSchema.safeParse(args ?? {})
    if (!parsed.success) {
      return toolError(
        '参数无效：app_diagnostics 仅接受固定 scope 枚举（last_incident / last_2m / last_5m / last_10m），不支持 SQL、命令、文件路径、URL 或自由日志查询。',
        'invalid_args',
      )
    }

    const port = getAppHealthPort()
    if (!port) {
      return toolOk('本地应用性能诊断服务尚未就绪，暂无法提供最近的性能采样摘要；你也可以在设置或 Debug 中查看状态。')
    }

    const scope: AppHealthScope = parsed.data.scope ?? 'last_5m'
    if (!port.isMonitoringEnabled()) {
      const disabledSummary = port.getSummary(scope)
      return toolOk(formatAppHealthToolText(disabledSummary))
    }

    const summary = port.getSummary(scope)
    return toolOk(formatAppHealthToolText(summary))
  },
})
