import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveUnifiedReportsDir } from '../../electron/main/debug/unified-eval-service'
import {
  buildStreamingProcessStatusText,
  extractWrittenFileArtifacts,
  formatWorkingElapsed,
  isToolResultErrorContent,
  resolveHistoricTools,
} from '../../src/components/chat/callbacks'
import { compileMainChatPrompt } from '../../electron/main/prompts/compiler'
import { getToolDisplayLabel } from '../../src/components/chat/callbacks/ToolCallbackList'
import { checkFileWriteSandbox, resolveToolWorkspaceRoot } from '../../electron/main/sandbox/file-path-guard'
import { fileWriteTool } from '../../electron/main/tools/builtins/file-write'
import type { ChatMessage } from '../../src/shared/types'

describe('Windows v0.1.3 manual QA regressions', () => {
  describe('1. 质量验收报告目录在打包 .asar 环境中不得写入 app.asar 内部', () => {
    it('routes packaged/asar APP_ROOT to userData/eval-reports/unified', () => {
      const userData = path.join('C:', 'Users', 'mr', 'AppData', 'Roaming', 'OpenMigo')
      const asarRoot = path.join('D:', 'openmigo', 'resources', 'app.asar')
      const dir = resolveUnifiedReportsDir({
        appRoot: asarRoot,
        isPackaged: true,
        userDataDir: userData,
      })
      expect(dir).toBe(path.join(userData, 'eval-reports', 'unified'))
      expect(dir.toLowerCase()).not.toContain('.asar')
    })

    it('detects .asar path even when isPackaged is false', () => {
      const userData = path.join('C:', 'Users', 'mr', 'AppData', 'Roaming', 'OpenMigo')
      const dir = resolveUnifiedReportsDir({
        appRoot: 'D:\\openmigo\\resources\\app.asar',
        isPackaged: false,
        userDataDir: userData,
      })
      expect(dir).toBe(path.join(userData, 'eval-reports', 'unified'))
    })

    it('keeps workspace eval-reports/unified in non-packaged dev mode', () => {
      const devRoot = path.join('D:', 'workspace', 'openmigo')
      const dir = resolveUnifiedReportsDir({
        appRoot: devRoot,
        isPackaged: false,
        userDataDir: path.join('C:', 'Users', 'mr', 'AppData', 'Roaming', 'OpenMigo'),
      })
      expect(dir).toBe(path.join(devRoot, 'eval-reports', 'unified'))
    })
  })

  describe('2. 拒绝 file_write 不得误报「修改了」或生成文件产物', () => {
    it('detects rejection, sandbox block, cancellation, and error prefixes', () => {
      expect(isToolResultErrorContent('用户拒绝执行。')).toBe(true)
      expect(isToolResultErrorContent('用户拒绝执行此工具。不要重试完全相同的操作')).toBe(true)
      expect(isToolResultErrorContent('[SANDBOX BLOCKED] 目标路径超出工作区')).toBe(true)
      expect(isToolResultErrorContent('[用户已取消工具执行]')).toBe(true)
      expect(isToolResultErrorContent('错误：文件路径过长')).toBe(true)
      expect(isToolResultErrorContent('文件写入成功： C:\\Users\\mr\\Desktop\\a.html (120 bytes)')).toBe(false)
    })

    it('restores rejected file_write as error and excludes it from written artifacts', () => {
      const messages: ChatMessage[] = [
        {
          id: 'assistant-1',
          role: 'assistant',
          content: '',
          timestamp: 1,
          toolCalls: [
            {
              id: 'call-write-1',
              name: 'file_write',
              arguments: JSON.stringify({ path: 'C:\\Users\\mr\\Desktop\\previews\\pelican-bike.html', content: '<html/>' }),
            },
          ],
        },
        {
          id: 'tool-call-write-1',
          role: 'tool',
          toolCallId: 'call-write-1',
          content: '用户拒绝执行此工具。不要重试完全相同的操作；请确认已收到该决定，然后换一种方式继续，或询问用户下一步怎么做。',
          timestamp: 2,
        },
      ]

      const resolved = resolveHistoricTools(messages[0], messages)
      expect(resolved).toHaveLength(1)
      expect(resolved[0].status).toBe('error')
      expect(getToolDisplayLabel(resolved[0].name, resolved[0].status, resolved[0].result)).toBe('已拒绝修改')
      expect(extractWrittenFileArtifacts(resolved, 'C:\\Users\\mr\\Desktop')).toEqual([])
    })

    it('renders past tense 修改了 only when status is done', () => {
      expect(getToolDisplayLabel('file_write', 'done', '文件写入成功')).toBe('修改了')
      expect(getToolDisplayLabel('file_write', 'pending')).toBe('准备修改')
      expect(getToolDisplayLabel('file_write', 'running')).toBe('正在修改')
      expect(getToolDisplayLabel('file_write', 'error', '用户拒绝执行。')).toBe('已拒绝修改')
      expect(getToolDisplayLabel('file_write', 'error', '[SANDBOX BLOCKED] 禁止写入')).toBe('未能修改')
    })
  })

  describe('3. 未选择项目时禁止静默落盘到安装目录 process.cwd()', () => {
    it('respects explicit workspaceRoot: undefined over fallback workdir', () => {
      expect(resolveToolWorkspaceRoot({ workspaceRoot: undefined, workdir: 'D:\\openmigo' })).toBeUndefined()
      expect(resolveToolWorkspaceRoot({ workspaceRoot: 'C:\\Users\\mr\\Desktop', workdir: 'D:\\openmigo' })).toBe('C:\\Users\\mr\\Desktop')
      expect(resolveToolWorkspaceRoot({ workdir: 'D:\\tmp-eval-dir' })).toBe('D:\\tmp-eval-dir')
    })

    it('blocks relative file_write when no project is selected instead of writing into workdir', async () => {
      const fakeInstallDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openmigo-install-'))
      try {
        const res = await fileWriteTool.execute(
          { path: 'previews/pelican-bike.html', content: '<html>test</html>' },
          {
            workspaceRoot: undefined,
            workdir: fakeInstallDir,
            sandboxMode: 'workspace-write',
          },
        )
        const text = typeof res === 'string' ? res : res.content
        expect(text).toContain('尚未打开项目')
        expect(fs.existsSync(path.join(fakeInstallDir, 'previews', 'pelican-bike.html'))).toBe(false)
      } finally {
        fs.rmSync(fakeInstallDir, { recursive: true, force: true })
      }
    })

    it('also explains clearly in checkFileWriteSandbox when workspaceRoot is missing', () => {
      const msg = checkFileWriteSandbox(path.join(os.tmpdir(), 'a.html'), 'workspace-write', undefined, { action: '写入' })
      expect(msg).toContain('尚未打开项目')
    })
  })

  describe('4. 长文本/动态 SVG 生成期间显示实时进度而非静态已完成 1 步', () => {
    it('surfaces streaming tool argument size while generating large file_write payload', () => {
      const status = buildStreamingProcessStatusText({
        completedSteps: 1,
        activeTools: [
          {
            callId: 'c1',
            name: 'file_write',
            args: {},
            status: 'pending',
            streamingArgs: 'x'.repeat(2560),
          },
        ],
        reasoningActive: false,
      })
      expect(status).toContain('正在准备修改文件')
      expect(status).toContain('已完成 1 步')
      expect(status).toContain('2.5 KB')
    })

    it('surfaces thinking status when reasoning is active between steps', () => {
      const status = buildStreamingProcessStatusText({
        completedSteps: 1,
        activeTools: [],
        reasoningActive: true,
      })
      expect(status).toBe('正在思考下一步（已完成 1 步）…')
    })

    it('formats Codex-style working elapsed durations cleanly', () => {
      expect(formatWorkingElapsed(0)).toBe('0s')
      expect(formatWorkingElapsed(12)).toBe('12s')
      expect(formatWorkingElapsed(75)).toBe('1m 15s')
    })

    it('instructs companion to acknowledge explicit work tasks instead of only chatting life status', () => {
      const compiled = compileMainChatPrompt({
        character: { id: 'luffy', name: '路飞', protected: '我是路飞' },
        platform: { toolNames: ['file_write'], executionMode: 'auto' },
        behavior: { key: 'main-chat', purpose: '日常陪伴与任务协作', constraints: [] },
      })
      expect(compiled.text).toContain('明确承接任务并说明正在着手处理')
    })
  })
})
