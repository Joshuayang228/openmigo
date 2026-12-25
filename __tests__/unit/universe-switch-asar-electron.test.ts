import { describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'vite'

const require = createRequire(import.meta.url)

interface ProcessRunResult {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
}

function runProcess(
  command: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<ProcessRunResult> {
  const timeoutMs = opts.timeoutMs ?? 45_000
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      reject(new Error(`Electron asar fixture timed out after ${timeoutMs}ms\nstderr: ${stderr.slice(-800)}`))
    }, timeoutMs)
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, stdout, stderr })
    })
  })
}

/**
 * 背景：Linux CI 环境中 Electron 可能在进入夹具入口写结果文件前因沙箱或显示异常退出（非零退出码或 SIGTRAP/SIGABRT），
 * 直接 `fs.readFile(resultPath)` 会抛出原始 `ENOENT`，完全掩盖子进程真实退出原因。
 * 设计意图：把进程退出码、终止信号、stderr 与 stdout 尾部统一拼进诊断错误并保留原始 cause，确保首眼即可定位启动故障。
 * 关键约束：必须在 `child.on('close')` 之后调用，避免管道未刷完就截断 stderr。
 */
async function readFixtureReport(resultPath: string, run: ProcessRunResult): Promise<Record<string, unknown>> {
  let rawReport: string
  try {
    rawReport = await fs.readFile(resultPath, 'utf8')
  } catch (cause) {
    const exitDesc = `code=${run.code ?? 'null'} signal=${run.signal ?? 'none'}`
    const stderrTail = run.stderr.trim().slice(-1600) || '(empty)'
    const stdoutTail = run.stdout.trim().slice(-800) || '(empty)'
    throw new Error(
      `Electron exited before writing report (${exitDesc})\nstderr: ${stderrTail}\nstdout: ${stdoutTail}`,
      { cause },
    )
  }
  try {
    return JSON.parse(rawReport) as Record<string, unknown>
  } catch (cause) {
    const exitDesc = `code=${run.code ?? 'null'} signal=${run.signal ?? 'none'}`
    throw new Error(
      `Electron wrote invalid JSON report (${exitDesc}): ${rawReport.slice(0, 400)}\nstderr: ${run.stderr.trim().slice(-800)}`,
      { cause },
    )
  }
}

describe('真实 Electron + 只读 app.asar 首次世界观切换回归', () => {
  it(
    '在只读 app.asar 与独立工作目录下，从默认主角团首次切换至缺失 initialState 的世界观及内置世界观均成功并可切回',
    async () => {
      const electronBinary = require('electron') as string
      const asar = require('@electron/asar') as { createPackage: (src: string, dest: string) => Promise<void> }
      const sharpAbsoluteUrl = pathToFileURL(require.resolve('sharp')).href

      const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'openmigo-universe-asar-'))
      const stageDir = path.join(tmpRoot, 'stage')
      const bundleOutDir = path.join(stageDir, 'dist-electron')
      const resourcesDir = path.join(tmpRoot, 'resources')
      const asarPath = path.join(resourcesDir, 'app.asar')
      const userDataDir = path.join(tmpRoot, 'user-data')
      const isolatedCwd = path.join(tmpRoot, 'isolated-cwd')
      const resultPath = path.join(tmpRoot, 'result.json')

      await fs.mkdir(bundleOutDir, { recursive: true })
      await fs.mkdir(resourcesDir, { recursive: true })
      await fs.mkdir(userDataDir, { recursive: true })
      await fs.mkdir(isolatedCwd, { recursive: true })

      try {
        // 1. 以生产一致的 Vite SSR ESM 模式构建夹具入口（内联真实 loader/orchestrator/world-codec/assets 及 bundledAssets）
        await build({
          configFile: false,
          logLevel: 'silent',
          build: {
            outDir: bundleOutDir,
            emptyOutDir: true,
            ssr: path.resolve('__tests__/fixtures/universe-switch-electron-entry.ts'),
            target: 'node22',
            rollupOptions: {
              external: ['electron', 'sharp', /^node:/],
              output: {
                format: 'es',
                entryFileNames: 'index.mjs',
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

        // 2. 按 electron-builder.json 打包真实内置 universes 目录，并补一个打包进 app.asar 的内置第二世界观
        await fs.writeFile(
          path.join(stageDir, 'package.json'),
          JSON.stringify({ name: 'openmigo-asar-test', version: '0.1.11', type: 'module', main: 'dist-electron/index.mjs' }, null, 2),
          'utf8',
        )
        await fs.cp(
          path.resolve('electron/main/companion/universes'),
          path.join(stageDir, 'electron', 'main', 'companion', 'universes'),
          { recursive: true },
        )

        const builtinAdvisorDir = path.join(stageDir, 'electron', 'main', 'companion', 'universes', 'builtin-advisor')
        await fs.mkdir(path.join(builtinAdvisorDir, 'roles', 'advisor'), { recursive: true })
        await fs.writeFile(path.join(builtinAdvisorDir, 'manifest.json'), JSON.stringify({
          id: 'builtin-advisor',
          title: '内置清醒参谋',
          version: 1,
          protagonistIds: ['advisor'],
          castIds: [],
          defaultProtagonistId: 'advisor',
        }, null, 2), 'utf8')
        await fs.writeFile(path.join(builtinAdvisorDir, 'roles', 'advisor', 'manifest.json'), JSON.stringify({
          id: 'advisor',
          name: '清醒参谋',
          description: '冷静务实的内置参谋',
          canBeProtagonist: true,
        }, null, 2), 'utf8')
        await fs.writeFile(path.join(builtinAdvisorDir, 'roles', 'advisor', 'protected.md'), '你是清醒参谋。', 'utf8')
        await fs.writeFile(path.join(builtinAdvisorDir, 'roles', 'advisor', 'mutable.default.md'), '保持客观清晰。', 'utf8')
        await fs.writeFile(path.join(builtinAdvisorDir, 'roles', 'advisor', 'world.default.json'), JSON.stringify({
          schemaVersion: 1,
          city: { id: 'shanghai', name: '上海', fictional: false, description: '城市', climate: '四季分明' },
          timezone: 'Asia/Shanghai',
          district: '书房',
          districtDescription: '安静',
          home: { shortName: '参谋书房', residence: '参谋书房', surroundings: '街区', interior: '书架', layout: '开间', view: '窗景', sensoryDetails: [] },
          initialLocation: '参谋书房',
          mobility: { primary: '步行', alternatives: [] },
          favoritePlaces: [],
          possessions: [],
        }, null, 2), 'utf8')

        // 3. 在 userData/universes 构造与 v0.1.11 共创发布同形的用户世界观（缺失 initialState / routines / possessions.kind）
        const userAdvisorDir = path.join(userDataDir, 'universes', 'clear-advisor')
        const userRoleDir = path.join(userAdvisorDir, 'roles', 'clear-advisor-advisor')
        await fs.mkdir(userRoleDir, { recursive: true })
        await fs.writeFile(path.join(userAdvisorDir, 'manifest.json'), JSON.stringify({
          id: 'clear-advisor',
          title: '清醒参谋',
          version: 1,
          protagonistIds: ['clear-advisor-advisor'],
          castIds: [],
          defaultProtagonistId: 'clear-advisor-advisor',
          ownership: 'user',
        }, null, 2), 'utf8')
        await fs.writeFile(path.join(userRoleDir, 'manifest.json'), JSON.stringify({
          id: 'clear-advisor-advisor',
          name: '清醒参谋',
          description: '冷静务实的决策伙伴',
          canBeProtagonist: true,
          ownership: 'user',
        }, null, 2), 'utf8')
        await fs.writeFile(path.join(userRoleDir, 'protected.md'), '你是清醒参谋。', 'utf8')
        await fs.writeFile(path.join(userRoleDir, 'mutable.default.md'), '保持客观清晰。', 'utf8')
        await fs.writeFile(path.join(userRoleDir, 'profile.json'), JSON.stringify({
          schemaVersion: 1,
          origin: '上海 · 静安',
          occupation: '策略顾问',
          appearance: { overall: '冷静利落', artStyle: '清透插画' },
        }, null, 2), 'utf8')
        await fs.writeFile(path.join(userRoleDir, 'world.default.json'), JSON.stringify({
          schemaVersion: 1,
          city: { id: 'shanghai', name: '上海', fictional: false, description: '城市', climate: '四季分明' },
          timezone: 'Asia/Shanghai',
          district: '静安',
          districtDescription: '安静街区',
          home: { shortName: '书房公寓', residence: '书房公寓', surroundings: '街区', interior: '书房', layout: '开间', view: '街景', sensoryDetails: [] },
          initialLocation: '书房公寓',
          mobility: { primary: '步行', alternatives: ['地铁'] },
          favoritePlaces: [{ id: 'place-1', name: '巷口咖啡馆', kind: 'cafe', distanceMinutes: 5, description: '安静' }],
          possessions: [{ id: 'item-1', name: '策略笔记本', category: 'tool', description: '随身笔记' }],
        }, null, 2), 'utf8')

        // 4. 打包成真实 app.asar 并设为只读权限
        await asar.createPackage(stageDir, asarPath)
        await fs.chmod(asarPath, 0o444)

        const env: NodeJS.ProcessEnv = {
          ...process.env,
          UNIVERSE_ASAR_RESULT_PATH: resultPath,
          OPENMIGO_IGNORE_DOTENV: '1',
        }
        delete env.ELECTRON_RUN_AS_NODE

        // 与 preview-engine-electron.test.ts 一致附加 --no-sandbox，避免 Linux CI 容器因 SUID sandbox 权限缺失在入口前退出。
        const run = await runProcess(
          electronBinary,
          [asarPath, `--user-data-dir=${userDataDir}`, '--no-sandbox'],
          { cwd: isolatedCwd, env },
        )
        const report = await readFixtureReport(resultPath, run)
        expect(run.code, `Electron exited with code=${run.code} signal=${run.signal}: ${JSON.stringify(report.error)}\nstderr=${run.stderr}`).toBe(0)
        expect(report.ok).toBe(true)
        expect(report.appPath).toContain('app.asar')
        expect(report.universesRoot).toContain('app.asar')
        expect(report.defaultTitle).toBe('默认主角团')
        expect(report.availableUniverses).toEqual(expect.arrayContaining(['default', 'builtin-advisor', 'clear-advisor']))
        expect(report.userFirstSwitch).toEqual({
          ok: true,
          universeId: 'clear-advisor',
          roleId: 'clear-advisor-advisor',
          name: '清醒参谋',
        })
        expect(report.userRuntime).toMatchObject({
          roleId: 'clear-advisor-advisor',
          universeId: 'clear-advisor',
          home: '书房公寓',
          currentLocation: '书房公寓',
          pausedAt: null,
        })
        expect(report.userActiveRoleId).toBe('clear-advisor-advisor')
        expect(report.userProfilePrompt).toContain('策略顾问')
        expect(report.userWorldPrompt).toContain('书房公寓')
        expect(report.userAssetNames).toContain('策略笔记本')
        expect(report.builtinFirstSwitch).toEqual({
          ok: true,
          universeId: 'builtin-advisor',
          roleId: 'advisor',
          name: '清醒参谋',
        })
        expect(report.switchBackDefault).toEqual({
          ok: true,
          universeId: 'default',
          roleId: 'luffy',
          name: '路飞',
        })
        expect(report.finalUniverseId).toBe('default')
        expect(report.finalRoleId).toBe('luffy')
      } finally {
        await fs.chmod(asarPath, 0o666).catch(() => {})
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
      }
    },
    60_000,
  )

  it('缺少结果文件时保留 Electron 真实退出码、终止信号与 stderr/stdout，不被 ENOENT 掩盖', async () => {
    const missingPath = path.join(os.tmpdir(), `openmigo-missing-report-${Date.now()}.json`)

    await expect(readFixtureReport(missingPath, {
      code: 1,
      signal: null,
      stdout: 'starting electron',
      stderr: 'FATAL:zygote_host_impl_linux.cc failed',
    })).rejects.toThrow(/code=1 signal=none[\s\S]*FATAL:zygote_host_impl_linux\.cc failed[\s\S]*starting electron/)

    await expect(readFixtureReport(missingPath, {
      code: null,
      signal: 'SIGTRAP',
      stdout: '',
      stderr: 'The SUID sandbox helper binary was found, but is not configured correctly.',
    })).rejects.toThrow(/code=null signal=SIGTRAP[\s\S]*SUID sandbox helper/)
  })
})
