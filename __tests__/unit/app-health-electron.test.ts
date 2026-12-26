import { describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { build } from 'vite'

const require = createRequire(import.meta.url)

function runElectron(
  electronBinary: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 45_000,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(electronBinary, args, {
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
      reject(new Error(`Electron health fixture timed out after ${timeoutMs}ms\nstderr: ${stderr.slice(-800)}`))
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

describe('真实隔离 Electron 应用健康监测验收', () => {
  it(
    '在隔离 Electron 中验证真实进程采样、主线程阻塞捕获、白名单 IPC、渲染上报、冻结外发拦截与关闭清空',
    async () => {
      const electronBinary = require('electron') as string
      const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'openmigo-health-electron-'))
      const outDir = path.join(tmpRoot, 'bundle')
      const userDataDir = path.join(tmpRoot, 'user-data')
      const resultPath = path.join(tmpRoot, 'result.json')

      await fs.mkdir(outDir, { recursive: true })
      await fs.mkdir(userDataDir, { recursive: true })

      try {
        await build({
          configFile: false,
          logLevel: 'silent',
          build: {
            outDir,
            emptyOutDir: true,
            ssr: path.resolve('__tests__/fixtures/app-health-electron-entry.ts'),
            target: 'node22',
            rollupOptions: {
              external: ['electron', /^node:/],
              output: {
                format: 'es',
                entryFileNames: 'fixture-entry.mjs',
              },
            },
          },
          ssr: {
            external: ['electron'],
            noExternal: true,
          },
        })

        const childEnv: NodeJS.ProcessEnv = {
          ...process.env,
          APP_HEALTH_ELECTRON_RESULT_PATH: resultPath,
          OPENMIGO_IGNORE_DOTENV: '1',
        }
        delete childEnv.ELECTRON_RUN_AS_NODE

        const args = [
          path.join(outDir, 'fixture-entry.mjs'),
          `--user-data-dir=${userDataDir}`,
          '--no-sandbox',
        ]
        const proc = await runElectron(electronBinary, args, childEnv)
        expect(proc.code, `Electron exited with ${proc.code}\nstderr: ${proc.stderr}`).toBe(0)

        const result = JSON.parse(await fs.readFile(resultPath, 'utf8')) as {
          ok: boolean
          processCategories: string[]
          mainLoopLagMaxMs: number | null
          acceptedIpc: boolean
          rejectedStreamIpc: boolean
          acceptedRenderer: boolean
          observedFactCodes: string[]
          toolTextBytes: number
          reportChars: number
          previewUrlValid: boolean
          openResultStatus: string
          interceptedUrlCount: number
          afterClearStatus: string
          afterClearSampleCount: number
          maxToolOutputBytes: number
        }

        expect(result.ok).toBe(true)
        expect(result.processCategories).toContain('browser')
        expect(result.mainLoopLagMaxMs).not.toBeNull()
        expect(result.mainLoopLagMaxMs!).toBeGreaterThanOrEqual(80)
        expect(result.acceptedIpc).toBe(true)
        expect(result.rejectedStreamIpc).toBe(false)
        expect(result.acceptedRenderer).toBe(true)
        expect(result.observedFactCodes).toContain('main_loop_blocking_observed')
        expect(result.observedFactCodes).toContain('cold_start_first_click_slow')
        expect(result.observedFactCodes).toContain('slow_ipc_observed')
        expect(result.toolTextBytes).toBeLessThanOrEqual(result.maxToolOutputBytes)
        expect(result.previewUrlValid).toBe(true)
        expect(result.openResultStatus).toBe('opened_draft')
        expect(result.interceptedUrlCount).toBe(1)
        expect(result.afterClearStatus).toBe('disabled')
        expect(result.afterClearSampleCount).toBe(0)
      } finally {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
      }
    },
    60_000,
  )
})
