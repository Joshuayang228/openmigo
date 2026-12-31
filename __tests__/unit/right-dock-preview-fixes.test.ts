import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { trustedIpcEvent } from '../helpers/trusted-ipc-event'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  settingsMap: new Map<string, string>(),
  sentEvents: [] as Array<{ channel: string; payload: any }>,
  windows: [] as Array<{ isDestroyed: () => boolean; webContents: { send: (ch: string, payload: any) => void } }>,
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((name: string, handler: (...args: any[]) => any) => {
      mocks.handlers.set(name, handler)
    }),
  },
  dialog: { showOpenDialog: vi.fn() },
  BrowserWindow: {
    getAllWindows: () => mocks.windows,
    fromWebContents: () => null,
    getFocusedWindow: () => null,
  },
  shell: { openPath: vi.fn(async () => ''), showItemInFolder: vi.fn(), openExternal: vi.fn(async () => '') },
  safeStorage: { isEncryptionAvailable: () => false },
}))

vi.mock('../../electron/main/storage/settings-store', () => ({
  getSetting: vi.fn(async (key: string) => mocks.settingsMap.get(key) ?? null),
  setSetting: vi.fn(async (key: string, value: string) => { mocks.settingsMap.set(key, value) }),
}))

vi.mock('../../electron/main/tools/builtins/url-fetch', () => ({
  validateFetchUrl: vi.fn(async (url: string) => ({ ok: true, url })),
}))

vi.mock('../../electron/main/utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
  hashForLog: () => 'hash',
}))

import { inspectProjectFilePath } from '../../electron/main/ipc/project-path-resolver'
import {
  closeAllProjectWatchers,
  registerProjectIPC,
} from '../../electron/main/ipc/project'
import {
  buildDockPreviewCsp,
  clearStagedHtmlPreviews,
  handleStagedPreviewProtocolRequest,
  isStagedHtmlPreviewEntryUrl,
  registerBrowserIPC,
  setStagedPreviewProjectRootProvider,
  stageLocalHtmlPreview,
} from '../../electron/main/ipc/browser'
import { isSameWorkspacePath } from '../../src/components/chat/right-dock/WorkspaceFilesPanel'
import { readFilePreview } from '../../src/components/FileBrowser'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

function createMockSender(id = 101) {
  return {
    id,
    isDestroyed: () => false,
    send: vi.fn((channel: string, payload: unknown) => {
      mocks.sentEvents.push({ channel, payload })
    }),
    once: vi.fn(),
    on: vi.fn(),
    removeListener: vi.fn(),
    off: vi.fn(),
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 30))
  }
}

describe('右侧工作区预览两项缺陷修复单测', () => {
  let tmpRoot: string
  let projectDir: string
  let outsideDir: string
  let imagesDir: string
  let htmlPath: string
  let siblingPngPath: string
  let horsePngPath: string
  let notesPath: string
  let outsideFilePath: string

  beforeEach(() => {
    mocks.handlers.clear()
    mocks.settingsMap.clear()
    mocks.sentEvents.length = 0
    mocks.windows = [{
      isDestroyed: () => false,
      webContents: {
        send: (channel: string, payload: any) => {
          mocks.sentEvents.push({ channel, payload })
        },
      },
    }]

    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'openmigo-dock-fix-'))
    projectDir = path.join(tmpRoot, 'project')
    outsideDir = path.join(tmpRoot, 'project-outside')
    imagesDir = path.join(projectDir, 'images')
    fs.mkdirSync(imagesDir, { recursive: true })
    fs.mkdirSync(outsideDir, { recursive: true })

    siblingPngPath = path.join(projectDir, 'sibling.png')
    horsePngPath = path.join(imagesDir, 'lakeside-horse-riders.png')
    htmlPath = path.join(projectDir, 'running-horse.html')
    notesPath = path.join(projectDir, 'notes.md')
    outsideFilePath = path.join(outsideDir, 'secret.png')

    fs.writeFileSync(siblingPngPath, TINY_PNG)
    fs.writeFileSync(horsePngPath, TINY_PNG)
    fs.writeFileSync(outsideFilePath, TINY_PNG)
    fs.writeFileSync(path.join(projectDir, '.env'), 'SECRET=123', 'utf-8')
    fs.writeFileSync(path.join(projectDir, 'other.html'), '<html><body>other</body></html>', 'utf-8')
    fs.writeFileSync(
      htmlPath,
      '<!doctype html><html><body><img src="images/lakeside-horse-riders.png"><img src="sibling.png"></body></html>',
      'utf-8',
    )
    fs.writeFileSync(notesPath, '# 初始内容\n', 'utf-8')

    const realProjectDir = fs.realpathSync(projectDir)
    mocks.settingsMap.set('currentProject', realProjectDir)
    setStagedPreviewProjectRootProvider(async () => mocks.settingsMap.get('currentProject') ?? null)
    clearStagedHtmlPreviews()
    registerProjectIPC()
    registerBrowserIPC()
  })

  afterEach(() => {
    closeAllProjectWatchers()
    clearStagedHtmlPreviews()
    setStagedPreviewProjectRootProvider(null)
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  })

  describe('缺陷 1：右侧 HTML 预览同目录/子目录相对静态资源与安全隔离', () => {
    it('绑定授权项目文件时签发独占源 URL，正确返回同目录与子目录相对图片且不修改源文件', async () => {
      const originalBytes = fs.readFileSync(htmlPath)
      const wrappedHtml = originalBytes.toString('utf-8') + '<!-- picker-standby -->'
      const staged = await stageLocalHtmlPreview(wrappedHtml, htmlPath)
      expect(staged.ok).toBe(true)
      if (!staged.ok) return

      expect(staged.url).toMatch(/^myagent-preview:\/\/dock-[a-f0-9]+\/running-horse\.html$/)
      expect(isStagedHtmlPreviewEntryUrl(staged.url)).toBe(true)

      const parsed = new URL(staged.url)
      const origin = `${parsed.protocol}//${parsed.host}`
      const entryRes = await handleStagedPreviewProtocolRequest(new Request(staged.url))
      expect(entryRes.status).toBe(200)
      expect(await entryRes.text()).toBe(wrappedHtml)
      expect(entryRes.headers.get('content-security-policy')).toBe(buildDockPreviewCsp(origin))
      expect(entryRes.headers.get('content-security-policy')).toContain(`img-src ${origin} data: blob:`)
      expect(entryRes.headers.get('content-security-policy')).toContain("connect-src 'none'")
      expect(entryRes.headers.get('content-security-policy')).toContain("frame-src 'none'")
      expect(entryRes.headers.get('content-security-policy')).toContain("form-action 'none'")

      // 子目录相对图片 images/lakeside-horse-riders.png
      const subImgUrl = new URL('images/lakeside-horse-riders.png', staged.url).toString()
      const subRes = await handleStagedPreviewProtocolRequest(new Request(subImgUrl))
      expect(subRes.status).toBe(200)
      expect(subRes.headers.get('content-type')).toBe('image/png')
      expect(subRes.headers.get('x-content-type-options')).toBe('nosniff')
      expect(Buffer.from(await subRes.arrayBuffer()).equals(TINY_PNG)).toBe(true)

      // 同目录相对图片 sibling.png
      const sibImgUrl = new URL('sibling.png', staged.url).toString()
      const sibRes = await handleStagedPreviewProtocolRequest(new Request(sibImgUrl))
      expect(sibRes.status).toBe(200)
      expect(Buffer.from(await sibRes.arrayBuffer()).equals(TINY_PNG)).toBe(true)

      // 源文件绝不被改写
      expect(fs.readFileSync(htmlPath).equals(originalBytes)).toBe(true)
    })

    it('支持子目录与中文空格路径下的同目录、子目录及上级项目内相对图片', async () => {
      const nestedDir = path.join(projectDir, 'pages', '中文 预览')
      const nestedImagesDir = path.join(nestedDir, 'images')
      fs.mkdirSync(nestedImagesDir, { recursive: true })
      const nestedHtmlPath = path.join(nestedDir, 'running-horse.html')
      const nestedImgPath = path.join(nestedImagesDir, '湖边 奔马.png')
      fs.writeFileSync(nestedHtmlPath, '<html><body><img src="images/湖边 奔马.png"></body></html>', 'utf-8')
      fs.writeFileSync(nestedImgPath, TINY_PNG)

      const staged = await stageLocalHtmlPreview('<html><body>nested</body></html>', nestedHtmlPath)
      expect(staged.ok).toBe(true)
      if (!staged.ok) return

      const nestedImgUrl = new URL('images/湖边 奔马.png', staged.url).toString()
      const nestedRes = await handleStagedPreviewProtocolRequest(new Request(nestedImgUrl))
      expect(nestedRes.status).toBe(200)
      expect(Buffer.from(await nestedRes.arrayBuffer()).equals(TINY_PNG)).toBe(true)

      const parentImgUrl = new URL('../../images/lakeside-horse-riders.png', staged.url).toString()
      const parentRes = await handleStagedPreviewProtocolRequest(new Request(parentImgUrl))
      expect(parentRes.status).toBe(200)
      expect(Buffer.from(await parentRes.arrayBuffer()).equals(TINY_PNG)).toBe(true)
    })

    it('阻断越界、编码遍历、敏感凭据、其他 HTML 导航、项目外绑定与目录 junction/symlink 逃逸', async () => {
      // 1. 项目外路径直接拒绝 stage
      const outsideHtml = path.join(outsideDir, 'evil.html')
      fs.writeFileSync(outsideHtml, '<html></html>', 'utf-8')
      const rejectedStage = await stageLocalHtmlPreview('<html></html>', outsideHtml)
      expect(rejectedStage.ok).toBe(false)

      // 2. 合法项目 HTML 的非法子资源请求全部拦截
      const staged = await stageLocalHtmlPreview('<html><body>ok</body></html>', htmlPath)
      expect(staged.ok).toBe(true)
      if (!staged.ok) return
      const parsed = new URL(staged.url)
      const origin = `${parsed.protocol}//${parsed.host}`

      // 编码目录遍历（WHATWG URL 折叠后留在根内返回 404，编码斜杠 ..%2f 解码拦截返回 403，均不得泄露项目外文件）
      const encodedTrav = await handleStagedPreviewProtocolRequest(new Request(`${origin}/%2e%2e/project-outside/secret.png`))
      expect([403, 404]).toContain(encodedTrav.status)
      const encodedSlashTrav = await handleStagedPreviewProtocolRequest(new Request(`${origin}/..%2fproject-outside%2fsecret.png`))
      expect(encodedSlashTrav.status).toBe(403)

      // 反斜杠遍历
      const backslashTrav = await handleStagedPreviewProtocolRequest(new Request(`${origin}/images%5c..%5c..%5csecret.png`))
      expect(backslashTrav.status).toBe(403)

      // 敏感文件 .env
      const envRes = await handleStagedPreviewProtocolRequest(new Request(`${origin}/.env`))
      expect(envRes.status).toBe(403)

      // 禁止加载其他 HTML 文档
      const otherHtmlRes = await handleStagedPreviewProtocolRequest(new Request(`${origin}/other.html`))
      expect(otherHtmlRes.status).toBe(403)
      expect(isStagedHtmlPreviewEntryUrl(`${origin}/other.html`)).toBe(false)

      // 禁止伪装 document 导航读取子资源
      const docDestReq = new Request(`${origin}/images/lakeside-horse-riders.png`, {
        headers: { 'Sec-Fetch-Dest': 'document' },
      })
      expect((await handleStagedPreviewProtocolRequest(docDestReq)).status).toBe(403)

      // 禁止非 GET/HEAD
      expect((await handleStagedPreviewProtocolRequest(new Request(`${origin}/sibling.png`, { method: 'POST' }))).status).toBe(405)

      // Windows 无需管理员权限即可创建的目录 junction（或 POSIX symlink）逃逸必须 403 拦截
      const escapeLinkDir = path.join(imagesDir, 'escape-dir')
      fs.symlinkSync(outsideDir, escapeLinkDir, process.platform === 'win32' ? 'junction' : 'dir')
      const escapeRes = await handleStagedPreviewProtocolRequest(new Request(`${origin}/images/escape-dir/secret.png`))
      expect(escapeRes.status).toBe(403)

      // 切换项目后旧 token 立即失效
      mocks.settingsMap.set('currentProject', fs.realpathSync(outsideDir))
      expect((await handleStagedPreviewProtocolRequest(new Request(`${origin}/sibling.png`))).status).toBe(403)
      expect((await handleStagedPreviewProtocolRequest(new Request(staged.url))).status).toBe(403)
    })
  })

  describe('缺陷 2：文件删除精确分类、watcher 通知、未保存草稿保护与原子写回', () => {
    it('精准区分已删除文件、项目外越界、目录非文件与 junction 越界，不再误报不在项目', async () => {
      const readFile = mocks.handlers.get('project:readFile')!
      const ev = trustedIpcEvent(createMockSender())

      // 正常读取
      const initial = await readFile(ev, notesPath)
      expect(initial).toMatchObject({ kind: 'text', content: '# 初始内容\n' })

      // 删除文件后重读：返回 NOT_FOUND 而非 OUTSIDE_PROJECT
      fs.unlinkSync(notesPath)
      const afterDelete = await readFile(ev, notesPath)
      expect(afterDelete.errorCode).toBe('NOT_FOUND')
      expect(afterDelete.error).toContain('删除或移走')
      expect(afterDelete.error).not.toContain('不在当前项目内')

      // 对比项目外路径：OUTSIDE_PROJECT
      const outsideRes = await readFile(ev, outsideFilePath)
      expect(outsideRes.errorCode).toBe('OUTSIDE_PROJECT')
      expect(outsideRes.error).toContain('不在当前项目内')

      // 对比相邻目录前缀 & 穿越：OUTSIDE_PROJECT
      const traversalRes = await readFile(ev, path.join(projectDir, '..', 'project-outside', 'secret.png'))
      expect(traversalRes.errorCode).toBe('OUTSIDE_PROJECT')

      // 对比目录路径：NOT_A_FILE
      const dirRes = await readFile(ev, imagesDir)
      expect(dirRes.errorCode).toBe('NOT_A_FILE')
      expect(dirRes.error).toContain('不是普通文件')

      // 对比目录 junction 指向项目外的不存在文件：仍判 OUTSIDE_PROJECT
      const escapeLinkDir = path.join(projectDir, 'link-out')
      fs.symlinkSync(outsideDir, escapeLinkDir, process.platform === 'win32' ? 'junction' : 'dir')
      const inspectedEscape = inspectProjectFilePath(path.join(escapeLinkDir, 'missing.md'), projectDir)
      expect(inspectedEscape).toMatchObject({ ok: false, code: 'OUTSIDE_PROJECT' })
    })

    it('writeFile 保护已删文件不静默覆盖，确认 force 后原子写回且无 .tmp 残留，并阻止越界/目录写入', async () => {
      const writeFile = mocks.handlers.get('project:writeFile')!
      const readFile = mocks.handlers.get('project:readFile')!
      const ev = trustedIpcEvent(createMockSender())

      const statBefore = fs.statSync(notesPath)
      fs.unlinkSync(notesPath)

      // 未确认 force 时明确提示 NOT_FOUND，保护未保存草稿
      const withoutForce = await writeFile(ev, {
        filePath: notesPath,
        content: '# 未保存草稿\n',
        expectedMtimeMs: statBefore.mtimeMs,
        force: false,
      })
      expect(withoutForce).toMatchObject({ ok: false, code: 'NOT_FOUND' })
      expect(fs.existsSync(notesPath)).toBe(false)

      // 确认 force=true 后原子写回原路径
      const withForce = await writeFile(ev, {
        filePath: notesPath,
        content: '# 已恢复的草稿\n',
        force: true,
      })
      expect(withForce.ok).toBe(true)
      expect(fs.readFileSync(notesPath, 'utf-8')).toBe('# 已恢复的草稿\n')
      // 无遗留 .tmp 文件
      const leftoverTmp = fs.readdirSync(projectDir).filter((name) => name.endsWith('.tmp'))
      expect(leftoverTmp).toEqual([])

      // 重读立即恢复
      const reread = await readFile(ev, notesPath)
      expect(reread).toMatchObject({ kind: 'text', content: '# 已恢复的草稿\n' })

      // 即使 force=true 也严禁越界或写向目录
      const outsideWrite = await writeFile(ev, { filePath: outsideFilePath, content: 'hack', force: true })
      expect(outsideWrite).toMatchObject({ ok: false, code: 'OUTSIDE_PROJECT' })
      const dirWrite = await writeFile(ev, { filePath: imagesDir, content: 'hack', force: true })
      expect(dirWrite).toMatchObject({ ok: false, code: 'NOT_A_FILE' })
    })

    it('writeFile 区分仅重建（recreateIfMissing）与冲突覆盖：目标重现时绝不静默覆盖新内容', async () => {
      const writeFile = mocks.handlers.get('project:writeFile')!
      const ev = trustedIpcEvent(createMockSender())
      const recreateTarget = path.join(projectDir, 'recreate-guard.md')
      fs.writeFileSync(recreateTarget, '# 初始版本\n', 'utf-8')
      const initialMtime = fs.statSync(recreateTarget).mtimeMs

      // 1. 删除后仅重建写入（recreateIfMissing=true, force=false）应独占创建成功
      fs.unlinkSync(recreateTarget)
      const recreated = await writeFile(ev, {
        filePath: recreateTarget,
        content: '# 仅重建恢复内容\n',
        expectedMtimeMs: initialMtime,
        recreateIfMissing: true,
      })
      expect(recreated.ok).toBe(true)
      expect(fs.readFileSync(recreateTarget, 'utf-8')).toBe('# 仅重建恢复内容\n')

      // 2. 删除后外部进程在同路径重现了新文件：此时 recreateIfMissing=true 必须返回 CONFLICT，绝不静默覆盖
      fs.unlinkSync(recreateTarget)
      fs.writeFileSync(recreateTarget, '# 外部刚重现的新内容\n', 'utf-8')
      const blocked = await writeFile(ev, {
        filePath: recreateTarget,
        content: '# 旧草稿不得覆盖新文件\n',
        expectedMtimeMs: initialMtime,
        recreateIfMissing: true,
      })
      expect(blocked).toMatchObject({ ok: false, code: 'CONFLICT' })
      expect(blocked.error).not.toContain(projectDir)
      expect(fs.readFileSync(recreateTarget, 'utf-8')).toBe('# 外部刚重现的新内容\n')

      // 3. 只有用户显式确认 force=true 时才覆盖重现文件
      const forced = await writeFile(ev, {
        filePath: recreateTarget,
        content: '# 用户确认强制覆盖\n',
        force: true,
      })
      expect(forced.ok).toBe(true)
      expect(fs.readFileSync(recreateTarget, 'utf-8')).toBe('# 用户确认强制覆盖\n')

      // 4. 非布尔字符串 'false'/'true' 不得被真值误判放行覆盖或重建
      const nonBoolForce = await writeFile(ev, {
        filePath: recreateTarget,
        content: '# 非布尔不得覆盖\n',
        expectedMtimeMs: initialMtime,
        force: 'false' as unknown as boolean,
      })
      expect(nonBoolForce).toMatchObject({ ok: false, code: 'CONFLICT' })
      expect(fs.readFileSync(recreateTarget, 'utf-8')).toBe('# 用户确认强制覆盖\n')

      // 5. recreateIfMissing 同样严禁越界创建
      const outsideRecreate = await writeFile(ev, {
        filePath: path.join(outsideDir, 'must-not-create.txt'),
        content: 'escape',
        recreateIfMissing: true,
      })
      expect(outsideRecreate).toMatchObject({ ok: false, code: 'OUTSIDE_PROJECT' })
      expect(fs.existsSync(path.join(outsideDir, 'must-not-create.txt'))).toBe(false)
    })

    it('watcher 精准上报删除、原子保存与重建恢复事件，且 unwatch 清理干净', async () => {
      const watchFile = mocks.handlers.get('project:watchFile')!
      const unwatchFile = mocks.handlers.get('project:unwatchFile')!
      const sender = createMockSender(202)
      const ev = trustedIpcEvent(sender)

      expect(await watchFile(ev, notesPath)).toEqual({ ok: true })
      // 越界路径拒绝 watch
      expect(await watchFile(ev, outsideFilePath)).toEqual({ ok: false })

      // 1. 原子保存触发 changed
      const tmpWrite = `${notesPath}.atomic.tmp`
      fs.writeFileSync(tmpWrite, '# 原子更新\n', 'utf-8')
      fs.renameSync(tmpWrite, notesPath)
      await waitFor(() => mocks.sentEvents.some((e) => e.channel === 'project:file-changed' && e.payload.kind === 'changed'))
      expect(mocks.sentEvents.some((e) => e.payload.kind === 'changed')).toBe(true)

      // 2. 删除触发 deleted
      mocks.sentEvents.length = 0
      fs.unlinkSync(notesPath)
      await waitFor(() => mocks.sentEvents.some((e) => e.channel === 'project:file-changed' && e.payload.kind === 'deleted'))
      expect(mocks.sentEvents.some((e) => e.payload.kind === 'deleted')).toBe(true)

      // 3. 文件恢复重建后再次触发 changed
      mocks.sentEvents.length = 0
      fs.writeFileSync(notesPath, '# 已重建\n', 'utf-8')
      await waitFor(() => mocks.sentEvents.some((e) => e.channel === 'project:file-changed' && e.payload.kind === 'changed'))
      expect(mocks.sentEvents.some((e) => e.payload.kind === 'changed')).toBe(true)

      // 4. 应用内 project:writeFile 自身原子写回不触发自产自销的假外部修改事件
      const writeFile = mocks.handlers.get('project:writeFile')!
      mocks.sentEvents.length = 0
      const selfSaved = await writeFile(ev, { filePath: notesPath, content: '# 自保存内容\n', force: true })
      expect(selfSaved.ok).toBe(true)
      await new Promise((r) => setTimeout(r, 220))
      expect(mocks.sentEvents.filter((e) => e.channel === 'project:file-changed')).toEqual([])

      expect(await unwatchFile(ev, notesPath)).toEqual({ ok: true })
    })

    it('Windows 路径大小写与斜杠匹配辅助函数准确对齐主进程 realpath', () => {
      expect(isSameWorkspacePath('D:\\work\\Proj\\running-horse.html', 'd:/work/proj/running-horse.html')).toBe(true)
      expect(isSameWorkspacePath('D:\\work\\Proj\\a.md', 'D:\\work\\Proj\\b.md')).toBe(false)
      expect(isSameWorkspacePath('/tmp/proj/a.md', '/tmp/proj/a.md')).toBe(true)
      expect(isSameWorkspacePath('/tmp/proj/A.md', '/tmp/proj/a.md')).toBe(false)
    })

    it('readFilePreview 保留 NOT_FOUND / OUTSIDE_PROJECT / NOT_A_FILE 错误码与友好文案', async () => {
      const readMock = vi.fn()
      vi.stubGlobal('window', { electronAPI: { project: { readFile: readMock } } })
      try {
        readMock.mockResolvedValueOnce({ error: '文件已被删除或移走', errorCode: 'NOT_FOUND' })
        const missing = await readFilePreview(notesPath)
        expect(missing).toMatchObject({
          path: notesPath,
          kind: 'error',
          errorCode: 'NOT_FOUND',
        })
        if (missing.kind === 'error') {
          expect(missing.message).toContain('删除或移走')
          expect(missing.message).not.toContain('不在当前项目内')
        }

        readMock.mockResolvedValueOnce({ error: '文件不在当前项目内', errorCode: 'OUTSIDE_PROJECT' })
        const outside = await readFilePreview(outsideFilePath)
        expect(outside).toMatchObject({
          path: outsideFilePath,
          kind: 'error',
          errorCode: 'OUTSIDE_PROJECT',
          message: '文件不在当前项目内',
        })

        readMock.mockResolvedValueOnce({ error: '目标路径不是普通文件', errorCode: 'NOT_A_FILE' })
        const dir = await readFilePreview(imagesDir)
        expect(dir).toMatchObject({
          path: imagesDir,
          kind: 'error',
          errorCode: 'NOT_A_FILE',
          message: '目标路径不是普通文件',
        })
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('前端预览与工作区组件完整接入 filePath 绑定、草稿保护、关标签与重读恢复', () => {
      const htmlPreviewSrc = fs.readFileSync('src/components/chat/right-dock/preview/HtmlAnnotatePreview.tsx', 'utf-8')
      expect(htmlPreviewSrc).toContain('stageHtmlPreview(srcDoc, readOnly ? undefined : filePath)')
      expect(htmlPreviewSrc).toContain('sandbox="allow-scripts"')
      expect(htmlPreviewSrc).not.toMatch(/sandbox\s*=\s*["'][^"']*allow-same-origin/)
      expect(htmlPreviewSrc).toContain("result?.code === 'NOT_FOUND'")

      const panelSrc = fs.readFileSync('src/components/chat/right-dock/WorkspaceFilesPanel.tsx', 'utf-8')
      expect(panelSrc).toContain("event.kind === 'deleted'")
      expect(panelSrc).toContain('forceDiscardDirty: true')
      expect(panelSrc).toContain('externalNotices[activePath]')
      expect(panelSrc).toContain('保存回原路径')
      expect(panelSrc).toContain('已保留未保存草稿')

      const mainIndexSrc = fs.readFileSync('electron/main/index.ts', 'utf-8')
      expect(mainIndexSrc).toContain("sourceFrameUrl.startsWith('myagent-preview:')")

      const browserSrc = fs.readFileSync('src/components/FileBrowser.tsx', 'utf-8')
      expect(browserSrc).toContain("preview.errorCode === 'NOT_FOUND'")
      expect(browserSrc).toContain('文件已被删除或移走')
      expect(browserSrc).toContain('关闭标签')
      expect(browserSrc).toContain('重新读取')
    })
  })
})
