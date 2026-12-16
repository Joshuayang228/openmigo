/**
 * 2026-12-17 前端渲染层竞态、ErrorBoundary 与热路径审计回归测试。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useChatTurnStore } from '../../src/stores/chat-turn-store'
import { useSessionStore } from '../../src/stores/session-store'
import { executeChatTurn } from '../../src/services/chat-send-service'
import { RootErrorBoundary } from '../../src/RootErrorBoundary'
import type { ChatMessage } from '../../src/shared/types'

describe('Frontend renderer races & ErrorBoundary regressions (2026-12-17)', () => {
  beforeEach(() => {
    useChatTurnStore.getState().resetChatTurnState()
    useChatTurnStore.setState({ bgStreamingSessionId: null, bgTurnToken: null, isSubmitting: false })
    useSessionStore.setState({ activeSessionId: null, sessions: [] })
  })

  it('resetChatTurnState clears confirmQueue, modeChangeNotice, and activeTurnToken', () => {
    useChatTurnStore.setState({
      confirmQueue: [{ sessionId: 's1', requestId: 'req-1', name: 'shell_exec', args: {} }],
      modeChangeNotice: 'mode switched',
      activeTurnToken: 'tok-1',
    })
    useChatTurnStore.getState().resetChatTurnState()
    const st = useChatTurnStore.getState()
    expect(st.confirmQueue).toEqual([])
    expect(st.modeChangeNotice).toBeNull()
    expect(st.activeTurnToken).toBeNull()
  })

  it('switchSession ignores stale session.get() and re-attaches when returning to bgStreamingSessionId', async () => {
    let resolveFirst!: (val: { messages: ChatMessage[] }) => void
    const firstPromise = new Promise<{ messages: ChatMessage[] }>((r) => { resolveFirst = r })
    const getMock = vi.fn()
      .mockReturnValueOnce(firstPromise)
      .mockResolvedValueOnce({ messages: [{ id: 'm-b', role: 'user', content: 'from B', timestamp: 2 }] })

    ;(globalThis as unknown as { window: unknown }).window = {
      electronAPI: { session: { get: getMock } },
    }

    const pA = useSessionStore.getState().switchSession('sess-A')
    const pB = useSessionStore.getState().switchSession('sess-B')
    await pB
    resolveFirst({ messages: [{ id: 'm-a-stale', role: 'user', content: 'stale A', timestamp: 1 }] })
    await pA

    expect(useSessionStore.getState().activeSessionId).toBe('sess-B')
    expect(useChatTurnStore.getState().messages.map((m) => m.id)).toEqual(['m-b'])

    // 切回后台仍在流式的会话 sess-A 时恢复 isStreaming 与 activeTurnToken
    useChatTurnStore.setState({ bgStreamingSessionId: 'sess-A', bgTurnToken: 'bg-tok-9' })
    await useSessionStore.getState().switchSession('sess-A')
    expect(useChatTurnStore.getState().isStreaming).toBe(true)
    expect(useChatTurnStore.getState().streamingSessionId).toBe('sess-A')
    expect(useChatTurnStore.getState().activeTurnToken).toBe('bg-tok-9')
  })

  it('executeChatTurn purges session confirmQueue on failure and never clobbers a newer turnToken', async () => {
    let rejectSend!: (err: Error) => void
    let emitConfirm: ((data: { sessionId: string; requestId: string; name: string; args: Record<string, unknown> }) => void) | null = null

    const turnPromise = executeChatTurn({
      sessionId: 'sess-1',
      activeRoleId: 'luffy',
      userMsg: { id: 'u1', role: 'user', content: 'hi', timestamp: 1 },
      previewTitle: 'hi',
      goalMode: false,
      genId: () => 'gen-1',
      onSessionCreated: vi.fn(),
      onReloadSessions: vi.fn(),
      api: {
        createSession: vi.fn(),
        getSession: vi.fn(),
        sendChat: () => new Promise((_, rej) => { rejectSend = rej }),
        onChatEvent: () => () => {},
        onConfirmRequest: (cb) => { emitConfirm = cb; return () => {} },
      },
    })

    emitConfirm?.({ sessionId: 'sess-1', requestId: 'r1', name: 'shell_exec', args: {} })
    expect(useChatTurnStore.getState().confirmQueue).toHaveLength(1)

    // 模拟已被更新一轮接管（新 activeTurnToken）
    useChatTurnStore.setState({ activeTurnToken: 'newer-token', isStreaming: true, streamingSessionId: 'sess-1' })
    rejectSend(new Error('rejected'))
    await turnPromise

    // 失败的旧轮次会清理本会话残留 confirm，但不会把新轮次的 isStreaming 关掉
    expect(useChatTurnStore.getState().confirmQueue).toEqual([])
    expect(useChatTurnStore.getState().isStreaming).toBe(true)
    expect(useChatTurnStore.getState().activeTurnToken).toBe('newer-token')
  })

  it('RootErrorBoundary.getDerivedStateFromError enters fallback error state', () => {
    expect(RootErrorBoundary.getDerivedStateFromError()).toEqual({ hasError: true })
  })
})
