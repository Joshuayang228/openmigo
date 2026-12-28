/**
 * 应用健康监测开关对照基准脚本（隔离 Electron，ABBA 交替配对对比开启与关闭监测的开销）。
 *
 * 背景：施工合同要求在隔离环境中完成至少 3 轮、每轮 100 次交互的开关对照，验证监测带来的
 *       输入延迟 P95 增量 <= 10ms、空闲 CPU 均值增量 <= 1 个百分点，且无同步读盘或高频轮询。
 *       早期串行执行（先 3 轮关、再 3 轮开）易受 CI 虚拟机时段漂移影响，且 `percentCPUUsage`
 *       在首次调用返回 0 并与主进程监测的 `getAppMetrics()` 共享有状态计数器，造成额外偏差。
 * 设计意图：默认跑 4 轮（ABBA 交替配对：off→on、on→off、off→on、on→off），令开关两组的
 *           时间序位和完全对称且各自保留相同冷/热启动次数；空闲 CPU 改用单调递增的
 *           `cumulativeCPUUsage` 跨 3 秒窗口求差，彻底消除首次归零偏差与计数器争用。
 * 关键约束：
 * - 保留完全相同的真实交互（每轮 100 次 click + type + Backspace）、全量样本（不剔除极值）与严格原阈值（<=10ms / <=1pp）。
 * - 绝不读取用户真实 profile、绝不发真实模型请求；退出前正常销毁窗口并清理临时目录。
 */

import { _electron } from 'playwright'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const rounds = Math.max(1, Number.parseInt(process.env.APP_HEALTH_BENCH_ROUNDS || '4', 10) || 4)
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

/**
 * 读取所有 Electron 进程的累计 CPU 秒数与常驻内存，用于无干扰空闲 CPU 增量计算。
 */
async function readAppProcessSnapshot(app) {
  return app.evaluate(({ app: electronApp }) => ({
    nowMs: performance.now(),
    processes: electronApp.getAppMetrics().map((m) => ({
      pid: m.pid,
      cumulativeCpuSec: typeof m.cpu?.cumulativeCPUUsage === 'number' ? m.cpu.cumulativeCPUUsage : null,
      percentCpu: m.cpu?.percentCPUUsage ?? 0,
      memMiB: (m.memory?.workingSetSize ?? 0) / 1024,
    })),
  }))
}

function computeCumulativeCpuPct(startSnap, endSnap) {
  const elapsedSec = (endSnap.nowMs - startSnap.nowMs) / 1000
  if (elapsedSec <= 0) return null
  const startByPid = new Map()
  for (const p of startSnap.processes) {
    if (p.cumulativeCpuSec === null) return null
    startByPid.set(p.pid, p.cumulativeCpuSec)
  }
  let deltaCpuSec = 0
  for (const p of endSnap.processes) {
    if (p.cumulativeCpuSec === null) return null
    const prev = startByPid.get(p.pid)
    deltaCpuSec += prev === undefined ? Math.max(0, p.cumulativeCpuSec) : Math.max(0, p.cumulativeCpuSec - prev)
  }
  return Math.round(((deltaCpuSec / elapsedSec) * 100) * 100) / 100
}

async function runSingleRound(monitoringEnabled, profile, roundNumber) {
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

    // 跨 3 秒空闲窗口使用单调累计 CPU 时间求差，避免 percentCPUUsage 首调归零与主进程采样计数器争用
    const idleStartSnap = await readAppProcessSnapshot(app)
    const idleMemSamplesMiB = []
    const fallbackCpuSamples = []
    let latestSnap = idleStartSnap
    for (let s = 0; s < 3; s += 1) {
      await page.waitForTimeout(1_000)
      latestSnap = await readAppProcessSnapshot(app)
      idleMemSamplesMiB.push(latestSnap.processes.reduce((acc, p) => acc + p.memMiB, 0))
      fallbackCpuSamples.push(latestSnap.processes.reduce((acc, p) => acc + p.percentCpu, 0))
    }
    const cumulativeIdleCpuPct = computeCumulativeCpuPct(idleStartSnap, latestSnap)
    const idleCpuMeanPct = cumulativeIdleCpuPct ?? mean(fallbackCpuSamples)

    return {
      round: roundNumber,
      readyMs,
      inputP50Ms: percentile(interactionMs, 50),
      inputP95Ms: percentile(interactionMs, 95),
      idleCpuMeanPct,
      idleCpuMethod: cumulativeIdleCpuPct !== null ? 'cumulative_cpu_delta' : 'percent_cpu_fallback',
      idleMemMeanMiB: mean(idleMemSamplesMiB),
      telemetryCheck: {
        monitoringStatus: healthSummary.monitoringStatus,
        bufferSampleCount: healthSummary.bufferStats.sampleCount,
        rendererCapabilityAvailable: healthSummary.rendererMetrics.capabilityAvailable,
        rendererInputDelayP50Ms: healthSummary.rendererMetrics.inputDelayP50Ms,
      },
    }
  } finally {
    await app.evaluate(({ app: electronApp, BrowserWindow }) => {
      electronApp.emit('before-quit')
      for (const w of BrowserWindow.getAllWindows()) w.destroy()
    }).catch(() => {})
    await app.close().catch(() => {})
  }
}

function summarizeMode(monitoringEnabled, roundResults) {
  return {
    monitoringEnabled,
    rounds: roundResults,
    aggregate: {
      readyMeanMs: mean(roundResults.map((r) => r.readyMs)),
      inputP50MeanMs: mean(roundResults.map((r) => r.inputP50Ms)),
      inputP95MeanMs: mean(roundResults.map((r) => r.inputP95Ms)),
      idleCpuMeanPct: mean(roundResults.map((r) => r.idleCpuMeanPct)),
      idleMemMeanMiB: mean(roundResults.map((r) => r.idleMemMeanMiB)),
    },
  }
}

const offProfile = await mkdtemp(join(tmpdir(), 'openmigo-health-bench-off-'))
const onProfile = await mkdtemp(join(tmpdir(), 'openmigo-health-bench-on-'))
const offRounds = []
const onRounds = []
const schedule = []

try {
  // ABBA 交替配对：偶数轮 off→on、奇数轮 on→off，消除线性时段漂移且保持冷热启动对称
  for (let roundIdx = 0; roundIdx < rounds; roundIdx += 1) {
    const pairOrder = roundIdx % 2 === 0 ? [false, true] : [true, false]
    for (const monitoringEnabled of pairOrder) {
      schedule.push(monitoringEnabled ? 'on' : 'off')
      const result = await runSingleRound(
        monitoringEnabled,
        monitoringEnabled ? onProfile : offProfile,
        roundIdx + 1,
      )
      if (monitoringEnabled) onRounds.push(result)
      else offRounds.push(result)
    }
  }
} finally {
  await rm(offProfile, { recursive: true, force: true }).catch(() => {})
  await rm(onProfile, { recursive: true, force: true }).catch(() => {})
}

const off = summarizeMode(false, offRounds)
const on = summarizeMode(true, onRounds)
const pairedDeltas = offRounds.map((offItem, idx) => {
  const onItem = onRounds[idx]
  return {
    round: idx + 1,
    order: idx % 2 === 0 ? 'off->on' : 'on->off',
    inputP95DeltaMs: Math.round((onItem.inputP95Ms - offItem.inputP95Ms) * 100) / 100,
    idleCpuDeltaPct: Math.round((onItem.idleCpuMeanPct - offItem.idleCpuMeanPct) * 100) / 100,
  }
})

const delta = {
  readyDeltaMs: Math.round((on.aggregate.readyMeanMs - off.aggregate.readyMeanMs) * 100) / 100,
  inputP50DeltaMs: Math.round((on.aggregate.inputP50MeanMs - off.aggregate.inputP50MeanMs) * 100) / 100,
  inputP95DeltaMs: Math.round((on.aggregate.inputP95MeanMs - off.aggregate.inputP95MeanMs) * 100) / 100,
  idleCpuDeltaPct: Math.round((on.aggregate.idleCpuMeanPct - off.aggregate.idleCpuMeanPct) * 100) / 100,
  idleMemDeltaMiB: Math.round((on.aggregate.idleMemMeanMiB - off.aggregate.idleMemMeanMiB) * 100) / 100,
}

const passed = delta.inputP95DeltaMs <= 10 && delta.idleCpuDeltaPct <= 1
console.log(JSON.stringify({ rounds, interactionsPerRound, schedule, pairedDeltas, off, on, delta, passed }, null, 2))
if (!passed) process.exit(1)
