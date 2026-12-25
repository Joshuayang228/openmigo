import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { useCompanionStore } from '../../src/stores/companion-store'
import {
  ensureRoleVisualsLoaded,
  hydrateCompanionState,
  mountCompanionIpcBridge,
  resetRoleVisualsPrefetchForTesting,
} from '../../src/services/companion-ipc-bridge'
import { getRoleAvatarAsset } from '../../electron/main/companion/identity/loader'

describe('启动性能与渲染合成防退化不变量', () => {
  beforeEach(() => {
    resetRoleVisualsPrefetchForTesting()
    useCompanionStore.setState({
      activeRoleId: 'luffy',
      currentPersonaName: '路飞',
      companionAvatar: null,
      companionBanner: null,
      roleAvatars: {},
      roleBanners: {},
      protagonistNames: {},
      unreadMomentsCount: 0,
    })
  })

  afterEach(() => {
    delete (globalThis as unknown as { window?: unknown }).window
  })

  it('hydrateCompanionState 启动期只拉取配角名称映射而不批量预拉全部配角 Base64 图；ensureRoleVisualsLoaded 按需单次加载并去重', async () => {
    const getRoleVisuals = vi.fn(async (roleId: string) => ({
      roleId,
      roleName: roleId === 'zoro' ? '索隆' : roleId,
      avatarDataUrl: `data:image/png;base64,${roleId}-avatar`,
      bannerDataUrl: null,
      themeColor: null,
      hasCustomAvatar: false,
      hasCustomBanner: false,
    }))

    ;(globalThis as unknown as { window: unknown }).window = {
      electronAPI: {
        companion: {
          getActive: vi.fn(async () => ({ id: 'luffy', name: '路飞', description: '船长' })),
          listProtagonists: vi.fn(async () => [{ id: 'luffy', name: '路飞', description: '船长' }]),
          getRoster: vi.fn(async () => ({
            cast: [
              { id: 'zoro', name: '索隆' },
              { id: 'nami', name: '娜美' },
              { id: 'sanji', name: '山治' },
            ],
          })),
          getRoleVisuals,
        },
      },
    }

    hydrateCompanionState()
    await Promise.resolve()
    await Promise.resolve()

    expect(getRoleVisuals).not.toHaveBeenCalled()
    expect(useCompanionStore.getState().protagonistNames).toMatchObject({
      zoro: '索隆',
      nami: '娜美',
      sanji: '山治',
    })

    // 召唤消息真正需要某位配角头像时，按需触发且并发重复调用自动去重
    ensureRoleVisualsLoaded('zoro')
    ensureRoleVisualsLoaded('zoro')
    await Promise.resolve()
    await Promise.resolve()

    expect(getRoleVisuals).toHaveBeenCalledTimes(1)
    expect(getRoleVisuals).toHaveBeenCalledWith('zoro')
    expect(useCompanionStore.getState().roleAvatars.zoro).toBe('data:image/png;base64,zoro-avatar')
  })

  it.each([null, 'data:image/png;base64,old-world'])('切换世界后重新获取同 ID 配角头像，旧头像为 %s', async (oldAvatar) => {
    let onRoleChangedCb: ((payload: { roleId: string }) => void) | undefined
    let callCount = 0
    const getRoleVisuals = vi.fn(async (roleId: string) => {
      callCount += 1
      return {
        roleId,
        roleName: roleId,
        avatarDataUrl: callCount === 1 ? oldAvatar : `data:image/png;base64,${roleId}-after-switch`,
        bannerDataUrl: null,
        themeColor: null,
        hasCustomAvatar: false,
        hasCustomBanner: false,
      }
    })

    ;(globalThis as unknown as { window: unknown }).window = {
      electronAPI: {
        companion: {
          getActive: vi.fn(async () => ({ id: 'advisor', name: '清醒参谋', description: '参谋' })),
          getRoleVisuals,
          onRoleChanged: (cb: (payload: { roleId: string }) => void) => {
            onRoleChangedCb = cb
            return () => {}
          },
        },
      },
    }

    const unmount = mountCompanionIpcBridge({
      toast: vi.fn(),
      isViewingMoments: () => false,
      navigateToChat: vi.fn(),
      navigateToWorld: vi.fn(),
    })

    try {
      // 首次拉取后应去重，不重复请求
      ensureRoleVisualsLoaded('guest')
      await Promise.resolve()
      await Promise.resolve()
      ensureRoleVisualsLoaded('guest')
      expect(getRoleVisuals).toHaveBeenCalledTimes(1)

      // 切换角色/宇宙触发 onRoleChanged 后，应允许再次按需拉取并写入新头像
      onRoleChangedCb?.({ roleId: 'advisor' })
      ensureRoleVisualsLoaded('guest')
      await Promise.resolve()
      await Promise.resolve()
      expect(getRoleVisuals).toHaveBeenCalledTimes(2)
      expect(useCompanionStore.getState().roleAvatars.guest).toBe('data:image/png;base64,guest-after-switch')
    } finally {
      unmount()
    }
  })

  it('首屏 Chat 与外壳层不回流高成本 backdrop-blur / filter: blur(48px) 与高频同步布局回流', () => {
    const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    const chatComposer = stripComments(fs.readFileSync(path.resolve('src/components/chat/ChatComposer.tsx'), 'utf8'))
    const chatWelcome = stripComments(fs.readFileSync(path.resolve('src/components/chat/ChatWelcome.tsx'), 'utf8'))
    const modalShell = stripComments(fs.readFileSync(path.resolve('src/components/foundation/ModalShell.tsx'), 'utf8'))
    const navRail = stripComments(fs.readFileSync(path.resolve('src/components/shell/NavigationRail.tsx'), 'utf8'))
    const primarySidebar = stripComments(fs.readFileSync(path.resolve('src/components/shell/PrimarySidebar.tsx'), 'utf8'))
    const indexCss = stripComments(fs.readFileSync(path.resolve('src/index.css'), 'utf8'))
    const mainTsx = stripComments(fs.readFileSync(path.resolve('src/main.tsx'), 'utf8'))
    const appTsx = stripComments(fs.readFileSync(path.resolve('src/App.tsx'), 'utf8'))

    expect(chatComposer).not.toMatch(/\bbackdrop-blur-/)
    expect(chatComposer).not.toContain('onInput={resizeInput}')
    expect(chatWelcome).not.toMatch(/\bbackdrop-blur-/)
    expect(modalShell).not.toMatch(/\bbackdrop-blur-/)
    expect(navRail).not.toContain('backdropFilter')
    expect(primarySidebar).not.toContain('backdropFilter')

    const glowBlock = indexCss.match(/\.companion-scene-glow\s*\{[\s\S]*?\}/)?.[0] ?? ''
    expect(glowBlock).not.toContain('filter: blur(')
    expect(glowBlock).toContain('radial-gradient(')
    expect(indexCss).toContain('contain: strict;')

    expect(mainTsx).toContain('requestAnimationFrame')
    expect(mainTsx).toContain("tag === 'TEXTAREA'")

    for (const panel of ['SettingsPanel', 'DevPanel', 'PlaygroundPage', 'WorldHub', 'ChatRightDock']) {
      expect(appTsx, `${panel} 应按需 lazy 拆包避免拖慢首屏`).toMatch(new RegExp(`const ${panel} = lazy\\(`))
    }

    // 防回流门禁：首屏静态链路（shell/index.ts、NavigationRail、PrimarySidebar）禁止静态导入/重导出 WorldHub
    const shellIndex = stripComments(fs.readFileSync(path.resolve('src/components/shell/index.ts'), 'utf8'))
    for (const [name, src] of [
      ['src/components/shell/index.ts', shellIndex],
      ['src/components/shell/NavigationRail.tsx', navRail],
      ['src/components/shell/PrimarySidebar.tsx', primarySidebar],
    ] as const) {
      expect(src, `${name} 禁止静态引入 ./WorldHub，以免破坏 WorldHub lazy 拆包`).not.toMatch(/from\s+['"]\.\/WorldHub['"]/)
    }
  })

  it('主进程图标服务可仅解析角色头像路径而不解码头图，且冷启动建表与出厂播种使用事务/SAVEPOINT 批量落盘', () => {
    const avatarAsset = getRoleAvatarAsset('luffy', 'default')
    expect(avatarAsset.roleId).toBe('luffy')
    expect(avatarAsset.roleName).toBe('路飞')
    expect(avatarAsset.avatarFilePath).toBeTruthy()
    expect(fs.existsSync(avatarAsset.avatarFilePath!)).toBe(true)

    const databaseTs = fs.readFileSync(path.resolve('electron/main/storage/database.ts'), 'utf8')
    const coreSchemaTs = fs.readFileSync(path.resolve('electron/main/companion/core/schema.ts'), 'utf8')
    const lifeSchemaTs = fs.readFileSync(path.resolve('electron/main/companion/core/persistence/life-schema.ts'), 'utf8')
    const assetsTs = fs.readFileSync(path.resolve('electron/main/companion/life/assets.ts'), 'utf8')
    const appIconTs = fs.readFileSync(path.resolve('electron/main/services/app-icon-service.ts'), 'utf8')

    expect(databaseTs).toMatch(/function initSchema[\s\S]*?database\.run\('BEGIN'\)/)
    expect(coreSchemaTs).toContain("SAVEPOINT ensure_companion_core_schema")
    expect(lifeSchemaTs).toContain("SAVEPOINT ensure_life_schema")
    expect(assetsTs).toContain("SAVEPOINT ensure_starter_for_kind")
    expect(assetsTs).toContain("SAVEPOINT ensure_starter_culture")
    expect(assetsTs).toContain("inFlightStarterMoments")
    expect(appIconTs).toContain('getRoleAvatarAsset')
    expect(appIconTs).not.toContain('getRoleVisuals(')
    expect(appIconTs).toContain("typeof win.setIcon === 'function'")
  })
})
