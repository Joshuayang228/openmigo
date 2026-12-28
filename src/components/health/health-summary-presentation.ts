/**
 * 应用健康摘要人话展示与文案格式化纯函数（正式 UI 与 Playground 单源共用）。
 *
 * 背景：性能报告弹窗、设置关于页、伙伴主动轻提示及 `app_diagnostics` 首次授权卡片
 *       都需要把结构化脱敏诊断结果转换为面向普通用户的简明中文结论，同时严格保留真实指标与边界。
 * 设计意图：将纯展示格式化逻辑收敛为无 IPC、无 Node 依赖的共享模块，保证正式页面与
 *           Playground 候选呈现完全一致，不编造不存在的归因，也不把原始技术字段直接倒给用户。
 * 关键约束：
 * - 所有描述严格来自传入的 `AppHealthSummary` 或真实提醒载荷字段，不得捏造原因或指标。
 * - 可能原因只表达“时间重合 / 相关”，绝不断言根因或内存泄漏。
 */

import type { AppHealthCauseCode, AppHealthSummary } from '../../shared/app-health'

export interface HealthFeedbackNotice {
  tone: 'info' | 'success' | 'warning' | 'danger'
  text: string
}

const SHORT_CAUSE_LABELS: Partial<Record<AppHealthCauseCode, string>> = {
  renderer_main_thread_busy: '界面渲染线程繁忙',
  main_thread_contention: '主进程线程繁忙',
  ipc_roundtrip_wait: '本地通道等待',
  rosetta_arch_mismatch: '转译运行',
  gpu_software_fallback: '软件图形合成',
  memory_growth_unproven_leak: '内存持续上升',
}

/** 将毫秒数格式化为面向用户的阻塞时长文案（≥1 秒按 1 位小数显示秒）。 */
export function formatBlockingDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return '1 秒以上'
  if (ms >= 1_000) return `${(ms / 1_000).toFixed(1)} 秒`
  return `${Math.round(ms)} ms`
}

/** 将脱敏摘要汇总为一句可核实的人话结论，严格只引用当前摘要里实际观察到的因素。 */
export function buildPlainHealthHeadline(summary: AppHealthSummary): string {
  if (summary.monitoringStatus === 'disabled') {
    return '本地性能监测已关闭，目前没有保留采样记录。'
  }
  if (summary.monitoringStatus === 'circuit_open') {
    return '本地性能监测已触发过载保护并暂停采样，以优先保障应用流畅。'
  }
  if (summary.severity === 'severe') {
    const peakMs = summary.rendererMetrics.inputDelayMaxMs ?? summary.mainEventLoop.lagMaxMs
    const peakText = formatBlockingDuration(peakMs)
    const factors: string[] = []
    for (const cause of summary.diagnosis.possibleCauses) {
      const label = SHORT_CAUSE_LABELS[cause.code]
      if (label && !factors.includes(label)) {
        factors.push(label)
      }
      if (factors.length >= 3) break
    }
    const factorSuffix = factors.length > 0 ? `，与${factors.join('、')}时间重合` : ''
    if (summary.rendererMetrics.blockingIncidentCount > 0) {
      return `近期出现 ${summary.rendererMetrics.blockingIncidentCount} 次明显界面卡顿（最长约 ${peakText}）${factorSuffix}。`
    }
    if (summary.mainEventLoop.blockingEventCount > 0) {
      return `近期出现 ${summary.mainEventLoop.blockingEventCount} 次主线程明显阻塞（峰值约 ${peakText}）${factorSuffix}。`
    }
    return `近期出现明显卡顿波动（峰值约 ${peakText}）${factorSuffix}。`
  }
  if (summary.severity === 'degraded') {
    return '近期出现轻度卡顿波动，可按需展开脱敏原文核对指标变化。'
  }
  if (summary.severity === 'insufficient_data' || summary.monitoringStatus === 'insufficient_data') {
    return '目前积累的有效样本还不够，暂时无法判断卡顿原因。'
  }
  return '近期运行平稳，未观察到 1 秒以上的界面交互阻塞。'
}

/** 生成自然简短、带真实伙伴身份与真实卡顿指标的轻提示文案；缺少结构化计数时回退到原始文案。 */
export function formatCompanionReminderCopy(input: {
  companionName?: string
  incidentCount?: number
  maxBlockingMs?: number
  headline: string
  factSummary: string
}): { title: string; subtitle: string } {
  const prefix = input.companionName?.trim() ? `${input.companionName.trim()}：` : ''
  if (typeof input.incidentCount === 'number' && Number.isFinite(input.incidentCount) && input.incidentCount > 0) {
    return {
      title: `${prefix}刚才卡了 ${Math.round(input.incidentCount)} 次，我记下来了。要看看怎么回事吗？`,
      subtitle: `最长一次约 ${formatBlockingDuration(input.maxBlockingMs)} · 记录只保存在本机`,
    }
  }
  return {
    title: `${prefix}${input.headline}`,
    subtitle: input.factSummary,
  }
}

/** 将 `app_diagnostics` 工具参数的 `scope` 转为可读时间窗描述。 */
export function formatAppDiagnosticsScopeLabel(scope: unknown): string {
  switch (scope) {
    case 'last_2m':
      return '最近 2 分钟'
    case 'last_10m':
      return '最近 10 分钟'
    case 'last_incident':
      return '最近一次卡顿窗口'
    case 'last_5m':
    default:
      return '最近 5 分钟'
  }
}

/**
 * 计算性能反馈预览弹窗的单一状态槽文案（正式 UI 与 Playground 共用）。
 *
 * 背景：隐私与 GitHub 外发披露由弹窗内的常驻说明单独展示，不被复制或失败反馈顶掉；
 *       同时弹窗内同一时刻最多只渲染 1 条状态横幅，避免信息堆叠或误报已提交。
 * 设计意图：当冻结预览已过期时，若用户仍点击「复制脱敏报告」，将复制成功或失败结果
 *           与过期不可外发提醒合并为单一状态，确保复制结果可见且不破坏过期拦截契约。
 * 关键约束：绝不返回伪称「已提交」的文案；无异常/操作事件时返回 null，仅展示常驻披露。
 */
export function resolveHealthModalStatus(input: {
  expired: boolean
  loadError: string | null
  openFailedBanner: string | null
  notice: HealthFeedbackNotice | null
  urlTooLong: boolean
}): HealthFeedbackNotice | null {
  if (input.loadError) {
    return { tone: 'danger', text: input.loadError }
  }
  if (input.expired) {
    if (input.notice && !input.notice.text.includes('过期') && !input.notice.text.includes('重新生成预览')) {
      return {
        tone: input.notice.tone,
        text: `${input.notice.text} 当前预览已过期，如需在 GitHub 打开草稿请先重新生成预览（尚未提交）。`,
      }
    }
    return {
      tone: 'warning',
      text: input.notice?.text || '当前冻结预览已过期，为避免外发过时摘要，请点击「重新生成预览」后再打开 GitHub 草稿。',
    }
  }
  if (input.openFailedBanner) {
    return { tone: 'danger', text: input.openFailedBanner }
  }
  if (input.notice) {
    return input.notice
  }
  if (input.urlTooLong) {
    return {
      tone: 'warning',
      text: '当前脱敏报告超出浏览器地址栏安全长度，请点击「复制脱敏报告」后手动粘贴到 GitHub Issue；尚未提交。',
    }
  }
  return null
}
