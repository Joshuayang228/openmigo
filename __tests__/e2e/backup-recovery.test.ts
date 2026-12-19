import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { test, expect, type ElectronApplication } from '@playwright/test'
import { _electron as electron } from 'playwright'

for (const phase of ['before', 'after'] as const) {
  test(`正式备份在数据库提交 ${phase} 强制退出后恢复一致状态`, async ({}, testInfo) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'my-agent-backup-crash-'))
    const backupPath = path.join(root, 'backup.json')
    const bytes = await sharp({ create: { width: 4, height: 3, channels: 3, background: '#31876d' } }).png().toBuffer()
    const id = createHash('sha256').update(bytes).digest('hex')
    const metadata = { id, mimeType: 'image/png', byteLength: bytes.length, width: 4, height: 3 }
    await writeFile(backupPath, JSON.stringify({ version: 1, exportedAt: 1,
      sessions: [{ id: 'crash-import', title: '崩溃恢复验证', createdAt: 1, updatedAt: 1, messages: [
        { id: 'crash-assistant', role: 'assistant', content: '', timestamp: 1, toolCalls: [{ id: 'crash-call', name: 'image_generate', arguments: '{}' }] },
        { id: 'crash-result', role: 'tool', content: '恢复图片', timestamp: 2, toolCallId: 'crash-call', generatedImages: [{ ...metadata, fileName: 'restored.png' }] },
      ] }],
      memories: [{ id: 'crash-memory', category: 'fact', content: '崩溃恢复记忆样本', createdAt: 1, updatedAt: 1 }],
      settings: {},
      generatedImageMedia: [{ ...metadata, data: bytes.toString('base64') }],
    }))
    let app: ElectronApplication | undefined
    let closed = false
    const launch = () => electron.launch({
      args: [fileURLToPath(new URL('../../dist-electron/index.js', import.meta.url)), `--user-data-dir=${root}`, '--no-sandbox'],
      env: { ...process.env, NODE_ENV: 'production', LLM_API_KEY: '', LLM_BASE_URL: '', LLM_MODEL: '' },
    })
    try {
      app = await launch()
      app.on('close', () => { closed = true })
      let page = await app.firstWindow()
      await page.getByTestId('cold-start-onboarding-modal').getByRole('button', { name: /先逛逛人物世界/ }).click()
      await page.getByTestId('rail-nav-settings').click()
      await page.getByTestId('settings-nav-data').click()
      await app.evaluate(async ({ dialog }, config) => {
        const fs = process.getBuiltinModule('fs')
        // WAL 写入不再替换主文件。只在本次导入释放保存点后拦截同一连接的提交，
        // 避免后台诊断写入提前触发强退，提交后用例必须先执行真实 COMMIT。
        const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
        const exec = DatabaseSync.prototype.exec
        let importing: InstanceType<typeof DatabaseSync> | undefined
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [config.backupPath] })
        DatabaseSync.prototype.exec = function (sql) {
          if (sql === 'RELEASE SAVEPOINT import_backup_payload') importing = this
          if (this === importing && sql === 'COMMIT') {
            if (config.phase === 'after') exec.call(this, sql)
            fs.writeFileSync(config.root + '/forced-exit.json', JSON.stringify({ phase: config.phase, signal: 'SIGKILL' }))
            process.kill(process.pid, 'SIGKILL')
          }
          return exec.call(this, sql)
        }
      }, { root, backupPath, phase })
      await page.getByTestId('section-data').getByTestId('import').click().catch(error => {
        if (!String(error).includes('closed')) throw error
      })
      await expect.poll(() => closed).toBe(true)
      expect(JSON.parse(await readFile(path.join(root, 'forced-exit.json'), 'utf8'))).toEqual({ phase, signal: 'SIGKILL' })
      const directories = (await readdir(root)).filter(name => name.startsWith('restored-images-'))
      expect(directories).toHaveLength(1)
      expect(await readFile(path.join(root, directories[0], '.my-agent-pending-import'), 'utf8')).toContain('my-agent-backup-media-v1')
      app = await launch()
      closed = false
      app.on('close', () => { closed = true })
      page = await app.firstWindow()
      await expect(page.getByTestId('navigation-rail')).toBeAttached()
      const restored = await page.evaluate(async () => ({
        session: await window.electronAPI.session.get('crash-import'),
        memories: await window.electronAPI.memory.list(), settings: await window.electronAPI.settings.get(),
      }))
      if (phase === 'before') {
        expect(restored.session).toBeNull()
        expect(restored.memories.some(memory => memory.content === '崩溃恢复记忆样本')).toBe(false)
        expect((await readdir(root)).filter(name => name.startsWith('restored-images-'))).toEqual([])
      } else {
        expect(restored.session?.messages).toHaveLength(2)
        expect(restored.memories.some(memory => memory.content === '崩溃恢复记忆样本')).toBe(true)
        const image = restored.session!.messages[1].generatedImages![0]
        expect(await sharp(await readFile(image.path)).metadata()).toMatchObject({ width: 4, height: 3 })
        await expect(readFile(path.join(root, directories[0], '.my-agent-pending-import'))).rejects.toMatchObject({ code: 'ENOENT' })
      }
      await testInfo.attach('crash-recovery', { contentType: 'application/json', body: JSON.stringify({ phase, signal: 'SIGKILL', restoredSession: Boolean(restored.session) }) })
    } finally {
      if (app && !closed) {
        const child = app.process()
        if (child.exitCode === null && child.signalCode === null) {
          const exited = new Promise<void>(resolve => child.once('exit', () => resolve()))
          await app.evaluate(({ app }) => app.exit(0)).catch(() => { child.kill() })
          await exited
        }
      }
      await rm(root, { recursive: true, force: true, maxRetries: 6 })
    }
  })
}
