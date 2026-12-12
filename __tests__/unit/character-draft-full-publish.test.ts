import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'openmigo-draft-full-publish-'))

vi.mock('electron', () => ({
  app: {
    getPath: () => tmpRoot,
    getAppPath: () => process.cwd(),
  },
}))

const { saveCharacterDraft, publishCharacterDraft } =
  await import('../../electron/main/companion/authoring/draft-store')
const { loadRoleLifePresets, invalidateRoleLifePresetsCache } =
  await import('../../electron/main/companion/identity/life-presets')

describe('character draft full L1+L2 publish & userData life-presets', () => {
  afterEach(() => {
    invalidateRoleLifePresetsCache()
    for (const dir of ['character-drafts', 'universes', 'companion-media']) {
      const full = path.join(tmpRoot, dir)
      if (fs.existsSync(full)) fs.rmSync(full, { recursive: true, force: true })
    }
  })

  it('publishes voice, scenes, behaviors, profile, worldDefaults, lifePresets, cast, and avatar', async () => {
    // 准备一个受控测试头像图片
    const avatarHash = 'a'.repeat(64)
    const imgDir = path.join(tmpRoot, 'companion-media', 'images')
    fs.mkdirSync(imgDir, { recursive: true })
    fs.writeFileSync(path.join(imgDir, `${avatarHash}.png`), Buffer.from([137, 80, 78, 71]))

    const created = await saveCharacterDraft({
      action: 'create',
      universeId: 'cafe-world',
      title: '街角咖啡馆世界',
      roleId: 'mika',
      roleName: '米卡',
      section: 'identity',
      content: '街角手冲咖啡师，嘴硬心软，讨厌过度客套。',
    })

    await saveCharacterDraft({ action: 'update', draftId: created.id, section: 'voice', content: '短句为主，常带点调侃，绝不写 1/2/3 分点。' })
    await saveCharacterDraft({ action: 'update', draftId: created.id, section: 'themeColor', content: '#c87d4b' })
    await saveCharacterDraft({ action: 'update', draftId: created.id, section: 'asideStyle', content: '像吧台后面小声嘀咕。' })
    await saveCharacterDraft({ action: 'update', draftId: created.id, section: 'avatarImageId', content: avatarHash })
    await saveCharacterDraft({
      action: 'update',
      draftId: created.id,
      section: 'scenesJson',
      content: JSON.stringify({ interact: '轻松聊日常', execute: '先给结果再补一句吐槽', display: '围裙上总沾着咖啡粉的店长' }),
    })
    await saveCharacterDraft({
      action: 'update',
      draftId: created.id,
      section: 'behaviorsJson',
      content: JSON.stringify({ 'day-script': '上午烘豆，下午看书', 'moment-polish': '短句晒一杯手冲', reflection: '安静复盘', catchup: '轻松问候' }),
    })
    await saveCharacterDraft({
      action: 'update',
      draftId: created.id,
      section: 'lifePresetsJson',
      content: JSON.stringify({
        defaultLocation: '街角咖啡馆吧台',
        scriptThemes: ['雨天手冲', '新豆试喝'],
        hostCare: { late_night_sleep: { careMessage: '太晚了别喝咖啡了，快去睡。', suggestedAction: '合上电脑休息' } },
      }),
    })
    await saveCharacterDraft({
      action: 'update',
      draftId: created.id,
      section: 'castJson',
      content: JSON.stringify([
        { id: 'leo', name: '阿雷', description: '隔壁唱片店老板', relationType: 'neighbor', relationNote: '常来蹭咖啡', arc: { bond: '老邻居', friction: '总赊账', repair: '带黑胶唱片抵债' } },
      ]),
    })
    await saveCharacterDraft({ action: 'submit_for_review', draftId: created.id })

    const published = await publishCharacterDraft(created.id)
    expect(published.universeId).toBe('cafe-world')
    expect(published.roleId).toBe('cafe-world-mika')

    const roleDir = path.join(tmpRoot, 'universes', 'cafe-world', 'roles', 'cafe-world-mika')
    expect(fs.existsSync(path.join(roleDir, 'voice.md'))).toBe(true)
    expect(fs.existsSync(path.join(roleDir, 'scenes', 'interact.md'))).toBe(true)
    expect(fs.existsSync(path.join(roleDir, 'scenes', 'execute.md'))).toBe(true)
    expect(fs.existsSync(path.join(roleDir, 'behaviors', 'moment-polish.md'))).toBe(true)
    expect(fs.existsSync(path.join(roleDir, 'behaviors', 'catchup.md'))).toBe(true)
    expect(fs.existsSync(path.join(roleDir, 'visual', 'avatar-v1.png'))).toBe(true)

    const relations = JSON.parse(fs.readFileSync(path.join(tmpRoot, 'universes', 'cafe-world', 'relations.json'), 'utf8'))
    expect(relations.edges).toHaveLength(1)
    expect(relations.edges[0].to).toBe('cafe-world-leo')

    // 验证 loadRoleLifePresets 能直接读取刚发布到 userData/universes/ 的预设
    const loadedPresets = loadRoleLifePresets('cafe-world-mika', 'cafe-world')
    expect(loadedPresets.defaultLocation).toBe('街角咖啡馆吧台')
    expect(loadedPresets.hostCare?.late_night_sleep?.careMessage).toContain('太晚了')
  })
})
