import { createServer } from 'node:http'
import { mkdtemp, mkdir, readFile, rm, unlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { test, expect, type ElectronApplication } from '@playwright/test'
import { _electron as electron } from 'playwright'
import { closeElectronForTeardown, openSettingsFromColdStart } from './electron-helpers'

// 真实本地协议只证明客户端链路；固定测试图片不能证明外部模型生成质量。
test('正式生图设置、审批、真实文件、图片展示与重启恢复', async ({}, testInfo) => {
  const bytes = await sharp({ create: { width: 48, height: 32, channels: 3, background: '#31876d' } }).png().toBuffer()
  const requests: Array<{ url: string; authorization: string; body: Record<string, unknown> }> = []
  let cancelledImageRequestClosed = false
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const text = Buffer.concat(chunks).toString('utf8')
    const isJson = String(request.headers['content-type'] ?? '').includes('application/json')
    const body = text && isJson ? JSON.parse(text) : {}
    const url = request.url ?? ''
    requests.push({ url, authorization: request.headers.authorization ?? '', body })
    if (url.endsWith('/models')) {
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: url.startsWith('/image/') ? 'image-fixture' : 'chat-fixture' }] }))
    } else if (url === '/image/v1/images/generations') {
      if (typeof body.prompt === 'string' && body.prompt.includes('取消测试图片')) {
        request.on('aborted', () => { cancelledImageRequestClosed = true })
        response.on('close', () => { cancelledImageRequestClosed = true })
        return
      }
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ b64_json: bytes.toString('base64') }] }))
    } else if (url === '/chat/v1/chat/completions') {
      const messages = body.messages as Array<{ role: string; content: unknown }>
      const last = messages?.at(-1)
      const generate = last?.role === 'user' && typeof last.content === 'string' && /(?:^|\n)image-fixture-generate(?:-side|-cancel)?$/.test(last.content)
      const side = generate && (last.content as string).endsWith('-side')
      const cancel = generate && (last.content as string).endsWith('-cancel')
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const delta = generate
        ? { tool_calls: [{ index: 0, id: cancel ? 'image-call-cancel' : side ? 'image-call-side' : 'image-call-1', type: 'function', function: { name: 'image_generate', arguments: JSON.stringify({ prompt: cancel ? '取消测试图片' : '一张绿色测试图片', path: cancel ? 'images/generated-cancel.png' : side ? 'images/generated-side.png' : 'images/generated-test.png', ...(!cancel && !side ? { category: 'selfie' } : {}) }) } }] }
        : { content: '图片流程验证完成' }
      response.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: null }] })}\n\n`)
      response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: generate ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 2 } })}\n\n`)
      response.end('data: [DONE]\n\n')
    } else response.writeHead(404).end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Image fixture server unavailable')
  const baseUrl = `http://127.0.0.1:${address.port}`
  const directory = await mkdtemp(path.join(os.tmpdir(), 'my-agent-image-e2e-'))
  const project = path.join(directory, 'workspace')
  await mkdir(project)
  let app: ElectronApplication | undefined
  const packagedExecutable = process.env.TEST_PACKAGED_APP
  const launch = () => electron.launch({
    ...(packagedExecutable ? { executablePath: packagedExecutable } : {}),
    args: [...(packagedExecutable ? [] : [fileURLToPath(new URL('../../dist-electron/index.js', import.meta.url))]), `--user-data-dir=${directory}`, '--no-sandbox'],
    env: { ...process.env, NODE_ENV: 'production', VITE_DEV_SERVER_URL: '', OPENMIGO_IGNORE_DOTENV: '1', LLM_API_KEY: '', LLM_BASE_URL: '', LLM_MODEL: '' },
  })
  try {
    app = await launch()
    expect(path.resolve(await app.evaluate(({ app }) => app.getPath('userData')))).toBe(path.resolve(directory))
    let page = await app.firstWindow()
    await openSettingsFromColdStart(page)
    await page.getByTestId('settings-nav-model').click()
    for (const [kind, label, purpose] of [['chat', '聊天连接', '主对话'], ['image', '生图连接', '生图']]) {
      await page.getByRole('button', { name: '添加连接', exact: true }).click()
      const form = page.getByTestId('model-connection-form')
      await form.getByRole('radio', { name: '本地模型', exact: true }).click()
      await form.getByLabel('连接名称', { exact: true }).fill(label)
      await form.getByLabel('Base URL', { exact: true }).fill(`${baseUrl}/${kind}/v1`)
      await form.getByLabel('API Key', { exact: true }).fill(`${kind}-fixture-key`)
      await form.getByRole('button', { name: '保存连接', exact: true }).click()
      const profile = page.locator('[data-testid^="settings-model-profile-"]').filter({ hasText: label })
      await profile.getByRole('button', { name: `获取 ${label} 已有模型`, exact: true }).click()
      await profile.getByRole('button', { name: `${kind}-fixture`, exact: true }).click()
      await page.getByLabel(`添加${purpose}模型`).selectOption({ label: `${label} · ${kind}-fixture` })
    }
    await expect.poll(() => page.evaluate(async () => JSON.parse((await window.electronAPI.settings.get()).modelRoutes).length)).toBe(2)
    await page.evaluate(() => window.electronAPI.settings.set('executionMode', 'confirm-all'))
    await page.getByTestId('settings-back').click()
    await app.evaluate(({ dialog }, project) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [project] }) }, project)
    await page.getByRole('button', { name: '选择工作区', exact: true }).click()
    await page.getByRole('menuitem', { name: '添加新项目', exact: true }).click()
    await page.getByPlaceholder(/和.*说说/).fill('image-fixture-generate')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByRole('button', { name: '允许执行', exact: true })).toBeVisible()
    expect(requests.filter(request => request.url.endsWith('/images/generations'))).toHaveLength(0)
    await page.getByRole('button', { name: '允许执行', exact: true }).click()
    const image = page.getByTestId('generated-image-result')
    await expect(image.getByRole('button', { name: '预览生成的图片' })).toBeEnabled()
    await expect(page.getByRole('button', { name: '停止', exact: true })).toHaveCount(0)
    const generated = requests.filter(request => request.url.endsWith('/images/generations'))
    expect(generated).toHaveLength(1)
    expect(generated[0]).toMatchObject({ authorization: 'Bearer image-fixture-key', body: { model: 'image-fixture', n: 1 } })
    expect(String(generated[0].body.prompt)).toContain('一张绿色测试图片')
    expect(String(generated[0].body.prompt)).toContain('已确认的人物外观锚点')
    const file = await readFile(path.join(project, 'images/generated-test.png'))
    expect(await sharp(file).metadata()).toMatchObject({ width: 48, height: 32, format: 'png' })
    const sessions = await page.evaluate(() => window.electronAPI.session.list())
    const sessionId = sessions[0].id
    const sessionTitle = sessions.find(value => value.id === sessionId)?.title!
    const session = await page.evaluate(id => window.electronAPI.session.get(id), sessionId)
    const reference = session!.messages.find(message => message.generatedImages?.length)?.generatedImages![0]
    expect(reference).toMatchObject({ width: 48, height: 32, byteLength: file.length })
    const toolRequest = requests.find(request => Array.isArray(request.body.messages) && request.body.messages.some((message: { role: string }) => message.role === 'tool'))
    expect(toolRequest).toBeDefined()
    const toolMessages = (toolRequest!.body.messages as Array<{ role: string }>).filter(message => message.role === 'tool')
    expect(JSON.stringify(toolMessages)).not.toContain('base64')
    expect(JSON.stringify(toolRequest)).not.toContain(bytes.toString('base64'))
    await page.screenshot({ path: testInfo.outputPath('generated.png') })
    await app.close(); app = undefined
    app = await launch()
    page = await app.firstWindow()
    await expect(page.getByTestId('chat-messages')).toBeVisible()
    await page.getByTestId('primary-sidebar').getByText(sessionTitle, { exact: true }).click()
    await expect(page.getByTestId('generated-image-result').getByRole('button', { name: '预览生成的图片' })).toBeEnabled()
    expect(requests.filter(request => request.url.endsWith('/images/generations'))).toHaveLength(1)
    await app.evaluate(({ shell }) => {
      ;(globalThis as any).__revealedImages = []
      shell.showItemInFolder = filePath => { (globalThis as any).__revealedImages.push(filePath) }
    })
    expect(await page.evaluate(({ sessionId, imageId }) => window.electronAPI.session.revealGeneratedImage(sessionId, imageId), { sessionId, imageId: reference.id })).toMatchObject({ ok: true })
    await expect.poll(() => app!.evaluate(() => (globalThis as any).__revealedImages)).toEqual([path.join(project, 'images/generated-test.png')])
    await page.screenshot({ path: testInfo.outputPath('generated-restart.png') })
    await page.getByRole('button', { name: '打开工作区', exact: true }).click()
    const dock = page.getByTestId('chat-right-dock')
    await dock.getByTestId('right-dock-add-tab').click()
    await dock.getByRole('menuitem', { name: '侧边聊天', exact: true }).click()
    const sideChat = dock.getByTestId('workspace-sidechat-panel')
    await sideChat.getByRole('textbox', { name: '侧边聊天消息' }).fill('image-fixture-generate-side')
    await sideChat.getByRole('button', { name: '发送消息', exact: true }).click()
    // 侧边聊天锁定只读边界（runtime readOnly=true），不得暴露或执行会产生文件副作用的 image_generate。
    await expect(sideChat.getByText('图片流程验证完成', { exact: true })).toBeVisible({ timeout: 30_000 })
    await expect(sideChat.getByRole('button', { name: '允许执行', exact: true })).toHaveCount(0)
    await expect(sideChat.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0)
    await expect(sideChat.getByTestId('generated-image-result')).toHaveCount(0)
    expect(requests.filter(request => request.url.endsWith('/images/generations'))).toHaveLength(1)
    const sideRequests = requests.filter(request => Array.isArray(request.body.messages) && request.body.messages.some((message: { role: string; content: unknown }) => message.role === 'user' && typeof message.content === 'string' && message.content.includes('image-fixture-generate-side')))
    expect(sideRequests.length).toBeGreaterThanOrEqual(2)
    expect(sideRequests.every(request => !Array.isArray(request.body.tools) || !(request.body.tools as Array<{ function?: { name?: string } }>).some(tool => tool.function?.name === 'image_generate'))).toBe(true)
    expect(sideRequests.some(request => (request.body.messages as Array<{ role: string; content: unknown }>).some(message => message.role === 'tool' && typeof message.content === 'string' && message.content.includes('[权限已拒绝]') && message.content.includes('本次执行没有授权此工具')))).toBe(true)
    await page.screenshot({ path: testInfo.outputPath('generated-sidechat.png') })
    await dock.getByRole('button', { name: '关闭侧边聊天', exact: true }).click()
    await expect(sideChat).toHaveCount(0)
    await expect(readFile(path.join(project, 'images/generated-side.png'))).rejects.toMatchObject({ code: 'ENOENT' })
    const backupPath = path.join(directory, 'image-backup.json')
    await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }) }, backupPath)
    await page.getByTestId('rail-nav-settings').click()
    await page.getByTestId('settings-nav-data').click()
    await page.getByTestId('section-data').getByTestId('export').click()
    await expect(page.getByTestId('section-data').getByRole('status')).toContainText('导出成功', { timeout: 20_000 })
    const backup = JSON.parse(await readFile(backupPath, 'utf8')) as {
      sessions: Array<{ id: string; messages?: Array<{ generatedImages?: Array<Record<string, unknown>> }> }>
      livingAssets?: Array<{ payload?: Record<string, unknown> }>
      companionSnapshot?: { momentMedia?: Array<{ id: string; roleId: string; eventId: string; momentId: string; image?: Record<string, unknown> }> }
      generatedImageMedia?: Array<{ id: string; width: number; height: number; byteLength: number; mimeType: string; path?: unknown }>
    }
    // 背景：冷启动经人物世界/聊天进入设置时会触发 ensureStarterMoments('luffy')，当前实现把 2 张出厂朋友圈静态图
    //       写入 companion_moment_media 并随 companionSnapshot.momentMedia 一并导出进 generatedImageMedia。
    // 设计意图：逐源核对隔离与归属（会话精确 1 张、livingAssets 不夹带出厂图、momentMedia 仅允许路飞出厂朋友圈），
    //           且 generatedImageMedia 必须严格等于已归属 ID 集合；若后续产品过滤出厂朋友圈静态图则自动收紧为 1 张。
    // 关键约束：不放宽为无归属计数，禁止漏检真实用户数据混入、侧边聊天越权落盘或未知孤立媒体。
    const exportedSessionImages = backup.sessions.flatMap((value) =>
      (value.messages ?? []).flatMap(message => (message.generatedImages ?? []).map(item => ({ sessionId: value.id, image: item }))),
    )
    expect(exportedSessionImages).toHaveLength(1)
    expect(exportedSessionImages[0].sessionId).toBe(sessionId)
    expect(exportedSessionImages[0].image).toMatchObject({ id: reference!.id, width: 48, height: 32, byteLength: file.length, mimeType: 'image/png' })
    expect(exportedSessionImages[0].image).not.toHaveProperty('path')
    expect((backup.livingAssets ?? []).every(asset => !asset.payload || !('image' in asset.payload))).toBe(true)
    const starterMomentIds = new Set(['moment:luffy:starter-deck-breeze', 'moment:luffy:starter-lookout-horizon'])
    const exportedMomentMedia = backup.companionSnapshot?.momentMedia ?? []
    expect(exportedMomentMedia.length).toBeLessThanOrEqual(starterMomentIds.size)
    expect(new Set(exportedMomentMedia.map(item => item.momentId)).size).toBe(exportedMomentMedia.length)
    expect(exportedMomentMedia.every(item =>
      item.roleId === 'luffy'
      && starterMomentIds.has(item.momentId)
      && item.eventId === item.momentId.replace(/^moment:/, 'event:')
      && !!item.image
      && item.image.id === item.id
      && !('path' in item.image),
    )).toBe(true)
    const exportedMedia = backup.generatedImageMedia ?? []
    const expectedMediaIds = [...new Set([reference!.id, ...exportedMomentMedia.map(item => item.id)])].sort()
    expect(exportedMedia).toHaveLength(expectedMediaIds.length)
    expect(exportedMedia.map(item => item.id).sort()).toEqual(expectedMediaIds)
    expect(exportedMedia.every(item => !('path' in item))).toBe(true)
    expect(exportedMedia.find(item => item.id === reference!.id)).toMatchObject({ width: 48, height: 32, byteLength: file.length, mimeType: 'image/png' })
    await page.evaluate(id => window.electronAPI.session.delete(id), sessionId)
    await unlink(path.join(project, 'images/generated-test.png'))
    await app.evaluate(({ dialog }, filePath) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] }) }, backupPath)
    await page.getByTestId('section-data').getByTestId('import').click()
    await expect(page.getByTestId('section-data').getByRole('status')).toContainText('导入成功', { timeout: 20_000 })
    const restored = await page.evaluate(id => window.electronAPI.session.get(id), sessionId)
    const restoredImage = restored!.messages.find(message => message.generatedImages?.length)!.generatedImages![0]
    expect(restoredImage.path).not.toBe(reference!.path)
    expect(path.relative(directory, restoredImage.path)).not.toMatch(/^\.\./)
    expect(await sharp(await readFile(restoredImage.path)).metadata()).toMatchObject({ width: 48, height: 32 })
    expect(await page.evaluate(() => window.electronAPI.data.import())).toMatchObject({ success: true, stats: { sessions: 0 } })
    await app.close(); app = undefined
    app = await launch()
    page = await app.firstWindow()
    await expect(page.getByTestId('chat-messages')).toBeVisible()
    await page.getByTestId('primary-sidebar').getByText(sessionTitle, { exact: true }).click()
    await expect(page.getByTestId('generated-image-result').getByRole('button', { name: '预览生成的图片' })).toBeEnabled()
    await app.evaluate(({ shell }) => { shell.showItemInFolder = filePath => { (globalThis as any).__restoredPath = filePath } })
    expect(await page.evaluate(({ sessionId, imageId }) => window.electronAPI.session.revealGeneratedImage(sessionId, imageId), { sessionId, imageId: restoredImage.id })).toMatchObject({ ok: true })
    await expect.poll(() => app!.evaluate(() => (globalThis as any).__restoredPath)).toBe(restoredImage.path)
    expect(requests.filter(request => request.url.endsWith('/images/generations'))).toHaveLength(1)
    await page.screenshot({ path: testInfo.outputPath('generated-backup-restored.png') })
    const activeComposer = page.locator('[data-testid="chat-composer-toolbar"]:visible').last()
    await page.locator('textarea[aria-label="消息"]:visible').last().fill('image-fixture-generate-cancel')
    await activeComposer.getByRole('button', { name: '发送', exact: true }).click()
    await page.getByRole('button', { name: '允许执行', exact: true }).click()
    await expect.poll(() => requests.filter(request => request.url.endsWith('/images/generations')).length).toBe(2)
    await page.evaluate(id => window.electronAPI.chat.abort(id), sessionId)
    await expect(page.getByRole('button', { name: '停止', exact: true })).toHaveCount(0)
    await expect(page.getByTestId('chat-messages').getByTestId('generated-image-result')).toHaveCount(1)
    await expect(readFile(path.join(project, 'images/generated-cancel.png'))).rejects.toMatchObject({ code: 'ENOENT' })
    const cancelledSession = await page.evaluate(id => window.electronAPI.session.get(id), sessionId)
    expect(cancelledSession!.messages.filter(message => message.generatedImages?.length).length).toBeGreaterThanOrEqual(1)
    expect(requests.filter(request => request.url.endsWith('/images/generations'))).toHaveLength(2)
  } finally {
    await testInfo.attach('local-protocol-summary', { contentType: 'application/json', body: JSON.stringify(requests.map(request => ({ url: request.url, model: request.body.model, messages: Array.isArray(request.body.messages) ? request.body.messages.map((message: { role: string; content: unknown }) => ({ role: message.role, content: message.role === 'user' ? message.content : typeof message.content })) : undefined }))) })
    await closeElectronForTeardown(app)
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await rm(directory, { recursive: true, force: true, maxRetries: 6 })
  }
})
