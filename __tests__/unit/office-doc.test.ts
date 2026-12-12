import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../electron/main/sandbox/effective-sandbox', () => ({
  resolveToolSandboxMode: vi.fn(async () => 'workspace-write'),
}))

import { officeDocTool } from '../../electron/main/tools/builtins/office-doc'

describe('office_doc native zero-Python tool', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'openmigo-office-doc-'))
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('exposes dynamic read-only vs write metadata', () => {
    expect(officeDocTool.resolveMetadata?.({ action: 'read' })).toEqual({
      isReadOnly: true,
      isConcurrencySafe: true,
      isDestructive: false,
    })
    expect(officeDocTool.resolveMetadata?.({ action: 'write_xlsx' })).toEqual({
      isReadOnly: false,
      isConcurrencySafe: false,
      isDestructive: false,
    })
    expect(officeDocTool.resolveMetadata?.({ action: 'create_pptx' })).toEqual({
      isReadOnly: false,
      isConcurrencySafe: false,
      isDestructive: false,
    })
  })

  it('round-trips write_xlsx -> read .xlsx inside workspace', async () => {
    const ctx = { workdir: tmpDir, workspaceRoot: tmpDir }
    const writeRes = await officeDocTool.execute({
      action: 'write_xlsx',
      path: 'reports/q4.xlsx',
      sheets_json: JSON.stringify([
        {
          name: 'Q4进度',
          headers: ['任务', '负责人', '进度'],
          rows: [
            ['冷启优化', '瓶盖', '100%'],
            ['办公工具', '路飞', '90%'],
          ],
        },
      ]),
    }, ctx)
    expect(writeRes).toContain('已成功生成 Excel 文件')

    const readRes = await officeDocTool.execute({
      action: 'read',
      path: 'reports/q4.xlsx',
    }, ctx)
    expect(readRes).toContain('Q4进度')
    expect(readRes).toContain('冷启优化')
    expect(readRes).toContain('路飞')
  })

  it('round-trips create_pptx -> read .pptx inside workspace', async () => {
    const ctx = { workdir: tmpDir, workspaceRoot: tmpDir }
    const writeRes = await officeDocTool.execute({
      action: 'create_pptx',
      path: 'decks/openmigo-intro.pptx',
      title: 'OpenMigo 产品介绍',
      subtitle: '白天陪你干活，晚上过自己的日子',
      theme: 'warm',
      slides_json: JSON.stringify([
        {
          title: '核心亮点',
          bullets: ['本地优先工作区', '独立人物世界', '自由定制伙伴'],
          notes: '讲清本地开源与零订阅优势',
        },
        {
          title: '版本对比',
          table: [
            ['版本', '核心能力'],
            ['v0.1.2', '冷启弹窗 + 原生办公文档 + 定时提醒'],
          ],
        },
      ]),
    }, ctx)
    expect(writeRes).toContain('已成功生成 PPTX 演示文稿')

    const readRes = await officeDocTool.execute({
      action: 'read',
      path: 'decks/openmigo-intro.pptx',
    }, ctx)
    expect(readRes).toContain('OpenMigo 产品介绍')
    expect(readRes).toContain('核心亮点')
    expect(readRes).toContain('独立人物世界')
    expect(readRes).toContain('v0.1.2')
  })

  it('blocks path traversal outside workspace sandbox', async () => {
    const ctx = { workdir: tmpDir, workspaceRoot: tmpDir }
    const res = await officeDocTool.execute({
      action: 'write_xlsx',
      path: '../escape.xlsx',
      sheets_json: JSON.stringify([{ name: 'S1', rows: [['x']] }]),
    }, ctx)
    expect(res).toMatch(/沙箱|工作区|阻止|不允许|越界/)
  })
})
