import { buildTool } from '../builder'
import { createOneShotReminder, createTask, deleteTask, listTasks } from '../../scheduler/index'

const REMINDER_PREFIX = '[REMINDER]'

function formatLocalTime(ms?: number): string {
  if (!ms || !Number.isFinite(ms)) return '未排期'
  return new Date(ms).toLocaleString('zh-CN', { hour12: false })
}

/**
 * 伙伴定时提醒工具（reminder_manage）。
 *
 * 背景：用户经常需要桌面伙伴在指定时间提醒自己开会、喝水或跟进事项；主进程已有持久化 scheduler，但此前未暴露为伙伴可见工具。
 * 设计意图：复用 scheduled_tasks 持久化与桌面 Notification，支持一次性延迟/定点提醒与每日循环提醒，零 LLM 额外开销。
 * 关键约束：仅管理带 [REMINDER] 标记的提醒任务，不误删用户其他后台定时任务；list 为只读，create/delete 为非破坏性写操作。
 */
export const reminderManageTool = buildTool({
  name: 'reminder_manage',
  description:
    '管理伙伴桌面定时提醒：支持创建一次性提醒（按分钟延迟或指定时刻）或每日循环提醒，到点自动发送系统桌面通知；支持查看与取消提醒。',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['create', 'list', 'delete'],
        description: '操作类型：create（新建提醒）、list（查看当前未触发提醒）、delete（取消提醒）。',
      },
      title: {
        type: 'string',
        description: 'create 必填：提醒标题，例如「下午站会」「起身喝水」。',
      },
      message: {
        type: 'string',
        description: 'create 可选：提醒正文内容，默认同标题。',
      },
      delay_minutes: {
        type: 'string',
        description: 'create 可选：多少分钟后提醒（一次性），例如 "30" 表示 30 分钟后。',
      },
      at: {
        type: 'string',
        description: 'create 可选：指定触发时间（一次性，ISO 格式如 "2026-12-13T09:00:00"）。',
      },
      cron: {
        type: 'string',
        description: 'create 可选：每日循环 Cron（仅支持「分钟 小时 * * *」，如 "0 9 * * *" 表示每天 9:00）。',
      },
      id: {
        type: 'string',
        description: 'delete 必填：要取消的提醒 ID（可先通过 list 获取）。',
      },
    },
    required: ['action'],
  },
  metadata: {
    isReadOnly: false,
    isConcurrencySafe: false,
  },
  resolveMetadata: (args) => {
    const isList = args.action === 'list'
    return {
      isReadOnly: isList,
      isConcurrencySafe: isList,
      isDestructive: false,
    }
  },
  execute: async (args) => {
    const action = typeof args.action === 'string' ? args.action.trim() : ''

    if (action === 'list') {
      const tasks = (await listTasks()).filter((t) => t.enabled && t.prompt.startsWith(REMINDER_PREFIX))
      if (tasks.length === 0) return '当前没有待触发的提醒。'
      const lines = tasks.map((t) => {
        const body = t.prompt.replace(/^\[REMINDER\]\s*/, '').trim()
        const kind = t.cron ? `每日循环 (${t.cron})` : '一次性'
        return `- [${t.id}] **${t.name}**（${kind} · 下次触发：${formatLocalTime(t.nextRunAt)}）${body && body !== t.name ? ` — ${body}` : ''}`
      })
      return `当前共有 ${tasks.length} 条待触发提醒：\n${lines.join('\n')}`
    }

    if (action === 'delete') {
      const id = typeof args.id === 'string' ? args.id.trim() : ''
      if (!id) return '错误：取消提醒必须提供 id'
      const existing = (await listTasks()).find((t) => t.id === id && t.prompt.startsWith(REMINDER_PREFIX))
      if (!existing) return `未找到 ID 为 ${id} 的提醒。`
      await deleteTask(id)
      return `已取消提醒「${existing.name}」（ID: ${id}）。`
    }

    if (action === 'create') {
      const title = typeof args.title === 'string' ? args.title.trim() : ''
      if (!title) return '错误：创建提醒必须提供 title'
      const message = typeof args.message === 'string' && args.message.trim() ? args.message.trim() : title
      const cron = typeof args.cron === 'string' && args.cron.trim() ? args.cron.trim() : undefined
      const delayMinutesRaw = args.delay_minutes !== undefined ? Number(args.delay_minutes) : NaN
      const atRaw = typeof args.at === 'string' && args.at.trim() ? args.at.trim() : undefined

      if (cron) {
        const task = await createTask({ name: title, prompt: `${REMINDER_PREFIX} ${message}`, cron })
        return `已设置每日循环提醒「${task.name}」（ID: ${task.id}），下次触发时间：${formatLocalTime(task.nextRunAt)}。`
      }

      let triggerAt = NaN
      if (Number.isFinite(delayMinutesRaw) && delayMinutesRaw > 0) {
        triggerAt = Date.now() + Math.round(delayMinutesRaw * 60_000)
      } else if (atRaw) {
        triggerAt = Date.parse(atRaw)
      }

      if (!Number.isFinite(triggerAt) || triggerAt <= Date.now()) {
        return '错误：请提供有效的未来触发时间（delay_minutes > 0、未来的 ISO 时间 at，或 cron 表达式）'
      }

      const task = await createOneShotReminder({ name: title, message, triggerAt })
      return `已设置一次性提醒「${task.name}」（ID: ${task.id}），将在 ${formatLocalTime(task.nextRunAt)} 弹出桌面通知提醒你。`
    }

    return `错误：不支持的 action「${action}」，可选值为 create / list / delete`
  },
})
