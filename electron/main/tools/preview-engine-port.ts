/**
 * 隔离 HTML 预览服务的依赖反转端口（供内置工具与 Runtime 生命周期共同调用）。
 *
 * 背景：内置 preview_* 工具位于 tools/builtins/，按架构分层铁律不得直接耦合主进程启动或编排层，
 *       同时单元测试需要注入轻量替身以脱离真实 Electron 窗口验证工具契约与权限隔离。
 * 设计意图：仿照 subagent-executor.ts 建立显式注入端口，主进程在启动入口装配真实 ElectronPreviewEngine，
 *           Runtime/IPC 在取消、任务结束与退出时通过本端口统一释放句柄。
 * 关键约束：未注入引擎时执行期 fail-closed 抛出明确错误；生命周期释放函数在未注入时静默为空操作。
 */

import { PreviewEngineError, type PreviewEngineService } from '../preview/types'

let activeEngine: PreviewEngineService | null = null

export function configurePreviewEngine(engine: PreviewEngineService | null): void {
  activeEngine = engine
}

export function hasPreviewEngine(): boolean {
  return activeEngine !== null
}

export function getPreviewEngine(): PreviewEngineService {
  if (!activeEngine) {
    throw new PreviewEngineError('execution_failed', '离线预览渲染服务尚未初始化，当前环境无法执行 HTML 预览自检。')
  }
  return activeEngine
}

export async function releasePreviewSession(sessionId: string): Promise<void> {
  if (!activeEngine || !sessionId) return
  await activeEngine.releaseSession(sessionId)
}

export async function releasePreviewRun(sessionId: string, runId?: string): Promise<void> {
  if (!activeEngine || !sessionId) return
  await activeEngine.releaseRun(sessionId, runId)
}

export async function disposePreviewEngine(): Promise<void> {
  if (!activeEngine) return
  await activeEngine.disposeAll()
}
