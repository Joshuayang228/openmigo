import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ScheduledTask } from '../../electron/main/scheduler/index'

const mockTasks: ScheduledTask[] = []

vi.mock('../../electron/main/scheduler/index', () => ({
  createOneShotReminder: vi.fn(async (opts: { name: string; message: string; triggerAt: number }) => {
    const task: ScheduledTask = {
      id: `rem-${mockTasks.length + 1}`,
      name: opts.name,
      prompt: `[REMINDER] ${opts.message}`,
      enabled: true,
      createdAt: Date.now(),
      nextRunAt: opts.triggerAt,
    }
    mockTasks.push(task)
    return task
  }),
  createTask: vi.fn(async (opts: { name: string; prompt: string; cron?: string }) => {
    const task: ScheduledTask = {
      id: `cron-${mockTasks.length + 1}`,
      name: opts.name,
      prompt: opts.prompt,
      cron: opts.cron,
      enabled: true,
      createdAt: Date.now(),
      nextRunAt: Date.now() + 3600_000,
    }
    mockTasks.push(task)
    return task
  }),
  listTasks: vi.fn(async () => [...mockTasks]),
  deleteTask: vi.fn(async (id: string) => {
    const idx = mockTasks.findIndex((t) => t.id === id)
    if (idx >= 0) mockTasks.splice(idx, 1)
  }),
}))

import { reminderManageTool } from '../../electron/main/tools/builtins/reminder-manage'

describe('reminder_manage companion tool', () => {
  beforeEach(() => {
    mockTasks.length = 0
  })

  it('exposes dynamic read-only metadata for list and write metadata for create/delete', () => {
    expect(reminderManageTool.resolveMetadata?.({ action: 'list' })).toEqual({
      isReadOnly: true,
      isConcurrencySafe: true,
      isDestructive: false,
    })
    expect(reminderManageTool.resolveMetadata?.({ action: 'create' })).toEqual({
      isReadOnly: false,
      isConcurrencySafe: false,
      isDestructive: false,
    })
  })

  it('creates, lists, and deletes one-shot and recurring reminders without touching non-reminder tasks', async () => {
    mockTasks.push({
      id: 'bg-task',
      name: '非提醒后台任务',
      prompt: '检查邮件',
      enabled: true,
      createdAt: Date.now(),
    })

    const created = await reminderManageTool.execute({
      action: 'create',
      title: '起身喝水',
      delay_minutes: '30',
    })
    expect(created).toContain('已设置一次性提醒「起身喝水」')

    const daily = await reminderManageTool.execute({
      action: 'create',
      title: '晨会',
      cron: '30 9 * * *',
    })
    expect(daily).toContain('已设置每日循环提醒「晨会」')

    const listed = await reminderManageTool.execute({ action: 'list' })
    expect(listed).toContain('起身喝水')
    expect(listed).toContain('晨会')
    expect(listed).not.toContain('非提醒后台任务')

    const deniedDelete = await reminderManageTool.execute({ action: 'delete', id: 'bg-task' })
    expect(deniedDelete).toContain('未找到')

    const deleted = await reminderManageTool.execute({ action: 'delete', id: 'rem-2' })
    expect(deleted).toContain('已取消提醒「起身喝水」')
  })
})
