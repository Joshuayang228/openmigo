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

  it('supports batch sections, auto-derived universeId, cast voice.md, and tolerant L2 normalization', async () => {
    const created = await saveCharacterDraft({
      action: 'create',
      roleId: 'chen-mo',
      roleName: '陈默',
      sections: {
        identity: '29 岁独立全栈工程师，嘴硬心软。',
        voice: '短句为主，绝不用客服感叹号。',
        worldDefaultsJson: JSON.stringify({
          residence: '杭州拱墅区老小区六楼阁楼',
          rooms: ['书桌工作区', '漏水天台'],
          frequentPlaces: ['楼下深夜炒粉摊', '巷口便利店'],
        }),
        lifePresetsJson: JSON.stringify({
          starterMoments: [{ content: '分号又踩了我的键盘。', mood: '无奈' }],
          starterThoughts: [{ content: '客户把需求改回了第一版。', mood: '疲惫' }],
          starterWardrobe: [{ name: '深灰卫衣', description: '袖口起球但顺手' }],
          starterCulture: { book: '数据密集型应用系统设计', film: '银翼杀手 2049' },
        }),
        castJson: JSON.stringify([
          { id: 'laozhou', name: '老周', description: '楼下炒粉摊老板', voice: '嗓门大、爱损人但实在，留言不超过30字。', relationType: 'friend' },
        ]),
      },
    })
    expect(created.universeId).toBe('chen-mo-world')
    await saveCharacterDraft({ action: 'submit_for_review', draftId: created.id })
    const published = await publishCharacterDraft(created.id)
    const roleDir = path.join(tmpRoot, 'universes', published.universeId, 'roles', published.roleId)
    const castDir = path.join(tmpRoot, 'universes', published.universeId, 'roles', `${published.universeId}-laozhou`)

    expect(fs.existsSync(path.join(castDir, 'voice.md'))).toBe(true)
    const worldDefaults = JSON.parse(fs.readFileSync(path.join(roleDir, 'world.default.json'), 'utf8'))
    expect(worldDefaults.home?.shortName).toContain('杭州')
    expect(worldDefaults.favoritePlaces).toHaveLength(2)

    const loadedPresets = loadRoleLifePresets(published.roleId, published.universeId)
    expect(loadedPresets.starterMoments?.[0]?.key).toBeTruthy()
    expect(loadedPresets.starterMoments?.[0]?.text).toContain('分号')
    expect(loadedPresets.starterMoments?.[0]?.momentMeta).toBeTruthy()
    expect(loadedPresets.starterThoughts?.[0]?.title).toBeTruthy()
    expect(loadedPresets.starterWardrobe?.[0]?.payload?.recordType).toBe('garment')
    expect(loadedPresets.starterCulture).toHaveLength(2)
  })

  it('rejects malformed JSON in *Json sections immediately instead of silently dropping at publish', async () => {
    await expect(saveCharacterDraft({
      action: 'create',
      roleId: 'bad-json',
      roleName: '测试',
      sections: { lifePresetsJson: '{not valid json' },
    })).rejects.toThrow('lifePresetsJson')
  })

  it('publishes protagonist base refSheetImageId and cast profile.json with origin/appearance/refSheet', async () => {
    const baseSheetHash = 'b'.repeat(64)
    const castSheetHash = 'c'.repeat(64)
    const imgDir = path.join(tmpRoot, 'companion-media', 'images')
    fs.mkdirSync(imgDir, { recursive: true })
    fs.writeFileSync(path.join(imgDir, `${baseSheetHash}.png`), Buffer.from([137, 80, 78, 71]))
    fs.writeFileSync(path.join(imgDir, `${castSheetHash}.png`), Buffer.from([137, 80, 78, 71]))

    const created = await saveCharacterDraft({
      action: 'create',
      universeId: 'studio-world',
      roleId: 'lin-mo',
      roleName: '林墨',
      sections: {
        identity: '25 岁独立插画师。',
        refSheetImageId: baseSheetHash,
        profileJson: JSON.stringify({
          origin: '苏州 · 平江路',
          appearance: { overall: '短发爽朗青年', artStyle: '清透水彩日系插画风格' },
        }),
        castJson: JSON.stringify([
          {
            id: 'a-qing',
            name: '阿青',
            origin: '南京 · 颐和路',
            occupation: '旧书店店主',
            appearance: '圆框眼镜、常穿卡其色针织开衫',
            description: '巷口旧书店店主阿青，爱泡乌龙茶。',
            refSheetImageId: castSheetHash,
          },
        ]),
      },
    })
    await saveCharacterDraft({ action: 'submit_for_review', draftId: created.id })
    const published = await publishCharacterDraft(created.id)

    const roleDir = path.join(tmpRoot, 'universes', published.universeId, 'roles', published.roleId)
    expect(fs.existsSync(path.join(roleDir, 'visual', `ref-sheet-${published.roleId}-base.png`))).toBe(true)
    const protagonistProfile = JSON.parse(fs.readFileSync(path.join(roleDir, 'profile.json'), 'utf8'))
    expect(protagonistProfile.appearance.artStyle).toBe('清透水彩日系插画风格')
    expect(protagonistProfile.appearance.visualReferencePaths).toContain(`visual/ref-sheet-${published.roleId}-base.png`)

    const castRoleId = `${published.universeId}-a-qing`
    const castDir = path.join(tmpRoot, 'universes', published.universeId, 'roles', castRoleId)
    expect(fs.existsSync(path.join(castDir, 'visual', `ref-sheet-${castRoleId}.png`))).toBe(true)
    const castProfile = JSON.parse(fs.readFileSync(path.join(castDir, 'profile.json'), 'utf8'))
    expect(castProfile.origin).toBe('南京 · 颐和路')
    expect(castProfile.occupation).toBe('旧书店店主')
    expect(castProfile.appearance.overall).toContain('圆框眼镜')
    expect(castProfile.appearance.visualReferencePaths).toContain(`visual/ref-sheet-${castRoleId}.png`)
  })
})
