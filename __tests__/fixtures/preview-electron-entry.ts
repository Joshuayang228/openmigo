/**
 * 真实离线 Electron 42 隔离渲染夹具入口。
 *
 * 背景：仅靠 Mock 单测无法证明 BrowserWindow 离屏渲染、CSP/webRequest 拦截、SVG slice 裁切检测、
 *       真实点击/输入/滚动、多帧像素差异、符号链接越界子资源拦截与渲染进程崩溃恢复在真机 Electron 中成立。
 * 设计意图：由 __tests__/unit/preview-engine-electron.test.ts 打包并拉起真实 Electron 进程执行本夹具，
 *           逐项验证施工合同第 2 条全部真机场景并输出结构化 JSON 证据。
 * 关键约束：完全离线运行；退出前必须销毁所有窗口并确认零残留。
 */

import { app, BrowserWindow, dialog } from 'electron'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import {
  ElectronPreviewEngine,
  registerPreviewSchemeAsPrivileged,
} from '../../electron/main/preview/electron-preview-engine'
import {
  configurePreviewEngine,
  disposePreviewEngine,
} from '../../electron/main/tools/preview-engine-port'
import { previewBuiltinTools } from '../../electron/main/tools/builtins/preview-tools'
import { ToolRegistry } from '../../electron/main/tools/registry'
import { PreviewEngineError, type PreviewScope } from '../../electron/main/preview/types'

// 防止未捕获异常弹出阻塞性原生弹窗导致无头测试超时
dialog.showErrorBox = (title, content) => {
  console.error(`[ElectronFixtureError] ${title}: ${content}`)
}
process.on('uncaughtException', (err) => {
  console.error('[ElectronFixtureUncaught]', err)
  app.exit(1)
})

registerPreviewSchemeAsPrivileged()

// 隔离预览窗口在销毁/重开期间会短暂出现 0 窗口，防止 Electron 默认自动退出中断夹具执行
app.on('window-all-closed', () => {
  // 保持无头夹具进程存活，直至 runSuite 显式调用 app.exit
})

interface FixtureReport {
  ok: boolean
  error?: string
  checks: Record<string, unknown>
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

async function runSuite(workspaceDir: string, outsideDir: string): Promise<FixtureReport> {
  const checks: Record<string, unknown> = {}
  const engine = new ElectronPreviewEngine({ maxConcurrentInstances: 2 })
  configurePreviewEngine(engine)

  const registry = new ToolRegistry()
  for (const tool of previewBuiltinTools) registry.register(tool)

  const scopeA: PreviewScope = {
    sessionId: 'electron-sess-A',
    runId: 'run-1',
    workspaceRoot: workspaceDir,
    sandboxMode: 'workspace-write',
  }
  const scopeB: PreviewScope = {
    sessionId: 'electron-sess-B',
    runId: 'run-2',
    workspaceRoot: workspaceDir,
    sandboxMode: 'workspace-write',
  }
  const scopeC: PreviewScope = {
    sessionId: 'electron-sess-C',
    runId: 'run-3',
    workspaceRoot: workspaceDir,
    sandboxMode: 'workspace-write',
  }

  try {
    // ── 1. 全屏 1200x675 SVG 窄屏 slice 裁切检测 + 无 Node/桥接验证 + 改文件旧句柄失效 + 重开复验 ──
    const svgFile = path.join(workspaceDir, 'hero-svg.html')
    const sliceSvgHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>SVG Slice Test</title>
<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#102030;}svg{width:100vw;height:100vh;display:block;}</style>
</head>
<body>
<svg viewBox="0 0 1200 675" preserveAspectRatio="xMidYMid slice">
  <rect x="0" y="0" width="1200" height="675" fill="#1d4ed8"/>
  <circle cx="80" cy="80" r="50" fill="#facc15"/>
  <circle cx="1120" cy="595" r="50" fill="#22c55e"/>
</svg>
<div id="bridge-probe" style="position:fixed;left:0;top:0;width:10px;height:10px;"></div>
<script>
  document.getElementById('bridge-probe').textContent = JSON.stringify({
    hasElectronAPI: typeof window.electronAPI !== 'undefined',
    hasRequire: typeof window.require !== 'undefined',
    hasProcess: typeof window.process !== 'undefined',
    hasIpc: typeof window.ipcRenderer !== 'undefined',
  });
</script>
</body>
</html>`
    await fs.writeFile(svgFile, sliceSvgHtml, 'utf-8')

    const openNarrow = await engine.open(
      {
        filePath: svgFile,
        displayPath: 'hero-svg.html',
        realWorkspaceRoot: workspaceDir,
        viewport: { width: 510, height: 800, deviceScaleFactor: 1 },
        waitMs: 100,
      },
      scopeA,
    )
    const inspectNarrow = await engine.inspect(
      { handleId: openNarrow.handle.handleId, selector: '#bridge-probe', maxElements: 20 },
      scopeA,
    )
    assert(inspectNarrow.inspection.viewport.innerWidth === 510, 'narrow viewport width should be 510')
    assert(inspectNarrow.inspection.svgSummary?.isSingleFullscreenSvg === true, 'should detect single fullscreen SVG')
    assert(
      inspectNarrow.inspection.svgSummary?.clippedEdges.includes('left')
      && inspectNarrow.inspection.svgSummary?.clippedEdges.includes('right'),
      'narrow viewport slice SVG should report left/right clipping',
    )
    const bridgeProbe = JSON.parse(inspectNarrow.inspection.targetElement?.text || '{}')
    assert(
      bridgeProbe.hasElectronAPI === false
      && bridgeProbe.hasRequire === false
      && bridgeProbe.hasProcess === false
      && bridgeProbe.hasIpc === false,
      'isolated renderer must have zero Node or app bridge',
    )

    // 修改文件为 meet → 旧句柄必须立即失效（handle_stale）→ 重新打开复验无裁切
    const meetSvgHtml = sliceSvgHtml.replace('xMidYMid slice', 'xMidYMid meet')
    await fs.writeFile(svgFile, meetSvgHtml, 'utf-8')
    let staleCode = ''
    try {
      await engine.inspect({ handleId: openNarrow.handle.handleId, maxElements: 10 }, scopeA)
    } catch (err) {
      staleCode = err instanceof PreviewEngineError ? err.code : String(err)
    }
    assert(staleCode === 'handle_stale', `expected handle_stale after file edit, got ${staleCode}`)

    const openFixed = await engine.open(
      {
        filePath: svgFile,
        displayPath: 'hero-svg.html',
        realWorkspaceRoot: workspaceDir,
        viewport: { width: 510, height: 800, deviceScaleFactor: 1 },
        waitMs: 100,
      },
      scopeA,
    )
    assert(openFixed.handle.fileHash !== openNarrow.handle.fileHash, 'fileHash must update after modification')
    const inspectFixed = await engine.inspect({ handleId: openFixed.handle.handleId, maxElements: 10 }, scopeA)
    assert(inspectFixed.inspection.svgSummary?.clippedEdges.length === 0, 'meet SVG should have no clipped edges')

    // 静态截图（非空白 JPEG）
    const shot = await engine.screenshot(
      { handleId: openFixed.handle.handleId, waitMs: 50, maxEdgePx: 1024 },
      scopeA,
    )
    assert(shot.image.dataUrl.startsWith('data:image/jpeg;base64,'), 'screenshot must be JPEG dataUrl')
    assert(shot.byteLength > 500 && shot.byteLength <= 512 * 1024, 'screenshot byte length within bounds')
    assert(shot.possiblyBlank === false, 'styled SVG screenshot must not be detected as blank')

    checks.svgAndStaleAndScreenshot = {
      narrowClipped: inspectNarrow.inspection.svgSummary?.clippedEdges,
      fixedClipped: inspectFixed.inspection.svgSummary?.clippedEdges,
      bridgeProbe,
      staleCode,
      screenshotSize: `${shot.width}x${shot.height}`,
      screenshotBytes: shot.byteLength,
    }

    // ── 2. 交互（click / input / scroll）+ 导航/弹窗/外网/下载/设备权限/符号链接子资源越界阻断 ──
    const outsideSecretImg = path.join(outsideDir, 'outside.png')
    await fs.writeFile(outsideSecretImg, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'))
    const escapeImgLink = path.join(workspaceDir, 'escape-img.png')
    let subresourceSymlinkCreated = false
    try {
      await fs.symlink(outsideSecretImg, escapeImgLink)
      subresourceSymlinkCreated = true
    } catch {
      subresourceSymlinkCreated = false
    }

    const interactiveFile = path.join(workspaceDir, 'interactive.html')
    await fs.writeFile(
      interactiveFile,
      `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Interactive Security</title>
<style>
  body { margin: 0; font-family: sans-serif; height: 2200px; background: linear-gradient(#f8fafc, #dbeafe); }
  #bar { padding: 16px; display: flex; gap: 12px; align-items: center; }
  button, input, a { font-size: 16px; padding: 8px 12px; }
</style>
</head>
<body>
  <div id="bar">
    <button id="inc-btn" type="button">Count: 0</button>
    <input id="name-input" type="text" value="" />
    <span id="echo">empty</span>
    <a id="ext-link" href="https://example.invalid/nav-escape">External</a>
    <button id="popup-btn" type="button">Popup</button>
    <a id="dl-link" href="data:text/plain,hello" download="leak.txt">Download</a>
  </div>
  <img id="ext-img" src="https://example.invalid/blocked.png" />
  ${subresourceSymlinkCreated ? '<img id="sym-img" src="./escape-img.png" />' : ''}
  <script>
    let n = 0;
    document.getElementById('inc-btn').addEventListener('click', () => {
      n += 1;
      document.getElementById('inc-btn').textContent = 'Count: ' + n;
    });
    document.getElementById('name-input').addEventListener('input', (e) => {
      document.getElementById('echo').textContent = 'Typed:' + e.target.value;
    });
    document.getElementById('popup-btn').addEventListener('click', () => {
      window.open('https://example.invalid/popup', '_blank');
    });
    fetch('https://example.invalid/api').catch(() => {});
    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(() => {}, () => {});
    }
  </script>
</body>
</html>`,
      'utf-8',
    )

    const openInter = await engine.open(
      {
        filePath: interactiveFile,
        displayPath: 'interactive.html',
        realWorkspaceRoot: workspaceDir,
        viewport: { width: 900, height: 600, deviceScaleFactor: 1 },
        waitMs: 180,
      },
      scopeA,
    )
    assert(openInter.replacedPreviousHandle === true, 'reopening in same session/run should replace previous handle')

    // 旧句柄必须已失效
    let oldReplacedCode = ''
    try {
      await engine.inspect({ handleId: openFixed.handle.handleId, maxElements: 10 }, scopeA)
    } catch (err) {
      oldReplacedCode = err instanceof PreviewEngineError ? err.code : String(err)
    }
    assert(oldReplacedCode === 'handle_not_found', `replaced handle must be invalid, got ${oldReplacedCode}`)

    // 点击按钮
    const clickRes = await engine.interact(
      { handleId: openInter.handle.handleId, action: 'click', selector: '#inc-btn', waitMs: 80 },
      scopeA,
    )
    assert(clickRes.inspection.targetElement?.text === 'Count: 1', `expected Count: 1, got ${clickRes.inspection.targetElement?.text}`)

    // 输入文本
    const inputRes = await engine.interact(
      { handleId: openInter.handle.handleId, action: 'input', selector: '#name-input', text: 'OpenMigo', clear: true, waitMs: 80 },
      scopeA,
    )
    assert(inputRes.inspection.targetElement?.value === 'OpenMigo', 'input value must update to OpenMigo')
    const echoCheck = await engine.inspect({ handleId: openInter.handle.handleId, selector: '#echo', maxElements: 10 }, scopeA)
    assert(echoCheck.inspection.targetElement?.text === 'Typed:OpenMigo', 'input event listener must fire')

    // 滚动页面
    const scrollRes = await engine.interact(
      { handleId: openInter.handle.handleId, action: 'scroll', y: 420, scrollMode: 'to', waitMs: 80 },
      scopeA,
    )
    assert(scrollRes.inspection.viewport.scrollY >= 400, `expected scrollY >= 400, got ${scrollRes.inspection.viewport.scrollY}`)

    // 滚回顶部后触发外链导航、弹窗与下载，全部必须拦截
    await engine.interact({ handleId: openInter.handle.handleId, action: 'scroll', y: 0, scrollMode: 'to', waitMs: 50 }, scopeA)
    await engine.interact({ handleId: openInter.handle.handleId, action: 'click', selector: '#ext-link', waitMs: 120 }, scopeA)
    await engine.interact({ handleId: openInter.handle.handleId, action: 'click', selector: '#popup-btn', waitMs: 120 }, scopeA)
    const afterSec = await engine.interact({ handleId: openInter.handle.handleId, action: 'click', selector: '#dl-link', waitMs: 150 }, scopeA)

    assert(
      afterSec.diagnostics.blockedNetworkRequests.length >= 1,
      `external image/fetch must be blocked; diagnostics=${JSON.stringify(afterSec.diagnostics)}`,
    )
    assert(afterSec.diagnostics.blockedNavigations.length >= 1, 'external navigation must be blocked')
    assert(afterSec.diagnostics.blockedPopups.length >= 1, 'window.open popup must be blocked')
    assert(afterSec.diagnostics.blockedDownloads.length >= 1, 'download must be blocked')
    assert(afterSec.diagnostics.blockedPermissions.length >= 1, 'geolocation permission must be denied')
    if (subresourceSymlinkCreated) {
      assert(
        afterSec.diagnostics.blockedNetworkRequests.some((r) => r.reason === 'workspace_boundary_blocked'),
        'symlink subresource escaping workspace must be blocked',
      )
    }

    checks.interactionAndSecurity = {
      oldReplacedCode,
      counterText: clickRes.inspection.targetElement?.text,
      echoText: echoCheck.inspection.targetElement?.text,
      scrollY: scrollRes.inspection.viewport.scrollY,
      blockedNetwork: afterSec.diagnostics.blockedNetworkRequests.length,
      blockedNavigations: afterSec.diagnostics.blockedNavigations.length,
      blockedPopups: afterSec.diagnostics.blockedPopups.length,
      blockedDownloads: afterSec.diagnostics.blockedDownloads.length,
      blockedPermissions: afterSec.diagnostics.blockedPermissions.length,
      subresourceSymlinkCreated,
    }

    // ── 3. 动画多帧采样 + 实际时间戳与像素差异检测 ──
    const animFile = path.join(workspaceDir, 'anim.html')
    await fs.writeFile(
      animFile,
      `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Canvas Animation</title>
<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#0f172a;}</style>
</head>
<body>
<canvas id="c" width="600" height="400"></canvas>
<script>
  const ctx = document.getElementById('c').getContext('2d');
  const start = performance.now();
  function draw(now) {
    const t = (now - start) / 1000;
    const x = 40 + ((t * 480) % 480);
    const hue = Math.floor((t * 360) % 360);
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, 600, 400);
    ctx.fillStyle = 'hsl(' + hue + ', 90%, 55%)';
    ctx.fillRect(x, 60, 120, 280);
    requestAnimationFrame(draw);
  }
  requestAnimationFrame(draw);
</script>
</body>
</html>`,
      'utf-8',
    )

    const openAnim = await engine.open(
      {
        filePath: animFile,
        displayPath: 'anim.html',
        realWorkspaceRoot: workspaceDir,
        viewport: { width: 600, height: 400, deviceScaleFactor: 1 },
        waitMs: 80,
      },
      scopeA,
    )
    const framesRes = await engine.frames(
      { handleId: openAnim.handle.handleId, count: 4, intervalMs: 180, initialWaitMs: 0, maxEdgePx: 640 },
      scopeA,
    )
    assert(framesRes.capturedCount === 4, `expected 4 animation frames, got ${framesRes.capturedCount}`)
    assert(framesRes.images.length === 4, 'must return 4 previewImages')
    const diffs = framesRes.frames
      .filter((f) => f.diffFromPreviousRatio !== undefined)
      .map((f) => f.diffFromPreviousRatio!)
    assert(diffs.some((d) => d > 0.01), `animated canvas frames must have measurable pixel diff, got ${JSON.stringify(diffs)}`)
    assert(framesRes.sampledEndMs > framesRes.sampledStartMs, 'frame timestamps must advance')

    checks.animationFrames = {
      capturedCount: framesRes.capturedCount,
      sampledWindowMs: [framesRes.sampledStartMs, framesRes.sampledEndMs],
      diffs,
      totalBytes: framesRes.totalBytes,
    }

    // ── 4. 并发会话隔离 + 并发实例上限 + 工具层越界路径拦截 ──
    const openB = await engine.open(
      {
        filePath: svgFile,
        displayPath: 'hero-svg.html',
        realWorkspaceRoot: workspaceDir,
        viewport: { width: 800, height: 600, deviceScaleFactor: 1 },
        waitMs: 50,
      },
      scopeB,
    )
    assert(engine.getActiveHandleCount() === 2, 'two concurrent sessions should have 2 active handles')

    // 跨会话访问必须拒绝
    let crossCode = ''
    try {
      await engine.inspect({ handleId: openAnim.handle.handleId, maxElements: 10 }, scopeB)
    } catch (err) {
      crossCode = err instanceof PreviewEngineError ? err.code : String(err)
    }
    assert(crossCode === 'handle_session_mismatch', `expected handle_session_mismatch, got ${crossCode}`)

    // 超过 maxConcurrentInstances=2 必须拒绝
    let limitCode = ''
    try {
      await engine.open(
        {
          filePath: svgFile,
          displayPath: 'hero-svg.html',
          realWorkspaceRoot: workspaceDir,
          viewport: { width: 800, height: 600, deviceScaleFactor: 1 },
          waitMs: 50,
        },
        scopeC,
      )
    } catch (err) {
      limitCode = err instanceof PreviewEngineError ? err.code : String(err)
    }
    assert(limitCode === 'concurrency_limit', `expected concurrency_limit, got ${limitCode}`)

    // 通过 ToolRegistry 调用 preview_open 验证越界路径拦截
    const outsideHtml = path.join(outsideDir, 'outside.html')
    await fs.writeFile(outsideHtml, '<html><body>Outside</body></html>', 'utf-8')
    const [outsideToolRes] = await registry.executeAll(
      [{ id: 't-out', name: 'preview_open', arguments: JSON.stringify({ path: outsideHtml }) }],
      { sessionId: 'tool-sess', workdir: workspaceDir, workspaceRoot: workspaceDir, executionMode: 'auto' },
    )
    assert(outsideToolRes.isError === true && outsideToolRes.errorCode === 'sandbox_blocked', 'tool must block outside path')

    checks.concurrencyAndBoundary = {
      activeCount: engine.getActiveHandleCount(),
      crossCode,
      limitCode,
      outsideToolErrorCode: outsideToolRes.errorCode,
    }

    // ── 5. 取消（AbortSignal）释放资源 ──
    await engine.releaseSession(scopeB.sessionId)
    assert(engine.getActiveHandleCount() === 1, 'releasing scopeB must leave 1 active handle')
    const cancelCtrl = new AbortController()
    cancelCtrl.abort()
    let cancelCode = ''
    try {
      await engine.frames(
        { handleId: openAnim.handle.handleId, count: 3, intervalMs: 200, initialWaitMs: 0, maxEdgePx: 512 },
        { ...scopeA, signal: cancelCtrl.signal },
      )
    } catch (err) {
      cancelCode = err instanceof PreviewEngineError ? err.code : String(err)
    }
    assert(cancelCode === 'cancelled', `expected cancelled, got ${cancelCode}`)

    // ── 6. 渲染进程崩溃自动清理 ──
    const activeWindows = BrowserWindow.getAllWindows()
    assert(activeWindows.length === 1, `expected 1 active window before crash test, got ${activeWindows.length}`)
    // 高负载下崩溃通知可能晚于固定延时。先订阅再触发，通知后立即验证引擎已同步移除句柄。
    await new Promise<void>((resolve, reject) => {
      const contents = activeWindows[0].webContents
      const timer = setTimeout(() => reject(new Error('Missing render-process-gone event')), 5000)
      contents.once('render-process-gone', () => {
        clearTimeout(timer)
        resolve()
      })
      if (process.platform === 'linux') {
        // Xvfb CI 中模拟崩溃超时。仅终止本夹具唯一窗口的独立渲染进程，仍须收到 Electron 的真实退出事件。
        const pid = contents.getOSProcessId()
        assert(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid, 'invalid fixture renderer PID')
        process.kill(pid, 'SIGKILL')
      } else {
        contents.forcefullyCrashRenderer()
      }
    })
    assert(engine.getActiveHandleCount() === 0, 'crashed renderer handle must be auto-disposed')

    let afterCrashCode = ''
    try {
      await engine.inspect({ handleId: openAnim.handle.handleId, maxElements: 10 }, scopeA)
    } catch (err) {
      afterCrashCode = err instanceof PreviewEngineError ? err.code : String(err)
    }
    assert(
      afterCrashCode === 'handle_not_found' || afterCrashCode === 'renderer_crashed',
      `expected handle_not_found/renderer_crashed after crash, got ${afterCrashCode}`,
    )

    // ── 7. 最终全量资源清理验证 ──
    await disposePreviewEngine()
    assert(engine.getActiveHandleCount() === 0, 'active handle count must be 0 after disposeAll')
    assert(BrowserWindow.getAllWindows().length === 0, 'all BrowserWindows must be destroyed')

    checks.cancelCrashCleanup = {
      cancelCode,
      afterCrashCode,
      remainingHandles: engine.getActiveHandleCount(),
      remainingWindows: BrowserWindow.getAllWindows().length,
    }

    return { ok: true, checks }
  } catch (err) {
    await disposePreviewEngine().catch(() => undefined)
    return {
      ok: false,
      error: err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err),
      checks,
    }
  }
}

app.whenReady().then(async () => {
  const workspaceDir = process.env.PREVIEW_FIXTURE_WORKSPACE || ''
  const outsideDir = process.env.PREVIEW_FIXTURE_OUTSIDE || ''
  const resultPath = process.env.PREVIEW_FIXTURE_RESULT_PATH || ''
  const report = await runSuite(workspaceDir, outsideDir)
  if (resultPath) {
    await fs.writeFile(resultPath, JSON.stringify(report, null, 2), 'utf-8')
  }
  app.exit(report.ok ? 0 : 1)
}).catch(async (err) => {
  const resultPath = process.env.PREVIEW_FIXTURE_RESULT_PATH || ''
  if (resultPath) {
    await fs.writeFile(
      resultPath,
      JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err), checks: {} }, null, 2),
      'utf-8',
    ).catch(() => undefined)
  }
  app.exit(1)
})
