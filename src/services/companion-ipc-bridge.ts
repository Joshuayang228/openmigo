/**
 * 伙伴领域 IPC 启动水合与全局推送事件桥（companion-ipc-bridge）。
 *
 * 背景：此前 App.tsx 在单个 210 行 useEffect 内直接挂载 10+ 个 companion:* 监听并手写状态更新，
 * 多次因闭包过期读到旧的 activeRoleId / activeSessionId 导致头像不刷新、主动消息不刷新。
 * 设计意图：将水合与订阅收口至独立桥接模块，全部回调通过 Zustand `getState()` 读取实时真相源，
 * 从结构上根治闭包过期，并统一返回单个清理函数供外壳卸载时退订。
 * 关键约束：不反向依赖 App.tsx 或任何 UI 页面组件；所有异步 IPC 均带异常兜底，不产生未捕获 Promise。
 */

import { useCompanionStore } from '../stores/companion-store'
import { useSessionStore } from '../stores/session-store'
import { useChatTurnStore } from '../stores/chat-turn-store'

interface CompanionBridgeToastFn {
  (
    message: string,
    variant?: 'info' | 'success' | 'warning' | 'error',
    opts?: { onClick?: () => void; onPresented?: () => void },
  ): void
}

export interface CompanionIpcBridgeDeps {
  toast: CompanionBridgeToastFn
  isViewingMoments: () => boolean
  navigateToChat: () => void
  navigateToWorld: (tab: 'moments' | 'culture' | 'keepsakes') => void
  onRoleSwitched?: (payload: {
    roleId: string
    reacquaint?: { title: string; body: string; toast: string }
  }) => void
}

let visualGeneration = 0
const attemptedRoleVisuals = new Set<string>()

/**
 * 按需加载单个非当前主角的头像与头图（如召唤子会话历史消息头像），并做请求去重。
 *
 * 背景：此前启动期在 hydrateCompanionState 中并发拉取全部 9 位配角的 getRoleVisuals（约 20MB Base64 PNG）
 * 并触发十余次 Zustand 重渲染，显著拖慢冷启动首屏与首次输入响应。
 * 设计意图：启动期只拉取配角名称映射，配角视觉资产推迟到真正需要渲染对应角色消息时再按需拉取一次。
 * 关键约束：依赖 attemptedRoleVisuals 去重，避免无头像角色在每次重渲染时重复打 IPC；切换世界/重启水合时重置。
 */
export function ensureRoleVisualsLoaded(roleId: string): void {
  const normalized = roleId.trim()
  if (!normalized || typeof window === 'undefined' || !window.electronAPI?.companion?.getRoleVisuals) return
  const state = useCompanionStore.getState()
  if (state.roleAvatars[normalized] || attemptedRoleVisuals.has(normalized)) return
  const generation = visualGeneration
  attemptedRoleVisuals.add(normalized)
  void window.electronAPI.companion.getRoleVisuals(normalized).then((visuals) => {
    if (generation !== visualGeneration) return
    const store = useCompanionStore.getState()
    if (visuals?.avatarDataUrl) store.setRoleAvatar(normalized, visuals.avatarDataUrl)
    if (visuals?.bannerDataUrl) store.setRoleBanner(normalized, visuals.bannerDataUrl)
  }).catch(() => {
    if (generation === visualGeneration) attemptedRoleVisuals.delete(normalized)
  })
}

export function resetRoleVisualsPrefetchForTesting(): void {
  attemptedRoleVisuals.clear()
}

/**
 * 启动期或关设置后水合伙伴基础态（当前主角、主角名册、配角姓名映射）。
 */
export function hydrateCompanionState(): void {
  if (typeof window === 'undefined' || !window.electronAPI?.companion) return
  const companionApi = window.electronAPI.companion
  const store = useCompanionStore.getState()
  const generation = visualGeneration
  attemptedRoleVisuals.clear()

  void companionApi.getActive().then((p) => {
    if (generation === visualGeneration) store.applyActiveRole(p)
  }).catch(() => {})

  refreshRoster(generation)
}

function refreshRoster(generation: number): void {
  const companionApi = window.electronAPI.companion
  void companionApi.listProtagonists?.().then((list) => {
    if (generation === visualGeneration) useCompanionStore.getState().applyProtagonists(list)
  }).catch(() => {})

  void companionApi.getRoster?.().then((data) => {
    if (generation !== visualGeneration) return
    const map: Record<string, string> = {}
    for (const c of data.cast) {
      map[c.id] = c.name
    }
    useCompanionStore.getState().mergeRoleNames(map)
  }).catch(() => { /* 旧 preload 无 getRoster */ })
}

/**
 * 挂载全部伙伴全局推送事件监听，返回统一退订函数。
 */
export function mountCompanionIpcBridge(deps: CompanionIpcBridgeDeps): () => void {
  if (typeof window === 'undefined' || !window.electronAPI?.companion) {
    return () => {}
  }
  const companionApi = window.electronAPI.companion
  const sessionApi = window.electronAPI.session

  const unsubRoleChanged = companionApi.onRoleChanged?.((payload) => {
    // 不同世界可复用角色 ID。先使旧请求失效，再清空已加载图片和请求标记，否则迟到的图片会覆盖新世界。
    const generation = ++visualGeneration
    attemptedRoleVisuals.clear()
    useCompanionStore.setState({
      roleAvatars: {}, roleBanners: {}, companionAvatar: null, companionBanner: null,
      protagonistNames: {}, protagonistList: [],
    })
    refreshRoster(generation)
    void companionApi.getActive().then((p) => {
      if (generation !== visualGeneration) return
      useCompanionStore.getState().applyActiveRole(p)
      const sid = useSessionStore.getState().activeSessionId
      if (sid && sessionApi?.get) {
        void sessionApi.get(sid).then((s) => {
          const turn = useChatTurnStore.getState()
          if (s && useSessionStore.getState().activeSessionId === sid && !turn.isStreaming && turn.streamingSessionId !== sid) {
            turn.setMessages(s.messages)
          }
        }).catch(() => {})
      }
    }).catch(() => {})
    deps.onRoleSwitched?.(payload)
  })

  const unsubVisuals = companionApi.onVisualsUpdated?.((visuals) => {
    useCompanionStore.getState().applyRoleVisuals(visuals)
  })

  const unsubMilestone = companionApi.onMilestone?.((payload) => {
    if (payload.toast) deps.toast(payload.toast, 'info')
  })

  const unsubMomentTip = companionApi.onMomentTip?.((payload) => {
    if (payload.toast) {
      if (!deps.isViewingMoments()) {
        useCompanionStore.getState().incrementUnreadMoments(payload.published || 1)
      }
      deps.toast(payload.toast, 'info', {
        onClick: () => deps.navigateToWorld('moments'),
      })
    }
  })

  const unsubMomentUpdated = companionApi.onMomentUpdated?.((payload) => {
    if (payload.reply) {
      if (!deps.isViewingMoments()) {
        useCompanionStore.getState().incrementUnreadMoments(1)
      }
      deps.toast(`${payload.reply.actorName} 回复了评论：“${payload.reply.text}”`, 'info', {
        onClick: () => deps.navigateToWorld('moments'),
      })
    }
  })

  const unsubLifeResonance = companionApi.onLifeResonanceCreated?.((payload) => {
    if (payload.message) {
      deps.toast(payload.message, 'info', {
        onClick: () => deps.navigateToWorld(payload.resonance.kind === 'culture_wish' ? 'culture' : 'moments'),
      })
    }
  })

  const unsubResonanceCompleted = companionApi.onResonanceCompleted?.((payload) => {
    if (payload.message) {
      deps.toast(payload.message, 'info', {
        onClick: () => deps.navigateToWorld('culture'),
      })
    }
  })

  const unsubGreeting = companionApi.onProactiveGreeting?.((payload) => {
    if (payload.toast) {
      deps.toast(payload.toast, 'info', {
        onPresented: () => {
          void companionApi.acknowledgeProactiveGreeting?.({
            attemptId: payload.attemptId,
            receiptToken: payload.receiptToken,
          }).catch(() => console.warn('[Companion] 问候呈现记录未保存'))
        },
        onClick: () => {
          if (payload.sessionId) {
            deps.navigateToChat()
            void useSessionStore.getState().switchSession(payload.sessionId)
          }
        },
      })
      if (payload.sessionId && useSessionStore.getState().activeSessionId === payload.sessionId && sessionApi?.get) {
        void sessionApi.get(payload.sessionId).then((s) => {
          const turn = useChatTurnStore.getState()
          if (s && useSessionStore.getState().activeSessionId === payload.sessionId && !turn.isStreaming && turn.streamingSessionId !== payload.sessionId) {
            turn.setMessages(s.messages)
          }
        }).catch(() => {})
      }
    }
  })

  const unsubSpontaneousImpulse = companionApi.onSpontaneousImpulse?.((payload) => {
    if (payload.toastMessage) {
      deps.toast(payload.toastMessage, 'info', {
        onClick: () => {
          if (payload.sessionId) {
            deps.navigateToChat()
            void useSessionStore.getState().switchSession(payload.sessionId)
          }
        },
      })
    }
    if (payload.sessionId && useSessionStore.getState().activeSessionId === payload.sessionId && sessionApi?.get) {
      void sessionApi.get(payload.sessionId).then((s) => {
        if (s && useSessionStore.getState().activeSessionId === payload.sessionId) {
          useChatTurnStore.getState().setMessages(s.messages)
        }
      }).catch(() => {})
    }
  })

  const unsubKeepsakeGifted = companionApi.onKeepsakeGifted?.((payload) => {
    if (payload.toastTitle) {
      deps.toast(`🎁 ${payload.toastTitle}：${payload.keepsake.name}`, 'info', {
        onClick: () => deps.navigateToWorld('keepsakes'),
      })
    }
  })

  return () => {
    unsubRoleChanged?.()
    unsubVisuals?.()
    unsubMilestone?.()
    unsubMomentTip?.()
    unsubMomentUpdated?.()
    unsubLifeResonance?.()
    unsubResonanceCompleted?.()
    unsubGreeting?.()
    unsubSpontaneousImpulse?.()
    unsubKeepsakeGifted?.()
  }
}
