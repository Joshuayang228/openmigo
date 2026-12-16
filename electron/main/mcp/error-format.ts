/**
 * MCP 错误安全分类与用户可读提示。
 *
 * 背景：此前 ipc/mcp.ts 将所有连接异常统一吞为“MCP 连接失败”，用户无从分辨是缺 Node/npx、
 *       远端拒绝连接、超时还是 401 鉴权失败。
 * 设计意图：基于错误类型与安全特征码做白名单映射，返回可操作的简体中文排障提示。
 * 关键约束：绝不向前端透传原始堆栈、本机绝对路径、凭据或远端响应体。
 */

import type { McpServerConfig } from '../../../src/shared/types'
import { McpLoginRequiredError, McpOAuthRegistrationError } from './oauth'

function extractErrorCode(err: unknown): string {
  if (!err || typeof err !== 'object') return ''
  const record = err as { code?: unknown; cause?: { code?: unknown } }
  if (typeof record.code === 'string') return record.code
  if (typeof record.cause?.code === 'string') return record.cause.code
  return ''
}

function safeCommandLabel(command?: string): string {
  const raw = (command || '').trim()
  if (!raw) return '启动命令'
  // 只取 basename，绝不暴露本机目录路径
  const base = raw.split(/[\\/]/).pop() || raw
  return base.replace(/[^\w.-]/g, '').slice(0, 40) || '启动命令'
}

export function formatSafeMcpError(err: unknown, config?: Pick<McpServerConfig, 'transport' | 'command'>): string {
  if (err instanceof McpLoginRequiredError) return '请重新登录此服务。'
  if (err instanceof McpOAuthRegistrationError) return err.message

  const name = err instanceof Error ? err.name : ''
  const message = err instanceof Error ? err.message : String(err ?? '')
  const code = extractErrorCode(err)
  const transport = config?.transport ?? 'stdio'

  if (code === 'ENOENT' || /\bENOENT\b/i.test(message)) {
    const cmd = safeCommandLabel(config?.command)
    if (cmd === 'npx' || cmd === 'node' || cmd === 'npm') {
      return `未找到本地命令「${cmd}」，请先安装 Node.js 并重启应用。`
    }
    if (cmd === 'uvx' || cmd === 'uv' || cmd === 'python' || cmd === 'python3') {
      return `未找到本地命令「${cmd}」，请先安装对应运行时并加入系统 PATH。`
    }
    return `未找到本地命令「${cmd}」，请确认该程序已安装并可在终端运行。`
  }

  if (code === 'EACCES' || code === 'EPERM') {
    return '缺少执行权限，无法启动该 MCP 服务。'
  }

  if (name === 'TimeoutError' || name === 'AbortError' || code === 'ETIMEDOUT' || /timed?\s*out|aborted/i.test(message)) {
    return transport === 'stdio'
      ? '启动或握手超时，请检查本地 MCP 命令与参数是否正确。'
      : '连接远程 MCP 服务超时，请检查网络、代理或服务地址。'
  }

  if (code === 'ECONNREFUSED' || /ECONNREFUSED/i.test(message)) {
    return '目标 MCP 服务拒绝连接，请确认服务已启动且地址/端口正确。'
  }

  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || /ENOTFOUND/i.test(message)) {
    return '无法解析远程 MCP 服务域名，请检查服务地址与网络连接。'
  }

  if (/\b401\b|unauthorized/i.test(message)) {
    return '远程 MCP 服务拒绝鉴权（401），请检查访问令牌或重新登录。'
  }

  if (/\b403\b|forbidden/i.test(message)) {
    return '没有访问该 MCP 服务的权限（403），请检查账号授权范围。'
  }

  if (/\b404\b|not\s+found/i.test(message)) {
    return '远程 MCP 端点不存在（404），请核对服务 URL 路径。'
  }

  return transport === 'stdio'
    ? 'MCP 连接失败，请检查启动命令、参数或运行环境。'
    : 'MCP 连接失败，请检查服务地址、网络或鉴权配置。'
}
