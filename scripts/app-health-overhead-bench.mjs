/**
 * 应用健康监测开关对照基准脚本（隔离 Electron，A/B 对比开启与关闭监测的开销）。
 *
 * 背景：施工合同要求在隔离环境中完成至少 3 轮、每轮 100 次交互的开关对照，验证监测带来的
 *       输入延迟 P95 增量 <= 10ms、空闲 CPU 均值增量 <= 1 个百分点，且无同步读盘或高频轮询。
 * 设计意图：复用 `scripts/mac-input-timing.mjs` 的隔离目录与零 API Key 策略，按 `OPENMIGO_APP_HEALTH_MONITOR=0|1`
 *           分别跑完对照轮次并输出结构化 JSON 结论，供本机或 Apple Silicon CI 独立验收。
 * 关键约束：绝不读取用户真实 profile、绝不发真实模型请求；退出前正常销毁窗口并清理临时目录。
 */

import { _electron } from 'playwright'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const rounds = Math.max(1, Number.parseInt(process.env.APP_HEALTH_BENCH_ROUNDS || '3', 10) || 3)
const interactionsPerRound = Math.max(5, Number.parseInt(process.env.APP_HEALTH_BENCH_INTERACTIONS || '100', 10) || 100)
const executablePath = process.argv[2]
const needsNoSandbox = process.platform === 'linux' || process.env.OPENMIGO_TIMING_NO_SANDBOX === '1'

function percentile(values, p) {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Math.round(sorted[idx] * 100) / 100
}

function mean(values) {
  if (!values.length) return 0
  return Math.round((values.reduce((acc, v) => acc + v, 0) / values.length) * 100) / 100
}

async function runMode(monitoringEnabled) {
  const profile = await mkdtemp(join(tmpdir(), `openmigo-health-bench-${monitoringEnabled ? 'on' : 'off'}-`))
  const baseEnv = {
    ...process.env,
    NODE_ENV: 'production',
    OPENMIGO_IGNORE_DOTENV: '1',
    OPENMIGO_APP_HEALTH_MONITOR: monitoringEnabled ? '1' : '0',
    LLM_API_KEY: '',
    LLM_BASE_URL: '',
    LLM_MODEL: '',
  }
  delete baseEnv.ELECTRON_RUN_AS_NODE

  const roundResults = []
  try {
    for (let round = 0; round < rounds; round += 1) {
      const start = Date.now()
      const launchArgs = [
        ...(executablePath ? [] : [resolve('dist-electron/index.js')]),
        '--user-data-dir=' + profile,
        ...(needsNoSandbox ? ['--no-sandbox'] : []),
      ]
      const app = await _electron.launch({ executablePath, args: launchArgs, env: baseEnv })
      try {
        const page = await app.firstWindow()
        const onboardingModal = page.getByTestId('cold-start-onboarding-modal')
        const input = page.locator('textarea:visible,[contenteditable=true]:visible').first()
        await Promise.race([
          onboardingModal.waitFor({ state: 'visible', timeout: 20_000 }),
          input.waitFor({ state: 'visible', timeout: 20_000 }),
        ])
        if (await onboardingModal.isVisible().catch(() => false)) {
          await onboardingModal.getByRole('button', { name: /先逛逛人物世界/ }).click()
          await page.getByTestId('rail-nav-chat').click()
        }
        await input.waitFor({ state: 'visible', timeout: 20_000 })
        const readyMs = Date.now() - start

        const interactionMs = []
        for (let i = 0; i < interactionsPerRound; i += 1) {
          const t0 = performance.now()
          await input.click()
          await page.keyboard.type('a')
          await page.keyboard.press('Backspace')
          interactionMs.push(performance.now() - t0)
        }

        // 等待至少 1 个渲染 1s 聚合周期完成后核验真实采样状态（开启必收到渲染样本，关闭零样本）
        await page.waitForTimeout(1_200)
        const healthSummary = await page.evaluate(() => window.electronAPI.health.getSummary('last_5m'))
        if (monitoringEnabled) {
          assert.equal(healthSummary.monitoringStatus, 'active', '开启监测时 monitoringStatus 应为 active')
          assert.ok(healthSummary.bufferStats.sampleCount > 0, '开启监测时应存在真实缓冲样本')
          assert.equal(healthSummary.rendererMetrics.capabilityAvailable, true, '开启监测时应真实挂载渲染采集器并收到上报')
          assert.notEqual(healthSummary.rendererMetrics.inputDelayP50Ms, null, '开启监测时应收到真实渲染输入延迟样本')
        } else {
          assert.equal(healthSummary.monitoringStatus, 'disabled', '关闭监测时 monitoringStatus 应为 disabled')
          assert.equal(healthSummary.bufferStats.sampleCount, 0, '关闭监测时缓冲样本必须为 0')
          assert.equal(healthSummary.rendererMetrics.capabilityAvailable, false, '关闭监测时不得收到渲染采集上报')
          assert.equal(healthSummary.rendererMetrics.inputDelayP50Ms, null, '关闭监测时不得存在输入延迟样本')
          assert.equal(healthSummary.rendererMetrics.longTaskCount, 0, '关闭监测时不得存在长任务计数')
        }

        // 采集 3 次空闲 CPU 与内存均值（每次间隔 1s）
        const idleCpuSamples = []
        const idleMemSamplesMiB = []
        for (let s = 0; s < 3; s += 1) {
          await page.waitForTimeout(1_000)
          const metrics = await app.evaluate(({ app: electronApp }) =>
            electronApp.getAppMetrics().map((m) => ({
              cpu: m.cpu?.percentCPUUsage ?? 0,
              memMiB: (m.memory?.workingSetSize ?? 0) / 1024,
            })),
          )
          idleCpuSamples.push(metrics.reduce((acc, m) => acc + m.cpu, 0))
          idleMemSamplesMiB.push(metrics.reduce((acc, m) => acc + m.memMiB, 0))
        }

        roundResults.push({
          round: round + 1,
          readyMs,
          inputP50Ms: percentile(interactionMs, 50),
          inputP95Ms: percentile(interactionMs, 95),
          idleCpuMeanPct: mean(idleCpuSamples),
          idleMemMeanMiB: mean(idleMemSamplesMiB),
          telemetryCheck: {
            monitoringStatus: healthSummary.monitoringStatus,
            bufferSampleCount: healthSummary.bufferStats.sampleCount,
            rendererCapabilityAvailable: healthSummary.rendererMetrics.capabilityAvailable,
            rendererInputDelayP50Ms: healthSummary.rendererMetrics.inputDelayP50Ms,
          },
        })
      } finally {
        await app.evaluate(({ app: electronApp, BrowserWindow }) => {
          electronApp.emit('before-quit')
          for (const w of BrowserWindow.getAllWindows()) w.destroy()
        }).catch(() => {})
        await app.close().catch(() => {})
      }
    }
  } finally {
    await rm(profile, { recursive: true, force: true }).catch(() => {})
  }

  return {
    monitoringEnabled,
    rounds: roundResults,
    aggregate: {
      readyMeanMs: mean(roundResults.map((r) => r.readyMs)),
      inputP95MeanMs: mean(roundResults.map((r) => r.inputP95Ms)),
      idleCpuMeanPct: mean(roundResults.map((r) => r.idleCpuMeanPct)),
      idleMemMeanMiB: mean(roundResults.map((r) => r.idleMemMeanMiB)),
    },
  }
}

const off = await runMode(false)
const on = await runMode(true)
const delta = {
  readyDeltaMs: Math.round((on.aggregate.readyMeanMs - off.aggregate.readyMeanMs) * 100) / 100,
  inputP95DeltaMs: Math.round((on.aggregate.inputP95MeanMs - off.aggregate.inputP95MeanMs) * 100) / 100,
  idleCpuDeltaPct: Math.round((on.aggregate.idleCpuMeanPct - off.aggregate.idleCpuMeanPct) * 100) / 100,
  idleMemDeltaMiB: Math.round((on.aggregate.idleMemMeanMiB - off.aggregate.idleMemMeanMiB) * 100) / 100,
}

const passed = delta.inputP95DeltaMs <= 10 && delta.idleCpuDeltaPct <= 1
console.log(JSON.stringify({ rounds, interactionsPerRound, off, on, delta, passed }, null, 2))
if (!passed) process.exit(1)
