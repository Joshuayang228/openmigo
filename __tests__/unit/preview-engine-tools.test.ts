import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import sharp from 'sharp'
import { builtinTools, getBuiltinToolSource } from '../../electron/main/tools/builtins/index'
import { ToolRegistry } from '../../electron/main/tools/registry'
import { AgentHostScopedToolCatalog } from '../../electron/main/agent-host/scoped-catalog'
import { createCompanionAgentManifest } from '../../electron/main/agent-host/builtin-domains'
import { loadRules, getRules } from '../../electron/main/sandbox/permission-engine'
import { FILE_RULE_TOOL_OPERATIONS } from '../../electron/main/sandbox/file-tool-permission'
import { shouldAutoApproveHeadlessTool } from '../../electron/main/tools/headless-policy'
import { agentLoop } from '../../electron/main/agent/loop'
import { compileSubagentSystem } from '../../electron/main/prompts/registered-request'
import { characterDefinitionFromRolePack, compileMainChatPrompt } from '../../electron/main/prompts/compiler'
import {
  configurePreviewEngine,
  disposePreviewEngine,
  releasePreviewRun,
  releasePreviewSession,
} from '../../electron/main/tools/preview-engine-port'
import {
  isAllowedPreviewExtension,
  isAllowedPreviewRequestUrl,
  PREVIEW_ENGINE_LIMITS,
  PREVIEW_SELF_CHECK_CSP,
  redactUrlForDiagnostics,
  resolvePreviewSubresourceMime,
} from '../../electron/main/preview/csp'
import { computeFrameDiffRatio, encodePreviewFrame } from '../../electron/main/preview/probe-scripts'
import {
  PreviewEngineError,
  type PreviewDiagnosticsSnapshot,
  type PreviewEngineService,
  type PreviewFramesResult,
  type PreviewInspectData,
  type PreviewOpenResult,
  type PreviewScope,
} from '../../electron/main/preview/types'
import type { AgentStreamEvent, LLMConfig, ToolContext } from '../../src/shared/types'

const streamChatMock = vi.fn()
const getSettingMock = vi.fn()

vi.mock('../../electron/main/llm', () => ({
  streamChat: (...args: unknown[]) => streamChatMock(...args),
}))

vi.mock('../../electron/main/storage/settings-store', () => ({
  getSetting: (...args: unknown[]) => getSettingMock(...args),
  getAllSettingsReadOnly: () => ({ systemPrompt: '', universeId: 'default', activeRoleId: 'luffy' }),
}))

vi.mock('../../electron/main/sandbox/approval-store', () => ({
  checkApproval: () => 'ask',
  recordApproval: () => {},
}))

vi.mock('../../electron/main/utils/asset-usage', () => ({
  recordAssetUsage: vi.fn(),
  recordAssetUsages: vi.fn(),
}))

const PREVIEW_TOOL_NAMES = [
  'preview_open',
  'preview_inspect',
  'preview_interact',
  'preview_screenshot',
  'preview_frames',
] as const

const DUMMY_CONFIG: LLMConfig = {
  provider: 'openai',
  apiKey: 'test-key',
  baseUrl: 'https://api.example.com/v1',
  model: 'test-model',
}

function emptyDiagnostics(): PreviewDiagnosticsSnapshot {
  return {
    consoleErrors: [],
    pageErrors: [],
    blockedNetworkRequests: [],
    blockedNavigations: [],
    blockedPopups: [],
    blockedDownloads: [],
    blockedPermissions: [],
    loadErrors: [],
  }
}

function sampleInspection(overrides?: Partial<PreviewInspectData>): PreviewInspectData {
  return {
    title: '测试页面',
    readyState: 'complete',
    viewport: {
      innerWidth: 1200,
      innerHeight: 675,
      clientWidth: 1200,
      clientHeight: 675,
      scrollWidth: 1200,
      scrollHeight: 675,
      scrollX: 0,
      scrollY: 0,
    },
    overflow: {
      horizontalOverflowPx: 0,
      verticalOverflowPx: 0,
      hasHorizontalOverflow: false,
      hasVerticalOverflow: false,
    },
    svgSummary: null,
    clippedOrOverflowingElements: [],
    interactiveElements: [],
    ...overrides,
  }
}

function createFakePreviewEngine(): PreviewEngineService & {
  openMock: ReturnType<typeof vi.fn>
  inspectMock: ReturnType<typeof vi.fn>
  interactMock: ReturnType<typeof vi.fn>
  screenshotMock: ReturnType<typeof vi.fn>
  framesMock: ReturnType<typeof vi.fn>
  releaseSessionMock: ReturnType<typeof vi.fn>
  releaseRunMock: ReturnType<typeof vi.fn>
  disposeAllMock: ReturnType<typeof vi.fn>
} {
  const handles = new Map<string, { sessionId: string; runId?: string; filePath: string; displayPath: string }>()
  let seq = 0

  const openMock = vi.fn(async (input, scope: PreviewScope): Promise<PreviewOpenResult> => {
    const handleId = `prv_fake_${String(++seq).padStart(6, '0')}`
    handles.set(handleId, {
      sessionId: scope.sessionId,
      runId: scope.runId,
      filePath: input.filePath,
      displayPath: input.displayPath,
    })
    return {
      handle: {
        handleId,
        displayPath: input.displayPath,
        fileHash: 'a'.repeat(64),
        fileSizeBytes: 128,
        viewport: input.viewport,
        openedAt: Date.now(),
      },
      title: '演示页',
      diagnostics: emptyDiagnostics(),
      replacedPreviousHandle: false,
    }
  })

  const inspectMock = vi.fn(async (input, scope: PreviewScope) => {
    const rec = handles.get(input.handleId)
    if (!rec) throw new PreviewEngineError('handle_not_found', '句柄不存在')
    if (rec.sessionId !== scope.sessionId) throw new PreviewEngineError('handle_session_mismatch', '禁止跨会话复用句柄')
    return {
      handle: {
        handleId: input.handleId,
        displayPath: rec.displayPath,
        fileHash: 'a'.repeat(64),
        fileSizeBytes: 128,
        viewport: { width: 1200, height: 675, deviceScaleFactor: 1 as const },
        openedAt: Date.now() - 50,
      },
      inspection: sampleInspection(),
      diagnostics: emptyDiagnostics(),
      inspectedAtMs: 50,
    }
  })

  const interactMock = vi.fn(async (input, scope: PreviewScope) => {
    const rec = handles.get(input.handleId)
    if (!rec) throw new PreviewEngineError('handle_not_found', '句柄不存在')
    if (rec.sessionId !== scope.sessionId) throw new PreviewEngineError('handle_session_mismatch', '禁止跨会话复用句柄')
    return {
      handle: {
        handleId: input.handleId,
        displayPath: rec.displayPath,
        fileHash: 'a'.repeat(64),
        fileSizeBytes: 128,
        viewport: { width: 1200, height: 675, deviceScaleFactor: 1 as const },
        openedAt: Date.now() - 80,
      },
      action: input.action,
      actionSummary: `已执行 ${input.action}`,
      inspection: sampleInspection(),
      diagnostics: emptyDiagnostics(),
      elapsedMs: 12,
    }
  })

  const screenshotMock = vi.fn(async (input, scope: PreviewScope) => {
    const rec = handles.get(input.handleId)
    if (!rec) throw new PreviewEngineError('handle_not_found', '句柄不存在')
    if (rec.sessionId !== scope.sessionId) throw new PreviewEngineError('handle_session_mismatch', '禁止跨会话复用句柄')
    return {
      handle: {
        handleId: input.handleId,
        displayPath: rec.displayPath,
        fileHash: 'a'.repeat(64),
        fileSizeBytes: 128,
        viewport: { width: 1200, height: 675, deviceScaleFactor: 1 as const },
        openedAt: Date.now() - 100,
      },
      image: {
        dataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
        mimeType: 'image/jpeg',
        fileName: 'preview-demo-single.jpg',
      },
      width: 1024,
      height: 576,
      byteLength: 4096,
      capturedAtMs: 100,
      possiblyBlank: false,
      diagnostics: emptyDiagnostics(),
    }
  })

  const framesMock = vi.fn(async (input, scope: PreviewScope): Promise<PreviewFramesResult> => {
    const rec = handles.get(input.handleId)
    if (!rec) throw new PreviewEngineError('handle_not_found', '句柄不存在')
    if (rec.sessionId !== scope.sessionId) throw new PreviewEngineError('handle_session_mismatch', '禁止跨会话复用句柄')
    return {
      handle: {
        handleId: input.handleId,
        displayPath: rec.displayPath,
        fileHash: 'a'.repeat(64),
        fileSizeBytes: 128,
        viewport: { width: 1200, height: 675, deviceScaleFactor: 1 as const },
        openedAt: Date.now() - 500,
      },
      images: [
        { dataUrl: 'data:image/jpeg;base64,/9j/frame1', mimeType: 'image/jpeg', fileName: 'preview-demo-frame-1.jpg' },
        { dataUrl: 'data:image/jpeg;base64,/9j/frame2', mimeType: 'image/jpeg', fileName: 'preview-demo-frame-2.jpg' },
      ],
      frames: [
        { index: 1, status: 'ok', elapsedMs: 0, sinceOpenMs: 200, width: 768, height: 432, byteLength: 3000, possiblyBlank: false },
        { index: 2, status: 'ok', elapsedMs: 250, sinceOpenMs: 450, width: 768, height: 432, byteLength: 3200, possiblyBlank: false, diffFromPreviousRatio: 0.1234 },
      ],
      requestedCount: input.count,
      capturedCount: 2,
      emptyCount: 0,
      failedCount: 0,
      timedOut: false,
      budgetTruncated: false,
      partialFailure: input.count > 2,
      sampledStartMs: 0,
      sampledEndMs: 250,
      totalBytes: 6200,
      diagnostics: emptyDiagnostics(),
    }
  })

  const releaseSessionMock = vi.fn(async (sessionId: string) => {
    for (const [id, rec] of handles.entries()) {
      if (rec.sessionId === sessionId) handles.delete(id)
    }
  })

  const releaseRunMock = vi.fn(async (sessionId: string, runId?: string) => {
    for (const [id, rec] of handles.entries()) {
      if (rec.sessionId === sessionId && (!runId || !rec.runId || rec.runId === runId)) handles.delete(id)
    }
  })

  const disposeAllMock = vi.fn(async () => {
    handles.clear()
  })

  return {
    open: openMock,
    inspect: inspectMock,
    interact: interactMock,
    screenshot: screenshotMock,
    frames: framesMock,
    releaseSession: releaseSessionMock,
    releaseRun: releaseRunMock,
    disposeAll: disposeAllMock,
    getActiveHandleCount: () => handles.size,
    openMock,
    inspectMock,
    interactMock,
    screenshotMock,
    framesMock,
    releaseSessionMock,
    releaseRunMock,
    disposeAllMock,
  }
}

async function collectEvents(gen: AsyncGenerator<AgentStreamEvent>): Promise<AgentStreamEvent[]> {
  const events: AgentStreamEvent[] = []
  for await (const ev of gen) events.push(ev)
  return events
}

describe('本地 HTML 离线预览工具注册、权限隔离与契约单测', () => {
  let tmpRoot = ''
  let workspaceDir = ''
  let outsideDir = ''
  let fakeEngine: ReturnType<typeof createFakePreviewEngine>
  let registry: ToolRegistry

  beforeEach(async () => {
    vi.clearAllMocks()
    getSettingMock.mockResolvedValue('auto')
    loadRules('[]')
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'openmigo-preview-unit-'))
    workspaceDir = path.join(tmpRoot, 'workspace')
    outsideDir = path.join(tmpRoot, 'outside')
    await fs.mkdir(workspaceDir, { recursive: true })
    await fs.mkdir(outsideDir, { recursive: true })
    await fs.writeFile(path.join(workspaceDir, 'demo.html'), '<!doctype html><html><title>Demo</title><body><h1>Hi</h1></body></html>', 'utf-8')
    await fs.writeFile(path.join(workspaceDir, 'notes.txt'), 'not html', 'utf-8')
    await fs.writeFile(path.join(outsideDir, 'secret.html'), '<html><body>outside</body></html>', 'utf-8')

    fakeEngine = createFakePreviewEngine()
    configurePreviewEngine(fakeEngine)
    registry = new ToolRegistry()
    for (const tool of builtinTools) registry.register(tool)
  })

  afterEach(async () => {
    loadRules('[]')
    configurePreviewEngine(null)
    if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5 })
  })

  it('五个工具已注册到 builtinTools、ToolRegistry、文件规则与生产来源映射', () => {
    for (const name of PREVIEW_TOOL_NAMES) {
      expect(registry.has(name)).toBe(true)
      expect(getBuiltinToolSource(name)).toBe('electron/main/tools/builtins/preview-tools.ts')
      const tool = registry.get(name)!
      expect(tool.metadata.isReadOnly).toBe(true)
      expect(tool.metadata.isDestructive).toBe(false)
      expect(tool.metadata.isConcurrencySafe).toBe(false)
      expect(shouldAutoApproveHeadlessTool(name, tool.metadata)).toBe(false)
    }
    expect(FILE_RULE_TOOL_OPERATIONS.preview_open).toBe('read')
  })

  it('Agent Host 策略双端门禁：缺少 workspace Domain、被 deny 或缺 workspace.read 权限时目录与执行双端拒绝', async () => {
    const base = createCompanionAgentManifest({ id: 'lin', personaKey: 'role:lin' })
    const previewTools = PREVIEW_TOOL_NAMES.map((name) => registry.get(name)!)

    // 正常包含 workspace + workspace.read 时可见
    expect(new AgentHostScopedToolCatalog(base).filter(previewTools).map((t) => t.name)).toEqual([...PREVIEW_TOOL_NAMES])

    // 移除 workspace Domain
    const noWorkspace = { ...base, domainKeys: ['persona', 'memory', 'companion'] }
    expect(new AgentHostScopedToolCatalog(noWorkspace).filter(previewTools)).toEqual([])

    // 显式 deny preview_open 或 workspace.preview.interact
    const denied = {
      ...base,
      capabilityPolicy: { allow: ['*'], deny: ['preview_open', 'workspace.preview.interact'] },
    }
    expect(new AgentHostScopedToolCatalog(denied).filter(previewTools).map((t) => t.name)).toEqual([
      'preview_inspect',
      'preview_screenshot',
      'preview_frames',
    ])

    // 缺少 workspace.read 权限：执行期同样被 ToolRegistry 拦截
    const noReadPerm = { ...base, grantedPermissions: ['persona.read', 'memory.read', 'companion.read'] }
    expect(new AgentHostScopedToolCatalog(noReadPerm).filter(previewTools)).toEqual([])
    const [res] = await registry.executeAll(
      [{ id: 'c1', name: 'preview_open', arguments: JSON.stringify({ path: 'demo.html' }) }],
      { workdir: workspaceDir, workspaceRoot: workspaceDir, sessionId: 's1', agentManifest: noReadPerm },
    )
    expect(res.isError).toBe(true)
    expect(res.errorCode).toBe('permission_denied')
    expect(fakeEngine.openMock).not.toHaveBeenCalled()

    // unattended-readonly 后台策略禁止全部 preview_* 工具
    const unattended = createCompanionAgentManifest({
      id: 'luffy',
      personaKey: 'role:luffy',
      permissionPolicyKey: 'unattended-readonly',
    })
    expect(new AgentHostScopedToolCatalog(unattended).filter(previewTools)).toEqual([])
    const [headlessBlocked] = await registry.executeAll(
      [{ id: 'c2', name: 'preview_open', arguments: JSON.stringify({ path: 'demo.html' }) }],
      { workdir: workspaceDir, workspaceRoot: workspaceDir, sessionId: 's1', agentManifest: unattended },
    )
    expect(headlessBlocked.isError).toBe(true)
    expect(headlessBlocked.errorCode).toBe('permission_denied')
    expect(fakeEngine.openMock).not.toHaveBeenCalled()
  })

  it('自定义文件规则（path deny）与 confirm-all 模式作用于 preview_open 且无 confirmTool 时 fail-closed', async () => {
    // 1. 自定义 path deny 规则阻止 preview_open
    loadRules(JSON.stringify([
      { id: 'deny-demo', type: 'path', pattern: 'demo\\.html$', action: 'deny', enabled: true },
    ]))
    expect(getRules()).toHaveLength(1)
    const [deniedByRule] = await registry.executeAll(
      [{ id: 'c-rule', name: 'preview_open', arguments: JSON.stringify({ path: 'demo.html' }) }],
      { workdir: workspaceDir, workspaceRoot: workspaceDir, sessionId: 's1', executionMode: 'auto' },
    )
    expect(deniedByRule.isError).toBe(true)
    expect(deniedByRule.errorCode).toBe('permission_denied')
    expect(fakeEngine.openMock).not.toHaveBeenCalled()

    // 2. confirm-all 模式下未提供 confirmTool 时 agentLoop 必须 fail-closed
    loadRules('[]')
    let turn = 0
    streamChatMock.mockImplementation(() => {
      turn++
      if (turn === 1) {
        return (async function* () {
          return {
            content: '',
            toolCalls: [{ id: 'tc-1', name: 'preview_open', arguments: JSON.stringify({ path: 'demo.html' }) }],
            usage: { promptTokens: 10, completionTokens: 5 },
            stopReason: 'tool_calls',
          }
        })()
      }
      return (async function* () {
        yield { type: 'text' as const, content: '已停止' }
        return { content: '已停止', toolCalls: [], usage: { promptTokens: 10, completionTokens: 5 }, stopReason: 'stop' }
      })()
    })

    const events = await collectEvents(agentLoop({
      config: DUMMY_CONFIG,
      systemPrompt: compileSubagentSystem('coder'),
      messages: [{ id: 'u1', role: 'user', content: '打开预览', timestamp: Date.now() }],
      tools: registry.getAll(),
      executionMode: 'confirm-all',
      toolContext: { sessionId: 's-confirm', workdir: workspaceDir, workspaceRoot: workspaceDir },
    }, registry))

    expect(fakeEngine.openMock).not.toHaveBeenCalled()
    const toolEnd = events.find((e) => e.type === 'tool_end' && e.name === 'preview_open')
    expect(toolEnd).toMatchObject({ type: 'tool_end', isError: true })
  })

  it('preview_open 严格校验工作区、越界路径、符号链接逃逸、敏感文件、扩展名与体积上限', async () => {
    const baseCtx: ToolContext = {
      sessionId: 'sess-1',
      runId: 'run-1',
      workdir: workspaceDir,
      workspaceRoot: workspaceDir,
      executionMode: 'auto',
    }

    // 未选工作区（显式 workspaceRoot: undefined）必须 fail-closed
    const [noWs] = await registry.executeAll(
      [{ id: '1', name: 'preview_open', arguments: JSON.stringify({ path: 'demo.html' }) }],
      { ...baseCtx, workspaceRoot: undefined },
    )
    expect(noWs).toMatchObject({ isError: true, errorCode: 'sandbox_blocked' })

    // 工作区外路径（即使 executionMode=full-access 也强制工作区隔离）
    const [outside] = await registry.executeAll(
      [{ id: '2', name: 'preview_open', arguments: JSON.stringify({ path: path.join(outsideDir, 'secret.html') }) }],
      { ...baseCtx, executionMode: 'full-access' },
    )
    expect(outside).toMatchObject({ isError: true, errorCode: 'sandbox_blocked' })

    // 符号链接逃逸工作区（若平台允许创建 symlink 则验证拦截）
    const symlinkPath = path.join(workspaceDir, 'escape-link.html')
    let symlinkCreated = false
    try {
      await fs.symlink(path.join(outsideDir, 'secret.html'), symlinkPath)
      symlinkCreated = true
    } catch {
      symlinkCreated = false
    }
    if (symlinkCreated) {
      const [escaped] = await registry.executeAll(
        [{ id: '3', name: 'preview_open', arguments: JSON.stringify({ path: 'escape-link.html' }) }],
        baseCtx,
      )
      expect(escaped).toMatchObject({ isError: true, errorCode: 'sandbox_blocked' })
    }

    // 敏感目录 .git 下的 HTML 文件拦截
    await fs.mkdir(path.join(workspaceDir, '.git'), { recursive: true })
    await fs.writeFile(path.join(workspaceDir, '.git', 'leak.html'), '<html></html>', 'utf-8')
    const [gitHtml] = await registry.executeAll(
      [{ id: '4', name: 'preview_open', arguments: JSON.stringify({ path: '.git/leak.html' }) }],
      baseCtx,
    )
    expect(gitHtml).toMatchObject({ isError: true, errorCode: 'sandbox_blocked' })

    // 非 HTML 扩展名拦截
    const [nonHtml] = await registry.executeAll(
      [{ id: '5', name: 'preview_open', arguments: JSON.stringify({ path: 'notes.txt' }) }],
      baseCtx,
    )
    expect(nonHtml).toMatchObject({ isError: true, errorCode: 'invalid_args' })

    // 超出视口边界参数拦截
    const [badViewport] = await registry.executeAll(
      [{ id: '6', name: 'preview_open', arguments: JSON.stringify({ path: 'demo.html', width: 9999 }) }],
      baseCtx,
    )
    expect(badViewport).toMatchObject({ isError: true, errorCode: 'invalid_args' })
    expect(fakeEngine.openMock).not.toHaveBeenCalled()

    // 合法打开成功
    const [opened] = await registry.executeAll(
      [{ id: '7', name: 'preview_open', arguments: JSON.stringify({ path: 'demo.html', width: 1200, height: 675 }) }],
      baseCtx,
    )
    expect(opened.isError).toBe(false)
    expect(opened.content).toContain('prv_fake_000001')
    expect(opened.content).toContain('1200×675')
    expect(fakeEngine.openMock).toHaveBeenCalledTimes(1)
  })

  it('preview_interact 拒绝任意脚本参数并要求合法受限动作；跨会话复用句柄被拦截', async () => {
    const ctxA: ToolContext = { sessionId: 'sess-A', runId: 'run-A', workdir: workspaceDir, workspaceRoot: workspaceDir, executionMode: 'auto' }
    const ctxB: ToolContext = { sessionId: 'sess-B', runId: 'run-B', workdir: workspaceDir, workspaceRoot: workspaceDir, executionMode: 'auto' }

    await registry.executeAll(
      [{ id: 'o1', name: 'preview_open', arguments: JSON.stringify({ path: 'demo.html' }) }],
      ctxA,
    )

    // 传入任意脚本字段立即拒绝
    const [scriptBlocked] = await registry.executeAll(
      [{ id: 'i1', name: 'preview_interact', arguments: JSON.stringify({ handle_id: 'prv_fake_000001', action: 'click', selector: '#btn', script: 'alert(1)' }) }],
      ctxA,
    )
    expect(scriptBlocked).toMatchObject({ isError: true, errorCode: 'invalid_args' })
    expect(fakeEngine.interactMock).not.toHaveBeenCalled()

    // 不支持的动作立即拒绝
    const [evalBlocked] = await registry.executeAll(
      [{ id: 'i2', name: 'preview_interact', arguments: JSON.stringify({ handle_id: 'prv_fake_000001', action: 'evaluate' }) }],
      ctxA,
    )
    expect(evalBlocked).toMatchObject({ isError: true, errorCode: 'invalid_args' })

    // 跨会话使用 sess-A 的句柄被拒绝
    const [crossSession] = await registry.executeAll(
      [{ id: 'i3', name: 'preview_inspect', arguments: JSON.stringify({ handle_id: 'prv_fake_000001' }) }],
      ctxB,
    )
    expect(crossSession).toMatchObject({ isError: true, errorCode: 'permission_denied' })

    // 同会话合法交互成功并返回动作后结构检查
    const [clicked] = await registry.executeAll(
      [{ id: 'i4', name: 'preview_interact', arguments: JSON.stringify({ handle_id: 'prv_fake_000001', action: 'click', selector: '#btn' }) }],
      ctxA,
    )
    expect(clicked.isError).toBe(false)
    expect(clicked.content).toContain('交互后结构检查')
    expect(clicked.content).toContain('不可信页面数据边界')
  })

  it('preview_screenshot 与 preview_frames 复用现有 previewImages 并强制预算、空帧与时段边界标注', async () => {
    const ctx: ToolContext = { sessionId: 'sess-v', runId: 'run-v', workdir: workspaceDir, workspaceRoot: workspaceDir, executionMode: 'auto' }
    await registry.executeAll(
      [{ id: 'o1', name: 'preview_open', arguments: JSON.stringify({ path: 'demo.html' }) }],
      ctx,
    )

    const [shot] = await registry.executeAll(
      [{ id: 's1', name: 'preview_screenshot', arguments: JSON.stringify({ handle_id: 'prv_fake_000001' }) }],
      ctx,
    )
    expect(shot.isError).toBe(false)
    expect(shot.previewImages).toHaveLength(1)
    expect(shot.previewImages?.[0].mimeType).toBe('image/jpeg')
    expect(shot.content).toContain('单帧视觉观察')

    const [frames] = await registry.executeAll(
      [{ id: 'f1', name: 'preview_frames', arguments: JSON.stringify({ handle_id: 'prv_fake_000001', count: 2, interval_ms: 250 }) }],
      ctx,
    )
    expect(frames.isError).toBe(false)
    expect(frames.previewImages).toHaveLength(2)
    expect(frames.content).toContain('多帧视觉观察')
    expect(frames.content).toContain('动画结论仅限于本次已采样时段')
    expect(frames.content).toContain('12.34%')

    // 超出总等待时长上限（initial_wait_ms + (count-1)*interval_ms > 10_000）拒绝
    const [tooLong] = await registry.executeAll(
      [{ id: 'f2', name: 'preview_frames', arguments: JSON.stringify({ handle_id: 'prv_fake_000001', count: 6, interval_ms: 2000, initial_wait_ms: 1000 }) }],
      ctx,
    )
    expect(tooLong).toMatchObject({ isError: true, errorCode: 'invalid_args' })

    // 全空帧 / 0 帧成功时返回错误且不挂 previewImages
    fakeEngine.framesMock.mockResolvedValueOnce({
      handle: {
        handleId: 'prv_fake_000001',
        displayPath: 'demo.html',
        fileHash: 'a'.repeat(64),
        fileSizeBytes: 128,
        viewport: { width: 1200, height: 675, deviceScaleFactor: 1 },
        openedAt: Date.now() - 200,
      },
      images: [],
      frames: [{ index: 1, status: 'empty', elapsedMs: 0, sinceOpenMs: 200, reason: '空帧' }],
      requestedCount: 2,
      capturedCount: 0,
      emptyCount: 1,
      failedCount: 0,
      timedOut: true,
      budgetTruncated: false,
      partialFailure: true,
      sampledStartMs: 0,
      sampledEndMs: 200,
      totalBytes: 0,
      diagnostics: emptyDiagnostics(),
    })
    const [zeroFrames] = await registry.executeAll(
      [{ id: 'f3', name: 'preview_frames', arguments: JSON.stringify({ handle_id: 'prv_fake_000001', count: 2, interval_ms: 100 }) }],
      ctx,
    )
    expect(zeroFrames).toMatchObject({ isError: true, errorCode: 'timeout' })
    expect(zeroFrames.previewImages).toBeUndefined()
  })

  it('离线安全纯函数、CSP、图像压缩/判空/帧差分析与生命周期释放保持不变量', async () => {
    expect(PREVIEW_SELF_CHECK_CSP).toContain("connect-src 'none'")
    expect(PREVIEW_SELF_CHECK_CSP).toContain("frame-src 'none'")
    expect(PREVIEW_SELF_CHECK_CSP).toContain("object-src 'none'")
    expect(PREVIEW_SELF_CHECK_CSP).toContain("base-uri 'none'")

    const origin = 'myagent-preview://check-abc123'
    expect(isAllowedPreviewRequestUrl(`${origin}/index.html`, origin)).toBe(true)
    expect(isAllowedPreviewRequestUrl('data:image/png;base64,AAA', origin)).toBe(true)
    expect(isAllowedPreviewRequestUrl('blob:myagent-preview://check-abc123/1', origin)).toBe(true)
    expect(isAllowedPreviewRequestUrl('blob:https://evil.example.com/1', origin)).toBe(false)
    expect(isAllowedPreviewRequestUrl('blob:myagent-preview://check-other/1', origin)).toBe(false)
    expect(isAllowedPreviewRequestUrl('https://cdn.example.com/a.js', origin)).toBe(false)
    expect(isAllowedPreviewRequestUrl('http://127.0.0.1:8080/', origin)).toBe(false)
    expect(isAllowedPreviewRequestUrl('file:///etc/passwd', origin)).toBe(false)
    expect(isAllowedPreviewRequestUrl('myagent-preview://check-other/index.html', origin)).toBe(false)

    expect(isAllowedPreviewExtension('a.html')).toBe(true)
    expect(isAllowedPreviewExtension('A.HTM')).toBe(true)
    expect(isAllowedPreviewExtension('a.js')).toBe(false)
    expect(resolvePreviewSubresourceMime('style.css')).toBe('text/css; charset=utf-8')
    expect(resolvePreviewSubresourceMime('evil.exe')).toBeNull()
    expect(redactUrlForDiagnostics('https://user:pass@example.com/path?token=secret#hash')).toBe('https://example.com/path')

    // 使用 sharp 构造纯白帧与双色帧，校验空白检测与帧差计算
    const solidWhite = await sharp({
      create: { width: 200, height: 100, channels: 3, background: { r: 255, g: 255, b: 255 } },
    }).png().toBuffer()
    const solidRed = await sharp({
      create: { width: 200, height: 100, channels: 3, background: { r: 240, g: 20, b: 20 } },
    }).png().toBuffer()

    const enc1 = await encodePreviewFrame({
      rawImageBytes: solidWhite,
      fileName: 'f1.jpg',
      maxEdgePx: PREVIEW_ENGINE_LIMITS.defaultFrameEdgePx,
      maxBytes: PREVIEW_ENGINE_LIMITS.maxSingleScreenshotBytes,
    })
    const enc2 = await encodePreviewFrame({
      rawImageBytes: solidRed,
      fileName: 'f2.jpg',
      maxEdgePx: PREVIEW_ENGINE_LIMITS.defaultFrameEdgePx,
      maxBytes: PREVIEW_ENGINE_LIMITS.maxSingleScreenshotBytes,
    })
    expect(enc1.possiblyBlank).toBe(true)
    expect(computeFrameDiffRatio(enc1.fingerprintRaw, enc1.fingerprintRaw)).toBe(0)
    expect(computeFrameDiffRatio(enc1.fingerprintRaw, enc2.fingerprintRaw)).toBeGreaterThan(0.5)

    // 生命周期释放端口
    await releasePreviewRun('sess-1', 'run-1')
    await releasePreviewSession('sess-1')
    await disposePreviewEngine()
    expect(fakeEngine.releaseRunMock).toHaveBeenCalledWith('sess-1', 'run-1')
    expect(fakeEngine.releaseSessionMock).toHaveBeenCalledWith('sess-1')
    expect(fakeEngine.disposeAllMock).toHaveBeenCalledTimes(1)
  })

  it('Prompt 编译器在挂载 preview_open 时注入中文自检行为约束，未挂载时不污染前缀', () => {
    const character = characterDefinitionFromRolePack({
      id: 'test',
      name: '测试角色',
      description: '测试',
      protected: '稳定身份',
      mutableDefault: '可成长表达',
    })
    const withoutPreview = compileMainChatPrompt({
      character,
      platform: { toolNames: ['file_read'] },
      behavior: { key: 'main-chat', purpose: '处理请求' },
    })
    expect(withoutPreview.text).not.toContain('本地 HTML 预览与视觉自检')

    const withPreview = compileMainChatPrompt({
      character,
      platform: { toolNames: ['file_read', 'preview_open', 'preview_screenshot'] },
      behavior: { key: 'main-chat', purpose: '处理请求' },
    })
    expect(withPreview.text).toContain('本地 HTML 预览与视觉自检')
    expect(withPreview.text).toContain('严禁宣称已看到画面')
    expect(withPreview.text).toContain('用户明确要求不测试')
  })

  it('权限隔离自动化不变量：fast-check 随机外网/跨源 URL 与随机非法扩展名永不逃逸，且 Electron 隔离配置静态锁定', async () => {
    const allowedOrigin = 'myagent-preview://check-deadbeef12345678'

    // 属性不变量 1：任意外部协议 URL（http/https/ws/wss/file/ftp/javascript）一律被离线白名单拒绝
    fc.assert(
      fc.property(
        fc.constantFrom('http', 'https', 'ws', 'wss', 'file', 'ftp', 'javascript', 'chrome'),
        fc.stringMatching(/^[a-z0-9.-]{1,24}$/),
        fc.stringMatching(/^\/[a-zA-Z0-9._/-]{0,40}$/),
        (scheme, host, pathname) => {
          const url = scheme === 'javascript' ? `javascript:${host}` : `${scheme}://${host}${pathname}`
          expect(isAllowedPreviewRequestUrl(url, allowedOrigin)).toBe(false)
        },
      ),
      { numRuns: 100 },
    )

    // 属性不变量 2：同协议但不同 token 的 preview origin（含带凭据 URL）一律禁止跨句柄访问
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-f0-9]{8,20}$/).filter((t) => `check-${t}` !== 'check-deadbeef12345678'),
        fc.stringMatching(/^\/[a-zA-Z0-9._/-]{0,32}$/),
        (foreignToken, pathname) => {
          expect(isAllowedPreviewRequestUrl(`myagent-preview://check-${foreignToken}${pathname}`, allowedOrigin)).toBe(false)
          expect(isAllowedPreviewRequestUrl(`myagent-preview://user:pass@check-deadbeef12345678${pathname}`, allowedOrigin)).toBe(false)
        },
      ),
      { numRuns: 80 },
    )

    // 属性不变量 3：除 .html / .htm 外的任意扩展名均被拒绝
    fc.assert(
      fc.property(
        fc.constantFrom('.js', '.mjs', '.ts', '.json', '.env', '.txt', '.svg', '.png', '.exe', '.ps1', '.sh', '.pem', '.key', ''),
        fc.stringMatching(/^[a-z0-9_-]{1,20}$/),
        (ext, stem) => {
          expect(isAllowedPreviewExtension(`${stem}${ext}`)).toBe(false)
        },
      ),
      { numRuns: 60 },
    )

    // 静态架构不变量：隔离渲染服务源码必须硬编码禁用 Node/preload/webview/设备权限，且使用非持久化 partition
    const engineSource = await fs.readFile(path.resolve('electron/main/preview/electron-preview-engine.ts'), 'utf-8')
    expect(engineSource).toContain('nodeIntegration: false')
    expect(engineSource).toContain('nodeIntegrationInWorker: false')
    expect(engineSource).toContain('nodeIntegrationInSubFrames: false')
    expect(engineSource).toContain('contextIsolation: true')
    expect(engineSource).toContain('sandbox: true')
    expect(engineSource).toContain('webSecurity: true')
    expect(engineSource).toContain('webviewTag: false')
    expect(engineSource).toContain('offscreen: true')
    expect(engineSource).toContain('setPermissionCheckHandler(() => false)')
    expect(engineSource).toContain('setDevicePermissionHandler(() => false)')
    expect(engineSource).not.toMatch(/\bpreload\s*:/)
    expect(engineSource).not.toContain('persist:preview-selfcheck')

    // 静态权限纳管不变量：五个工具全部受 Agent Host DOMAIN_TOOL_POLICIES 纳管
    const hostSource = await fs.readFile(path.resolve('electron/main/agent-host/host.ts'), 'utf-8')
    for (const name of PREVIEW_TOOL_NAMES) {
      expect(hostSource).toMatch(new RegExp(`\\b${name}\\s*:`))
    }
  })
})
