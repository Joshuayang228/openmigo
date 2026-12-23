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
      reject(new Error(`Electron fixture timed out after ${timeoutMs}ms\nstderr: ${stderr.slice(-800)}`))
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

describe('真实离线 Electron 隔离渲染夹具验收', () => {
  it(
    '端到端验证 SVG 裁切、交互、静态截图、动画帧差、越界/链接/网络/权限阻断、并发隔离、取消、崩溃与资源清理',
    async () => {
      const electronBinary = require('electron') as string
      const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'openmigo-preview-electron-'))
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

        // 将真实 TypeScript 夹具与 ElectronPreviewEngine 源码打包为独立 ESM 供真实 Electron 42 执行
        await build({
          configFile: false,
          logLevel: 'silent',
          build: {
            outDir,
            emptyOutDir: true,
            ssr: path.resolve('__tests__/fixtures/preview-electron-entry.ts'),
            target: 'node22',
            rollupOptions: {
              external: ['electron', 'sharp', /^node:/],
              output: {
                format: 'es',
                entryFileNames: 'fixture-entry.mjs',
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

        const entryFile = path.join(outDir, 'fixture-entry.mjs')
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          PREVIEW_FIXTURE_WORKSPACE: workspaceDir,
          PREVIEW_FIXTURE_OUTSIDE: outsideDir,
          PREVIEW_FIXTURE_RESULT_PATH: resultPath,
          OPENMIGO_IGNORE_DOTENV: '1',
        }
        // 清理可能干扰嵌套 Electron 启动的环境变量
        delete env.ELECTRON_RUN_AS_NODE

        const run = await runProcess(
          electronBinary,
          [entryFile, `--user-data-dir=${userDataDir}`, '--no-sandbox'],
          env,
          45_000,
        )

        const rawResult = await fs.readFile(resultPath, 'utf-8').catch(() => '')
        expect(rawResult, `Electron exit=${run.code}, stderr=${run.stderr.slice(-1000)}`).toBeTruthy()
        const report = JSON.parse(rawResult) as { ok: boolean; error?: string; checks: Record<string, unknown> }
        expect(report.ok, report.error || `Electron fixture failed (exit=${run.code})`).toBe(true)
        expect(run.code).toBe(0)

        expect(report.checks.svgAndStaleAndScreenshot).toMatchObject({
          narrowClipped: expect.arrayContaining(['left', 'right']),
          fixedClipped: [],
          staleCode: 'handle_stale',
          bridgeProbe: {
            hasElectronAPI: false,
            hasRequire: false,
            hasProcess: false,
            hasIpc: false,
          },
        })
        expect(report.checks.interactionAndSecurity).toMatchObject({
          oldReplacedCode: 'handle_not_found',
          counterText: 'Count: 1',
          echoText: 'Typed:OpenMigo',
        })
        expect(report.checks.animationFrames).toMatchObject({
          capturedCount: 4,
        })
        expect(report.checks.concurrencyAndBoundary).toMatchObject({
          activeCount: 2,
          crossCode: 'handle_session_mismatch',
          limitCode: 'concurrency_limit',
          outsideToolErrorCode: 'sandbox_blocked',
        })
        expect(report.checks.cancelCrashCleanup).toMatchObject({
          cancelCode: 'cancelled',
          remainingHandles: 0,
          remainingWindows: 0,
        })
      } finally {
        await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 6 })
      }
    },
    60_000,
  )
})
