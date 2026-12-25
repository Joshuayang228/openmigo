import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  settings: {
    activeRoleId: 'luffy',
    universeId: 'default',
    appIconOverride: '',
    appIconTooltip: '',
  } as Record<string, string>,
  gates: [] as Array<() => void>,
  shouldGateNextRead: false,
  getRoleAvatarAssetCalls: [] as string[],
  winIcons: [] as string[],
  trayIcons: [] as string[],
  trayTooltips: [] as string[],
}))

function createFakeImage(tag: string) {
  return {
    __tag: tag,
    isEmpty: () => false,
    getSize: () => ({ width: 32, height: 32 }),
    crop: () => createFakeImage(tag),
    resize: () => createFakeImage(tag),
    toBitmap: () => Buffer.alloc(32 * 32 * 4, 255),
    toDataURL: () => `data:image/png;base64,${tag}`,
  }
}

vi.mock('electron', () => ({
  nativeImage: {
    createFromDataURL: vi.fn((url: string) => createFakeImage(url)),
    createFromPath: vi.fn((p: string) => createFakeImage(p)),
    createFromBitmap: vi.fn(() => createFakeImage('circular')),
  },
}))

vi.mock('../../electron/main/storage/settings-store', () => ({
  getSetting: vi.fn(async (key: string) => {
    const snapshot = state.settings[key] ?? ''
    if (key === 'appIconOverride' && state.shouldGateNextRead) {
      state.shouldGateNextRead = false
      await new Promise<void>((resolve) => {
        state.gates.push(resolve)
      })
    }
    return snapshot
  }),
  setSetting: vi.fn(async (key: string, value: string) => {
    state.settings[key] = value
  }),
  subscribeCompanionSelectionCommitted: vi.fn(() => () => {}),
}))

vi.mock('../../electron/main/companion/identity/loader', () => ({
  getRoleAvatarAsset: vi.fn((roleId: string) => {
    state.getRoleAvatarAssetCalls.push(roleId)
    const names: Record<string, string> = {
      luffy: '路飞',
      advisor: '清醒参谋',
      zoro: '索隆',
    }
    return {
      roleId,
      roleName: names[roleId] ?? roleId,
      customAvatarDataUrl: `data:image/png;base64,avatar-${roleId}`,
      avatarFilePath: null,
    }
  }),
  getRoleVisualDataUrl: vi.fn((_roleId: string, rel: string) => `data:image/png;base64,asset-${rel}`),
  resolveRoleAssetFilePath: vi.fn(() => null),
}))

import { bindAppIconTargets, syncAppIcon } from '../../electron/main/services/app-icon-service'

describe('app-icon-service 并发同步串行尾队列', () => {
  beforeEach(() => {
    state.settings = {
      activeRoleId: 'luffy',
      universeId: 'default',
      appIconOverride: '',
      appIconTooltip: '',
    }
    state.gates = []
    state.shouldGateNextRead = false
    state.getRoleAvatarAssetCalls = []
    state.winIcons = []
    state.trayIcons = []
    state.trayTooltips = []

    const fakeWin = {
      isDestroyed: () => false,
      setIcon: (img: { __tag?: string }) => { state.winIcons.push(img.__tag ?? 'unknown') },
    }
    const fakeTray = {
      isDestroyed: () => false,
      setImage: (img: { __tag?: string }) => { state.trayIcons.push(img.__tag ?? 'unknown') },
      setToolTip: (tip: string) => { state.trayTooltips.push(tip) },
    }
    bindAppIconTargets({
      getWindow: () => fakeWin as unknown as Electron.BrowserWindow,
      getTray: () => fakeTray as unknown as Electron.Tray,
      fallbackIconPath: '',
    })
  })

  it('在途同步期间发生角色切换或 appIconOverride 变更时，新调用必 await 包含最新设置的尾随同步结果', async () => {
    state.shouldGateNextRead = true
    const firstPromise = syncAppIcon()

    // 等第一次同步进入挂起点（已读完旧的 luffy 角色，尚未应用图标）
    await vi.waitFor(() => expect(state.gates.length).toBe(1))

    // 在途期间切换到新角色与自定义覆盖，发起第二次同步
    state.settings.activeRoleId = 'advisor'
    state.settings.appIconOverride = 'asset:visual/custom-advisor.png'
    state.settings.appIconTooltip = '清醒参谋 · 自定义图标'
    const secondPromise = syncAppIcon()

    // 放行第一次同步
    state.gates.shift()!()

    const [firstResult, secondResult] = await Promise.all([firstPromise, secondPromise])
    expect(firstResult).toEqual({
      applied: true,
      sourceLabel: '路飞 头像',
      tooltip: '路飞 · OpenMigo',
    })
    expect(secondResult).toEqual({
      applied: true,
      sourceLabel: '清醒参谋 · custom-advisor.png',
      tooltip: '清醒参谋 · 自定义图标',
    })
    // 最终写入托盘的文案必须是最新变更，绝不被旧同步覆盖或静默丢弃
    expect(state.trayTooltips).toEqual(['路飞 · OpenMigo', '清醒参谋 · 自定义图标'])
    expect(state.getRoleAvatarAssetCalls).toEqual(['luffy', 'advisor'])
  })

  it('在途同步期间连续多次变更合并为单次尾随同步，且最终读取到最后一次设置', async () => {
    state.shouldGateNextRead = true
    const p1 = syncAppIcon()
    await vi.waitFor(() => expect(state.gates.length).toBe(1))

    state.settings.activeRoleId = 'advisor'
    const p2 = syncAppIcon()
    state.settings.activeRoleId = 'zoro'
    const p3 = syncAppIcon()

    state.gates.shift()!()

    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    expect(r1.sourceLabel).toBe('路飞 头像')
    expect(r2.sourceLabel).toBe('索隆 头像')
    expect(r3.sourceLabel).toBe('索隆 头像')
    // 共执行 2 次（首轮 + 合并后的单次尾随同步），不丢最后一次变更也不产生多余解码
    expect(state.getRoleAvatarAssetCalls).toEqual(['luffy', 'zoro'])
  })
})
