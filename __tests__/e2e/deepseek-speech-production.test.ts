/**
 * DeepSeek 语音输入与伙伴朗读正式界面（步骤 2）端到端交互验收测试。
 *
 * 覆盖：
 * - 明暗双主题（porcelain-blue / yao-stone）× 宽窄视口（1280×860 宽屏 / 720×860 窄屏）零横向溢出；
 * - 正式「设置 → 模型 → 语音」空态引导（无官方连接禁用云端开关、保留系统朗读）；
 * - 正式设置完整授权与持久化：首次启用默认「边说边转」且可选「结束后转写」、整段与分段独立授权、遮罩禁关与 Esc 仅关弹窗不退出设置、
 *   DeepSeek 朗读按需展开、试听流式 PCM 播放与停止、新回复自动朗读持续计费授权、高级折叠（官方连接/伙伴音色覆盖/撤销授权）；
 * - 正式 Chat（App.tsx + ChatComposer + 消息喇叭）：
 *   - 「边说边转」驱动真实 SpeechRecorder + LocalVadAudioSegmenter + SpeechDictationController，验证预览与手动编辑/附件分离、
 *     取消仅清预览、完成合并一次、429 部分失败停传保留已识别可插入、切会话立即停录并禁止跨会话插入；
 *   - 「结束后转写」整段模式回归：无实时预览、录音期不上传、完成进入「转写中…」后无损合并；
 *   - 切换聊天模型不改变语音连接；
 *   - 复用消息喇叭按钮：DeepSeek 朗读应用伙伴音色覆盖、点击停止、录播互斥；
 *   - 前台流式自动朗读：仅朗读可见正文，跳过思考事件 / `<think>` / 代码块，点击停止或切会话立刻中断；
 *   - 撤销授权后回退免费系统朗读（window.speechSynthesis 回归）且隐藏麦克风入口。
 *
 * 约束：全部使用受控 electronAPI + 合成内存 AudioContext/MediaDevices 桩，零真实硬件、零网络请求、零付费调用。
 */

import { expect, test, type Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'

const SCREENSHOT_DIR = process.env.SPEECH_PROD_SCREENSHOT_DIR || 'var/verification/speech-prod'

interface StubOptions {
  theme: 'porcelain-blue' | 'yao-stone'
  hasOfficialConnection: boolean
}

async function installFormalSpeechStub(page: Page, options: StubOptions) {
  await page.addInitScript((opts: StubOptions) => {
    localStorage.setItem('theme', opts.theme)

    const officialConnection = {
      id: 'conn-ds-official',
      name: 'DeepSeek 官方',
      source: 'official',
      presetId: 'deepseek',
      provider: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: '',
      hasApiKey: true,
      model: 'deepseek-chat',
      models: [{ id: 'deepseek-chat', enabled: true }],
      enabled: true,
    }
    const openaiConnection = {
      id: 'conn-openai',
      name: 'OpenAI 主连接',
      source: 'official',
      presetId: 'openai',
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: '',
      hasApiKey: true,
      model: 'gpt-4o',
      models: [
        { id: 'gpt-4o', enabled: true },
        { id: 'gpt-4o-mini', enabled: true },
      ],
      enabled: true,
    }

    const initialConnections = opts.hasOfficialConnection
      ? [openaiConnection, officialConnection]
      : [openaiConnection]

    const store: Record<string, string> = {
      llmConnectionReady: 'true',
      llmTemperature: '0.7',
      llmTopP: '1',
      llmMaxTokens: '',
      activeRoleId: 'lin',
      executionMode: 'auto',
      userExpertiseLevel: 'auto',
      companionMomentTipsMuted: 'false',
      companionMomentTipsQuietStart: '22',
      companionMomentTipsQuietEnd: '8',
      companionMomentTipsMaxPerDay: '3',
      companionMomentCadence: 'regular',
      companionMomentVisibility: 'ai',
      companionChatBackdropEnabled: 'true',
      companionChatBackdropOpacity: '12',
      companionMomentMaxPerDay: '1',
      companionMomentCooldownMinutes: '720',
      companionMomentPostingQuietStart: '23',
      companionMomentPostingQuietEnd: '8',
      companionMomentImagePolicy: 'never',
      companionMomentImageMaxPerDay: '1',
      companionMomentInteractionPolicy: 'occasional',
      companionProactiveGreetingEnabled: 'false',
      sessionTokenBudget: '0',
      dailyTokenBudget: '0',
      permissionRules: '[]',
      developerMode: 'false',
      appIconTooltip: '',
      closeToTray: 'true',
      autoStartOnLogin: 'false',
      sendShortcut: 'enter',
      globalWakeShortcut: 'CommandOrControl+Shift+A',
      customShortcuts: '{}',
      appHealthMonitoringEnabled: 'true',
      appHealthProactiveTipsEnabled: 'true',
      modelConnections: JSON.stringify(initialConnections),
      modelRoutes: JSON.stringify([
        { purpose: 'primary', connectionId: 'conn-openai', model: 'gpt-4o', enabled: true },
        { purpose: 'primary', connectionId: 'conn-openai', model: 'gpt-4o-mini', enabled: true },
      ]),
      webSearchProvider: 'deepseek',
      webSearchApiKeyConfigured: 'false',
      mcpServers: '[]',
      speechConnectionId: opts.hasOfficialConnection ? 'conn-ds-official' : '',
      speechInputEnabled: 'false',
      speechInputMode: 'segmented',
      speechInputCloudConsent: 'false',
      speechInputSegmentedConsent: 'false',
      speechTtsMode: 'system',
      speechTtsCloudConsent: 'false',
      speechAutoReadEnabled: 'false',
      speechAutoReadConsent: 'false',
      speechDefaultVoice: 'stella',
      speechVoiceByRole: '{}',
    }

    const sessions = [
      {
        id: 'sess-a',
        title: '今晚安排讨论',
        createdAt: Date.now() - 60_000,
        updatedAt: Date.now() - 10_000,
        messageCount: 2,
        roleId: 'lin',
        sessionKind: 'main',
        messages: [
          { id: 'msg-u-1', role: 'user', content: '帮我整理今晚安排', timestamp: Date.now() - 50_000 },
          { id: 'msg-a-1', role: 'assistant', content: '下午的风很轻，先把今天晚上的安排理顺，累了就早点休息。', timestamp: Date.now() - 40_000 },
        ],
      },
      {
        id: 'sess-b',
        title: '周末计划',
        createdAt: Date.now() - 120_000,
        updatedAt: Date.now() - 80_000,
        messageCount: 2,
        roleId: 'lin',
        sessionKind: 'main',
        messages: [
          { id: 'msg-u-2', role: 'user', content: '周末去哪逛逛', timestamp: Date.now() - 90_000 },
          { id: 'msg-a-2', role: 'assistant', content: '周末可以去河边老街转一圈。', timestamp: Date.now() - 85_000 },
        ],
      },
    ]

    const logs = {
      asrCalls: [] as Array<{ sessionId: string; mode?: string; segmentIndex?: number; bytes: number }>,
      ttsCalls: [] as Array<{ taskId: string; sessionId: string; text: string; voiceId?: string; purpose: string }>,
      cancelCalls: [] as Array<Record<string, unknown>>,
      systemSpeakCalls: [] as string[],
      systemCancelCount: 0,
      externalFetchCount: 0,
    }

    const segmentTranscripts = [
      '第一句确认好时间，',
      '第二句记得带上伞，',
      '第三句到家再联系。',
    ]
    let nextAsrShouldRateLimit = false
    let holdWholeAsrResolver: (() => void) | null = null
    let holdWholeAsr = false

    const ttsListeners = new Set<(ev: Record<string, unknown>) => void>()
    const chatListeners = new Set<(ev: Record<string, unknown>) => void>()

    // 合成 AudioContext 与 MediaDevices：支持真实 SpeechRecorder 注入 PCM 与 Web Audio 流式 PCM 播放
    let activeProcessorCallback: ((ev: { inputBuffer: { getChannelData: (ch: number) => Float32Array } }) => void) | null = null
    let activeAudioSourceTimers: ReturnType<typeof setTimeout>[] = []

    const MockAudioContext = class {
      sampleRate = 16_000
      currentTime = 0
      destination = {}
      createMediaStreamSource() {
        return { connect: () => {}, disconnect: () => {} }
      }
      createScriptProcessor() {
        const node = {
          onaudioprocess: null as ((ev: { inputBuffer: { getChannelData: (ch: number) => Float32Array } }) => void) | null,
          connect: () => {
            // Delay capture binding until onaudioprocess is assigned
            queueMicrotask(() => {
              if (node.onaudioprocess) activeProcessorCallback = node.onaudioprocess
            })
          },
          disconnect: () => {
            if (activeProcessorCallback === node.onaudioprocess) activeProcessorCallback = null
          },
        }
        return node
      }
      createGain() {
        return { gain: { value: 0 }, connect: () => {}, disconnect: () => {} }
      }
      createBuffer(_channels: number, length: number, sampleRate: number) {
        const data = new Float32Array(length)
        return {
          duration: length / sampleRate,
          copyToChannel: (src: Float32Array) => { data.set(src.subarray(0, length)) },
        }
      }
      createBufferSource() {
        const src: {
          buffer: { duration: number } | null
          onended: (() => void) | null
          connect: () => void
          disconnect: () => void
          start: () => void
          stop: () => void
        } = {
          buffer: null,
          onended: null,
          connect: () => {},
          disconnect: () => {},
          start: () => {
            const t = setTimeout(() => {
              src.onended?.()
            }, 900)
            activeAudioSourceTimers.push(t)
          },
          stop: () => {
            for (const t of activeAudioSourceTimers) clearTimeout(t)
            activeAudioSourceTimers = []
          },
        }
        return src
      }
      async close() {
        for (const t of activeAudioSourceTimers) clearTimeout(t)
        activeAudioSourceTimers = []
      }
    }

    const w = window as unknown as Record<string, unknown>
    w.AudioContext = MockAudioContext
    w.__speechProdLogs = logs
    w.__setNextAsrRateLimit = (flag: boolean) => { nextAsrShouldRateLimit = flag }
    w.__setHoldWholeAsr = (flag: boolean) => { holdWholeAsr = flag }
    w.__releaseWholeAsr = () => {
      const fn = holdWholeAsrResolver
      holdWholeAsrResolver = null
      fn?.()
    }
    w.__pushSyntheticPcm = (kind: 'sentence' | 'whole-sample') => {
      if (!activeProcessorCallback) throw new Error('Recorder ScriptProcessor not active')
      const sr = 16_000
      const emit = (arr: Float32Array) => {
        activeProcessorCallback?.({ inputBuffer: { getChannelData: () => arr } })
      }
      const makeTone = (ms: number) => {
        const n = Math.round((sr * ms) / 1000)
        const out = new Float32Array(n)
        for (let i = 0; i < n; i += 1) out[i] = Math.sin((2 * Math.PI * 440 * i) / sr) * 0.3
        return out
      }
      const makeSilence = (ms: number) => new Float32Array(Math.round((sr * ms) / 1000))
      if (kind === 'sentence') {
        emit(makeTone(420))
        emit(makeSilence(680))
      } else {
        emit(makeTone(450))
      }
    }

    const mediaDevicesObj = {
      getUserMedia: async () => {
        const track = {
          stop: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
        }
        return {
          getAudioTracks: () => [track],
          getTracks: () => [track],
        }
      },
    }
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: mediaDevicesObj,
    })

    // 拦截外部网络请求
    const origFetch = window.fetch.bind(window)
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.startsWith('http://') || url.startsWith('https://')) {
        const parsed = new URL(url)
        if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
          logs.externalFetchCount += 1
          return Promise.reject(new Error('No external network in E2E'))
        }
      }
      return origFetch(input, init)
    }

    // 模拟系统朗读（验证回退免费系统朗读）
    class MockUtterance {
      text: string
      lang = 'zh-CN'
      rate = 1
      onend: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor(text: string) { this.text = text }
    }
    w.SpeechSynthesisUtterance = MockUtterance
    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      value: {
        speak: (u: { text: string; onend?: (() => void) | null }) => {
          logs.systemSpeakCalls.push(u.text)
          setTimeout(() => { u.onend?.() }, 120)
        },
        cancel: () => {
          logs.systemCancelCount += 1
        },
      },
    })

    const buildSpeechStatus = () => {
      let parsedConns: Array<{ id: string; name: string; source?: string; baseUrl?: string; enabled?: boolean; hasApiKey?: boolean }> = []
      try { parsedConns = JSON.parse(store.modelConnections || '[]') } catch { parsedConns = [] }
      const officialConnections = parsedConns
        .filter((c) => c.enabled !== false && c.source === 'official' && typeof c.baseUrl === 'string' && c.baseUrl.startsWith('https://api.deepseek.com') && c.hasApiKey)
        .map((c) => ({ id: c.id, name: c.name, baseUrl: c.baseUrl!, hasApiKey: true }))
      const selected = officialConnections.find((c) => c.id === store.speechConnectionId) ?? officialConnections[0]
      let voiceByRole: Record<string, 'stella' | 'tide'> = {}
      try { voiceByRole = JSON.parse(store.speechVoiceByRole || '{}') } catch { voiceByRole = {} }
      return {
        ready: Boolean(selected),
        connectionId: selected?.id ?? '',
        connectionName: selected?.name ?? '',
        officialConnections,
        reason: selected ? undefined : 'unselected',
        inputEnabled: store.speechInputEnabled === 'true',
        inputMode: store.speechInputMode === 'whole' ? 'whole' : 'segmented',
        inputCloudConsent: store.speechInputCloudConsent === 'true',
        inputSegmentedConsent: store.speechInputSegmentedConsent === 'true',
        ttsMode: (store.speechTtsMode || 'system') as 'system' | 'deepseek' | 'off',
        ttsCloudConsent: store.speechTtsCloudConsent === 'true',
        autoReadEnabled: store.speechAutoReadEnabled === 'true',
        autoReadConsent: store.speechAutoReadConsent === 'true',
        defaultVoice: store.speechDefaultVoice === 'tide' ? 'tide' : 'stella',
        voiceByRole,
      }
    }

    const noop = () => {}
    const pcmChunk = new Uint8Array(4800) // 100ms 24kHz 16-bit mono PCM

    w.electronAPI = {
      settings: {
        get: async () => ({ ...store }),
        set: async (key: string, value: string) => { store[key] = value },
        syncNativeTheme: async () => ({ ok: true }),
        getAppIconStatus: async () => ({ isCustom: false, sourceLabel: '小林', dataUrl: null, tooltip: 'OpenMigo' }),
        getRuntimeSummary: async () => ({ appVersion: '0.1.12', isPackaged: false, dataDir: '示例路径', dailyUsed: 0 }),
        openDataDir: async () => ({ ok: true }),
        pickAppIcon: async () => ({ ok: true, cancelled: true }),
        resetAppIcon: async () => ({ ok: true }),
        testConnection: async () => ({ ok: true, model: 'gpt-4o', ms: 30 }),
        fetchModels: async () => ({ ok: true, models: ['gpt-4o', 'deepseek-chat'] }),
        saveModelConfiguration: async ({ connections, routes }: { connections: string; routes: string }) => {
          store.modelConnections = connections
          store.modelRoutes = routes
        },
        testWebSearch: async () => ({ ok: true, provider: 'deepseek', keyless: true, resultCount: 2, ms: 20 }),
      },
      speech: {
        getStatus: async () => buildSpeechStatus(),
        getMicPermission: async () => ({ platform: 'win32', status: 'granted', canRequest: true }),
        prepareMicCapture: async () => ({ platform: 'win32', status: 'granted', canRequest: true, armed: true }),
        asr: async (req: { taskId: string; sessionId: string; wavBytes: Uint8Array; mode?: string; segmentIndex?: number; roleId?: string; recordingId?: string }) => {
          logs.asrCalls.push({
            sessionId: req.sessionId,
            mode: req.mode,
            segmentIndex: req.segmentIndex,
            bytes: req.wavBytes?.byteLength ?? 0,
          })
          if (req.mode === 'whole' && holdWholeAsr) {
            await new Promise<void>((resolve) => { holdWholeAsrResolver = resolve })
          }
          if (nextAsrShouldRateLimit) {
            nextAsrShouldRateLimit = false
            return {
              ok: false,
              taskId: req.taskId,
              sessionId: req.sessionId,
              mode: req.mode,
              segmentIndex: req.segmentIndex,
              code: 'RATE_LIMITED',
              error: '语音服务较忙，请稍后重试。',
              retryable: true,
            }
          }
          const text = req.mode === 'whole'
            ? '整段录音已转写完成。'
            : segmentTranscripts[(req.segmentIndex ?? 0) % segmentTranscripts.length]
          return {
            ok: true,
            taskId: req.taskId,
            sessionId: req.sessionId,
            mode: req.mode,
            roleId: req.roleId,
            recordingId: req.recordingId,
            segmentIndex: req.segmentIndex,
            text,
            durationSec: 1.1,
            ms: 25,
          }
        },
        tts: async (req: { taskId: string; sessionId: string; text: string; voiceId?: string; purpose: string }) => {
          logs.ttsCalls.push({
            taskId: req.taskId,
            sessionId: req.sessionId,
            text: req.text,
            voiceId: req.voiceId,
            purpose: req.purpose,
          })
          for (const listener of [...ttsListeners]) {
            listener({
              type: 'chunk',
              taskId: req.taskId,
              sessionId: req.sessionId,
              seq: 0,
              audioBytes: pcmChunk,
              mimeType: 'audio/pcm',
              sampleRate: 24_000,
              channels: 1,
              bitsPerSample: 16,
            })
            listener({
              type: 'done',
              taskId: req.taskId,
              sessionId: req.sessionId,
              totalBytes: pcmChunk.byteLength,
              mimeType: 'audio/pcm',
              sampleRate: 24_000,
              channels: 1,
              bitsPerSample: 16,
            })
          }
          return {
            ok: true,
            taskId: req.taskId,
            sessionId: req.sessionId,
            voiceId: req.voiceId === 'tide' ? 'tide' : 'stella',
            format: 'pcm',
            mimeType: 'audio/pcm',
            sampleRate: 24_000,
            channels: 1,
            bitsPerSample: 16,
            totalBytes: pcmChunk.byteLength,
            ms: 20,
          }
        },
        cancel: async (input?: Record<string, unknown>) => {
          logs.cancelCalls.push(input ?? {})
          return { ok: true, cancelledTaskIds: [] }
        },
        onTtsEvent: (cb: (ev: Record<string, unknown>) => void) => {
          ttsListeners.add(cb)
          return () => { ttsListeners.delete(cb) }
        },
      },
      companion: {
        listProtagonists: async () => [
          { id: 'lin', name: '小林', description: '安静细心的日常伙伴' },
          { id: 'hang', name: '小航', description: '条理清晰的伙伴' },
        ],
        getActive: async () => ({ id: 'lin', name: '小林', description: '安静细心的日常伙伴', themeColor: '#D97706' }),
        listUniverses: async () => [{ id: 'u1', title: '日常世界', version: 1, defaultProtagonistId: 'lin', active: true }],
        claimFirstContact: async () => false,
        getFirstContact: async () => null,
        getVisuals: async () => ({ avatarDataUrl: null, sceneDataUrl: null }),
        getRoster: async () => ({ cast: [] }),
        getContacts: async () => ({ roleId: 'lin', people: [], relations: [], experiences: [] }),
        getAssets: async () => ({ roleId: 'lin', items: [] }),
        getMoments: async () => ({ roleId: 'lin', items: [] }),
        getTodayTimeline: async () => ({ roleId: 'lin', theme: '', currentSlotIndex: 0, slots: [] }),
        catchupStatus: async () => ({ roleId: 'lin', presence: '' }),
        onTimelineUpdated: () => noop,
        onRoleChanged: () => noop,
        onStatusChanged: () => noop,
        onMomentsUpdated: () => noop,
        onMomentUpdated: () => noop,
        onAssetUpdated: () => noop,
        onVisualsUpdated: () => noop,
        onProactiveGreeting: () => noop,
        onMoodChanged: () => noop,
        onProactiveReminder: () => noop,
      },
      session: {
        list: async () => sessions.map(({ messages: _m, ...summary }) => summary),
        get: async (sid: string) => {
          const found = sessions.find((s) => s.id === sid)
          return found ? { ...found, messages: [...found.messages] } : null
        },
        create: async () => {
          const created = {
            id: `sess-${Date.now()}`,
            title: '新对话',
            createdAt: Date.now(),
            updatedAt: Date.now(),
            messageCount: 0,
            roleId: 'lin',
            sessionKind: 'main',
            messages: [],
          }
          sessions.unshift(created)
          return created
        },
        delete: async () => ({ success: true }),
        rename: async () => ({ success: true }),
        deleteMessage: async () => ({ success: true }),
        getMessages: async (sid: string) => sessions.find((s) => s.id === sid)?.messages ?? [],
        onFileChange: () => noop,
        listFileChanges: async () => [],
        getFileChangeDiff: async () => ({ diff: '' }),
        clearFileChanges: async () => ({ success: true }),
      },
      chat: {
        send: async (sid: string, userMessage: { id: string; content: string }) => {
          const sess = sessions.find((s) => s.id === sid)
          if (sess) sess.messages.push({ id: userMessage.id, role: 'user', content: userMessage.content, timestamp: Date.now() })
          const replyText = '<think>隐藏推理不应朗读。</think>今天晚上的风很柔和，适合出门散步。```ts\nconst skipCode = 1\n```回来后再一起对一下明天的计划。'
          setTimeout(() => {
            for (const cb of [...chatListeners]) {
              cb({ type: 'thinking', content: '独立思考事件不应朗读。', sessionId: sid })
              cb({ type: 'text', content: '<think>隐藏推理不应朗读。</think>今天晚上的风很柔和，适合出门散步。', sessionId: sid })
            }
          }, 40)
          setTimeout(() => {
            for (const cb of [...chatListeners]) {
              cb({ type: 'text', content: '```ts\nconst skipCode = 1\n```回来后再一起对一下明天的计划。', sessionId: sid })
            }
          }, 120)
          setTimeout(() => {
            if (sess) {
              sess.messages.push({ id: `msg-a-live-${Date.now()}`, role: 'assistant', content: replyText, timestamp: Date.now() })
            }
            for (const cb of [...chatListeners]) {
              cb({ type: 'done', sessionId: sid })
            }
          }, 220)
        },
        abort: async () => {},
        parseAttachment: async () => ({ ok: true, text: '附件内容', truncated: false }),
        onEvent: (cb: (ev: Record<string, unknown>) => void) => {
          chatListeners.add(cb)
          return () => { chatListeners.delete(cb) }
        },
        onConfirmRequest: () => noop,
        confirmResponse: () => {},
      },
      project: { get: async () => null, list: async () => [] },
      tasks: { sync: async () => ({ active: [], pendingNotify: [] }), onEvent: () => noop },
      memory: { list: async () => [] },
      skills: { list: async () => [], reload: async () => ({ success: true }), get: async () => '', setEnabled: async () => ({ success: true, enabled: true }) },
      mcp: { status: async () => [], listTools: async () => [], onStatusChanged: () => noop, cancelLogin: async () => ({ ok: true }) },
      data: {
        getStorageOverview: async () => ({ databaseBytes: 1000, cleanableBytes: 0, updatedAt: Date.now(), categories: [] }),
        clearStorageCache: async () => ({ ok: true, clearedCategories: [], deletedRows: 0, freedBytes: 0, databaseBytesAfter: 1000 }),
        export: async () => ({ success: false, error: 'cancelled' }),
        import: async () => ({ success: false, error: 'cancelled' }),
      },
      health: {
        getSummary: async () => ({}),
        clearSamples: async () => ({ ok: true }),
        onProactiveReminder: () => noop,
      },
      updater: {
        check: async () => ({ available: false }),
        download: async () => {},
        install: async () => {},
        onAvailable: () => noop,
        onProgress: () => noop,
        onDownloaded: () => noop,
      },
      confirm: { markReady: async () => ({ ok: true }), onRequest: () => noop, respond: async () => ({ ok: true }) },
      debug: { tools: async () => [] },
    }
  }, options)
}

async function openFormalModelSettings(page: Page, width: number) {
  await page.getByTestId('navigation-rail').getByRole('button', { name: '设置', exact: true }).click()
  const panel = page.getByTestId('settings-panel')
  await expect(panel).toBeVisible()
  if (width >= 768) {
    await panel.getByTestId('settings-nav-model').click()
  } else {
    await panel.getByTestId('settings-mobile-nav').getByRole('tab').nth(2).click()
  }
  await expect(panel.getByTestId('speech-settings-card')).toBeVisible()
  return panel
}

async function closeFormalSettings(page: Page, width: number) {
  const panel = page.getByTestId('settings-panel')
  await panel.getByTestId(width >= 768 ? 'settings-back' : 'settings-back-mobile').click()
  await expect(panel).toHaveCount(0)
}

async function selectFormalSession(page: Page, title: string, collapseAfter = false) {
  await page.mouse.move(500, 500)
  const railCard = page.getByTestId('rail-companion-card')
  if (await railCard.isVisible().catch(() => false)) {
    await page.keyboard.press('Escape')
  }
  const openSidebarBtn = page.getByRole('button', { name: '展开侧栏' })
  if (await openSidebarBtn.isVisible().catch(() => false)) {
    await openSidebarBtn.click()
  }
  const item = page.locator('aside').getByText(title, { exact: true }).first()
  await expect(item).toBeVisible()
  await item.click()
  if (collapseAfter) {
    const collapseBtn = page.getByRole('button', { name: '收起侧栏' })
    if (await collapseBtn.isVisible().catch(() => false)) {
      await collapseBtn.click()
    }
  }
}

async function saveShot(page: Page, fileName: string) {
  if (!SCREENSHOT_DIR) return
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true })
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, fileName), fullPage: false, animations: 'disabled' })
}

test('正式设置空态：无 DeepSeek 官方连接时提供引导、禁用云端控件并保留系统朗读', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 })
  await installFormalSpeechStub(page, { theme: 'porcelain-blue', hasOfficialConnection: false })
  await page.goto('/')

  const panel = await openFormalModelSettings(page, 1280)
  await expect(panel.getByTestId('speech-empty-official-notice')).toBeVisible()
  await expect(panel.getByTestId('speech-input-switch')).toBeDisabled()
  const ttsGroup = panel.getByTestId('speech-settings-card').getByRole('group', { name: '伙伴朗读方式' })
  await expect(ttsGroup.getByRole('button', { name: '系统' })).toHaveAttribute('aria-pressed', 'true')
  await expect(ttsGroup.getByRole('button', { name: 'DeepSeek' })).toBeDisabled()
  await panel.getByTestId('speech-settings-card').scrollIntoViewIfNeeded()
  await saveShot(page, 'prod-porcelain-blue-wide-01-settings-empty.png')
})

for (const theme of ['porcelain-blue', 'yao-stone'] as const) {
  for (const viewport of [
    { name: 'wide', width: 1280, height: 860 },
    { name: 'narrow', width: 720, height: 860 },
  ] as const) {
    test(`正式设置与聊天全链路 ${theme} ${viewport.name}：双模式授权、听写保稿、朗读互斥、自动朗读与系统回退`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      await installFormalSpeechStub(page, { theme, hasOfficialConnection: true })
      await page.goto('/')

      // 1. 正式设置 → 模型 → 语音：默认态 + 独立授权（整段不能代替分段）+ 云端朗读 + 试听 + 自动朗读 + 伙伴覆盖
      const settingsPanel = await openFormalModelSettings(page, viewport.width)
      const speechCard = settingsPanel.getByTestId('speech-settings-card')
      const modal = page.getByTestId('speech-consent-modal')

      await expect(settingsPanel.getByTestId('speech-input-switch')).toHaveAttribute('aria-checked', 'false')
      await expect(settingsPanel.getByTestId('speech-cloud-options')).toHaveCount(0)

      // 首次启用：遮罩禁关，Esc 仅关弹窗不退出设置
      await settingsPanel.getByTestId('speech-input-switch').click()
      await expect(modal).toBeVisible()
      await expect(modal).toContainText('分段上传')
      await modal.click({ position: { x: 8, y: 8 } })
      await expect(modal).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(modal).toHaveCount(0)
      await expect(settingsPanel).toBeVisible()

      // 先授权「结束后转写」-> 再切「边说边转」必须再次独立确认
      await settingsPanel.getByTestId('speech-input-switch').click()
      await modal.getByRole('group', { name: '首次启用转写方式' }).getByRole('button', { name: '结束后转写' }).click()
      await modal.getByRole('button', { name: '开启整段转写' }).click()
      await expect(settingsPanel.getByTestId('speech-input-switch')).toHaveAttribute('aria-checked', 'true')
      const modeGroup = speechCard.getByRole('group', { name: '语音转写模式' })
      await expect(modeGroup.getByRole('button', { name: '结束后转写' })).toHaveAttribute('aria-pressed', 'true')

      await modeGroup.getByRole('button', { name: '边说边转' }).click()
      await expect(modal).toBeVisible()
      await expect(modal).toContainText('分段上传')
      await modal.getByRole('button', { name: '开启边说边转' }).click()
      await expect(modeGroup.getByRole('button', { name: '边说边转' })).toHaveAttribute('aria-pressed', 'true')

      // 启用 DeepSeek 朗读 + 试听 + 开启新回复自动朗读 + 高级设置伙伴音色覆盖
      const ttsGroup = speechCard.getByRole('group', { name: '伙伴朗读方式' })
      await ttsGroup.getByRole('button', { name: 'DeepSeek' }).click()
      await expect(modal).toBeVisible()
      await modal.getByRole('button', { name: '启用 DeepSeek 朗读' }).click()
      await expect(settingsPanel.getByTestId('speech-cloud-options')).toBeVisible()

      await settingsPanel.getByTestId('speech-audition-btn').click()
      await expect(settingsPanel.getByTestId('speech-audition-btn')).toContainText('停止')
      await settingsPanel.getByTestId('speech-audition-btn').click()
      await expect(settingsPanel.getByTestId('speech-audition-btn')).toContainText('试听')

      await settingsPanel.getByTestId('speech-autoread-switch').click()
      await expect(modal).toBeVisible()
      await expect(modal).toContainText('持续产生费用')
      await modal.getByRole('button', { name: '开启自动朗读' }).click()
      await expect(settingsPanel.getByTestId('speech-autoread-switch')).toHaveAttribute('aria-checked', 'true')

      const advanced = settingsPanel.getByTestId('speech-advanced-disclosure')
      await advanced.locator('summary').click()
      await expect(settingsPanel.getByTestId('speech-connection-select')).toHaveValue('conn-ds-official')
      await speechCard.getByRole('group', { name: '当前伙伴音色' }).getByRole('button', { name: '暗潮' }).click()
      await speechCard.scrollIntoViewIfNeeded()
      await saveShot(page, `prod-${theme}-${viewport.name}-02-settings-cloud-expanded.png`)

      // 无横向溢出检查（设置页）
      const settingsOverflow = await settingsPanel.getByTestId('settings-content').evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      }))
      expect(settingsOverflow.scrollWidth).toBeLessThanOrEqual(settingsOverflow.clientWidth + 2)

      // 2. 返回正式 Chat 并进入「今晚安排讨论」会话
      await closeFormalSettings(page, viewport.width)
      await selectFormalSession(page, '今晚安排讨论', viewport.width < 900)
      await expect(page.getByText('下午的风很轻，先把今天晚上的安排理顺')).toBeVisible()

      const textarea = page.getByRole('textbox', { name: '消息' })
      const micBtn = page.getByTestId('speech-record-start-btn')
      await expect(micBtn).toBeVisible()
      await expect(micBtn).toBeEnabled()

      // 3. 「边说边转」听写与手动草稿分离：实时预览 -> 手动改草稿 -> 取消只清预览 -> 完成无损合并
      await textarea.fill('已有草稿，')
      await micBtn.click()
      await expect(page.getByTestId('speech-recording-bar')).toBeVisible()
      await expect(page.getByTestId('speech-dictation-preview')).toBeVisible()
      await page.evaluate(() => (window as unknown as { __pushSyntheticPcm: (k: 'sentence' | 'whole-sample') => void }).__pushSyntheticPcm('sentence'))
      await expect(page.getByTestId('speech-dictation-preview-text')).toContainText('第一句确认好时间，')
      await textarea.fill('已有草稿，手动补充，')
      // 录音期间在草稿框按 Enter 不得误发送未完成草稿
      await textarea.press('Enter')
      await expect(page.getByTestId('speech-recording-bar')).toBeVisible()
      await expect(textarea).toHaveValue('已有草稿，手动补充，')
      await saveShot(page, `prod-${theme}-${viewport.name}-03-chat-dictation-live.png`)

      // 取消只清预览，保留手动补充
      await page.getByTestId('speech-record-cancel-btn').click()
      await expect(page.getByTestId('speech-dictation-preview')).toHaveCount(0)
      await expect(textarea).toHaveValue('已有草稿，手动补充，')

      // 再次录音说两句并点击完成 -> 合并一次
      await micBtn.click()
      await page.evaluate(() => (window as unknown as { __pushSyntheticPcm: (k: 'sentence' | 'whole-sample') => void }).__pushSyntheticPcm('sentence'))
      await expect(page.getByTestId('speech-dictation-preview-text')).toContainText('第一句确认好时间，')
      await page.evaluate(() => (window as unknown as { __pushSyntheticPcm: (k: 'sentence' | 'whole-sample') => void }).__pushSyntheticPcm('sentence'))
      await expect(page.getByTestId('speech-dictation-preview-text')).toContainText('第二句记得带上伞，')
      await page.getByTestId('speech-record-stop-btn').click()
      await expect(page.getByTestId('speech-dictation-preview')).toHaveCount(0)
      await expect(textarea).toHaveValue('已有草稿，手动补充，第一句确认好时间，第二句记得带上伞，')

      // 4. 部分失败恢复（429 限流）：停传保留已识别，可一键插入草稿
      await textarea.fill('重点：')
      await micBtn.click()
      await page.evaluate(() => (window as unknown as { __pushSyntheticPcm: (k: 'sentence' | 'whole-sample') => void }).__pushSyntheticPcm('sentence'))
      await expect(page.getByTestId('speech-dictation-preview-text')).toContainText('第一句确认好时间，')
      await page.evaluate(() => {
        const w = window as unknown as { __setNextAsrRateLimit: (f: boolean) => void; __pushSyntheticPcm: (k: 'sentence' | 'whole-sample') => void }
        w.__setNextAsrRateLimit(true)
        w.__pushSyntheticPcm('sentence')
      })
      await expect(page.getByTestId('speech-partial-failed-bar')).toBeVisible()
      await expect(page.getByTestId('speech-partial-failed-bar')).toContainText('服务较忙，已停止上传')
      await saveShot(page, `prod-${theme}-${viewport.name}-04-chat-partial-failed.png`)
      await page.getByTestId('speech-insert-partial-btn').click()
      await expect(textarea).toHaveValue('重点：第一句确认好时间，')

      // 5. 切会话立即中止听写并禁止跨会话插入
      await micBtn.click()
      await page.evaluate(() => (window as unknown as { __pushSyntheticPcm: (k: 'sentence' | 'whole-sample') => void }).__pushSyntheticPcm('sentence'))
      await expect(page.getByTestId('speech-dictation-preview-text')).toContainText('第一句确认好时间，')
      await selectFormalSession(page, '周末计划')
      await expect(page.getByTestId('speech-dictation-preview')).toHaveCount(0)
      await expect(textarea).toHaveValue('')
      await selectFormalSession(page, '今晚安排讨论', viewport.width < 900)
      await expect(page.getByText('下午的风很轻，先把今天晚上的安排理顺')).toBeVisible()

      // 6. 复用消息喇叭按钮：使用伙伴覆盖音色（暗潮 tide），支持点击停止与录播互斥
      const speakerBtn = page.getByTestId('chat-message-speaker-btn').last()
      await speakerBtn.click()
      await expect(page.getByTestId('speech-active-playback-indicator')).toBeVisible()
      await expect(page.getByTestId('speech-active-playback-indicator')).toContainText('暗潮')
      await saveShot(page, `prod-${theme}-${viewport.name}-05-chat-playback-active.png`)
      // 录播互斥：点击麦克风立刻停止朗读
      await micBtn.click()
      await expect(page.getByTestId('speech-active-playback-indicator')).toHaveCount(0)
      await page.getByTestId('speech-record-cancel-btn').click()

      // 7. 前台流式自动朗读：跳过 thinking / <think> / 代码块，只朗读可见正文
      const ttsCountBeforeAuto = await page.evaluate(() => (window as unknown as { __speechProdLogs: { ttsCalls: unknown[] } }).__speechProdLogs.ttsCalls.length)
      await textarea.fill('帮我安排一下今晚')
      await page.getByRole('button', { name: '发送', exact: true }).click()
      await expect(page.getByText('今天晚上的风很柔和，适合出门散步。')).toBeVisible()
      await expect.poll(async () => page.evaluate((before) => {
        const calls = (window as unknown as { __speechProdLogs: { ttsCalls: Array<{ text: string; purpose: string; voiceId?: string }> } }).__speechProdLogs.ttsCalls
        return calls.slice(before).filter((c) => c.purpose === 'auto').map((c) => c.text).join('')
      }, ttsCountBeforeAuto)).toContain('今天晚上的风很柔和')

      const autoTexts = await page.evaluate((before) => {
        const calls = (window as unknown as { __speechProdLogs: { ttsCalls: Array<{ text: string; purpose: string; voiceId?: string }> } }).__speechProdLogs.ttsCalls
        return calls.slice(before).filter((c) => c.purpose === 'auto').map((c) => c.text).join('')
      }, ttsCountBeforeAuto)
      expect(autoTexts).not.toContain('隐藏推理')
      expect(autoTexts).not.toContain('独立思考事件')
      expect(autoTexts).not.toContain('skipCode')
      await expect(page.getByTestId('speech-stop-autoread-btn')).toBeVisible()
      await page.getByTestId('speech-stop-autoread-btn').click()
      await expect(page.getByTestId('speech-active-playback-indicator')).toHaveCount(0)

      // 7b. 回归：新对话首轮发送（activeSessionId: null -> createdId）不误杀前台自动朗读
      const openSidebarBtn = page.getByRole('button', { name: '展开侧栏' })
      if (await openSidebarBtn.isVisible().catch(() => false)) await openSidebarBtn.click()
      await page.getByRole('button', { name: '新对话' }).first().click()
      const ttsCountBeforeNewTurn = await page.evaluate(() => (window as unknown as { __speechProdLogs: { ttsCalls: unknown[] } }).__speechProdLogs.ttsCalls.length)
      const welcomeInput = page.getByRole('textbox', { name: '消息' })
      await welcomeInput.fill('新对话首轮自动朗读回归')
      await page.getByRole('button', { name: '发送', exact: true }).click()
      await expect.poll(async () => page.evaluate((before) => {
        const calls = (window as unknown as { __speechProdLogs: { ttsCalls: Array<{ text: string; purpose: string }> } }).__speechProdLogs.ttsCalls
        return calls.slice(before).filter((c) => c.purpose === 'auto').map((c) => c.text).join('')
      }, ttsCountBeforeNewTurn)).toContain('今天晚上的风很柔和')
      await selectFormalSession(page, '今晚安排讨论', viewport.width < 900)

      // 8. 「结束后转写」整段模式回归与撤销授权回退免费系统朗读
      const settingsAgain = await openFormalModelSettings(page, viewport.width)
      await settingsAgain.getByTestId('speech-settings-card').getByRole('group', { name: '语音转写模式' }).getByRole('button', { name: '结束后转写' }).click()
      await closeFormalSettings(page, viewport.width)

      await textarea.fill('整段草稿，')
      await page.evaluate(() => (window as unknown as { __setHoldWholeAsr: (f: boolean) => void }).__setHoldWholeAsr(true))
      await micBtn.click()
      await expect(page.getByTestId('speech-dictation-preview')).toHaveCount(0)
      await page.evaluate(() => (window as unknown as { __pushSyntheticPcm: (k: 'sentence' | 'whole-sample') => void }).__pushSyntheticPcm('whole-sample'))
      await page.getByTestId('speech-record-stop-btn').click()
      await expect(page.getByTestId('speech-transcribing-bar')).toBeVisible()
      await page.evaluate(() => (window as unknown as { __releaseWholeAsr: () => void }).__releaseWholeAsr())
      await expect(textarea).toHaveValue('整段草稿，整段录音已转写完成。')

      // 撤销授权 -> 切回免费系统朗读，聊天麦克风消失，点喇叭走系统 speechSynthesis
      const settingsRevoke = await openFormalModelSettings(page, viewport.width)
      await settingsRevoke.getByTestId('speech-advanced-disclosure').locator('summary').click()
      await settingsRevoke.getByTestId('speech-revoke-consents').click()
      await expect(settingsRevoke.getByTestId('speech-input-switch')).toHaveAttribute('aria-checked', 'false')
      await expect(settingsRevoke.getByTestId('speech-cloud-options')).toHaveCount(0)
      await closeFormalSettings(page, viewport.width)

      await expect(page.getByTestId('speech-record-start-btn')).toHaveCount(0)
      await page.getByTestId('chat-message-speaker-btn').last().click()
      await expect.poll(async () => page.evaluate(() => (window as unknown as { __speechProdLogs: { systemSpeakCalls: string[] } }).__speechProdLogs.systemSpeakCalls.length)).toBeGreaterThan(0)

      // 确认全程零外网请求
      const extFetch = await page.evaluate(() => (window as unknown as { __speechProdLogs: { externalFetchCount: number } }).__speechProdLogs.externalFetchCount)
      expect(extFetch).toBe(0)
    })
  }
}
