/**
 * 真实 Electron 42 右侧工作区预览双缺陷端到端验收夹具。
 *
 * 背景：仅靠单测无法证明真实 Chromium/Electron `<iframe sandbox="allow-scripts">` 下的独占 origin CSP、
 *       相对图片加载、批注 postMessage 通道、外网/file/越界/junction/超链接阻断，以及真实主进程
 *       `project:*` IPC 与 watcher 在删除/草稿保护/原子恢复中的端到端表现。
 * 设计意图：由 `__tests__/unit/dock-preview-electron.test.ts` 打包后拉起真实 Electron 进程，
 *           在临时隔离目录中运行成功路径与全部失败路径验收并写出结构化 JSON 证据。
 * 关键约束：完全离线、仅操作临时目录、不碰用户桌面/配置/凭据；退出前释放全部窗口与 watcher。
 */

import { app, BrowserWindow, dialog, protocol } from 'electron'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  ElectronPreviewEngine,
  registerPreviewSchemeAsPrivileged,
} from '../../electron/main/preview/electron-preview-engine'
import {
  clearStagedHtmlPreviews,
  handleStagedPreviewProtocolRequest,
  isStagedHtmlPreviewEntryUrl,
  setStagedPreviewProjectRootProvider,
  stageLocalHtmlPreview,
} from '../../electron/main/ipc/browser'
import { inspectProjectFilePath } from '../../electron/main/ipc/project-path-resolver'
import {
  PICKER_TOGGLE_MESSAGE_TYPE,
  buildHtmlPickerSrcDoc,
  parseHtmlPickerMessage,
} from '../../src/components/chat/right-dock/preview/annotation-format'

dialog.showErrorBox = (title, content) => {
  console.error(`[DockPreviewElectronFixtureError] ${title}: ${content}`)
}
process.on('uncaughtException', (err) => {
  console.error('[DockPreviewElectronFixtureUncaught]', err)
  app.exit(1)
})

registerPreviewSchemeAsPrivileged()
app.on('window-all-closed', () => {})

// 4x4 valid PNG so naturalWidth === 4
const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR42mP8z8AARAzEAgA2qQQB8P1j5QAAAABJRU5ErkJggg==',
  'base64',
)

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

async function runFixture(workspaceDir: string, outsideDir: string): Promise<Record<string, unknown>> {
  const realWorkspace = fs.realpathSync(workspaceDir)
  const realOutside = fs.realpathSync(outsideDir)
  const imagesDir = path.join(realWorkspace, 'images')
  const escapeLinkDir = path.join(imagesDir, 'escape-dir')
  fs.mkdirSync(imagesDir, { recursive: true })
  fs.writeFileSync(path.join(imagesDir, 'lakeside-horse-riders.png'), SAMPLE_PNG)
  fs.writeFileSync(path.join(realWorkspace, 'sibling.png'), SAMPLE_PNG)
  fs.writeFileSync(path.join(realWorkspace, '.env'), 'API_KEY=do-not-expose', 'utf-8')
  fs.writeFileSync(path.join(realWorkspace, 'other.html'), '<!doctype html><html><body><h1>OTHER</h1></body></html>', 'utf-8')
  fs.writeFileSync(path.join(realOutside, 'secret.png'), SAMPLE_PNG)
  fs.symlinkSync(realOutside, escapeLinkDir, process.platform === 'win32' ? 'junction' : 'dir')

  const runningHorsePath = path.join(realWorkspace, 'running-horse.html')
  const runningHorseHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Running Horse</title></head>
<body>
  <h1 id="title">Lakeside Riders</h1>
  <button id="annotate-btn" type="button">点击批注目标</button>
  <img id="img-sub" src="images/lakeside-horse-riders.png" alt="sub" />
  <img id="img-sib" src="sibling.png" alt="sib" />
  <img id="img-net" src="https://example.com/blocked.png" alt="net" />
  <img id="img-file" src="file:///C:/Windows/win.ini" alt="file" />
  <img id="img-trav" src="../../outside/secret.png" alt="trav" />
  <img id="img-enc-trav" src="%2e%2e/outside/secret.png" alt="enc-trav" />
  <img id="img-sym" src="images/escape-dir/secret.png" alt="sym" />
  <a id="link-net" href="https://example.com">外网链接</a>
  <a id="link-file" href="file:///C:/Windows/win.ini">本地文件链接</a>
  <a id="link-other" href="other.html">站内其他HTML</a>
</body>
</html>`
  fs.writeFileSync(runningHorsePath, runningHorseHtml, 'utf-8')
  const sourceHashBefore = sha256(fs.readFileSync(runningHorsePath))

  let activeProjectRoot: string | null = realWorkspace
  setStagedPreviewProjectRootProvider(async () => activeProjectRoot)
  protocol.handle('myagent-preview', (request) => handleStagedPreviewProtocolRequest(request))

  // 1. 对照组：ElectronPreviewEngine (preview_open) 正常加载同目录/子目录相对图片
  const previewEngine = new ElectronPreviewEngine({ maxConcurrentInstances: 2 })
  const previewOpenRes = await previewEngine.open(
    {
      filePath: runningHorsePath,
      displayPath: 'running-horse.html',
      realWorkspaceRoot: realWorkspace,
      viewport: { width: 800, height: 600, deviceScaleFactor: 1 },
      waitMs: 150,
    },
    { sessionId: 'dock-parity', runId: 'run-1', workspaceRoot: realWorkspace, sandboxMode: 'workspace-write' },
  )
  const previewOpenInspect = await previewEngine.inspect(
    { handleId: previewOpenRes.handle.handleId, selector: '#img-sub', maxElements: 10 },
    { sessionId: 'dock-parity', runId: 'run-1', workspaceRoot: realWorkspace, sandboxMode: 'workspace-write' },
  )
  await previewEngine.disposeAll()

  // 2. 右侧工作区预览真机路径：buildHtmlPickerSrcDoc -> stageLocalHtmlPreview -> <iframe sandbox="allow-scripts">
  const channelToken = 'pick-electron-e2e-token'
  const pickerDoc = buildHtmlPickerSrcDoc(runningHorseHtml, false, channelToken, { standby: true })
  const staged = await stageLocalHtmlPreview(pickerDoc, runningHorsePath)
  if (!staged.ok) throw new Error(`stageLocalHtmlPreview failed: ${staged.error}`)

  const win = new BrowserWindow({
    show: false,
    width: 900,
    height: 700,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  const blockedSubframeNavs: string[] = []
  const consoleErrors: string[] = []

  // 与 electron/main/index.ts 完全一致的子帧导航拦截逻辑
  win.webContents.on('will-frame-navigate', (details) => {
    if (details.isMainFrame) return
    const navUrl = details.url
    if (navUrl === 'about:blank' || navUrl === 'about:srcdoc') return
    if (isStagedHtmlPreviewEntryUrl(navUrl)) return
    details.preventDefault()
    blockedSubframeNavs.push(navUrl)
  })

  win.webContents.on('console-message', (details) => {
    if (details.level === 'error') {
      consoleErrors.push(details.message)
    }
  })

  const hostHtml = `<!doctype html>
<html>
<body>
  <iframe id="preview-frame" sandbox="allow-scripts" src="${staged.url}" style="width:800px;height:600px;border:0"></iframe>
  <script>
    window.__pickedMessages = [];
    window.addEventListener('message', (event) => {
      const frame = document.getElementById('preview-frame');
      if (frame && event.source === frame.contentWindow) {
        window.__pickedMessages.push(event.data);
      }
    });
  </script>
</body>
</html>`

  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(hostHtml))
  await new Promise((r) => setTimeout(r, 500))

  const childFrame = win.webContents.mainFrame.frames[0]
  if (!childFrame) throw new Error('iframe childFrame did not mount')

  const domProbe = await childFrame.executeJavaScript(`(() => {
    const readImg = (id) => {
      const el = document.getElementById(id);
      return { src: el.src, complete: el.complete, naturalWidth: el.naturalWidth, naturalHeight: el.naturalHeight };
    };
    return {
      href: location.href,
      origin: window.origin,
      hasElectronAPI: typeof window.electronAPI !== 'undefined',
      hasRequire: typeof window.require !== 'undefined',
      hasProcess: typeof window.process !== 'undefined',
      sub: readImg('img-sub'),
      sib: readImg('img-sib'),
      net: readImg('img-net'),
      file: readImg('img-file'),
      trav: readImg('img-trav'),
      encTrav: readImg('img-enc-trav'),
      sym: readImg('img-sym'),
    };
  })()`)

  // 3. 验证链接点击导航被拦截（不跳转离开 running-horse.html）
  await childFrame.executeJavaScript(`document.getElementById('link-net').click()`)
  await childFrame.executeJavaScript(`document.getElementById('link-file').click()`)
  await childFrame.executeJavaScript(`document.getElementById('link-other').click()`)
  await new Promise((r) => setTimeout(r, 250))
  const hrefAfterLinkClicks = await childFrame.executeJavaScript('location.href')

  // 4. 验证保留批注能力：开启 picker 模式后点击 #annotate-btn，宿主收到合法 postMessage
  await win.webContents.executeJavaScript(`(() => {
    const frame = document.getElementById('preview-frame');
    frame.contentWindow.postMessage({
      type: ${JSON.stringify(PICKER_TOGGLE_MESSAGE_TYPE)},
      token: ${JSON.stringify(channelToken)},
      active: true,
    }, '*');
  })()`)
  await new Promise((r) => setTimeout(r, 150))
  await childFrame.executeJavaScript(`document.getElementById('annotate-btn').click()`)
  await new Promise((r) => setTimeout(r, 200))
  const rawPickedMessages = (await win.webContents.executeJavaScript('window.__pickedMessages')) as unknown[]
  const parsedPicks = rawPickedMessages
    .map((msg) => parseHtmlPickerMessage(msg, channelToken))
    .filter((item): item is NonNullable<typeof item> => Boolean(item))

  // 5. 验证删除文件场景路径诊断、目录 watcher 通知与原子写回（临时目录）
  const notesPath = path.join(realWorkspace, 'notes.md')
  fs.writeFileSync(notesPath, '# Electron E2E\n', 'utf-8')
  const inspectExisting = inspectProjectFilePath(notesPath, realWorkspace)

  const watchedEvents: Array<{ kind: 'changed' | 'deleted'; exists: boolean }> = []
  let lastExists = true
  let lastMtimeMs: number | null = fs.statSync(notesPath).mtimeMs
  const dirWatcher = fs.watch(realWorkspace, { persistent: false }, (_ev, rawName) => {
    if (rawName && String(rawName).toLowerCase() !== 'notes.md') return
    try {
      const st = fs.statSync(notesPath)
      if (st.isFile() && (!lastExists || lastMtimeMs !== st.mtimeMs)) {
        lastExists = true
        lastMtimeMs = st.mtimeMs
        watchedEvents.push({ kind: 'changed', exists: true })
      }
    } catch {
      if (lastExists) {
        lastExists = false
        lastMtimeMs = null
        watchedEvents.push({ kind: 'deleted', exists: false })
      }
    }
  })

  await new Promise((r) => setTimeout(r, 80))
  fs.unlinkSync(notesPath)
  await new Promise((r) => setTimeout(r, 200))
  const inspectDeleted = inspectProjectFilePath(notesPath, realWorkspace)

  // 原子写回恢复
  const atomicTmp = `${notesPath}.${process.pid}.tmp`
  fs.writeFileSync(atomicTmp, '# Restored Atomically\n', 'utf-8')
  fs.renameSync(atomicTmp, notesPath)
  await new Promise((r) => setTimeout(r, 200))
  const inspectRestored = inspectProjectFilePath(notesPath, realWorkspace)
  const restoredContent = fs.readFileSync(notesPath, 'utf-8')
  const leftoverTmpFiles = fs.readdirSync(realWorkspace).filter((f) => f.endsWith('.tmp'))
  dirWatcher.close()

  const inspectOutside = inspectProjectFilePath(path.join(realOutside, 'secret.png'), realWorkspace)
  const inspectDir = inspectProjectFilePath(imagesDir, realWorkspace)

  // 校验切项目后旧 staged URL 返回 403
  activeProjectRoot = realOutside
  const afterSwitchRes = await handleStagedPreviewProtocolRequest(new Request(new URL('images/lakeside-horse-riders.png', staged.url).toString()))

  const sourceHashAfter = sha256(fs.readFileSync(runningHorsePath))

  win.destroy()
  clearStagedHtmlPreviews()
  setStagedPreviewProjectRootProvider(null)
  protocol.unhandle('myagent-preview')

  return {
    ok: true,
    checks: {
      stagedUrl: staged.url,
      previewOpenTargetRect: previewOpenInspect.inspection.targetElement?.rect ?? null,
      domProbe,
      sourceUnchanged: sourceHashBefore === sourceHashAfter,
      hrefAfterLinkClicks,
      blockedSubframeNavs,
      consoleErrorsCount: consoleErrors.length,
      parsedPick: parsedPicks[0] ?? null,
      afterSwitchStatus: afterSwitchRes.status,
      deletedPathChecks: {
        existingOk: inspectExisting.ok,
        deletedCode: inspectDeleted.ok ? null : inspectDeleted.code,
        deletedError: inspectDeleted.ok ? null : inspectDeleted.error,
        restoredOk: inspectRestored.ok,
        restoredContent,
        leftoverTmpFiles,
        watchedEvents,
        outsideCode: inspectOutside.ok ? null : inspectOutside.code,
        dirCode: inspectDir.ok ? null : inspectDir.code,
      },
      remainingWindows: BrowserWindow.getAllWindows().length,
    },
  }
}

app.whenReady().then(async () => {
  const workspaceDir = process.env.DOCK_FIXTURE_WORKSPACE
  const outsideDir = process.env.DOCK_FIXTURE_OUTSIDE
  const resultPath = process.env.DOCK_FIXTURE_RESULT_PATH
  if (!workspaceDir || !outsideDir || !resultPath) {
    console.error('Missing fixture env vars')
    app.exit(2)
    return
  }
  try {
    const report = await runFixture(workspaceDir, outsideDir)
    fs.writeFileSync(resultPath, JSON.stringify(report, null, 2), 'utf-8')
    app.exit(0)
  } catch (err) {
    const report = { ok: false, error: err instanceof Error ? err.stack || err.message : String(err), checks: {} }
    fs.writeFileSync(resultPath, JSON.stringify(report, null, 2), 'utf-8')
    app.exit(1)
  }
})
