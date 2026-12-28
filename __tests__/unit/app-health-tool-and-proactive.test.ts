import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/tmp/openmigo-health-test' },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString(),
  },
}))

import { APP_DIAGNOSTICS_FIRST_USE_CONSENT_NOTICE, APP_HEALTH_LIMITS } from '../../src/shared/app-health'
import { ToolRegistry } from '../../electron/main/tools/registry'
import { appDiagnosticsTool } from '../../electron/main/tools/builtins/app-diagnostics'
import { configureAppHealthPort, resetAppHealthPort } from '../../electron/main/tools/app-health-port'
import { AppHealthMonitor } from '../../electron/main/services/app-health/monitor'
import { HealthProactiveReminderCoordinator } from '../../electron/main/services/app-health/proactive-reminder'
import { APP_DIAGNOSTICS_APPROVAL_KEY, checkToolPermission, loadRules } from '../../electron/main/sandbox/permission-engine'
import { clearSessionApprovals, recordApproval } from '../../electron/main/sandbox/approval-store'
import { shouldAutoApproveHeadlessTool } from '../../electron/main/tools/headless-policy'
import { evaluateDomainToolManifestAccess } from '../../electron/main/agent-host/host'
import { loadCompanionAgentManifest } from '../../electron/main/agent-host/builtin-domains'
import {
  clearSessionToolUnlocks,
  filterToolsForTurn,
  resolveSessionToolUnlocks,
  shouldAllowAppDiagnostics,
} from '../../electron/main/tools/context-filter'
import { buildChildRegistry } from '../../electron/main/agent/subagent'
import { agentLoop } from '../../electron/main/agent/loop'
import { compileDefaultSystem } from '../../electron/main/prompts/registered-request'
import { createAppHealthCollector, syncAppHealthCollectorWithMain } from '../../src/services/app-health-collector'
import type { AgentStreamEvent, ChatMessage } from '../../src/shared/types'

function createTestMonitor() {
  const monitor = new AppHealthMonitor({
    getProcessMetrics: () => [{ type: 'Browser', cpuPercent: 2.1, workingSetSizeKiB: 140 * 1024 }],
    getEnvironmentMeta: () => ({
      appVersion: '0.1.12',
      osPlatform: 'darwin',
      osRelease: '15.0',
      processArch: 'arm64',
      translationStatus: 'native',
      gpuCompositing: 'enabled',
    }),
    getActiveRoleId: () => 'luffy',
    isChatGenerating: () => false,
    isRoleSwitching: () => false,
    createEventLoopMonitor: () => null,
  })
  return monitor
}

describe('app_diagnostics 工具、首次隐私审批、主动轻提示与渲染采集器', () => {
  beforeEach(() => {
    loadRules('[]')
    clearSessionApprovals()
    resetAppHealthPort()
  })

  afterEach(() => {
    loadRules('[]')
    clearSessionApprovals()
    resetAppHealthPort()
  })

  it('Skill 显式工具列表不能开启关闭的应用诊断', () => {
    expect(filterToolsForTurn([appDiagnosticsTool], {
      hasGitRepo: false, allowAppDiagnostics: false, skillAllowedTools: ['app_diagnostics'],
    })).toEqual([])
  })

  it('子任务不得继承本机诊断权限，包括显式指定工具', () => {
    const parent = new ToolRegistry()
    parent.register(appDiagnosticsTool)
    for (const allowedTools of [undefined, ['app_diagnostics']]) {
      const child = buildChildRegistry(parent, { role: 'custom-auditor', task: 'audit', allowedTools })
      expect(child.getAll().map(t => t.name)).not.toContain('app_diagnostics')
    }
  })

  it.each(['allow', 'ask', 'deny'])('自定义 %s 必须保留首次隐私告知或直接拒绝', action => {
    loadRules(JSON.stringify([{ id: 'all-tools', type: 'tool', enabled: true, action, pattern: '.*' }]))
    const result = checkToolPermission('app_diagnostics')
    if (action === 'deny') expect(result.allowed).toBe(false)
    else expect(result).toMatchObject({ allowed: 'needs_approval', reason: APP_DIAGNOSTICS_FIRST_USE_CONSENT_NOTICE })
  })

  it('app_diagnostics 只接受固定 scope 枚举，拒绝 SQL/命令/路径/URL/自由日志与未知参数', async () => {
    const monitor = createTestMonitor()
    monitor.start()
    monitor.sampleOnce()
    configureAppHealthPort({
      isMonitoringEnabled: () => monitor.isEnabled(),
      getSummary: (scope) => monitor.getSummary(scope),
    })

    const registry = new ToolRegistry()
    registry.register(appDiagnosticsTool)

    // 正常调用
    const ok = await registry.executeAll([{ id: 'c1', name: 'app_diagnostics', arguments: JSON.stringify({ scope: 'last_5m' }) }])
    expect(ok[0].isError).toBeFalsy()
    expect(ok[0].content).toContain('应用本地性能诊断摘要')

    // 拒绝 SQL / 命令 / 路径 / URL / 自由日志参数
    const hostileCases = [
      { sql: 'SELECT * FROM messages' },
      { command: 'cat ~/.ssh/id_rsa' },
      { path: '/etc/passwd' },
      { url: 'https://example.com' },
      { query: 'error stack trace' },
      { scope: 'last_5m', extra: 'bypass' },
      { scope: 'all_logs' },
    ]
    for (const badArgs of hostileCases) {
      const [res] = await registry.executeAll([{ id: 'bad', name: 'app_diagnostics', arguments: JSON.stringify(badArgs) }])
      expect(res.isError).toBe(true)
      expect(res.errorCode).toBe('invalid_args')
    }

    // 监测关闭时诚实返回已关闭状态
    monitor.stopAndClear()
    const [disabled] = await registry.executeAll([{ id: 'c2', name: 'app_diagnostics', arguments: '{}' }])
    expect(disabled.isError).toBeFalsy()
    expect(disabled.content).toContain('已关闭')
  })

  it('工具纳管于 Headless 阻断清单、Agent Host Manifest、会话单调过滤与首次隐私审批门', () => {
    expect(shouldAutoApproveHeadlessTool('app_diagnostics', appDiagnosticsTool.metadata)).toBe(false)

    const manifest = loadCompanionAgentManifest({ id: 'luffy', personaKey: 'role:luffy' })
    expect(evaluateDomainToolManifestAccess('app_diagnostics', manifest)).toEqual({ managed: true, allowed: true })

    const deniedManifest = { ...manifest, capabilityPolicy: { ...manifest.capabilityPolicy, deny: ['app_diagnostics'] } }
    expect(evaluateDomainToolManifestAccess('app_diagnostics', deniedManifest).managed).toBe(true)
    expect(evaluateDomainToolManifestAccess('app_diagnostics', deniedManifest)).toMatchObject({ allowed: false })

    // 普通聊天隐藏，询问卡顿时单调解锁
    expect(shouldAllowAppDiagnostics('今天吃什么')).toBe(false)
    expect(shouldAllowAppDiagnostics('刚才点输入框好卡，发生了什么')).toBe(true)
    const sessionId = 'sess-diag-unlock'
    clearSessionToolUnlocks(sessionId)
    const turn1 = resolveSessionToolUnlocks(sessionId, { allowCharacterAuthoring: false, allowAppIconChange: false, allowAppDiagnostics: false })
    expect(filterToolsForTurn([appDiagnosticsTool], { hasGitRepo: false, ...turn1 })).toHaveLength(0)
    const turn2 = resolveSessionToolUnlocks(sessionId, { allowCharacterAuthoring: false, allowAppIconChange: false, allowAppDiagnostics: true })
    expect(filterToolsForTurn([appDiagnosticsTool], { hasGitRepo: false, ...turn2 })).toHaveLength(1)
    // 后续普通追问保持单调解锁保护 KV-Cache
    const turn3 = resolveSessionToolUnlocks(sessionId, { allowCharacterAuthoring: false, allowAppIconChange: false, allowAppDiagnostics: false })
    expect(filterToolsForTurn([appDiagnosticsTool], { hasGitRepo: false, ...turn3 })).toHaveLength(1)
    clearSessionToolUnlocks(sessionId)

    // 首次未审批时返回 needs_approval 并附完整隐私披露文案
    const perm = checkToolPermission('app_diagnostics')
    expect(perm.allowed).toBe('needs_approval')
    expect(perm.chain).toBe('first-use-privacy-consent')
    expect(perm.reason).toBe(APP_DIAGNOSTICS_FIRST_USE_CONSENT_NOTICE)
  })

  it('agentLoop 中首次调用触发隐私确认：拒绝则不执行；无 confirmTool 静默拒绝；同意后执行并记住审批', async () => {
    const monitor = createTestMonitor()
    monitor.start()
    monitor.sampleOnce()
    configureAppHealthPort({
      isMonitoringEnabled: () => monitor.isEnabled(),
      getSummary: (scope) => monitor.getSummary(scope),
    })

    const registry = new ToolRegistry()
    registry.register(appDiagnosticsTool)

    const makeMockStream = () => {
      let turn = 0
      return async function* () {
        turn += 1
        if (turn === 1) {
          return {
            content: '',
            toolCalls: [{ id: 'tc-1', name: 'app_diagnostics', arguments: JSON.stringify({ scope: 'last_5m' }) }],
            usage: { promptTokens: 10, completionTokens: 5 },
          }
        }
        yield { type: 'text' as const, content: '已收到结果。' }
        return {
          content: '已收到结果。',
          toolCalls: [],
          usage: { promptTokens: 12, completionTokens: 6 },
        }
      }
    }

    const baseMessages: ChatMessage[] = [{ id: 'u1', role: 'user', content: '刚才好卡', timestamp: Date.now() }]
    const baseConfig = { apiKey: 'test', baseUrl: 'https://example.com', model: 'test-model' }

    // 1. 无 confirmTool → fail-closed
    const noConfirmEvents: AgentStreamEvent[] = []
    for await (const ev of agentLoop({
      config: baseConfig,
      messages: baseMessages,
      tools: [appDiagnosticsTool],
      systemPrompt: compileDefaultSystem(),
      _streamChatOverride: makeMockStream(),
    }, registry)) {
      noConfirmEvents.push(ev)
    }
    const noConfirmEnd = noConfirmEvents.find((e) => e.type === 'tool_end')
    expect(noConfirmEnd && noConfirmEnd.type === 'tool_end' && noConfirmEnd.isError).toBe(true)

    // 2. 用户拒绝 → 收到隐私披露并拒绝执行
    const seenConfirmArgs: Record<string, unknown>[] = []
    const denyEvents: AgentStreamEvent[] = []
    for await (const ev of agentLoop({
      config: baseConfig,
      messages: baseMessages,
      tools: [appDiagnosticsTool],
      systemPrompt: compileDefaultSystem(),
      confirmTool: async (_name, args) => {
        seenConfirmArgs.push(args)
        return false
      },
      _streamChatOverride: makeMockStream(),
    }, registry)) {
      denyEvents.push(ev)
    }
    expect(seenConfirmArgs[0]?._privacyNotice).toBe(APP_DIAGNOSTICS_FIRST_USE_CONSENT_NOTICE)
    const denyEnd = denyEvents.find((e) => e.type === 'tool_end')
    expect(denyEnd && denyEnd.type === 'tool_end' && denyEnd.isError).toBe(true)

    // 3. 用户同意 → 执行成功并写入审批记录，自定义 rule 仍可覆盖
    const approveEvents: AgentStreamEvent[] = []
    for await (const ev of agentLoop({
      config: baseConfig,
      messages: baseMessages,
      tools: [appDiagnosticsTool],
      systemPrompt: compileDefaultSystem(),
      confirmTool: async () => true,
      _streamChatOverride: makeMockStream(),
    }, registry)) {
      approveEvents.push(ev)
    }
    const approveEnd = approveEvents.find((e) => e.type === 'tool_end')
    expect(approveEnd && approveEnd.type === 'tool_end' && approveEnd.isError).toBeFalsy()
    expect(approveEnd && approveEnd.type === 'tool_end' && approveEnd.result).toContain('应用本地性能诊断摘要')

    // 清理本测写入的 approval
    recordApproval(APP_DIAGNOSTICS_APPROVAL_KEY, false, 'session')
    clearSessionApprovals()
    monitor.stopAndClear()
  })

  it('主动轻提示：验证 60s/3 次恢复后触发、勿扰/静音/输入中/生成中/切角/不跨角色补发/每日 1 次/拒绝当日静默/跨日恢复与零额外模型调用', async () => {
    let nowEpoch = new Date(2026, 11, 26, 14, 0, 0).getTime() // 14:00 非勿扰
    let nowMono = 100_000
    let monitoringEnabled = true
    let proactiveTipsEnabled = true
    let momentTipsMuted = false
    let budgetAvailable = true
    let windowAvailable = true
    let budgetCalls = 0
    const dispatched: Array<{ attemptId: string; receiptToken: string; roleId: string; factSummary: string }> = []

    const coordinator = new HealthProactiveReminderCoordinator({
      nowEpochMs: () => nowEpoch,
      nowMonotonicMs: () => nowMono,
      getSettings: async () => ({
        monitoringEnabled,
        proactiveTipsEnabled,
        momentTipsMuted,
        quietStartHourRaw: '22',
        quietEndHourRaw: '8',
        maxTipsPerDayRaw: '3',
      }),
      canDispatchToWindow: () => windowAvailable,
      tryConsumeCompanionBudget: async () => {
        budgetCalls += 1
        return budgetAvailable
      },
      dispatchToWindow: (payload) => {
        dispatched.push({ attemptId: payload.attemptId, receiptToken: payload.receiptToken, roleId: payload.roleId, factSummary: payload.factSummary })
        return { sent: true, senderId: 42 }
      },
    })

    const threeIncidents = [
      { tsMs: 60_000, durationMs: 1_200, source: 'renderer_input' as const, roleId: 'luffy' },
      { tsMs: 70_000, durationMs: 1_500, source: 'renderer_input' as const, roleId: 'luffy' },
      { tsMs: 80_000, durationMs: 1_300, source: 'main_loop' as const, roleId: 'luffy' },
    ]
    const baseState = {
      isForeground: true,
      isSuspended: false,
      activeRoleId: 'luffy',
      isUserTyping: false,
      isChatGenerating: false,
      isRoleSwitching: false,
      startupGraceUntilMs: 8_000,
      resumeGraceUntilMs: 0,
      lastBaselineResetAtMs: 0,
    }

    // 1. 尚在卡顿恢复静默窗内（< 2s）不抢弹
    nowMono = 80_500
    expect((await coordinator.evaluateAndMaybeDispatch(threeIncidents, baseState)).reason).toBe('not_recovered_yet')

    // 2. 正在输入 / 正在生成 / 正在切角 → 不打断
    nowMono = 90_000
    expect((await coordinator.evaluateAndMaybeDispatch(threeIncidents, { ...baseState, isUserTyping: true })).reason).toBe('busy_interacting')
    expect((await coordinator.evaluateAndMaybeDispatch(threeIncidents, { ...baseState, isChatGenerating: true })).reason).toBe('busy_interacting')
    expect((await coordinator.evaluateAndMaybeDispatch(threeIncidents, { ...baseState, isRoleSwitching: true })).reason).toBe('busy_interacting')

    // 3. 静音 / 勿扰 → 不打断
    momentTipsMuted = true
    expect((await coordinator.evaluateAndMaybeDispatch(threeIncidents, baseState)).reason).toBe('muted_or_quiet')
    momentTipsMuted = false
    const origEpoch = nowEpoch
    nowEpoch = new Date(2026, 11, 26, 23, 30, 0).getTime() // 23:30 勿扰时段
    expect((await coordinator.evaluateAndMaybeDispatch(threeIncidents, baseState)).reason).toBe('muted_or_quiet')
    nowEpoch = origEpoch

    // 4. 切角后不跨角色补发旧角色阻塞事件
    expect((await coordinator.evaluateAndMaybeDispatch(threeIncidents, { ...baseState, activeRoleId: 'zoro' })).reason).toBe('role_mismatch')

    // 5. 无可见窗口时不消耗伙伴每日预算；预算耗尽 → 不打断
    const beforeNoWinCalls = budgetCalls
    windowAvailable = false
    expect((await coordinator.evaluateAndMaybeDispatch(threeIncidents, baseState)).reason).toBe('no_window')
    expect(budgetCalls).toBe(beforeNoWinCalls)
    windowAvailable = true

    budgetAvailable = false
    expect((await coordinator.evaluateAndMaybeDispatch(threeIncidents, baseState)).reason).toBe('budget_exhausted')
    budgetAvailable = true

    // 6. 关闭监测或关闭主动提醒开关 → 不打断
    proactiveTipsEnabled = false
    expect((await coordinator.evaluateAndMaybeDispatch(threeIncidents, baseState)).reason).toBe('tips_disabled')
    proactiveTipsEnabled = true
    monitoringEnabled = false
    expect((await coordinator.evaluateAndMaybeDispatch(threeIncidents, baseState)).reason).toBe('monitoring_disabled')
    monitoringEnabled = true

    // 7. 条件全部满足 → 派发 1 次（纯本地事实，零 LLM 调用）
    const ok = await coordinator.evaluateAndMaybeDispatch(threeIncidents, baseState)
    expect(ok).toEqual({ dispatched: true, reason: 'dispatched' })
    expect(dispatched).toHaveLength(1)
    expect(dispatched[0].factSummary).toContain('3 次独立 1 秒以上阻塞')

    // 8. 非法回执拒绝；合法 dismissed 回执记录当日静默
    expect(coordinator.acknowledgeReceipt(99, { attemptId: dispatched[0].attemptId, receiptToken: dispatched[0].receiptToken, action: 'presented' })).toEqual({ accepted: false })
    expect(coordinator.acknowledgeReceipt(42, { attemptId: dispatched[0].attemptId, receiptToken: 'wrong-token', action: 'dismissed' })).toEqual({ accepted: false })
    expect(coordinator.acknowledgeReceipt(42, { attemptId: dispatched[0].attemptId, receiptToken: dispatched[0].receiptToken, action: 'dismissed' })).toEqual({ accepted: true })

    // 9. 同日不再提醒
    expect((await coordinator.evaluateAndMaybeDispatch(threeIncidents, baseState)).reason).toBe('dismissed_today')

    // 10. 跨日后恢复可提醒
    nowEpoch = new Date(2026, 11, 27, 10, 0, 0).getTime()
    const nextDay = await coordinator.evaluateAndMaybeDispatch(threeIncidents, baseState)
    expect(nextDay).toEqual({ dispatched: true, reason: 'dispatched' })
    expect(dispatched).toHaveLength(2)
  })

  it('渲染采集器幂等启停，缺少 PerformanceObserver 时优雅降级且不记录任何输入文本', () => {
    const reported: unknown[] = []
    const collector = createAppHealthCollector({
      reporter: { report: (bucket) => { reported.push(bucket) } },
      bucketIntervalMs: APP_HEALTH_LIMITS.rendererBucketIntervalMs,
      now: () => 2_500,
    })

    collector.start()
    collector.start() // 幂等
    expect(collector.isRunning()).toBe(true)

    collector.flushNow()
    expect(reported).toHaveLength(1)
    expect(reported[0]).toMatchObject({
      capabilityAvailable: false,
      userTyping: false,
      visible: true,
    })

    collector.stop()
    expect(collector.isRunning()).toBe(false)
    collector.flushNow()
    expect(reported).toHaveLength(1)

    // 按主进程开关同步启停：默认 disabled / 异常均保持关闭，仅非 disabled 才启动
    return (async () => {
      const startedWhenDisabled = await syncAppHealthCollectorWithMain(collector, async () => ({ monitoringStatus: 'disabled' }))
      expect(startedWhenDisabled).toBe(false)
      expect(collector.isRunning()).toBe(false)

      const startedWhenFailed = await syncAppHealthCollectorWithMain(collector, async () => { throw new Error('ipc unavailable') })
      expect(startedWhenFailed).toBe(false)
      expect(collector.isRunning()).toBe(false)

      const startedWhenActive = await syncAppHealthCollectorWithMain(collector, async () => ({ monitoringStatus: 'active' }))
      expect(startedWhenActive).toBe(true)
      expect(collector.isRunning()).toBe(true)

      const stoppedAfterDisable = await syncAppHealthCollectorWithMain(collector, async () => ({ monitoringStatus: 'disabled' }))
      expect(stoppedAfterDisable).toBe(false)
      expect(collector.isRunning()).toBe(false)
    })()
  })

  it('事件驱动渲染采集器在初始握手后纯空闲期零空桶上报，显著降低空闲 CPU 开销', () => {
    vi.useFakeTimers()
    try {
      let nowMs = 1_000
      const reported: unknown[] = []
      const collector = createAppHealthCollector({
        reporter: { report: (bucket) => { reported.push(bucket) } },
        bucketIntervalMs: APP_HEALTH_LIMITS.rendererBucketIntervalMs,
        now: () => nowMs,
      })

      collector.start()
      nowMs += 1_000
      vi.advanceTimersByTime(1_000)
      expect(reported).toHaveLength(1)

      // 连续 10 秒完全空闲：零定时器唤醒、零空桶 IPC
      for (let i = 0; i < 10; i += 1) {
        nowMs += 1_000
        vi.advanceTimersByTime(1_000)
      }
      expect(reported).toHaveLength(1)

      collector.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('连续高频 keydown 不重复销毁重建定时器，停敲后仍准确回落 userTyping 并按秒合并上报', () => {
    vi.useFakeTimers()
    const origDoc = globalThis.document
    const listeners = new Map<string, Set<() => void>>()
    const fakeDoc = {
      visibilityState: 'visible',
      addEventListener: (type: string, fn: () => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(fn)
      },
      removeEventListener: (type: string, fn: () => void) => {
        listeners.get(type)?.delete(fn)
      },
    }
    ;(globalThis as unknown as { document: unknown }).document = fakeDoc

    try {
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
      const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')
      let nowMs = 1_000
      const reported: Array<{ userTyping: boolean }> = []
      const collector = createAppHealthCollector({
        reporter: { report: (bucket) => { reported.push({ userTyping: bucket.userTyping }) } },
        bucketIntervalMs: APP_HEALTH_LIMITS.rendererBucketIntervalMs,
        typingIdleTimeoutMs: 1_500,
        now: () => nowMs,
      })

      collector.start()
      // 跳过初始握手，仅观测高频打字期的定时器行为
      nowMs += 1_000
      vi.advanceTimersByTime(1_000)
      setTimeoutSpy.mockClear()
      clearTimeoutSpy.mockClear()

      // 连续 50 次敲键（间隔 10ms）：只应注册 1 次静默定时器与 1 次秒桶 flush，绝不出现 50 次 clearTimeout 抖动
      for (let i = 0; i < 50; i += 1) {
        nowMs += 10
        for (const fn of listeners.get('keydown') ?? []) fn()
      }
      expect(clearTimeoutSpy).toHaveBeenCalledTimes(0)
      expect(setTimeoutSpy.mock.calls.length).toBeLessThanOrEqual(2)

      // 推进至 1s 桶刷新：记录 userTyping = true
      nowMs += 1_000
      vi.advanceTimersByTime(1_000)
      expect(reported.at(-1)?.userTyping).toBe(true)

      // 停敲超过 1.5s + 1s 合并窗后：自动回落为 userTyping = false
      nowMs += 1_600
      vi.advanceTimersByTime(1_600)
      nowMs += 1_000
      vi.advanceTimersByTime(1_000)
      expect(reported.at(-1)?.userTyping).toBe(false)

      collector.stop()
    } finally {
      vi.restoreAllMocks()
      vi.useRealTimers()
      ;(globalThis as unknown as { document: unknown }).document = origDoc
    }
  })
})
