import { describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'vite'

const require = createRequire(import.meta.url)

function runProcess(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 45_000,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      reject(new Error(`Electron dock preview fixture timed out after ${timeoutMs}ms\nstderr: ${stderr.slice(-800)}`))
    }, timeoutMs)
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

describe('真实 Electron 右侧工作区预览与删除态端到端验收', () => {
  it(
    '端到端验证 running-horse.html 相对图片正常渲染、批注可用、外网/file/越界/junction/超链接阻断与删除态诊断',
    async () => {
      const electronBinary = require('electron') as string
      const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'openmigo-dock-preview-electron-'))
      const outDir = path.join(tmpRoot, 'bundle')
      const workspaceDir = path.join(tmpRoot, 'workspace')
      const outsideDir = path.join(tmpRoot, 'outside')
      const userDataDir = path.join(tmpRoot, 'user-data')
      const resultPath = path.join(tmpRoot, 'result.json')

      await fs.mkdir(outDir, { recursive: true })
      await fs.mkdir(workspaceDir, { recursive: true })
      await fs.mkdir(outsideDir, { recursive: true })
      await fs.mkdir(userDataDir, { recursive: true })

      try {
        const sharpAbsoluteUrl = pathToFileURL(require.resolve('sharp')).href

        await build({
          configFile: false,
          logLevel: 'silent',
          build: {
            outDir,
            emptyOutDir: true,
            ssr: path.resolve('__tests__/fixtures/dock-preview-electron-entry.ts'),
            target: 'node22',
            rollupOptions: {
              external: ['electron', 'sharp', /^node:/],
              output: {
                format: 'es',
                entryFileNames: 'dock-fixture-entry.mjs',
                paths: {
                  sharp: sharpAbsoluteUrl,
                },
              },
            },
          },
          ssr: {
            external: ['electron', 'sharp'],
            noExternal: true,
          },
        })

        const entryFile = path.join(outDir, 'dock-fixture-entry.mjs')
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          DOCK_FIXTURE_WORKSPACE: workspaceDir,
          DOCK_FIXTURE_OUTSIDE: outsideDir,
          DOCK_FIXTURE_RESULT_PATH: resultPath,
          OPENMIGO_IGNORE_DOTENV: '1',
        }
        delete env.ELECTRON_RUN_AS_NODE

        const run = await runProcess(
          electronBinary,
          [entryFile, `--user-data-dir=${userDataDir}`, '--no-sandbox'],
          env,
          45_000,
        )

        const rawResult = await fs.readFile(resultPath, 'utf-8').catch(() => '')
        expect(rawResult, `Electron exit=${run.code}, stderr=${run.stderr.slice(-1000)}`).toBeTruthy()
        const report = JSON.parse(rawResult) as { ok: boolean; error?: string; checks: Record<string, any> }
        expect(report.ok, report.error || `Electron fixture failed (exit=${run.code})`).toBe(true)
        expect(run.code).toBe(0)

        const { checks } = report
        // 1. 成功路径：同目录与子目录相对图片均完整渲染，且与 preview_open 一致，源文件零改动
        expect(checks.stagedUrl).toMatch(/^myagent-preview:\/\/dock-[a-f0-9]+\/running-horse\.html$/)
        expect(checks.previewOpenTargetRect?.width).toBeGreaterThan(0)
        expect(checks.domProbe.sub).toMatchObject({ complete: true, naturalWidth: 4, naturalHeight: 4 })
        expect(checks.domProbe.sib).toMatchObject({ complete: true, naturalWidth: 4, naturalHeight: 4 })
        expect(checks.sourceUnchanged).toBe(true)

        // 2. 沙箱保持：iframe 仍无 allow-same-origin 且无 Node/Electron 桥接
        expect(checks.domProbe.origin).toBe('null')
        expect(checks.domProbe.hasElectronAPI).toBe(false)
        expect(checks.domProbe.hasRequire).toBe(false)
        expect(checks.domProbe.hasProcess).toBe(false)

        // 3. 安全失败路径：外网、file:、路径穿越、编码穿越、junction 逃逸全部被拦
        expect(checks.domProbe.net.naturalWidth).toBe(0)
        expect(checks.domProbe.file.naturalWidth).toBe(0)
        expect(checks.domProbe.trav.naturalWidth).toBe(0)
        expect(checks.domProbe.encTrav.naturalWidth).toBe(0)
        expect(checks.domProbe.sym.naturalWidth).toBe(0)

        // 4. 链接跳转阻断：外网 / file: / 站内其他 HTML 均不可导航离开当前入口
        expect(checks.hrefAfterLinkClicks).toBe(checks.stagedUrl)
        expect(checks.blockedSubframeNavs.length).toBeGreaterThanOrEqual(2)

        // 5. 保留标注能力：iframe 选元素 postMessage 通道畅通
        expect(checks.parsedPick).toMatchObject({
          tagName: 'button',
          selector: '#annotate-btn',
          textSnippet: '点击批注目标',
        })

        // 6. 切换项目后旧预览子资源立刻 403
        expect(checks.afterSwitchStatus).toBe(403)

        // 7. 文件删除态精确区分 + watcher 感知删除/重建 + 原子恢复无 .tmp 残留
        expect(checks.deletedPathChecks).toMatchObject({
          existingOk: true,
          deletedCode: 'NOT_FOUND',
          restoredOk: true,
          restoredContent: '# Restored Atomically\n',
          leftoverTmpFiles: [],
          outsideCode: 'OUTSIDE_PROJECT',
          dirCode: 'NOT_A_FILE',
        })
        expect(checks.deletedPathChecks.watchedEvents.some((e: { kind: string }) => e.kind === 'deleted')).toBe(true)
        expect(checks.deletedPathChecks.watchedEvents.some((e: { kind: string }) => e.kind === 'changed')).toBe(true)
        expect(checks.deletedPathChecks.deletedError).toContain('删除或移走')
        expect(checks.deletedPathChecks.deletedError).not.toContain('不在当前项目内')
        expect(checks.remainingWindows).toBe(0)
      } finally {
        await fs.rm(tmpRoot, { recursive: true, force: true })
      }
    },
    60_000,
  )
})
