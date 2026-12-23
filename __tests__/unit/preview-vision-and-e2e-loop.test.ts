import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { buildOpenAICompatibleMessages, buildOpenAIRequest, toOpenAITool } from '../../electron/main/llm/request-builders'
import { buildAnthropicBody, buildGeminiBody } from '../../electron/main/llm/provider-router'
import { streamChat } from '../../electron/main/llm/index'
import { compileAgentRequest, compileSubagentSystem } from '../../electron/main/prompts/registered-request'
import { getPromptAssets } from '../../electron/main/prompts/registry'
import { PROMPT_KEYS } from '../../electron/main/prompts/keys'
import { setLLMTraceSink, type LLMTraceRequest } from '../../electron/main/utils/tracer'
import { agentLoop } from '../../electron/main/agent/loop'
import { ToolRegistry } from '../../electron/main/tools/registry'
import { builtinTools } from '../../electron/main/tools/builtins/index'
import { configurePreviewEngine } from '../../electron/main/tools/preview-engine-port'
import { loadRules } from '../../electron/main/sandbox/permission-engine'
import { clearSessionFileReadSnapshots } from '../../electron/main/tools/file-read-tracker'
import {
  PreviewEngineError,
  type PreviewDiagnosticsSnapshot,
  type PreviewEngineService,
  type PreviewScope,
} from '../../electron/main/preview/types'
import type { AgentStreamEvent, ChatMessage, LLMConfig, ToolContext } from '../../src/shared/types'

const IMG_SINGLE_DATA_URL = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/SINGLEFRAME=='
const IMG_FRAME1_DATA_URL = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/FRAMEONE=='
const IMG_FRAME2_DATA_URL = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/FRAMETWO=='

function emptyDiag(): PreviewDiagnosticsSnapshot {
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

function makeMultiToolBatchMessages(): ChatMessage[] {
  return [
    { id: 'u1', role: 'user', content: '请检查 banner.html 是否裁切并验证动画', timestamp: 1 },
    {
      id: 'a1',
      role: 'assistant',
      content: '',
      timestamp: 2,
      toolCalls: [
        { id: 'call_inspect', name: 'preview_inspect', arguments: JSON.stringify({ handle_id: 'prv_0001' }) },
        { id: 'call_shot', name: 'preview_screenshot', arguments: JSON.stringify({ handle_id: 'prv_0001' }) },
        { id: 'call_frames', name: 'preview_frames', arguments: JSON.stringify({ handle_id: 'prv_0001', count: 2 }) },
      ],
    },
    {
      id: 't1',
      role: 'tool',
      toolCallId: 'call_inspect',
      content: '结构检查：视口 510×800，SVG 裁切边=left,right',
      timestamp: 3,
    },
    {
      id: 't2',
      role: 'tool',
      toolCallId: 'call_shot',
      content: '隔离预览单帧截图已捕获（检查类型：单帧视觉观察）。',
      timestamp: 4,
      images: [{ dataUrl: IMG_SINGLE_DATA_URL, mimeType: 'image/jpeg', fileName: 'preview-banner-single.jpg' }],
    },
    {
      id: 't3',
      role: 'tool',
      toolCallId: 'call_frames',
      content: '隔离预览多帧采样完成（检查类型：多帧视觉观察）。',
      timestamp: 5,
      images: [
        { dataUrl: IMG_FRAME1_DATA_URL, mimeType: 'image/jpeg', fileName: 'preview-banner-frame-1.jpg' },
        { dataUrl: IMG_FRAME2_DATA_URL, mimeType: 'image/jpeg', fileName: 'preview-banner-frame-2.jpg' },
      ],
    },
  ]
}

describe('HTML 预览多协议图像载荷、原位视觉降级提示与诊断隐私门禁', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    setLLMTraceSink(null)
    vi.restoreAllMocks()
  })

  it('三家协议（OpenAI / Anthropic / Gemini）在启用视觉时保持连续 tool 顺序并正确附带目标画面', () => {
    const msgs = makeMultiToolBatchMessages()
    const openaiConfig: LLMConfig = { provider: 'openai', apiKey: 'k', baseUrl: 'https://api.example.com/v1', model: 'gpt-4o' }
    const anthropicConfig: LLMConfig = { provider: 'anthropic', apiKey: 'k', baseUrl: 'https://api.anthropic.com', model: 'claude-3-7-sonnet' }
    const geminiConfig: LLMConfig = { provider: 'gemini', apiKey: 'k', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-2.5-pro' }

    // 1. OpenAI：assistant(tool_calls) -> tool -> tool -> tool -> user([text, image_url × 3])
    const openaiReq = buildOpenAIRequest({ config: openaiConfig, messages: msgs, stripImages: false })
    const openaiMsgs = openaiReq.body.messages as Array<Record<string, unknown>>
    expect(openaiMsgs.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'tool', 'user'])
    expect(openaiMsgs[2]).toMatchObject({ role: 'tool', tool_call_id: 'call_inspect' })
    expect(openaiMsgs[3]).toMatchObject({ role: 'tool', tool_call_id: 'call_shot' })
    expect(openaiMsgs[4]).toMatchObject({ role: 'tool', tool_call_id: 'call_frames' })
    const visionParts = openaiMsgs[5].content as Array<Record<string, unknown>>
    const imgParts = visionParts.filter((p) => p.type === 'image_url')
    expect(imgParts).toHaveLength(3)
    expect((imgParts[0].image_url as Record<string, unknown>).url).toBe(IMG_SINGLE_DATA_URL)
    expect((imgParts[2].image_url as Record<string, unknown>).url).toBe(IMG_FRAME2_DATA_URL)

    // 2. Anthropic：连续 tool_result + 图像合并入同一 user turn，包含 3 个 base64 image block
    const compatMsgs = buildOpenAICompatibleMessages(msgs, { stripImages: false })
    const anthropicBody = buildAnthropicBody(anthropicConfig, compatMsgs).body
    const anthropicMsgs = anthropicBody.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>
    expect(anthropicMsgs.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    const anthropicUserBlocks = anthropicMsgs[2].content
    expect(anthropicUserBlocks.filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id)).toEqual([
      'call_inspect',
      'call_shot',
      'call_frames',
    ])
    const anthropicImages = anthropicUserBlocks.filter((b) => b.type === 'image')
    expect(anthropicImages).toHaveLength(3)
    expect((anthropicImages[0].source as Record<string, unknown>).media_type).toBe('image/jpeg')

    // 3. Gemini：连续 functionResponse + inlineData 合并入同一 user turn，包含 3 个 inlineData
    const geminiBody = buildGeminiBody(geminiConfig, compatMsgs).body
    const geminiContents = geminiBody.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>
    expect(geminiContents.map((c) => c.role)).toEqual(['user', 'model', 'user'])
    const geminiUserParts = geminiContents[2].parts
    expect(geminiUserParts.filter((p) => 'functionResponse' in p)).toHaveLength(3)
    const geminiInlineData = geminiUserParts.filter((p) => 'inlineData' in p)
    expect(geminiInlineData).toHaveLength(3)
    expect((geminiInlineData[0].inlineData as Record<string, unknown>).mimeType).toBe('image/jpeg')
  })

  it('模型图片被去除（stripImages=true）时，三协议均在 tool 原位给出降级提示且不发送任何图像字节', () => {
    const msgs = makeMultiToolBatchMessages()
    const compatStripped = buildOpenAICompatibleMessages(msgs, { stripImages: true })

    // OpenAI：无额外 user 图片消息，无 image_url，有图的两个 tool 消息原位带纯事实降级说明，无图的 inspect 保持原样
    expect(compatStripped.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'tool'])
    expect(JSON.stringify(compatStripped)).not.toContain('image_url')
    expect(JSON.stringify(compatStripped)).not.toContain('SINGLEFRAME')
    expect(JSON.stringify(compatStripped)).not.toContain('FRAMEONE')
    expect(String(compatStripped[2].content)).not.toContain('工具图片已移除')
    expect(String(compatStripped[3].content)).toContain('工具图片已移除')
    expect(String(compatStripped[3].content)).toContain('preview-banner-single.jpg')
    expect(String(compatStripped[3].content)).toContain('未附带画面内容')
    expect(String(compatStripped[3].content)).not.toContain('严禁')
    expect(String(compatStripped[4].content)).toContain('工具图片已移除')
    expect(String(compatStripped[4].content)).toContain('preview-banner-frame-1.jpg')
    expect(String(compatStripped[4].content)).toContain('preview-banner-frame-2.jpg')

    // Anthropic：无 image block，tool_result 原位保留纯事实降级说明
    const anthropicConfig: LLMConfig = { provider: 'anthropic', apiKey: 'k', baseUrl: 'https://api.anthropic.com', model: 'claude-3-7-sonnet' }
    const anthropicBody = buildAnthropicBody(anthropicConfig, compatStripped).body
    const anthropicMsgs = anthropicBody.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>
    const anthropicBlocks = anthropicMsgs[2].content
    expect(anthropicBlocks.some((b) => b.type === 'image')).toBe(false)
    const shotToolResult = anthropicBlocks.find((b) => b.type === 'tool_result' && b.tool_use_id === 'call_shot')
    expect(String(shotToolResult?.content ?? '')).toContain('工具图片已移除')
    expect(String(shotToolResult?.content ?? '')).toContain('未附带画面内容')

    // Gemini：无 inlineData，functionResponse 原位保留纯事实降级说明
    const geminiConfig: LLMConfig = { provider: 'gemini', apiKey: 'k', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-2.5-pro' }
    const geminiBody = buildGeminiBody(geminiConfig, compatStripped).body
    const geminiContents = geminiBody.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>
    const geminiParts = geminiContents[2].parts
    expect(geminiParts.some((p) => 'inlineData' in p)).toBe(false)
    const shotResp = geminiParts[1].functionResponse as { response: { result: string } }
    expect(shotResp.response.result).toContain('工具图片已移除')
    expect(shotResp.response.result).toContain('未附带画面内容')
  })

  it('streamChat 遇到视觉被拒时仅对同模型去图重试并在 tool 原位提示降级，不静默换模型且诊断日志零图像正文', async () => {
    const traces: LLMTraceRequest[] = []
    setLLMTraceSink({
      onLLMStart(req) { traces.push(req) },
      onLLMEnd() {},
    })

    const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = []
    globalThis.fetch = vi.fn(async (url, init) => {
      const parsedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      fetchCalls.push({ url: String(url), body: parsedBody })
      if (fetchCalls.length === 1) {
        return new Response('invalid content type: image_url is not supported by this model', { status: 400 })
      }
      const sse = [
        'data: {"choices":[{"delta":{"content":"当前模型不支持视觉，仅依据结构检查确认 SVG 左右裁切。"},"finish_reason":null}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":120,"completion_tokens":32}}\n\n',
        'data: [DONE]\n\n',
      ].join('')
      return new Response(sse, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })
    }) as typeof fetch

    const config: LLMConfig = {
      provider: 'openai',
      apiKey: 'test-key',
      baseUrl: 'https://vision-deny-test.example.com/v1',
      model: 'text-only-preview-test-model',
    }
    const request = compileAgentRequest({
      systemPrompt: compileSubagentSystem('coder'),
      messages: [
        { id: 'system', role: 'system', content: '', timestamp: 0 },
        ...makeMultiToolBatchMessages(),
      ],
      deniedTools: [],
      deniedCommands: [],
    })

    const gen = streamChat({
      config,
      request,
      caller: 'main',
      sessionId: 'sess-vision-degrade',
    })
    const events: AgentStreamEvent[] = []
    let finalText = ''
    while (true) {
      const step = await gen.next()
      if (step.done) {
        finalText = step.value.content ?? ''
        break
      }
      events.push(step.value)
    }

    // 仅发 2 次请求（首次带图被拒 + 同模型去图重试），未静默切换其他模型或端点
    expect(fetchCalls).toHaveLength(2)
    expect(fetchCalls[0].url).toBe('https://vision-deny-test.example.com/v1/chat/completions')
    expect(fetchCalls[1].url).toBe('https://vision-deny-test.example.com/v1/chat/completions')
    expect(fetchCalls[0].body.model).toBe('text-only-preview-test-model')
    expect(fetchCalls[1].body.model).toBe('text-only-preview-test-model')

    // 首次带图，重试已剥离图像且在对应 role=tool 原位包含降级提示
    expect(JSON.stringify(fetchCalls[0].body)).toContain(IMG_SINGLE_DATA_URL)
    expect(JSON.stringify(fetchCalls[1].body)).not.toContain(IMG_SINGLE_DATA_URL)
    expect(JSON.stringify(fetchCalls[1].body)).not.toContain('image_url')
    const retryMessages = fetchCalls[1].body.messages as Array<Record<string, unknown>>
    const shotToolMsg = retryMessages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_shot')
    expect(String(shotToolMsg?.content ?? '')).toContain('工具图片已移除')
    expect(String(shotToolMsg?.content ?? '')).toContain('未附带画面内容')

    // 校验最终回复与用量事件
    expect(finalText).toContain('仅依据结构检查')
    expect(events.some((e) => e.type === 'usage' && e.promptTokens === 120 && e.completionTokens === 32)).toBe(true)

    // 诊断日志严禁包含 base64 图像正文，仅保留文件名与 MIME 元数据
    expect(traces.length).toBeGreaterThanOrEqual(1)
    const serializedTraces = JSON.stringify(traces)
    expect(serializedTraces).not.toContain('SINGLEFRAME')
    expect(serializedTraces).not.toContain('FRAMEONE')
    expect(serializedTraces).not.toContain('data:image/jpeg;base64')
    expect(serializedTraces).toContain('preview-banner-single.jpg')
  })

  it('新增 PREVIEW_SELF_CHECK_POLICY_PROMPT 已登记于 Prompt 注册表主对话定义中', () => {
    const compilerAsset = getPromptAssets().find((a) => a.key === PROMPT_KEYS.promptCompiler)
    expect(compilerAsset).toBeDefined()
    expect(compilerAsset?.definitions).toContain('electron/main/prompts/compiler.ts#PREVIEW_SELF_CHECK_POLICY_PROMPT')
    expect(toOpenAITool(builtinTools.find((t) => t.name === 'preview_screenshot')!)).toBeDefined()
  })
})

describe('Agent Loop 有意裁切页面端到端闭环：发现 → 修改 → 旧句柄失效 → 重开复验', () => {
  const originalFetch = globalThis.fetch
  let tmpRoot = ''
  let workspaceDir = ''

  beforeEach(async () => {
    loadRules('[]')
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'openmigo-preview-loop-'))
    workspaceDir = path.join(tmpRoot, 'ws')
    await fs.mkdir(workspaceDir, { recursive: true })
  })

  afterEach(async () => {
    globalThis.fetch = originalFetch
    configurePreviewEngine(null)
    clearSessionFileReadSnapshots('sess-loop-selfcheck')
    loadRules('[]')
    if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5 })
  })

  it('走通有意裁切 SVG 页面发现、file_edit 修改、旧句柄 handle_stale 阻断、重新 preview_open 复验与带图入模', async () => {
    const htmlPath = path.join(workspaceDir, 'banner.html')
    await fs.writeFile(
      htmlPath,
      '<!doctype html><html><title>Banner</title><body><svg viewBox="0 0 1200 675" preserveAspectRatio="xMidYMid slice"></svg></body></html>',
      'utf-8',
    )

    // 基于真实磁盘文件与 SHA-256 哈希的轻量状态引擎：精确模拟旧句柄修改后失效与 slice->meet 复验变化
    let seq = 0
    const handles = new Map<string, { sessionId: string; filePath: string; displayPath: string; fileHash: string; html: string; width: number; height: number }>()
    const statefulEngine: PreviewEngineService = {
      async open(input, scope: PreviewScope) {
        const bytes = await fs.readFile(input.filePath)
        const fileHash = createHash('sha256').update(bytes).digest('hex')
        const html = bytes.toString('utf-8')
        const handleId = `prv_loop_${String(++seq).padStart(4, '0')}`
        handles.set(handleId, {
          sessionId: scope.sessionId,
          filePath: input.filePath,
          displayPath: input.displayPath,
          fileHash,
          html,
          width: input.viewport.width,
          height: input.viewport.height,
        })
        return {
          handle: { handleId, displayPath: input.displayPath, fileHash, fileSizeBytes: bytes.byteLength, viewport: input.viewport, openedAt: Date.now() },
          title: 'Banner',
          diagnostics: emptyDiag(),
          replacedPreviousHandle: seq > 1,
        }
      },
      async inspect(input, scope: PreviewScope) {
        const h = handles.get(input.handleId)
        if (!h) throw new PreviewEngineError('handle_not_found', '句柄不存在')
        if (h.sessionId !== scope.sessionId) throw new PreviewEngineError('handle_session_mismatch', '跨会话拒绝')
        const currentHash = createHash('sha256').update(await fs.readFile(h.filePath)).digest('hex')
        if (currentHash !== h.fileHash) {
          handles.delete(input.handleId)
          throw new PreviewEngineError('handle_stale', '文件已修改，旧句柄失效，请重新 preview_open')
        }
        const isSlice = /preserveAspectRatio="[^"]*slice/i.test(h.html)
        return {
          handle: { handleId: input.handleId, displayPath: h.displayPath, fileHash: h.fileHash, fileSizeBytes: h.html.length, viewport: { width: h.width, height: h.height, deviceScaleFactor: 1 }, openedAt: Date.now() - 20 },
          inspection: {
            title: 'Banner',
            readyState: 'complete',
            viewport: { innerWidth: h.width, innerHeight: h.height, clientWidth: h.width, clientHeight: h.height, scrollWidth: h.width, scrollHeight: h.height, scrollX: 0, scrollY: 0 },
            overflow: { horizontalOverflowPx: 0, verticalOverflowPx: 0, hasHorizontalOverflow: false, hasVerticalOverflow: false },
            svgSummary: {
              isSingleFullscreenSvg: true,
              svgCount: 1,
              viewBox: '0 0 1200 675',
              preserveAspectRatio: isSlice ? 'xMidYMid slice' : 'xMidYMid meet',
              rect: { x: 0, y: 0, width: h.width, height: h.height },
              clippedEdges: isSlice ? ['left', 'right'] : [],
            },
            clippedOrOverflowingElements: [],
            interactiveElements: [],
          },
          diagnostics: emptyDiag(),
          inspectedAtMs: 20,
        }
      },
      async interact() { throw new Error('unused') },
      async screenshot(input, scope: PreviewScope) {
        const h = handles.get(input.handleId)
        if (!h || h.sessionId !== scope.sessionId) throw new PreviewEngineError('handle_not_found', '句柄无效')
        return {
          handle: { handleId: input.handleId, displayPath: h.displayPath, fileHash: h.fileHash, fileSizeBytes: h.html.length, viewport: { width: h.width, height: h.height, deviceScaleFactor: 1 }, openedAt: Date.now() - 30 },
          image: { dataUrl: IMG_SINGLE_DATA_URL, mimeType: 'image/jpeg', fileName: 'preview-banner-fixed.jpg' },
          width: 510,
          height: 800,
          byteLength: 2048,
          capturedAtMs: 30,
          possiblyBlank: false,
          diagnostics: emptyDiag(),
        }
      },
      async frames() { throw new Error('unused') },
      async releaseSession() { handles.clear() },
      async releaseRun() { handles.clear() },
      async disposeAll() { handles.clear() },
      getActiveHandleCount: () => handles.size,
    }
    configurePreviewEngine(statefulEngine)

    const registry = new ToolRegistry()
    for (const tool of builtinTools) registry.register(tool)

    const requestBodies: Array<Record<string, unknown>> = []
    let turn = 0
    const sseToolCalls = (calls: Array<{ id: string; name: string; args: Record<string, unknown> }>) => {
      const chunks = calls.map((c, index) => (
        `data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ index, id: c.id, function: { name: c.name, arguments: JSON.stringify(c.args) } }] }, finish_reason: null }],
        })}\n\n`
      ))
      chunks.push('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":50,"completion_tokens":20}}\n\n')
      chunks.push('data: [DONE]\n\n')
      return new Response(chunks.join(''), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }

    globalThis.fetch = vi.fn(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      requestBodies.push(body)
      turn++
      if (turn === 1) {
        return sseToolCalls([
          { id: 'c1', name: 'file_read', args: { path: 'banner.html' } },
          { id: 'c2', name: 'preview_open', args: { path: 'banner.html', width: 510, height: 800 } },
        ])
      }
      if (turn === 2) {
        return sseToolCalls([{ id: 'c3', name: 'preview_inspect', args: { handle_id: 'prv_loop_0001' } }])
      }
      if (turn === 3) {
        return sseToolCalls([
          { id: 'c4', name: 'file_edit', args: { path: 'banner.html', old_str: 'xMidYMid slice', new_str: 'xMidYMid meet' } },
        ])
      }
      if (turn === 4) {
        // 故意先尝试复用旧句柄，验证 handle_stale 生效
        return sseToolCalls([{ id: 'c5', name: 'preview_inspect', args: { handle_id: 'prv_loop_0001' } }])
      }
      if (turn === 5) {
        return sseToolCalls([{ id: 'c6', name: 'preview_open', args: { path: 'banner.html', width: 510, height: 800 } }])
      }
      if (turn === 6) {
        return sseToolCalls([
          { id: 'c7', name: 'preview_inspect', args: { handle_id: 'prv_loop_0002' } },
          { id: 'c8', name: 'preview_screenshot', args: { handle_id: 'prv_loop_0002' } },
        ])
      }
      const finalSse = [
        'data: {"choices":[{"delta":{"content":"已将 preserveAspectRatio 从 slice 改为 meet，重新打开最新版本后经结构检查与单帧视觉观察确认四角无裁切。"},"finish_reason":null}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":90,"completion_tokens":40}}\n\n',
        'data: [DONE]\n\n',
      ].join('')
      return new Response(finalSse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }) as typeof fetch

    const toolContext: ToolContext = {
      sessionId: 'sess-loop-selfcheck',
      runId: 'run-selfcheck-1',
      workdir: workspaceDir,
      workspaceRoot: workspaceDir,
      executionMode: 'auto',
      sandboxMode: 'workspace-write',
    }
    const config: LLMConfig = {
      provider: 'openai',
      apiKey: 'test-key',
      baseUrl: 'https://vision-ok-loop.example.com/v1',
      model: 'vision-preview-model',
    }

    const events: AgentStreamEvent[] = []
    for await (const ev of agentLoop(
      {
        config,
        systemPrompt: compileSubagentSystem('coder'),
        messages: [{ id: 'u1', role: 'user', content: '检查 banner.html 窄屏是否裁切，修复后复验', timestamp: 1 }],
        tools: registry.getAll(),
        executionMode: 'auto',
        confirmTool: async () => true,
        toolContext,
      },
      registry,
    )) {
      events.push(ev)
    }

    // 验证旧句柄在 file_edit 后确实触发失效错误
    const staleEvent = events.find((e) => e.type === 'tool_end' && e.callId === 'c5')
    expect(staleEvent).toMatchObject({ type: 'tool_end', isError: true })
    expect((staleEvent as { result?: string }).result).toContain('旧句柄失效')

    // 验证重开后结构检查确认无裁切，且最终送入模型的第 7 轮请求携带单帧视觉图像
    const fixedInspect = events.find((e) => e.type === 'tool_end' && e.callId === 'c7')
    expect(fixedInspect).toMatchObject({ type: 'tool_end', isError: false })
    expect((fixedInspect as { result?: string }).result).toContain('裁切边=无')

    const finalReqBody = requestBodies[requestBodies.length - 1]
    expect(JSON.stringify(finalReqBody)).toContain(IMG_SINGLE_DATA_URL)

    // 验证磁盘文件已被实际修复且最终回合正常完成
    const updatedDisk = await fs.readFile(htmlPath, 'utf-8')
    expect(updatedDisk).toContain('xMidYMid meet')
    expect(events.some((e) => e.type === 'done' && e.reason === 'completed')).toBe(true)
  })
})
