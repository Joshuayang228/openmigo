/**
 * 应用健康监测依赖反转端口。
 *
 * 背景：`tools/builtins/app-diagnostics.ts` 需要读取主进程本地健康监测摘要，但架构铁律禁止
 *       `tools/builtins/` 反向耦合主进程入口或 IPC。
 * 设计意图：仿照 `preview-engine-port.ts` 提供极简只读端口，由 `services/app-health/index.ts`
 *           在应用启动时装配，测试也可直接注入假实现。
 * 关键约束：仅暴露只读查询与开关查询，绝不提供写配置、清缓冲或外发网络接口。
 */

import type { AppHealthScope, AppHealthSummary } from '../../../src/shared/app-health'

export interface AppHealthQueryPort {
  isMonitoringEnabled: () => boolean
  getSummary: (scope: AppHealthScope) => AppHealthSummary
}

let activePort: AppHealthQueryPort | null = null

export function configureAppHealthPort(port: AppHealthQueryPort): void {
  activePort = port
}

export function resetAppHealthPort(): void {
  activePort = null
}

export function getAppHealthPort(): AppHealthQueryPort | null {
  return activePort
}
