import * as fs from 'node:fs/promises'
import os from 'node:os'
import { app, BrowserWindow, dialog } from 'electron'
import { AppHealthMonitor } from '../../electron/main/services/app-health/monitor'
import { HealthFeedbackPreviewService } from '../../electron/main/services/app-health/feedback-preview'
import { APP_HEALTH_LIMITS, formatAppHealthToolText, formatPerformanceFeedbackMarkdown, isAllowedPerformanceIssueUrl } from '../../src/shared/app-health'

dialog.showErrorBox = (title, content) => {
  console.error(`[ElectronHealthFixtureError] ${title}: ${content}`)
}
process.on('uncaughtException', (err) => {
  console.error('[ElectronHealthFixtureUncaught]', err)
  app.exit(1)
})
app.on('window-all-closed', () => {
  // 保持无头夹具进程存活，由主逻辑显式 app.exit(0)
})

async function main(): Promise<void> {
  const resultPath = process.env.APP_HEALTH_ELECTRON_RESULT_PATH
  if (!resultPath) throw new Error('APP_HEALTH_ELECTRON_RESULT_PATH is required')

  await app.whenReady()
  const win = new BrowserWindow({
    show: false,
    width: 640,
    height: 480,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  try {
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<!doctype html><html><body><input id="box" /></body></html>'))

    const monitor = new AppHealthMonitor({
      getProcessMetrics: () => app.getAppMetrics().map((item) => ({
        type: item.type,
        cpuPercent: item.cpu?.percentCPUUsage ?? 0,
        workingSetSizeKiB: item.memory?.workingSetSize ?? 0,
      })),
      getEnvironmentMeta: () => {
        const gpu = app.getGPUFeatureStatus()
        return {
          appVersion: app.getVersion(),
          osPlatform: process.platform,
          osRelease: os.release(),
          processArch: process.arch,
          translationStatus: process.platform === 'darwin' && app.runningUnderARM64Translation ? 'rosetta2' : 'native',
          gpuCompositing: typeof gpu?.gpu_compositing === 'string' ? gpu.gpu_compositing : 'unknown',
        }
      },
      getActiveRoleId: () => 'luffy',
      isChatGenerating: () => false,
      isRoleSwitching: () => false,
    })

    // 验证幂等挂载与真实 Electron 进程指标采样
    monitor.start()
    monitor.start()
    monitor.markStartupStage('ready')

    // 模拟真实主进程同步阻塞 ~150ms 并让出一次事件循环以触发 monitorEventLoopDelay 落桶
    await new Promise((resolve) => setTimeout(resolve, 30))
    const blockStart = performance.now()
    while (performance.now() - blockStart < 150) {
      // intentional busy-wait inside isolated Electron test fixture
    }
    await new Promise((resolve) => setTimeout(resolve, 30))
    monitor.sampleOnce()

    // 验证白名单 IPC 与流式通道排除
    const acceptedIpc = monitor.recordIpcTiming('session:get', 320)
    const rejectedStreamIpc = monitor.recordIpcTiming('chat:event', 800)

    // 验证受控渲染上报
    const acceptedRenderer = monitor.ingestRendererSample(win.webContents.id, {
      bucketTsMs: performance.now(),
      durationMs: 1_000,
      longTaskCount: 1,
      longTaskMaxMs: 1_120,
      longTaskTotalMs: 1_120,
      inputDelaySamplesMs: [1_240],
      paintDelaySamplesMs: [90],
      firstClickAfterReadyMs: 1_240,
      userTyping: false,
      capabilityAvailable: true,
      visible: true,
    })

    const summary = monitor.getSummary('last_incident')
    const toolText = formatAppHealthToolText(summary)
    const reportMd = formatPerformanceFeedbackMarkdown(summary)

    // 验证冻结预览与拦截外发（绝不打开真实浏览器）
    const interceptedUrls: string[] = []
    const previewService = new HealthFeedbackPreviewService({
      openExternal: async (url) => { interceptedUrls.push(url) },
    })
    const preview = previewService.createPreview(summary)
    const openResult = await previewService.openDraft({
      previewId: preview.previewId,
      fingerprint: preview.fingerprint,
    })

    // 验证关闭立即清空
    monitor.stopAndClear()
    const afterClear = monitor.getSummary('last_5m')

    await fs.writeFile(resultPath, JSON.stringify({
      ok: true,
      processCategories: summary.processMetrics.map((m) => m.category),
      mainLoopLagMaxMs: summary.mainEventLoop.lagMaxMs,
      acceptedIpc,
      rejectedStreamIpc,
      acceptedRenderer: acceptedRenderer.accepted,
      observedFactCodes: summary.diagnosis.observedFacts.map((f) => f.code),
      toolTextBytes: Buffer.byteLength(toolText, 'utf8'),
      reportChars: reportMd.length,
      previewUrlValid: preview.githubUrl ? isAllowedPerformanceIssueUrl(preview.githubUrl) : false,
      openResultStatus: openResult.status,
      interceptedUrlCount: interceptedUrls.length,
      afterClearStatus: afterClear.monitoringStatus,
      afterClearSampleCount: afterClear.bufferStats.sampleCount,
      maxToolOutputBytes: APP_HEALTH_LIMITS.maxToolOutputBytes,
    }, null, 2), 'utf8')
  } finally {
    if (!win.isDestroyed()) win.destroy()
    app.exit(0)
  }
}

void main().catch(async (err) => {
  const resultPath = process.env.APP_HEALTH_ELECTRON_RESULT_PATH
  if (resultPath) {
    await fs.writeFile(resultPath, JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }), 'utf8')
  }
  app.exit(1)
})
