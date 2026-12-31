/**
 * DeepSeek 语音输入（ASR）与伙伴朗读（TTS）主进程服务、官方协议与竞态取消单元测试。
 *
 * 覆盖：
 * - 官方/非官方连接校验、缺失凭据、切换聊天模型隔离、知情授权硬阻断；
 * - 精确官方线缆协议断言：
 *   * ASR：POST multipart/form-data 至 `/v1/tools/asr`，仅含 `file` 字段（不含 `language`），严格读取顶层 `text`；
 *   * TTS：POST JSON `{ text, voice_id, format: 'pcm' }` 至 `/v1/tools/tts`（`voice_id` 仅 `stella` / `tide`），
 *     不发送 `input` / `voice` / `mp3` / `response_format` / `stream`，流式返回真实 24kHz signed 16-bit LE mono PCM 夹具；
 * - 汉字计 2 其余计 1 上限 10,000 与 64 KiB 请求体双上限；
 * - 并发控制、取消（含等待 settings/credential 阶段取消）、背压（async onEvent 暂停流读取）、
 *   超时/429 限流（零自动重试）、跨域重定向拦截、语句分段排除思考与代码块、草稿无损插入。
 */

import { describe, expect, it, vi } from 'vitest'
import {
  buildDeepSeekTtsRequestBody,
  checkOfficialDeepSeekSpeechConnection,
  countDeepSeekTtsWeightedChars,
  createSpeechSentenceSegmenter,
  decodeSignedPcm16LeChunk,
  DEEPSEEK_ASR_URL,
  DEEPSEEK_TTS_URL,
  encodeMonoPcm16Wav,
  encodeSignedPcm16Le,
  insertTranscriptIntoDraft,
  isOfficialDeepSeekEndpoint,
  resolveCompanionSpeechVoice,
  sanitizeTextForSpeech,
  SPEECH_ASR_MAX_BYTES,
  SPEECH_TTS_MAX_AUTO_SEGMENT_WEIGHTED_CHARS,
  SPEECH_TTS_MAX_PAYLOAD_BYTES,
  SPEECH_TTS_MAX_WEIGHTED_CHARS,
  SPEECH_TTS_PCM_SAMPLE_RATE,
  validateDeepSeekTtsPayload,
  validateMonoPcm16Wav,
  type SpeechTtsStreamEvent,
} from '../../src/shared/speech'
import type { ModelConnectionProfile } from '../../src/shared/types'
import { DeepSeekSpeechService } from '../../electron/main/services/speech-service'

const { getAllSettingsMock } = vi.hoisted(() => ({
  getAllSettingsMock: vi.fn(),
}))

vi.mock('../../electron/main/storage/settings-store', () => ({
  getAllSettings: getAllSettingsMock,
  getAllSettingsReadOnly: getAllSettingsMock,
}))

import { loadDeepSeekSpeechConfig, loadDeepSeekSpeechStatus } from '../../electron/main/llm/aux-config'

function makeValidWav(durationSec = 1, sampleRate = 16_000): Uint8Array {
  const sampleCount = Math.round(durationSec * sampleRate)
  const samples = new Float32Array(sampleCount)
  for (let i = 0; i < sampleCount; i += 1) {
    samples[i] = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.25
  }
  return encodeMonoPcm16Wav(samples, sampleRate)
}

/** 生成真实的 24kHz signed 16-bit little-endian 单声道 PCM 音频字节夹具（440Hz 正弦波）。 */
function makeRealPcm24kFixture(sampleCount = 480): { samples: Float32Array; bytes: Uint8Array } {
  const samples = new Float32Array(sampleCount)
  for (let i = 0; i < sampleCount; i += 1) {
    samples[i] = Math.sin((2 * Math.PI * 440 * i) / SPEECH_TTS_PCM_SAMPLE_RATE) * 0.4
  }
  return { samples, bytes: encodeSignedPcm16Le(samples) }
}

function makeAllConsentSettings(overrides: Record<string, string> = {}) {
  return {
    speechInputEnabled: 'true',
    speechInputCloudConsent: 'true',
    speechTtsMode: 'deepseek',
    speechTtsCloudConsent: 'true',
    speechAutoReadEnabled: 'true',
    speechAutoReadConsent: 'true',
    speechDefaultVoice: 'stella',
    speechVoiceByRole: '{}',
    ...overrides,
  }
}

describe('DeepSeek 官方连接校验与凭据装配（aux-config）', () => {
  it('仅接受精确官方端点 https://api.deepseek.com 与 /v1，拒绝代理/子域/http/自定义路径', () => {
    expect(isOfficialDeepSeekEndpoint('https://api.deepseek.com')).toBe(true)
    expect(isOfficialDeepSeekEndpoint('https://api.deepseek.com/')).toBe(true)
    expect(isOfficialDeepSeekEndpoint('https://api.deepseek.com/v1')).toBe(true)
    expect(isOfficialDeepSeekEndpoint('https://api.deepseek.com/v1/')).toBe(true)

    expect(isOfficialDeepSeekEndpoint('http://api.deepseek.com')).toBe(false)
    expect(isOfficialDeepSeekEndpoint('https://api.deepseek.com.evil.com/v1')).toBe(false)
    expect(isOfficialDeepSeekEndpoint('https://proxy.example.com/api.deepseek.com/v1')).toBe(false)
    expect(isOfficialDeepSeekEndpoint('https://api.deepseek.com/v1/proxy')).toBe(false)
    expect(isOfficialDeepSeekEndpoint('https://api.deepseek.com:8443/v1')).toBe(false)
    expect(isOfficialDeepSeekEndpoint('https://user:pass@api.deepseek.com/v1')).toBe(false)
    expect(isOfficialDeepSeekEndpoint('https://openrouter.ai/api/v1')).toBe(false)
  })

  it('校验 official 来源、presetId、provider 与明文 apiKey，拒绝中转/编程套餐/停用/缺 Key', () => {
    const official: ModelConnectionProfile = {
      id: 'ds-official',
      name: 'DeepSeek 官方',
      source: 'official',
      presetId: 'deepseek',
      provider: 'auto',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-official-fixture',
      model: 'deepseek-chat',
      enabled: true,
    }
    expect(checkOfficialDeepSeekSpeechConnection(official, { requirePlainApiKey: true })).toEqual({ ok: true })
    expect(checkOfficialDeepSeekSpeechConnection({ ...official, source: 'relay' }, { requirePlainApiKey: true }))
      .toEqual({ ok: false, reason: 'non-official-source' })
    expect(checkOfficialDeepSeekSpeechConnection({ ...official, source: 'coding' }, { requirePlainApiKey: true }))
      .toEqual({ ok: false, reason: 'non-official-source' })
    expect(checkOfficialDeepSeekSpeechConnection({ ...official, presetId: 'openrouter' }, { requirePlainApiKey: true }))
      .toEqual({ ok: false, reason: 'non-official-preset' })
    expect(checkOfficialDeepSeekSpeechConnection({ ...official, provider: 'anthropic' }, { requirePlainApiKey: true }))
      .toEqual({ ok: false, reason: 'incompatible-provider' })
    expect(checkOfficialDeepSeekSpeechConnection({ ...official, enabled: false }, { requirePlainApiKey: true }))
      .toEqual({ ok: false, reason: 'disabled' })
    expect(checkOfficialDeepSeekSpeechConnection({ ...official, apiKey: '' }, { requirePlainApiKey: true }))
      .toEqual({ ok: false, reason: 'missing-api-key' })
  })

  it('切换聊天主模型路由不改变语音官方连接，且脱敏状态绝不返回 apiKey', async () => {
    const connections: ModelConnectionProfile[] = [
      {
        id: 'conn-openai',
        name: 'OpenAI 主对话',
        source: 'official',
        presetId: 'openai',
        provider: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-openai-chat',
        model: 'gpt-4o',
        enabled: true,
      },
      {
        id: 'conn-ds',
        name: 'DeepSeek 官方',
        source: 'official',
        presetId: 'deepseek',
        provider: 'auto',
        baseUrl: 'https://api.deepseek.com',
        apiKey: 'sk-deepseek-secret-xyz',
        model: 'deepseek-chat',
        enabled: true,
      },
    ]

    getAllSettingsMock.mockResolvedValue({
      modelConnections: JSON.stringify(connections),
      modelRoutes: JSON.stringify([{ purpose: 'primary', connectionId: 'conn-openai', model: 'gpt-4o', enabled: true }]),
      speechConnectionId: 'conn-ds',
      speechInputEnabled: 'false',
      speechInputCloudConsent: 'false',
      speechTtsMode: 'system',
      speechTtsCloudConsent: 'false',
      speechAutoReadEnabled: 'false',
      speechAutoReadConsent: 'false',
      speechDefaultVoice: 'stella',
      speechVoiceByRole: '{"hang":"tide"}',
    })

    const resolved = await loadDeepSeekSpeechConfig()
    expect(resolved.ok).toBe(true)
    if (resolved.ok) {
      expect(resolved.config.connectionId).toBe('conn-ds')
      expect(resolved.config.asrUrl).toBe(DEEPSEEK_ASR_URL)
      expect(resolved.config.ttsUrl).toBe(DEEPSEEK_TTS_URL)
      expect(resolved.config.apiKey).toBe('sk-deepseek-secret-xyz')
    }

    const status = await loadDeepSeekSpeechStatus()
    expect(status.ready).toBe(true)
    expect(status.ttsMode).toBe('system')
    expect(status.inputEnabled).toBe(false)
    expect(status.autoReadEnabled).toBe(false)
    expect(status.defaultVoice).toBe('stella')
    expect(status.voiceByRole).toEqual({ hang: 'tide' })
    expect(JSON.stringify(status)).not.toContain('sk-deepseek-secret-xyz')
    expect(JSON.stringify(status)).not.toContain('sk-openai-chat')
  })

  it('未选连接、非官方连接或缺失凭据时 fail-closed 且不借用主聊天连接', async () => {
    getAllSettingsMock.mockResolvedValue({
      modelConnections: JSON.stringify([
        {
          id: 'conn-relay',
          name: '中转 DeepSeek',
          source: 'relay',
          presetId: 'openrouter',
          baseUrl: 'https://openrouter.ai/api/v1',
          apiKey: 'sk-relay',
          model: 'deepseek/deepseek-chat',
          enabled: true,
        },
      ]),
      modelRoutes: JSON.stringify([{ purpose: 'primary', connectionId: 'conn-relay', model: 'deepseek/deepseek-chat', enabled: true }]),
      speechConnectionId: 'conn-relay',
      llmApiKey: 'sk-legacy-should-never-be-used',
    })

    const relayRes = await loadDeepSeekSpeechConfig()
    expect(relayRes.ok).toBe(false)
    if (!relayRes.ok) expect(relayRes.reason).toBe('non-official-source')

    const missingRes = await loadDeepSeekSpeechConfig({ connectionId: '' })
    expect(missingRes.ok).toBe(false)
  })
})

describe('官方 TTS 计费字数（汉字计2其余1）、64 KiB 上限、WAV 与真实 PCM 奇数字节解码', () => {
  it('汉字计 2、其余计 1，严格校验 10,000 计费字符上限与 64 KiB 载荷上限', () => {
    expect(countDeepSeekTtsWeightedChars('你好')).toBe(4)
    expect(countDeepSeekTtsWeightedChars('Hello!')).toBe(6)
    expect(countDeepSeekTtsWeightedChars('你好Hi，123')).toBe(2 + 2 + 1 + 1 + 1 + 3)

    // 边界：5000 个汉字 = 10,000 计费字符（放行），5001 个汉字 = 10,002（拒绝）
    const okHan = validateDeepSeekTtsPayload('汉'.repeat(5_000), 'stella', 'manual')
    expect(okHan.ok).toBe(true)
    if (okHan.ok) expect(okHan.weightedChars).toBe(SPEECH_TTS_MAX_WEIGHTED_CHARS)

    const overHan = validateDeepSeekTtsPayload('汉'.repeat(5_001), 'stella', 'manual')
    expect(overHan).toMatchObject({ ok: false, code: 'TEXT_TOO_LONG' })

    // 边界：10,000 ASCII = 10,000（放行），10,001 ASCII（拒绝）
    expect(validateDeepSeekTtsPayload('a'.repeat(10_000), 'tide', 'manual').ok).toBe(true)
    expect(validateDeepSeekTtsPayload('a'.repeat(10_001), 'tide', 'manual')).toMatchObject({ ok: false, code: 'TEXT_TOO_LONG' })

    // 边界：超过 64 KiB 请求体（即使提前在字数循环前也必须拦截并提示 64 KiB）
    const over64KiB = validateDeepSeekTtsPayload('a'.repeat(SPEECH_TTS_MAX_PAYLOAD_BYTES), 'stella', 'manual')
    expect(over64KiB.ok).toBe(false)
    if (!over64KiB.ok) expect(over64KiB.error).toContain('64 KiB')

    // 自动朗读单段上限
    const overAuto = validateDeepSeekTtsPayload('汉'.repeat(SPEECH_TTS_MAX_AUTO_SEGMENT_WEIGHTED_CHARS / 2 + 1), 'stella', 'auto')
    expect(overAuto).toMatchObject({ ok: false, code: 'TEXT_TOO_LONG' })

    // 官方请求体构造精确键集
    expect(buildDeepSeekTtsRequestBody('你好世界', 'stella')).toEqual({
      text: '你好世界',
      voice_id: 'stella',
      format: 'pcm',
    })
  })

  it('真实 24kHz signed 16-bit LE mono PCM 按奇数字节跨块切分后解码与整块逐样本一致', () => {
    const { bytes } = makeRealPcm24kFixture(320) // 640 bytes
    const fullDecoded = decodeSignedPcm16LeChunk(bytes, null)
    expect(fullDecoded.nextCarryByte).toBeNull()
    expect(fullDecoded.samples.length).toBe(320)

    // 故意按奇数字节边界切分：1, 3, 5, 7, 13, 101, 剩余
    const splitSizes = [1, 3, 5, 7, 13, 101, bytes.byteLength]
    const collected: number[] = []
    let carry: Uint8Array | null = null
    let offset = 0
    for (const size of splitSizes) {
      if (offset >= bytes.byteLength) break
      const slice = bytes.subarray(offset, Math.min(bytes.byteLength, offset + size))
      offset += slice.byteLength
      const res = decodeSignedPcm16LeChunk(slice, carry)
      carry = res.nextCarryByte
      for (const s of res.samples) collected.push(s)
    }

    expect(carry).toBeNull()
    expect(collected.length).toBe(fullDecoded.samples.length)
    for (let i = 0; i < collected.length; i += 1) {
      expect(collected[i]).toBeCloseTo(fullDecoded.samples[i], 6)
    }
  })

  it('严格校验单声道 16 位 PCM WAV 及 120s / 8 MiB 上限', () => {
    const okWav = makeValidWav(1.5, 16_000)
    const okCheck = validateMonoPcm16Wav(okWav)
    expect(okCheck.ok).toBe(true)
    if (okCheck.ok) {
      expect(okCheck.channels).toBe(1)
      expect(okCheck.bitsPerSample).toBe(16)
      expect(okCheck.durationSec).toBeCloseTo(1.5, 2)
    }

    expect(validateMonoPcm16Wav(new Uint8Array([1, 2, 3, 4]))).toMatchObject({ ok: false, code: 'INVALID_WAV_HEADER' })

    const stereo = new Uint8Array(okWav)
    new DataView(stereo.buffer, stereo.byteOffset, stereo.byteLength).setUint16(22, 2, true)
    expect(validateMonoPcm16Wav(stereo)).toMatchObject({ ok: false, code: 'UNSUPPORTED_CHANNELS' })

    const floatWav = new Uint8Array(okWav)
    new DataView(floatWav.buffer).setUint16(20, 3, true)
    expect(validateMonoPcm16Wav(floatWav)).toMatchObject({ ok: false, code: 'UNSUPPORTED_AUDIO_FORMAT' })

    expect(validateMonoPcm16Wav(makeValidWav(1, 12_000))).toMatchObject({ ok: false, code: 'UNSUPPORTED_SAMPLE_RATE' })
    const tooLong = makeValidWav(121, 8_000)
    expect(validateMonoPcm16Wav(tooLong)).toMatchObject({ ok: false, code: 'DURATION_TOO_LONG' })

    const tooBig = new Uint8Array(SPEECH_ASR_MAX_BYTES + 1)
    expect(validateMonoPcm16Wav(tooBig)).toMatchObject({ ok: false, code: 'FILE_TOO_LARGE' })
  })

  it('流式语句分段器跨 chunk 排除思考块与围栏代码块，仅输出稳定语句', () => {
    const seg = createSpeechSentenceSegmenter({ minChars: 8, maxSegmentChars: 120 })
    const out: string[] = []
    out.push(...seg.push('<thi'))
    out.push(...seg.push('nk>这段内部推理绝对不能被朗读出来。</th'))
    out.push(...seg.push('ink>今天下午风挺轻的，我们先把方案拆清楚。'))
    out.push(...seg.push('这里有一段代码：\n``'))
    out.push(...seg.push('`ts\nconst secretCode = 123\nconsole.log(secretCode)\n``'))
    out.push(...seg.push('`\n最后把收尾说明补完整即可。'))
    out.push(...seg.flush())

    expect(out.length).toBeGreaterThanOrEqual(2)
    const joined = out.join(' ')
    expect(joined).toContain('今天下午风挺轻的')
    expect(joined).toContain('最后把收尾说明补完整即可')
    expect(joined).not.toContain('内部推理')
    expect(joined).not.toContain('secretCode')
  })

  it('sanitizeTextForSpeech、insertTranscriptIntoDraft 与伙伴音色默认 stella 回落', () => {
    const cleaned = sanitizeTextForSpeech('### 标题\n看这里 [文档说明](https://example.com/a) 和 `src/a/b.ts` 还有 https://a.b/c')
    expect(cleaned).toContain('标题')
    expect(cleaned).toContain('文档说明')
    expect(cleaned).not.toContain('https://')
    expect(cleaned).not.toContain('src/a/b.ts')

    expect(insertTranscriptIntoDraft('原有草稿，', '补充一句转写').nextDraft).toBe('原有草稿，补充一句转写')
    expect(insertTranscriptIntoDraft('前半句后半句', '插入内容', { start: 3, end: 3 }).nextDraft).toBe('前半句插入内容后半句')

    expect(resolveCompanionSpeechVoice('lin', '{"hang":"tide"}', 'stella')).toBe('stella')
    expect(resolveCompanionSpeechVoice('hang', '{"hang":"tide"}', 'stella')).toBe('tide')
    expect(resolveCompanionSpeechVoice('other', '{"other":"starfish"}', 'invalid')).toBe('stella')
  })
})

describe('DeepSeekSpeechService 官方精确协议、背压与取消竞态', () => {
  const validCredential = async () => ({
    ok: true as const,
    config: {
      connectionId: 'ds-official',
      connectionName: 'DeepSeek 官方',
      apiKey: 'sk-test-secret-key',
      origin: 'https://api.deepseek.com' as const,
      asrUrl: DEEPSEEK_ASR_URL,
      ttsUrl: DEEPSEEK_TTS_URL,
    },
  })

  it('未授权或开关关闭时硬阻断 ASR 与 TTS，零 fetch 调用', async () => {
    const fetchMock = vi.fn()
    const service = new DeepSeekSpeechService({
      fetchImpl: fetchMock as unknown as typeof fetch,
      loadCredential: validCredential,
      loadSettings: async () => makeAllConsentSettings({
        speechInputEnabled: 'false',
        speechInputCloudConsent: 'false',
        speechTtsMode: 'system',
        speechTtsCloudConsent: 'false',
        speechAutoReadEnabled: 'false',
        speechAutoReadConsent: 'false',
      }),
    })
    const ctx = { windowId: 1, isActive: () => true }

    expect(await service.transcribe(ctx, { taskId: 't1', sessionId: 's1', wavBytes: makeValidWav(0.5) }))
      .toMatchObject({ ok: false, code: 'CONSENT_REQUIRED' })
    expect(await service.synthesizeStream(ctx, { taskId: 't2', sessionId: 's1', text: '试听一句', purpose: 'audition' }, () => {}))
      .toMatchObject({ ok: false, code: 'CONSENT_REQUIRED' })
    expect(await service.synthesizeStream(ctx, { taskId: 't3', sessionId: 's1', text: '自动朗读一句', purpose: 'auto' }, () => {}))
      .toMatchObject({ ok: false, code: 'CONSENT_REQUIRED' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('ASR 精确协议断言：POST multipart 仅含 file 字段、绝不含 language、严格解析响应 text', async () => {
    const wav = makeValidWav(0.5)
    let capturedFormKeys: string[] = []
    let capturedFileBytes = 0
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe(DEEPSEEK_ASR_URL)
      expect(init?.method).toBe('POST')
      expect(init?.redirect).toBe('manual')
      expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer sk-test-secret-key')
      expect(init?.body).toBeInstanceOf(FormData)
      const form = init?.body as FormData
      capturedFormKeys = [...form.keys()]
      const fileEntry = form.get('file') as Blob
      capturedFileBytes = (await fileEntry.arrayBuffer()).byteLength
      return new Response(JSON.stringify({ request_id: 'req-1', text: '你好，这是测试转写。', duration_ms: 500 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })
    const service = new DeepSeekSpeechService({
      fetchImpl: fetchMock as unknown as typeof fetch,
      loadCredential: validCredential,
      loadSettings: async () => makeAllConsentSettings(),
    })

    const res = await service.transcribe(
      { windowId: 1, isActive: () => true },
      { taskId: 'asr-1', sessionId: 'sess-1', wavBytes: wav },
    )
    expect(res).toMatchObject({ ok: true, taskId: 'asr-1', sessionId: 'sess-1', text: '你好，这是测试转写。' })
    expect(capturedFormKeys).toEqual(['file'])
    expect(capturedFileBytes).toBe(wav.byteLength)

    // 缺少顶层 text 字段时拒绝（不猜 transcript）
    const badJsonSvc = new DeepSeekSpeechService({
      fetchImpl: (async () => new Response(JSON.stringify({ transcript: 'wrong-field' }), { status: 200 })) as unknown as typeof fetch,
      loadCredential: validCredential,
      loadSettings: async () => makeAllConsentSettings(),
    })
    expect(await badJsonSvc.transcribe({ windowId: 1, isActive: () => true }, { taskId: 'asr-bad', sessionId: 's1', wavBytes: wav }))
      .toMatchObject({ ok: false, code: 'UPSTREAM_ERROR' })
  })

  it('TTS 精确协议断言：POST JSON 仅含 text / voice_id(stella|tide) / format(pcm)，按块流式输出真实 24kHz PCM 并支持背压', async () => {
    const pcm = makeRealPcm24kFixture(240) // 480 bytes
    const chunkA = pcm.bytes.subarray(0, 111) // 故意奇数字节
    const chunkB = pcm.bytes.subarray(111)
    let capturedBody: Record<string, unknown> | null = null
    let pullCount = 0

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe(DEEPSEEK_TTS_URL)
      expect(init?.method).toBe('POST')
      expect(init?.redirect).toBe('manual')
      expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer sk-test-secret-key')
      expect((init?.headers as Record<string, string>)?.['Content-Type']).toBe('application/json')
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>

      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pullCount += 1
          if (pullCount === 1) controller.enqueue(chunkA)
          else if (pullCount === 2) controller.enqueue(chunkB)
          else controller.close()
        },
      })
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'audio/pcm' } })
    })

    const service = new DeepSeekSpeechService({
      fetchImpl: fetchMock as unknown as typeof fetch,
      loadCredential: validCredential,
      loadSettings: async () => makeAllConsentSettings({ speechVoiceByRole: '{"hang":"tide"}' }),
    })

    const events: SpeechTtsStreamEvent[] = []
    let releaseBackpressure!: () => void
    let secondChunkReleased = false

    const pending = service.synthesizeStream(
      { windowId: 2, isActive: () => true },
      { taskId: 'tts-pcm-1', sessionId: 'sess-pcm', text: '海风吹过来啦。', roleId: 'hang', purpose: 'manual' },
      async (ev) => {
        events.push(ev)
        if (ev.type === 'chunk' && ev.seq === 0) {
          await new Promise<void>((resolve) => {
            releaseBackpressure = () => {
              secondChunkReleased = true
              resolve()
            }
          })
        }
      },
    )

    // 第 1 块被背压挂起时，第 2 块尚未推给消费者
    await vi.waitFor(() => expect(events.filter((e) => e.type === 'chunk')).toHaveLength(1))
    expect(secondChunkReleased).toBe(false)

    releaseBackpressure()
    const result = await pending
    expect(result).toMatchObject({
      ok: true,
      taskId: 'tts-pcm-1',
      sessionId: 'sess-pcm',
      voiceId: 'tide',
      format: 'pcm',
      mimeType: 'audio/pcm',
      sampleRate: 24_000,
      channels: 1,
      bitsPerSample: 16,
      totalBytes: pcm.bytes.byteLength,
    })

    // 精确核对请求体键名与值，绝无旧字段 input / voice / response_format / stream / mp3
    expect(capturedBody).toEqual({
      text: '海风吹过来啦。',
      voice_id: 'tide',
      format: 'pcm',
    })
    expect(Object.keys(capturedBody!).sort()).toEqual(['format', 'text', 'voice_id'])

    const receivedChunks = events.filter((e): e is Extract<SpeechTtsStreamEvent, { type: 'chunk' }> => e.type === 'chunk')
    expect(receivedChunks).toHaveLength(2)
    expect(receivedChunks[0].audioBytes.byteLength).toBe(111)
    expect(receivedChunks[1].audioBytes.byteLength).toBe(pcm.bytes.byteLength - 111)
    expect(receivedChunks[0].sampleRate).toBe(24_000)
    expect(events.at(-1)).toMatchObject({ type: 'done', totalBytes: pcm.bytes.byteLength, sampleRate: 24_000 })
  })

  it('拒绝非法音色（含旧名 starfish/undertow）、超计费字符/超 64KiB 请求体（零 fetch）', async () => {
    const fetchMock = vi.fn()
    const service = new DeepSeekSpeechService({
      fetchImpl: fetchMock as unknown as typeof fetch,
      loadCredential: validCredential,
      loadSettings: async () => makeAllConsentSettings(),
    })
    const ctx = { windowId: 1, isActive: () => true }

    for (const invalidVoice of ['starfish', 'undertow', 'alloy']) {
      expect(await service.synthesizeStream(
        ctx,
        { taskId: `tts-v-${invalidVoice}`, sessionId: 's1', text: '你好', voiceId: invalidVoice as never, purpose: 'manual' },
        () => {},
      )).toMatchObject({ ok: false, code: 'INVALID_VOICE' })
    }

    expect(await service.synthesizeStream(
      ctx,
      { taskId: 'tts-han-over', sessionId: 's1', text: '汉'.repeat(5_001), purpose: 'manual' },
      () => {},
    )).toMatchObject({ ok: false, code: 'TEXT_TOO_LONG' })

    expect(await service.synthesizeStream(
      ctx,
      { taskId: 'tts-64k-over', sessionId: 's1', text: 'x'.repeat(SPEECH_TTS_MAX_PAYLOAD_BYTES), purpose: 'manual' },
      () => {},
    )).toMatchObject({ ok: false, code: 'TEXT_TOO_LONG' })

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('竞态：在等待 loadSettings 或 loadCredential 期间取消 ASR 与 TTS 必须立即生效且零 fetch', async () => {
    const fetchMock = vi.fn()

    // 1. ASR 在 loadSettings 挂起期间被 cancel
    let resolveSettings!: (v: ReturnType<typeof makeAllConsentSettings>) => void
    const asrSettingsSvc = new DeepSeekSpeechService({
      fetchImpl: fetchMock as unknown as typeof fetch,
      loadSettings: () => new Promise((r) => { resolveSettings = r }),
      loadCredential: validCredential,
    })
    const asrPending1 = asrSettingsSvc.transcribe(
      { windowId: 31, isActive: () => true },
      { taskId: 'asr-wait-settings', sessionId: 's1', wavBytes: makeValidWav(0.5) },
    )
    expect(asrSettingsSvc.cancel(31, { taskId: 'asr-wait-settings', kind: 'asr' }).cancelledTaskIds)
      .toEqual(['asr-wait-settings'])
    resolveSettings(makeAllConsentSettings())
    expect(await asrPending1).toMatchObject({ ok: false, code: 'CANCELLED' })
    expect(asrSettingsSvc.getActiveTaskCount()).toBe(0)

    // 2. ASR 在 loadCredential 挂起期间被 cancelAllByKind
    let resolveCredAsr!: (v: Awaited<ReturnType<typeof validCredential>>) => void
    const asrCredSvc = new DeepSeekSpeechService({
      fetchImpl: fetchMock as unknown as typeof fetch,
      loadSettings: async () => makeAllConsentSettings(),
      loadCredential: () => new Promise((r) => { resolveCredAsr = r }),
    })
    const asrPending2 = asrCredSvc.transcribe(
      { windowId: 32, isActive: () => true },
      { taskId: 'asr-wait-cred', sessionId: 's1', wavBytes: makeValidWav(0.5) },
    )
    await vi.waitFor(() => expect(resolveCredAsr).toBeTypeOf('function'))
    expect(asrCredSvc.cancelAllByKind('asr')).toEqual(['asr-wait-cred'])
    resolveCredAsr(await validCredential())
    expect(await asrPending2).toMatchObject({ ok: false, code: 'CANCELLED' })
    expect(asrCredSvc.getActiveTaskCount()).toBe(0)

    // 3. TTS 在 loadCredential 挂起期间被 cancel
    let resolveCredTts!: (v: Awaited<ReturnType<typeof validCredential>>) => void
    const ttsCredSvc = new DeepSeekSpeechService({
      fetchImpl: fetchMock as unknown as typeof fetch,
      loadSettings: async () => makeAllConsentSettings(),
      loadCredential: () => new Promise((r) => { resolveCredTts = r }),
    })
    const ttsEvents: SpeechTtsStreamEvent[] = []
    const ttsPending = ttsCredSvc.synthesizeStream(
      { windowId: 33, isActive: () => true },
      { taskId: 'tts-wait-cred', sessionId: 's1', text: '测试取消', purpose: 'manual' },
      (ev) => { ttsEvents.push(ev) },
    )
    await vi.waitFor(() => expect(resolveCredTts).toBeTypeOf('function'))
    expect(ttsCredSvc.cancel(33, { taskId: 'tts-wait-cred', kind: 'tts' }).cancelledTaskIds)
      .toEqual(['tts-wait-cred'])
    resolveCredTts(await validCredential())
    expect(await ttsPending).toMatchObject({ ok: false, code: 'CANCELLED' })
    expect(ttsEvents).toEqual([{ type: 'cancelled', taskId: 'tts-wait-cred', sessionId: 's1' }])
    expect(ttsCredSvc.getActiveTaskCount()).toBe(0)

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('拦截 3xx 重定向、429 限流与超时，且绝不自动重试', async () => {
    const redirectFetch = vi.fn(async () => new Response(null, { status: 302, headers: { Location: 'https://evil.example/asr' } }))
    const redirectSvc = new DeepSeekSpeechService({
      fetchImpl: redirectFetch as unknown as typeof fetch,
      loadCredential: validCredential,
      loadSettings: async () => makeAllConsentSettings(),
    })
    expect(await redirectSvc.transcribe({ windowId: 1, isActive: () => true }, { taskId: 'r1', sessionId: 's1', wavBytes: makeValidWav(0.5) }))
      .toMatchObject({ ok: false, code: 'REDIRECT_BLOCKED' })
    expect(redirectFetch).toHaveBeenCalledTimes(1)

    const rateFetch = vi.fn(async () => new Response('rate limit', { status: 429, headers: { 'Retry-After': '12' } }))
    const rateSvc = new DeepSeekSpeechService({
      fetchImpl: rateFetch as unknown as typeof fetch,
      loadCredential: validCredential,
      loadSettings: async () => makeAllConsentSettings(),
    })
    expect(await rateSvc.transcribe({ windowId: 1, isActive: () => true }, { taskId: 'r2', sessionId: 's1', wavBytes: makeValidWav(0.5) }))
      .toMatchObject({ ok: false, code: 'RATE_LIMITED', retryable: true, retryAfterMs: 12_000 })
    expect(rateFetch).toHaveBeenCalledTimes(1)

    const stallFetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }))
    const timeoutSvc = new DeepSeekSpeechService({
      fetchImpl: stallFetch as unknown as typeof fetch,
      loadCredential: validCredential,
      loadSettings: async () => makeAllConsentSettings(),
      timeoutMs: 25,
    })
    expect(await timeoutSvc.transcribe({ windowId: 1, isActive: () => true }, { taskId: 'r3', sessionId: 's1', wavBytes: makeValidWav(0.5) }))
      .toMatchObject({ ok: false, code: 'TIMEOUT', retryable: true })
    expect(stallFetch).toHaveBeenCalledTimes(1)
  })

  it('取消在途 ASR 与流式 PCM TTS 会触发 AbortSignal 并丢弃晚到响应，同时限制并发', async () => {
    let resolveLateAsr!: (resp: Response) => void
    let capturedSignal: AbortSignal | undefined
    const asrFetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined
      return new Promise<Response>((resolve) => { resolveLateAsr = resolve })
    })
    const service = new DeepSeekSpeechService({
      fetchImpl: asrFetch as unknown as typeof fetch,
      loadCredential: validCredential,
      loadSettings: async () => makeAllConsentSettings(),
    })
    const ctx = { windowId: 7, isActive: () => true }

    const first = service.transcribe(ctx, { taskId: 'asr-a', sessionId: 'sess-a', wavBytes: makeValidWav(0.5) })
    await vi.waitFor(() => expect(asrFetch).toHaveBeenCalledTimes(1))

    const second = await service.transcribe(ctx, { taskId: 'asr-b', sessionId: 'sess-a', wavBytes: makeValidWav(0.5) })
    expect(second).toMatchObject({ ok: false, code: 'CONCURRENCY_LIMIT' })
    expect(asrFetch).toHaveBeenCalledTimes(1)

    expect(service.cancel(7, { taskId: 'asr-a', kind: 'asr' }).cancelledTaskIds).toEqual(['asr-a'])
    expect(capturedSignal?.aborted).toBe(true)

    resolveLateAsr(new Response(JSON.stringify({ text: '晚到转写不应返回' }), { status: 200 }))
    expect(await first).toMatchObject({ ok: false, code: 'CANCELLED' })

    const pcm = makeRealPcm24kFixture(200)
    let controllerRef!: ReadableStreamDefaultController<Uint8Array>
    const ttsFetch = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controllerRef = controller
        controller.enqueue(pcm.bytes.subarray(0, 100))
      },
    }), { status: 200, headers: { 'Content-Type': 'audio/pcm' } }))

    const ttsSvc = new DeepSeekSpeechService({
      fetchImpl: ttsFetch as unknown as typeof fetch,
      loadCredential: validCredential,
      loadSettings: async () => makeAllConsentSettings(),
    })
    const events: SpeechTtsStreamEvent[] = []
    const ttsPending = ttsSvc.synthesizeStream(ctx, { taskId: 'tts-1', sessionId: 'sess-a', text: '第一段测试朗读', purpose: 'manual' }, (ev) => {
      events.push(ev)
      if (ev.type === 'chunk') {
        ttsSvc.cancel(7, { taskId: 'tts-1', kind: 'tts' })
        controllerRef.enqueue(pcm.bytes.subarray(100))
        controllerRef.close()
      }
    })
    expect(await ttsPending).toMatchObject({ ok: false, code: 'CANCELLED' })
    expect(events.filter((e) => e.type === 'chunk')).toHaveLength(1)
    expect(events.some((e) => e.type === 'done')).toBe(false)
  })
})

describe('DeepSeekSpeechService 智能分段增补（授权隔离、账本去重、累计超限与取消墓碑）', () => {
  const validCredential = async () => ({
    ok: true as const,
    config: {
      connectionId: 'conn-ds',
      connectionName: 'DeepSeek 官方',
      apiKey: 'sk-ds-fixture-key',
      origin: 'https://api.deepseek.com' as const,
      asrUrl: DEEPSEEK_ASR_URL,
      ttsUrl: DEEPSEEK_TTS_URL,
    },
  })

  it('授权隔离：已有整段授权（speechInputCloudConsent=true）绝不能代替分段授权（speechInputSegmentedConsent）', async () => {
    const fetchSpy = vi.fn()
    const svc = new DeepSeekSpeechService({
      fetchImpl: fetchSpy as unknown as typeof fetch,
      loadCredential: validCredential,
      loadSettings: async () => makeAllConsentSettings({
        speechInputMode: 'segmented',
        speechInputCloudConsent: 'true',
        speechInputSegmentedConsent: 'false',
      }),
    })

    const res = await svc.transcribe(
      { windowId: 1, isActive: () => true },
      {
        taskId: 'seg-0',
        sessionId: 'sess-1',
        roleId: 'lin',
        recordingId: 'rec-1',
        mode: 'segmented',
        segmentIndex: 0,
        wavBytes: makeValidWav(0.5),
      },
    )
    expect(res).toMatchObject({ ok: false, code: 'CONSENT_REQUIRED' })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('模式复核：设置切换为 whole 时拒绝 segmented 请求（MODE_MISMATCH）', async () => {
    const fetchSpy = vi.fn()
    const svc = new DeepSeekSpeechService({
      fetchImpl: fetchSpy as unknown as typeof fetch,
      loadCredential: validCredential,
      loadSettings: async () => makeAllConsentSettings({
        speechInputMode: 'whole',
        speechInputCloudConsent: 'true',
        speechInputSegmentedConsent: 'true',
      }),
    })

    const res = await svc.transcribe(
      { windowId: 1, isActive: () => true },
      {
        taskId: 'seg-0',
        sessionId: 'sess-1',
        roleId: 'lin',
        recordingId: 'rec-mode-mismatch',
        mode: 'segmented',
        segmentIndex: 0,
        wavBytes: makeValidWav(0.5),
      },
    )
    expect(res).toMatchObject({ ok: false, code: 'MODE_MISMATCH' })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('按窗口+角色+会话+录音任务+段序号隔离：重复段拒写（DUPLICATE_SEGMENT）、跨会话/角色拦截、累计超 120s 拦截', async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ text: 'ok' }), { status: 200 }))
    const svc = new DeepSeekSpeechService({
      fetchImpl: fetchSpy as unknown as typeof fetch,
      loadCredential: validCredential,
      loadSettings: async () => makeAllConsentSettings({
        speechInputMode: 'segmented',
        speechInputSegmentedConsent: 'true',
      }),
    })
    const ctx = { windowId: 5, isActive: () => true }

    // 第 0 段 70s 成功
    const seg0 = await svc.transcribe(ctx, {
      taskId: 'seg-0',
      sessionId: 'sess-a',
      roleId: 'lin',
      recordingId: 'rec-iso',
      mode: 'segmented',
      segmentIndex: 0,
      wavBytes: makeValidWav(70),
    })
    expect(seg0).toMatchObject({ ok: true, text: 'ok', segmentIndex: 0, recordingId: 'rec-iso' })
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    // 同段序号重复提交 -> 每段最多写入一次，零二次 fetch
    const dup = await svc.transcribe(ctx, {
      taskId: 'seg-0-dup',
      sessionId: 'sess-a',
      roleId: 'lin',
      recordingId: 'rec-iso',
      mode: 'segmented',
      segmentIndex: 0,
      wavBytes: makeValidWav(1),
    })
    expect(dup).toMatchObject({ ok: false, code: 'DUPLICATE_SEGMENT' })
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    // 同一 recordingId 换会话或换角色 -> 拒绝
    const crossSession = await svc.transcribe(ctx, {
      taskId: 'seg-1-bad-sess',
      sessionId: 'sess-b',
      roleId: 'lin',
      recordingId: 'rec-iso',
      mode: 'segmented',
      segmentIndex: 1,
      wavBytes: makeValidWav(1),
    })
    expect(crossSession).toMatchObject({ ok: false, code: 'INVALID_INPUT' })

    const crossRole = await svc.transcribe(ctx, {
      taskId: 'seg-1-bad-role',
      sessionId: 'sess-a',
      roleId: 'hang',
      recordingId: 'rec-iso',
      mode: 'segmented',
      segmentIndex: 1,
      wavBytes: makeValidWav(1),
    })
    expect(crossRole).toMatchObject({ ok: false, code: 'INVALID_INPUT' })

    // 累计超过 120s（70s + 55s = 125s > 120s）-> 拒绝且零 fetch
    const overLimit = await svc.transcribe(ctx, {
      taskId: 'seg-1-over',
      sessionId: 'sess-a',
      roleId: 'lin',
      recordingId: 'rec-iso',
      mode: 'segmented',
      segmentIndex: 1,
      wavBytes: makeValidWav(55),
    })
    expect(overLimit).toMatchObject({ ok: false, code: 'AUDIO_TOO_LONG' })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('分段并发受限于 2 且按 recordingId 隔离；cancel(recordingId) 留墓碑阻断后续迟到分段', async () => {
    const resolvers: Array<(r: Response) => void> = []
    const fetchSpy = vi.fn(() => new Promise<Response>((r) => { resolvers.push(r) }))
    const svc = new DeepSeekSpeechService({
      fetchImpl: fetchSpy as unknown as typeof fetch,
      loadCredential: validCredential,
      loadSettings: async () => makeAllConsentSettings({
        speechInputMode: 'segmented',
        speechInputSegmentedConsent: 'true',
      }),
    })
    const ctx = { windowId: 9, isActive: () => true }

    const p0 = svc.transcribe(ctx, {
      taskId: 'rec-c-0',
      sessionId: 'sess-a',
      roleId: 'lin',
      recordingId: 'rec-c',
      mode: 'segmented',
      segmentIndex: 0,
      wavBytes: makeValidWav(1),
    })
    const p1 = svc.transcribe(ctx, {
      taskId: 'rec-c-1',
      sessionId: 'sess-a',
      roleId: 'lin',
      recordingId: 'rec-c',
      mode: 'segmented',
      segmentIndex: 1,
      wavBytes: makeValidWav(1),
    })
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2))

    // 第 3 个并发段超并发上限（2）
    const p2 = await svc.transcribe(ctx, {
      taskId: 'rec-c-2',
      sessionId: 'sess-a',
      roleId: 'lin',
      recordingId: 'rec-c',
      mode: 'segmented',
      segmentIndex: 2,
      wavBytes: makeValidWav(1),
    })
    expect(p2).toMatchObject({ ok: false, code: 'CONCURRENCY_LIMIT' })

    // 取消该 recordingId -> 中止全部在途段并写取消墓碑
    const cancelled = svc.cancel(9, { recordingId: 'rec-c', kind: 'asr' })
    expect(cancelled.cancelledTaskIds.sort()).toEqual(['rec-c-0', 'rec-c-1'])
    for (const r of resolvers) r(new Response(JSON.stringify({ text: 'late' }), { status: 200 }))
    expect(await p0).toMatchObject({ ok: false, code: 'CANCELLED' })
    expect(await p1).toMatchObject({ ok: false, code: 'CANCELLED' })

    // 晚到分段提交到已取消 recordingId -> 直接被墓碑拦截，零 fetch
    const lateSeg = await svc.transcribe(ctx, {
      taskId: 'rec-c-3',
      sessionId: 'sess-a',
      roleId: 'lin',
      recordingId: 'rec-c',
      mode: 'segmented',
      segmentIndex: 3,
      wavBytes: makeValidWav(1),
    })
    expect(lateSeg).toMatchObject({ ok: false, code: 'CANCELLED' })
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })
})
