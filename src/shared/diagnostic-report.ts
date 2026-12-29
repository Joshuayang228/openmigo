/**
 * 脱敏诊断报告生成器（用于设置 → 关于页一键复制或跳转 GitHub 提 Issue）。
 *
 * 背景：开源桌面端用户遇到报错时，手动收集版本、系统与配置容易遗漏，又担心误粘贴 API Key。
 * 设计意图：纯函数构造结构化 Markdown 诊断块，自动剥离 URL 路径/凭据与常见 Key 前缀，确保安全外发。
 * 关键约束：绝不接收或输出任何原始 API Key、对话正文、本地绝对路径或用户隐私数据。
 */

import {
  normalizeProcessArch,
  type AppHealthArch,
  type AppHealthTranslationStatus,
} from './app-health'

export interface DiagnosticReportInput {
  appVersion?: string
  isPackaged?: boolean
  platform?: string
  hardwareArch?: AppHealthArch | string
  processArch?: AppHealthArch | string
  translationStatus?: AppHealthTranslationStatus | string
  userAgent?: string
  activeRoleId?: string
  modelBaseUrl?: string
  modelName?: string
  webSearchProvider?: string
  autonomousLifeEnabled?: boolean
  note?: string
}

const ARCH_ENUM_LABELS: Record<AppHealthArch, string> = {
  arm64: 'arm64',
  x64: 'x64',
  ia32: 'ia32',
  unknown: '未知',
}

const TRANSLATION_ENUM_LABELS: Record<AppHealthTranslationStatus, string> = {
  native: '原生运行',
  rosetta2: 'Rosetta 2 转译',
  wow64: 'WoW64 转译',
  unknown: '未知',
}

function normalizeTranslationEnum(raw: unknown): AppHealthTranslationStatus {
  if (raw === 'native' || raw === 'rosetta2' || raw === 'wow64') return raw
  return 'unknown'
}

const SENSITIVE_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\bsk-(?:proj-|ant-|or-v1-)?[A-Za-z0-9_-]{8,}\b/g,
  /\btvly-[A-Za-z0-9_-]{8,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /([?&](?:api_?key|key|token|secret)=)[^&\s]+/gi,
]

export function redactSensitiveText(input: string): string {
  let out = input
  for (const pattern of SENSITIVE_PATTERNS) {
    out = out.replace(pattern, (match, group1?: string) => (group1 ? `${group1}[REDACTED]` : '[REDACTED]'))
  }
  return out
}

export function extractSafeHost(rawUrl?: string): string {
  const trimmed = (rawUrl ?? '').trim()
  if (!trimmed) return '未配置'
  try {
    const parsed = new URL(trimmed)
    return `${parsed.protocol}//${parsed.host}`
  } catch {
    return '自定义端点（格式待检查）'
  }
}

export function buildDiagnosticReport(input: DiagnosticReportInput): string {
  const hardwareArch = normalizeProcessArch(input.hardwareArch)
  const processArch = normalizeProcessArch(input.processArch)
  const translationStatus = normalizeTranslationEnum(input.translationStatus)
  const lines = [
    '### OpenMigo 诊断信息（已自动脱敏）',
    `- **版本**：v${input.appVersion || '0.1.2'}${input.isPackaged ? '（安装包）' : '（开发模式）'}`,
    `- **系统平台**：${redactSensitiveText(input.platform || 'unknown')}`,
    `- **硬件架构**：${ARCH_ENUM_LABELS[hardwareArch]}`,
    `- **运行架构**：${ARCH_ENUM_LABELS[processArch]}`,
    `- **转译状态**：${TRANSLATION_ENUM_LABELS[translationStatus]}`,
    `- **当前伙伴**：${input.activeRoleId || 'default'}`,
    `- **主模型端点**：${extractSafeHost(input.modelBaseUrl)}`,
    `- **主模型 ID**：${redactSensitiveText(input.modelName?.trim() || '未配置')}`,
    `- **联网搜索**：${input.webSearchProvider || 'tavily'}`,
    `- **后台自主生活**：${input.autonomousLifeEnabled === false ? '已暂停' : '已开启'}`,
  ]
  if (input.note?.trim()) {
    lines.push(`- **补充说明**：${redactSensitiveText(input.note.trim()).slice(0, 400)}`)
  }
  return lines.join('\n')
}

export function buildGitHubIssueUrl(report: string): string {
  const body = [
    '### 问题描述',
    '（请简述你遇到的情况与复现步骤）',
    '',
    report,
  ].join('\n')
  const params = new URLSearchParams({
    title: '[反馈] ',
    body,
  })
  return `https://github.com/Joshuayang228/openmigo/issues/new?${params.toString()}`
}
