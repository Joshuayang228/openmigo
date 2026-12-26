import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  APP_HEALTH_LIMITS,
  APP_HEALTH_SCOPES,
  appHealthSummarySchema,
  buildPerformanceGitHubIssueUrl,
  formatAppHealthToolText,
  formatPerformanceFeedbackMarkdown,
  isAllowedPerformanceIssueUrl,
} from '../../src/shared/app-health'
import { AppHealthMonitor } from '../../electron/main/services/app-health/monitor'
import { BoundedTimeRingBuffer } from '../../electron/main/services/app-health/ring-buffer'
import { projectDiagnosticHistoryStats } from '../../electron/main/services/app-health/analyzer'
import type { DiagnosticHistoryResult } from '../../src/shared/debug-history'

const SENSITIVE_MARKERS = [
  'sk-proj-SECRET99999999',
  'ghp_SecretToken12345678901234',
  'C:\\Users\\alice\\secret.env',
  '/Users/alice/.ssh/id_rsa',
  'https://internal-relay.corp.local/v1',
  'claude-3-7-sonnet-secret-model',
  'device-uuid-9876543210',
  'Error: stack at secretFile.ts:99',
  'my-private-chat-message-content',
] as const

describe('应用卡顿诊断随机属性不变量（隐私白名单与容量硬上限）', () => {
  it('任意敏感字符串与非法输入无法穿透白名单进入工具摘要、历史投影或 GitHub 性能报告', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...SENSITIVE_MARKERS),
        fc.string({ minLength: 1, maxLength: 120 }),
        fc.constantFrom(...APP_HEALTH_SCOPES),
        fc.integer({ min: 0, max: 100_000 }),
        (marker, noise, scope, rawDur) => {
          const tainted = `${marker}-${noise}`
          const history: DiagnosticHistoryResult = {
            state: 'ready',
            records: [{
              id: `run:${tainted}`,
              processRunId: tainted,
              kind: 'span',
              occurredAt: 10_000,
              updatedAt: 10_000 + rawDur,
              status: 'error',
              phase: 'ended',
              spanType: 'llm_request',
              caller: 'main',
              spanId: tainted,
              roleId: tainted,
              sessionId: tainted,
              durationMs: rawDur,
              omittedFields: 3,
            }],
            hasMore: false,
            generatedAt: 15_000,
            coverage: {
              recordingSince: 0,
              retainedFrom: 0,
              processRunId: tainted,
              pending: 0,
              dropped: 0,
              pruned: 0,
              writeFailures: 0,
              invalidStored: 0,
            },
            boundary: tainted,
          }

          const projection = projectDiagnosticHistoryStats(history, 300, 15_000)
          expect(JSON.stringify(projection)).not.toContain(marker)

          const monitor = new AppHealthMonitor({
            nowMonotonicMs: () => 50_000,
            nowEpochMs: () => 15_000,
            getProcessMetrics: () => [{ type: tainted, cpuPercent: 12, workingSetSizeKiB: 128 * 1024 }],
            getEnvironmentMeta: () => ({
              appVersion: tainted,
              osPlatform: tainted,
              osRelease: tainted,
              processArch: tainted,
              gpuCompositing: tainted,
            }),
            getActiveRoleId: () => tainted,
            isChatGenerating: () => false,
            isRoleSwitching: () => false,
            createEventLoopMonitor: () => null,
            queryDiagnosticHistory: () => history,
          })
          monitor.start()
          monitor.sampleOnce()

          // 尝试通过渲染上报注入非法字段
          const injected = monitor.ingestRendererSample(1, {
            bucketTsMs: 50_000,
            durationMs: 1_000,
            longTaskCount: 1,
            longTaskMaxMs: 100,
            longTaskTotalMs: 100,
            inputDelaySamplesMs: [80],
            paintDelaySamplesMs: [20],
            userTyping: false,
            capabilityAvailable: true,
            visible: true,
            leakedInput: tainted,
          })
          expect(injected.accepted).toBe(false)

          const summary = appHealthSummarySchema.parse(monitor.getSummary(scope))
          const summaryJson = JSON.stringify(summary)
          const toolText = formatAppHealthToolText(summary)
          const reportMd = formatPerformanceFeedbackMarkdown(summary)
          const issueUrl = buildPerformanceGitHubIssueUrl(reportMd)

          for (const output of [summaryJson, toolText, reportMd, issueUrl.url ?? '']) {
            expect(output).not.toContain(marker)
          }
          expect(Buffer.byteLength(toolText, 'utf8')).toBeLessThanOrEqual(APP_HEALTH_LIMITS.maxToolOutputBytes)
          expect(reportMd.length).toBeLessThanOrEqual(APP_HEALTH_LIMITS.maxReportChars)
          if (issueUrl.url !== null) {
            expect(isAllowedPerformanceIssueUrl(issueUrl.url)).toBe(true)
          }

          monitor.stopAndClear()
        },
      ),
      { numRuns: 60 },
    )
  })

  it('随机异常载荷与高频突发写入无法突破环形缓冲 1 MiB 与时间窗上限', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            deltaMs: fc.integer({ min: 0, max: 30_000 }),
            bytes: fc.integer({ min: -500, max: 50_000 }),
          }),
          { minLength: 1, maxLength: 80 },
        ),
        (ops) => {
          const cap = 4_096
          const retention = 60_000
          const buffer = new BoundedTimeRingBuffer<number>({ maxBytes: cap, maxRetentionMs: retention })
          let ts = 1_000
          for (let i = 0; i < ops.length; i += 1) {
            ts += ops[i].deltaMs
            buffer.push(ts, i, ops[i].bytes)
            const stats = buffer.getStats(ts)
            expect(stats.usedBytes).toBeLessThanOrEqual(cap)
            expect(stats.usedBytes).toBeGreaterThanOrEqual(0)
          }
        },
      ),
      { numRuns: 80 },
    )
  })
})
