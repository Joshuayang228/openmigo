/**
 * DeepSeek 语音输入（ASR）与伙伴朗读（TTS）共享领域契约与纯函数原语。
 *
 * 背景：语音服务需在主进程、渲染层录音/播放基础及 Playground 隔离样张之间共享严格一致的
 *       官方连接判定、ASR 音频上限（120 秒 / 8 MiB / 单声道 16 位 PCM WAV）、
 *       TTS 官方协议参数（POST JSON text / voice_id / format: pcm，24kHz signed 16-bit LE mono）、
 *       计费字数（汉字计 2 其余计 1，上限 10,000）与 64 KiB 请求体上限，以及语句分段规则。
 * 设计意图：全部规则收敛为无 I/O、无凭据副作用的纯函数；拒绝按子串猜配代理商 Key，
 *           拒绝任意端点与跨域重定向，同时把语音文本清洗、PCM 流式解码（含跨块奇数字节拼接）
 *           与稳定语句切分抽离为可单测原语。
 * 关键约束：
 * - 不得在此读取存储、环境变量或打印任何密钥、音频、原文或转写内容。
 * - 固定官方端点为 https://api.deepseek.com（路径 /v1/tools/asr 与 /v1/tools/tts）。
 * - 语音配置默认保留系统朗读、关闭语音输入与自动朗读、默认音色海星（stella）。
 */

import type { ModelConnectionProfile } from './types'

export const DEEPSEEK_SPEECH_ORIGIN = 'https://api.deepseek.com' as const
export const DEEPSEEK_ASR_URL = 'https://api.deepseek.com/v1/tools/asr' as const
export const DEEPSEEK_TTS_URL = 'https://api.deepseek.com/v1/tools/tts' as const

// ── ASR 官方边界（单声道 16 位 PCM WAV，上限 120 秒 / 8 MiB） ──
export const SPEECH_ASR_MAX_DURATION_SEC = 120
export const SPEECH_ASR_MAX_BYTES = 8 * 1024 * 1024
const ASR_SAMPLE_RATES = new Set([8_000, 16_000, 22_050, 24_000, 32_000, 44_100, 48_000])
export const SPEECH_ASR_TARGET_SAMPLE_RATE = 16_000
const SPEECH_ASR_CHANNELS = 1
const SPEECH_ASR_BITS_PER_SAMPLE = 16

// ── TTS 官方边界（POST JSON: text / voice_id / format: 'pcm'，24kHz signed 16-bit LE mono） ──
export const SPEECH_TTS_FORMAT = 'pcm' as const
export const SPEECH_TTS_MIME_TYPE = 'audio/pcm' as const
export const SPEECH_TTS_PCM_SAMPLE_RATE = 24_000
export const SPEECH_TTS_PCM_CHANNELS = 1
export const SPEECH_TTS_PCM_BITS_PER_SAMPLE = 16
const SPEECH_TTS_PCM_BYTES_PER_SAMPLE = 2
export const SPEECH_TTS_PCM_BYTES_PER_SEC =
  SPEECH_TTS_PCM_SAMPLE_RATE * SPEECH_TTS_PCM_CHANNELS * SPEECH_TTS_PCM_BYTES_PER_SAMPLE

/** DeepSeek TTS 单次请求计费字符上限（汉字计 2，其余计 1）。 */
export const SPEECH_TTS_MAX_WEIGHTED_CHARS = 10_000
/** DeepSeek TTS 单次请求 UTF-8 载荷字节上限（64 KiB）。 */
export const SPEECH_TTS_MAX_PAYLOAD_BYTES = 64 * 1024
/** 自动朗读单段稳定语句计费字符上限，保证低首音延迟与可控费用。 */
export const SPEECH_TTS_MAX_AUTO_SEGMENT_WEIGHTED_CHARS = 1_000
/** 自动朗读单轮累计最大计费字符预算。 */
const SPEECH_TTS_MAX_AUTO_TURN_WEIGHTED_CHARS = 6_000

export const SPEECH_MAX_CONCURRENT_ASR = 1
export const SPEECH_MAX_CONCURRENT_ASR_SEGMENTED = 2
export const SPEECH_SEGMENT_MAX_PENDING_QUEUE = 6
export const SPEECH_SEGMENT_MAX_COUNT = 60
export const SPEECH_MAX_CONCURRENT_TTS = 1
export const SPEECH_REQUEST_TIMEOUT_MS = 30_000

// ── 本地语音活动检测（VAD）与智能分段初始参数（仅录音期间在内存音频流运行） ──
/** VAD 帧长（毫秒，16kHz 下为 320 采样点）。 */
export const SPEECH_VAD_FRAME_MS = 20
/** VAD 判定语音帧的初始 RMS 能量阈值。 */
export const SPEECH_VAD_ENERGY_THRESHOLD = 0.015
/** 自然停顿收段时长（毫秒，初始约 600ms）。 */
export const SPEECH_VAD_PAUSE_MS = 600
/** 连续说话寻找低能量切点的最大单段时长（毫秒，初始约 8000ms）。 */
export const SPEECH_VAD_MAX_SEGMENT_MS = 8_000
/** 连续长句开始寻找低能量切点的窗口起点（毫秒，6500ms..8000ms）。 */
export const SPEECH_VAD_SOFT_CUT_SEARCH_START_MS = 6_500
/** 起音前保留缓冲（毫秒），避免吞掉句首辅音。 */
export const SPEECH_VAD_PRE_ROLL_MS = 200
/** 停顿后保留尾音（毫秒），避免截断句尾。 */
export const SPEECH_VAD_POST_ROLL_MS = 200
/** 触发常规收段的最短有效语音时长（毫秒），过滤偶发点击杂音与纯静音。 */
export const SPEECH_VAD_MIN_SPEECH_MS = 160
/** 主动结束或到时限冲刷尾段时的最短有效语音时长（毫秒）。 */
export const SPEECH_VAD_MIN_FINAL_SPEECH_MS = 100

export type DeepSeekSpeechVoiceId = 'stella' | 'tide'
export type SpeechTtsMode = 'system' | 'deepseek' | 'off'
export type SpeechInputMode = 'segmented' | 'whole'

export const DEFAULT_SPEECH_INPUT_MODE: SpeechInputMode = 'segmented'

export interface DeepSeekSpeechVoiceOption {
  id: DeepSeekSpeechVoiceId
  labelZh: string
  descriptionZh: string
}

export const DEEPSEEK_SPEECH_VOICES: readonly DeepSeekSpeechVoiceOption[] = [
  { id: 'stella', labelZh: '海星', descriptionZh: '明朗自然（stella），未单独指定伙伴音色时默认使用。' },
  { id: 'tide', labelZh: '暗潮', descriptionZh: '沉稳低缓（tide），适合低噪、克制的对话节奏。' },
] as const

export const DEFAULT_DEEPSEEK_SPEECH_VOICE: DeepSeekSpeechVoiceId = 'stella'

export const SPEECH_DEFAULT_SETTINGS = {
  speechConnectionId: '',
  speechInputEnabled: 'false',
  speechInputMode: DEFAULT_SPEECH_INPUT_MODE as SpeechInputMode,
  speechInputCloudConsent: 'false',
  speechInputSegmentedConsent: 'false',
  speechTtsMode: 'system' as SpeechTtsMode,
  speechTtsCloudConsent: 'false',
  speechAutoReadEnabled: 'false',
  speechAutoReadConsent: 'false',
  speechDefaultVoice: DEFAULT_DEEPSEEK_SPEECH_VOICE,
  speechVoiceByRole: '{}',
} as const

export function isValidDeepSeekSpeechVoice(value: unknown): value is DeepSeekSpeechVoiceId {
  return value === 'stella' || value === 'tide'
}

export function isValidSpeechTtsMode(value: unknown): value is SpeechTtsMode {
  return value === 'system' || value === 'deepseek' || value === 'off'
}

export function isValidSpeechInputMode(value: unknown): value is SpeechInputMode {
  return value === 'segmented' || value === 'whole'
}

const HAN_CHAR_PATTERN = /\p{Script=Han}/u
const utf8Encoder = new TextEncoder()

/**
 * 按 DeepSeek TTS 官方口径计算计费字符数：每个汉字计 2，其余每个 Unicode 码点计 1。
 */
export function countDeepSeekTtsWeightedChars(text: string): number {
  if (!text) return 0
  let total = 0
  for (const ch of text) {
    total += HAN_CHAR_PATTERN.test(ch) ? 2 : 1
  }
  return total
}

function getUtf8ByteLength(text: string): number {
  if (!text) return 0
  return utf8Encoder.encode(text).byteLength
}

export interface DeepSeekTtsRequestBody {
  text: string
  voice_id: DeepSeekSpeechVoiceId
  format: typeof SPEECH_TTS_FORMAT
}

/**
 * 构造 DeepSeek TTS 官方 POST JSON 载荷。
 *
 * 背景：官方 `/v1/tools/tts` 使用 `text`、`voice_id`（stella/tide）、`format: 'pcm'`，
 *       不支持 OpenAI 风格的 `input` / `voice` / `response_format` / `mp3`。
 * 设计意图：单一构造点保证生产请求与单测断言严格一致。
 */
export function buildDeepSeekTtsRequestBody(
  text: string,
  voiceId: DeepSeekSpeechVoiceId,
): DeepSeekTtsRequestBody {
  return {
    text,
    voice_id: voiceId,
    format: SPEECH_TTS_FORMAT,
  }
}

export type DeepSeekTtsTextValidation =
  | { ok: true; weightedChars: number; payloadBytes: number; serializedBody: string }
  | { ok: false; code: 'INVALID_INPUT' | 'TEXT_TOO_LONG'; error: string }

/**
 * 校验 DeepSeek TTS 文本与序列化后的 JSON 请求体是否满足 10,000 计费字符与 64 KiB 双上限。
 */
export function validateDeepSeekTtsPayload(
  text: string,
  voiceId: DeepSeekSpeechVoiceId,
  purpose: SpeechTtsPurpose,
): DeepSeekTtsTextValidation {
  const trimmed = typeof text === 'string' ? text.trim() : ''
  if (!trimmed) {
    return { ok: false, code: 'INVALID_INPUT', error: '待朗读文本为空。' }
  }
  const serializedBody = JSON.stringify(buildDeepSeekTtsRequestBody(trimmed, voiceId))
  const payloadBytes = getUtf8ByteLength(serializedBody)
  if (payloadBytes > SPEECH_TTS_MAX_PAYLOAD_BYTES) {
    return {
      ok: false,
      code: 'TEXT_TOO_LONG',
      error: '待朗读请求体超过 64 KiB 上限，请分段后再试。',
    }
  }
  const weightedChars = countDeepSeekTtsWeightedChars(trimmed)
  const maxWeighted = purpose === 'auto'
    ? SPEECH_TTS_MAX_AUTO_SEGMENT_WEIGHTED_CHARS
    : SPEECH_TTS_MAX_WEIGHTED_CHARS
  if (weightedChars > maxWeighted) {
    return {
      ok: false,
      code: 'TEXT_TOO_LONG',
      error: `待朗读文本计费字数（${weightedChars}，汉字计 2 其余计 1）超过 ${maxWeighted} 上限，请分段后再试。`,
    }
  }
  return { ok: true, weightedChars, payloadBytes, serializedBody }
}

/**
 * 校验给定 URL 是否为 DeepSeek 精确官方接口入口。
 *
 * 背景：中转站或钓鱼域名可能包含 deepseek.com 子串、自定义路径或非 HTTPS 协议，
 *       按子串匹配会把用户凭据发送到非官方服务商。
 * 设计意图：解析完整 URL，仅接受 https://api.deepseek.com（根路径或 /v1），无端口、凭据、查询串与片段。
 * 关键约束：任何自定义路径（如 /proxy/v1）、子域名（如 coding.api.deepseek.com）或 http 均返回 false。
 */
export function isOfficialDeepSeekEndpoint(baseUrl: string): boolean {
  const trimmed = typeof baseUrl === 'string' ? baseUrl.trim() : ''
  if (!trimmed) return false
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:') return false
  if (parsed.hostname.toLowerCase() !== 'api.deepseek.com') return false
  if (parsed.port !== '') return false
  if (parsed.username || parsed.password) return false
  if (parsed.search || parsed.hash) return false
  const normalizedPath = parsed.pathname.replace(/\/+$/, '')
  return normalizedPath === '' || normalizedPath === '/v1'
}

export type OfficialDeepSeekRejectReason =
  | 'not-found'
  | 'disabled'
  | 'non-official-source'
  | 'non-official-preset'
  | 'incompatible-provider'
  | 'non-official-endpoint'
  | 'missing-api-key'

export interface OfficialDeepSeekConnectionCheck {
  ok: boolean
  reason?: OfficialDeepSeekRejectReason
}

/**
 * 校验单条模型连接是否满足 DeepSeek 语音官方凭据复用条件。
 *
 * 背景：主聊天连接可随时切至 OpenAI/Anthropic/中转站/编程套餐；语音功能必须独立绑定官方 DeepSeek 连接。
 * 设计意图：同时校验启用状态、official 来源、deepseek 预设（如已填）、兼容协议、精确官方端点与凭据存在性。
 * 关键约束：Renderer 视图传 requirePlainApiKey=false（仅检查 hasApiKey），主进程装配必传 true 检查明文 apiKey。
 */
export function checkOfficialDeepSeekSpeechConnection(
  connection: Partial<Pick<ModelConnectionProfile, 'enabled' | 'baseUrl' | 'provider' | 'source' | 'presetId' | 'apiKey' | 'hasApiKey'>> | null | undefined,
  options?: { requirePlainApiKey?: boolean },
): OfficialDeepSeekConnectionCheck {
  if (!connection) return { ok: false, reason: 'not-found' }
  if (connection.enabled === false) return { ok: false, reason: 'disabled' }
  if (connection.source !== undefined && connection.source !== 'official') {
    return { ok: false, reason: 'non-official-source' }
  }
  if (connection.presetId !== undefined && connection.presetId !== '' && connection.presetId !== 'deepseek') {
    return { ok: false, reason: 'non-official-preset' }
  }
  if (connection.provider !== undefined && connection.provider !== 'auto' && connection.provider !== 'openai') {
    return { ok: false, reason: 'incompatible-provider' }
  }
  if (!isOfficialDeepSeekEndpoint(connection.baseUrl ?? '')) {
    return { ok: false, reason: 'non-official-endpoint' }
  }
  const hasCredential = options?.requirePlainApiKey
    ? typeof connection.apiKey === 'string' && connection.apiKey.trim().length > 0
    : Boolean(connection.hasApiKey || (typeof connection.apiKey === 'string' && connection.apiKey.trim().length > 0))
  if (!hasCredential) return { ok: false, reason: 'missing-api-key' }
  return { ok: true }
}

export function listOfficialDeepSeekSpeechConnections(
  connections: readonly ModelConnectionProfile[],
  options?: { requirePlainApiKey?: boolean },
): ModelConnectionProfile[] {
  return connections.filter((conn) => checkOfficialDeepSeekSpeechConnection(conn, options).ok)
}

function safeParseJsonObject(raw: string): Record<string, unknown> | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

export function parseSpeechVoiceOverrides(raw: string): Record<string, DeepSeekSpeechVoiceId> {
  const parsed = safeParseJsonObject(raw)
  if (!parsed) return {}
  const result: Record<string, DeepSeekSpeechVoiceId> = {}
  for (const [roleId, voice] of Object.entries(parsed)) {
    const trimmedRole = roleId.trim()
    if (trimmedRole && isValidDeepSeekSpeechVoice(voice)) {
      result[trimmedRole] = voice
    }
  }
  return result
}

export function isValidSpeechVoiceOverridesJson(raw: string): boolean {
  if (typeof raw !== 'string' || !raw.trim()) return false
  const parsed = safeParseJsonObject(raw)
  if (!parsed) return false
  const entries = Object.entries(parsed)
  if (entries.length > 200) return false
  return entries.every(([roleId, voice]) => roleId.trim().length > 0 && roleId.length <= 128 && isValidDeepSeekSpeechVoice(voice))
}

export function resolveCompanionSpeechVoice(
  roleId: string | undefined,
  overridesRaw: string,
  defaultVoice?: string,
): DeepSeekSpeechVoiceId {
  const fallback = isValidDeepSeekSpeechVoice(defaultVoice) ? defaultVoice : DEFAULT_DEEPSEEK_SPEECH_VOICE
  if (!roleId?.trim()) return fallback
  const overrides = parseSpeechVoiceOverrides(overridesRaw)
  return overrides[roleId.trim()] ?? fallback
}

// ── 24kHz signed 16-bit LE mono PCM 编解码（支持跨块奇数字节拼接） ──

/**
 * 将单声道 Float32 样本编码为原始 signed 16-bit little-endian PCM 字节流（无 WAV 头）。
 */
export function encodeSignedPcm16Le(monoSamples: Float32Array): Uint8Array {
  const out = new Uint8Array(monoSamples.length * 2)
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  for (let i = 0; i < monoSamples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, monoSamples[i] ?? 0))
    const sample = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff)
    view.setInt16(i * 2, sample, true)
  }
  return out
}

/**
 * 解码单个 signed 16-bit little-endian PCM 流块，自动拼接上一块遗留的奇数字节并保留本块末尾残余奇数字节。
 *
 * 背景：HTTP ReadableStream 分片边界按网络 MTU/缓冲区切分，不保证按 2 字节样本对齐；
 *       若不保留末尾奇数字节直接解码，后续所有样本都会高低字节错位产生刺耳爆音。
 * 设计意图：纯函数无状态转换，调用方只持有 0 或 1 字节的 carry，零整段缓存。
 */
export function decodeSignedPcm16LeChunk(
  chunk: Uint8Array,
  carryByte: Uint8Array | null,
): { samples: Float32Array; nextCarryByte: Uint8Array | null } {
  const carryLen = carryByte && carryByte.byteLength === 1 ? 1 : 0
  const totalBytes = carryLen + chunk.byteLength
  if (totalBytes < 2) {
    if (totalBytes === 0) return { samples: new Float32Array(0), nextCarryByte: null }
    const single = new Uint8Array(1)
    single[0] = carryLen === 1 ? carryByte![0] : chunk[0]
    return { samples: new Float32Array(0), nextCarryByte: single }
  }

  const evenBytes = totalBytes - (totalBytes % 2)
  const sampleCount = evenBytes / 2
  const samples = new Float32Array(sampleCount)

  let nextCarryByte: Uint8Array | null = null
  if (totalBytes % 2 === 1) {
    nextCarryByte = new Uint8Array(1)
    nextCarryByte[0] = chunk[chunk.byteLength - 1]
  }

  let sampleIdx = 0
  let chunkOffset = 0
  if (carryLen === 1) {
    const low = carryByte![0]
    const high = chunk[0]
    const raw = (high << 8) | low
    const signed = raw >= 0x8000 ? raw - 0x10000 : raw
    samples[0] = signed / 0x8000
    sampleIdx = 1
    chunkOffset = 1
  }

  const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  while (sampleIdx < sampleCount) {
    const signed = view.getInt16(chunkOffset, true)
    samples[sampleIdx] = signed / 0x8000
    sampleIdx += 1
    chunkOffset += 2
  }

  return { samples, nextCarryByte }
}

// ── WAV 格式校验与纯内存编码（单声道 16 位 PCM WAV，上限 120s / 8 MiB） ──

type WavValidationErrorCode =
  | 'EMPTY_AUDIO'
  | 'FILE_TOO_LARGE'
  | 'INVALID_WAV_HEADER'
  | 'UNSUPPORTED_AUDIO_FORMAT'
  | 'UNSUPPORTED_CHANNELS'
  | 'UNSUPPORTED_BIT_DEPTH'
  | 'UNSUPPORTED_SAMPLE_RATE'
  | 'MISSING_DATA_CHUNK'
  | 'DURATION_TOO_LONG'

export type WavValidationResult =
  | {
      ok: true
      sampleRate: number
      channels: 1
      bitsPerSample: 16
      dataBytes: number
      durationSec: number
      totalBytes: number
    }
  | {
      ok: false
      code: WavValidationErrorCode
      error: string
      durationSec?: number
      totalBytes?: number
    }

function readAscii4(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3])
}

/**
 * 严格校验单声道 16 位 PCM WAV 音频字节流与 120 秒 / 8 MiB 双重上限。
 *
 * 背景：渲染层上传前与主进程转发前都必须执行一致的音频边界校验，防止伪造 WAV 头、
 *       多声道/非 PCM 格式或超长录音进入云端计费接口。
 * 设计意图：按标准 RIFF/WAVE chunk 结构遍历 fmt 与 data 块，兼容合法附属块（如 LIST/JUNK），
 *           并校验 byteRate/blockAlign 一致性与实际数据长度。
 * 关键约束：不拷贝整块音频数据，纯内存只读扫描；超出 8 MiB 或 120 秒立即拒绝。
 */
export function validateMonoPcm16Wav(bytes: Uint8Array): WavValidationResult {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    return { ok: false, code: 'EMPTY_AUDIO', error: '录音内容为空，请重新录制。', totalBytes: 0 }
  }
  if (bytes.byteLength > SPEECH_ASR_MAX_BYTES) {
    return {
      ok: false,
      code: 'FILE_TOO_LARGE',
      error: '音频体积超过 8 MiB 上限，请缩短录音后重试。',
      totalBytes: bytes.byteLength,
    }
  }
  if (bytes.byteLength < 44) {
    return { ok: false, code: 'INVALID_WAV_HEADER', error: '音频格式无效，需要单声道 16 位 PCM WAV。', totalBytes: bytes.byteLength }
  }
  if (readAscii4(bytes, 0) !== 'RIFF' || readAscii4(bytes, 8) !== 'WAVE') {
    return { ok: false, code: 'INVALID_WAV_HEADER', error: '音频头不是合法的 WAV 文件。', totalBytes: bytes.byteLength }
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 12
  let audioFormat: number | null = null
  let channels: number | null = null
  let sampleRate: number | null = null
  let byteRate: number | null = null
  let blockAlign: number | null = null
  let bitsPerSample: number | null = null
  let dataSize: number | null = null
  let dataOffset: number | null = null

  while (offset + 8 <= bytes.byteLength) {
    const chunkId = readAscii4(bytes, offset)
    const chunkSize = view.getUint32(offset + 4, true)
    const payloadStart = offset + 8
    const payloadEnd = payloadStart + chunkSize

    if (payloadEnd > bytes.byteLength) {
      return { ok: false, code: 'INVALID_WAV_HEADER', error: 'WAV 数据块长度越界，文件已损坏。', totalBytes: bytes.byteLength }
    }

    if (chunkId === 'fmt ') {
      if (chunkSize < 16) {
        return { ok: false, code: 'INVALID_WAV_HEADER', error: 'WAV 格式块不完整。', totalBytes: bytes.byteLength }
      }
      audioFormat = view.getUint16(payloadStart, true)
      channels = view.getUint16(payloadStart + 2, true)
      sampleRate = view.getUint32(payloadStart + 4, true)
      byteRate = view.getUint32(payloadStart + 8, true)
      blockAlign = view.getUint16(payloadStart + 12, true)
      bitsPerSample = view.getUint16(payloadStart + 14, true)
    } else if (chunkId === 'data') {
      dataOffset = payloadStart
      dataSize = chunkSize
    }

    const paddedSize = chunkSize + (chunkSize % 2)
    if (paddedSize < 0) break
    offset = payloadStart + paddedSize
  }

  if (audioFormat === null || channels === null || sampleRate === null || byteRate === null || blockAlign === null || bitsPerSample === null) {
    return { ok: false, code: 'INVALID_WAV_HEADER', error: 'WAV 缺少格式描述块。', totalBytes: bytes.byteLength }
  }
  if (audioFormat !== 1) {
    return { ok: false, code: 'UNSUPPORTED_AUDIO_FORMAT', error: '仅支持未压缩的 PCM WAV 音频。', totalBytes: bytes.byteLength }
  }
  if (channels !== SPEECH_ASR_CHANNELS) {
    return { ok: false, code: 'UNSUPPORTED_CHANNELS', error: '仅支持单声道（Mono）音频。', totalBytes: bytes.byteLength }
  }
  if (bitsPerSample !== SPEECH_ASR_BITS_PER_SAMPLE) {
    return { ok: false, code: 'UNSUPPORTED_BIT_DEPTH', error: '仅支持 16 位 PCM 位深。', totalBytes: bytes.byteLength }
  }
  if (!ASR_SAMPLE_RATES.has(sampleRate)) {
    return { ok: false, code: 'UNSUPPORTED_SAMPLE_RATE', error: '语音识别不支持此采样率，请使用 16 kHz 录音。', totalBytes: bytes.byteLength }
  }
  const expectedBlockAlign = (channels * bitsPerSample) / 8
  const expectedByteRate = sampleRate * expectedBlockAlign
  if (blockAlign !== expectedBlockAlign || byteRate !== expectedByteRate) {
    return { ok: false, code: 'INVALID_WAV_HEADER', error: 'WAV 字节率或帧对齐参数不一致。', totalBytes: bytes.byteLength }
  }
  if (dataOffset === null || dataSize === null || dataSize === 0 || dataSize % expectedBlockAlign !== 0) {
    return { ok: false, code: 'MISSING_DATA_CHUNK', error: 'WAV 音频数据为空或不完整。', totalBytes: bytes.byteLength }
  }

  const durationSec = dataSize / expectedByteRate
  if (durationSec > SPEECH_ASR_MAX_DURATION_SEC + 1e-6) {
    return {
      ok: false,
      code: 'DURATION_TOO_LONG',
      error: `录音时长超过 ${SPEECH_ASR_MAX_DURATION_SEC} 秒上限，请分段录制。`,
      durationSec,
      totalBytes: bytes.byteLength,
    }
  }

  return {
    ok: true,
    sampleRate,
    channels: 1,
    bitsPerSample: 16,
    dataBytes: dataSize,
    durationSec,
    totalBytes: bytes.byteLength,
  }
}

/**
 * 将多声道 Float32 PCM 混音并重采样为目标采样率的单声道 Float32 数组。
 */
export function downsampleToMono(
  channels: readonly Float32Array[],
  sourceSampleRate: number,
  targetSampleRate: number = SPEECH_ASR_TARGET_SAMPLE_RATE,
): Float32Array {
  if (!channels.length || !Number.isFinite(sourceSampleRate) || sourceSampleRate <= 0) {
    return new Float32Array(0)
  }
  const frameCount = channels[0]?.length ?? 0
  if (frameCount === 0) return new Float32Array(0)

  const mono = new Float32Array(frameCount)
  const channelCount = channels.length
  for (let i = 0; i < frameCount; i += 1) {
    let sum = 0
    for (let ch = 0; ch < channelCount; ch += 1) {
      sum += channels[ch]?.[i] ?? 0
    }
    mono[i] = Math.max(-1, Math.min(1, sum / channelCount))
  }

  if (sourceSampleRate === targetSampleRate) return mono
  const ratio = sourceSampleRate / targetSampleRate
  const outputLength = Math.max(1, Math.floor(frameCount / ratio))
  const resampled = new Float32Array(outputLength)
  for (let i = 0; i < outputLength; i += 1) {
    const srcIndex = i * ratio
    const low = Math.floor(srcIndex)
    const high = Math.min(low + 1, frameCount - 1)
    const weight = srcIndex - low
    resampled[i] = mono[low] * (1 - weight) + mono[high] * weight
  }
  return resampled
}

/**
 * 将单声道 Float32 PCM 样本编码为标准 44 字节头的单声道 16 位 PCM WAV 字节数组。
 */
export function encodeMonoPcm16Wav(
  monoSamples: Float32Array,
  sampleRate: number = SPEECH_ASR_TARGET_SAMPLE_RATE,
): Uint8Array {
  const safeSampleRate = Math.round(sampleRate)
  const pcmBody = encodeSignedPcm16Le(monoSamples)
  const dataByteLength = pcmBody.byteLength
  const buffer = new ArrayBuffer(44 + dataByteLength)
  const view = new DataView(buffer)
  const out = new Uint8Array(buffer)

  const writeAscii = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i += 1) {
      out[offset + i] = value.charCodeAt(i)
    }
  }

  writeAscii(0, 'RIFF')
  view.setUint32(4, 36 + dataByteLength, true)
  writeAscii(8, 'WAVE')
  writeAscii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, SPEECH_ASR_CHANNELS, true)
  view.setUint32(24, safeSampleRate, true)
  view.setUint32(28, safeSampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, SPEECH_ASR_BITS_PER_SAMPLE, true)
  writeAscii(36, 'data')
  view.setUint32(40, dataByteLength, true)
  out.set(pcmBody, 44)

  return out
}

// ── 文本清洗、稳定语句分段与草稿无损插入 ──

/**
 * 清洗待朗读的伙伴回复正文：剥离思考块、围栏代码块、Markdown 装饰与裸 URL。
 */
export function sanitizeTextForSpeech(raw: string): string {
  if (!raw) return ''
  let text = raw
  text = text.replace(/<think>[\s\S]*?<\/think>/gi, ' ')
  text = text.replace(/<think>[\s\S]*$/gi, ' ')
  text = text.replace(/```[\s\S]*?```/g, ' ')
  text = text.replace(/```[\s\S]*$/g, ' ')
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  text = text.replace(/`([^`]+)`/g, (_match, inner: string) => {
    const trimmed = inner.trim()
    if (trimmed.length > 24 || /[/{}[\]();=<>\\]/.test(trimmed)) return ' '
    return trimmed
  })
  text = text.replace(/https?:\/\/\S+/gi, ' ')
  text = text.replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/gm, '')
  text = text.replace(/[*_~]+/g, '')
  text = text.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim()
  return text
}

export interface SpeechSentenceSegmenter {
  push(delta: string): string[]
  flush(): string[]
  reset(): void
  getEmittedWeightedChars(): number
  isBudgetExhausted(): boolean
}

const STRONG_SENTENCE_BREAK = /[。！？!?；;\n]/
const CLAUSE_BREAK = /[，,、：:]/

function clipToWeightedBudget(text: string, maxWeighted: number): string {
  if (maxWeighted <= 0) return ''
  let used = 0
  let out = ''
  for (const ch of text) {
    const w = HAN_CHAR_PATTERN.test(ch) ? 2 : 1
    if (used + w > maxWeighted) break
    out += ch
    used += w
  }
  return out.trim()
}

/**
 * 流式自动朗读的稳定语句增量分段器（按 DeepSeek 计费字符预算控费）。
 */
export function createSpeechSentenceSegmenter(options?: {
  minChars?: number
  maxSegmentChars?: number
  maxTotalWeightedChars?: number
}): SpeechSentenceSegmenter {
  const minChars = options?.minChars ?? 12
  const maxSegmentChars = Math.min(options?.maxSegmentChars ?? 180, 400)
  const maxTotalWeightedChars = options?.maxTotalWeightedChars ?? SPEECH_TTS_MAX_AUTO_TURN_WEIGHTED_CHARS

  let inCodeFence = false
  let inThinkBlock = false
  let pendingTagTail = ''
  let visibleBuffer = ''
  let emittedWeightedChars = 0

  const emitCleaned = (rawCandidate: string, output: string[]) => {
    if (emittedWeightedChars >= maxTotalWeightedChars) return
    const cleaned = sanitizeTextForSpeech(rawCandidate)
    if (!cleaned) return
    const remaining = maxTotalWeightedChars - emittedWeightedChars
    const clipped = clipToWeightedBudget(cleaned, Math.min(remaining, SPEECH_TTS_MAX_AUTO_SEGMENT_WEIGHTED_CHARS))
    if (!clipped) return
    emittedWeightedChars += countDeepSeekTtsWeightedChars(clipped)
    output.push(clipped)
  }

  const consumeFilteredText = (chunk: string) => {
    const combined = pendingTagTail + chunk
    pendingTagTail = ''
    let cursor = 0

    while (cursor < combined.length) {
      if (inCodeFence) {
        const closeIdx = combined.indexOf('```', cursor)
        if (closeIdx === -1) {
          const tailKeep = combined.endsWith('``') ? 2 : combined.endsWith('`') ? 1 : 0
          pendingTagTail = tailKeep > 0 ? combined.slice(combined.length - tailKeep) : ''
          return
        }
        inCodeFence = false
        cursor = closeIdx + 3
        continue
      }

      if (inThinkBlock) {
        const lower = combined.toLowerCase()
        const closeIdx = lower.indexOf('</think>', cursor)
        if (closeIdx === -1) {
          const tailStart = Math.max(cursor, combined.length - 7)
          pendingTagTail = combined.slice(tailStart)
          return
        }
        inThinkBlock = false
        cursor = closeIdx + 8
        continue
      }

      const fenceIdx = combined.indexOf('```', cursor)
      const thinkIdx = combined.toLowerCase().indexOf('<think>', cursor)
      let nextSpecial = -1
      let specialKind: 'fence' | 'think' | null = null
      if (fenceIdx !== -1 && (thinkIdx === -1 || fenceIdx < thinkIdx)) {
        nextSpecial = fenceIdx
        specialKind = 'fence'
      } else if (thinkIdx !== -1) {
        nextSpecial = thinkIdx
        specialKind = 'think'
      }

      if (nextSpecial === -1) {
        const tailMatch = /(?:``?|<t?h?i?n?k?)$/i.exec(combined.slice(cursor))
        if (tailMatch && tailMatch[0].length < combined.length - cursor + 1) {
          const keepLen = tailMatch[0].length
          visibleBuffer += combined.slice(cursor, combined.length - keepLen)
          pendingTagTail = combined.slice(combined.length - keepLen)
        } else {
          visibleBuffer += combined.slice(cursor)
        }
        return
      }

      visibleBuffer += combined.slice(cursor, nextSpecial)
      if (specialKind === 'fence') {
        inCodeFence = true
        cursor = nextSpecial + 3
      } else {
        inThinkBlock = true
        cursor = nextSpecial + 7
      }
    }
  }

  const drainReadySegments = (forceAll: boolean): string[] => {
    const out: string[] = []
    if (emittedWeightedChars >= maxTotalWeightedChars) {
      visibleBuffer = ''
      return out
    }

    while (visibleBuffer.length > 0 && emittedWeightedChars < maxTotalWeightedChars) {
      let splitAt = -1
      for (let i = 0; i < visibleBuffer.length; i += 1) {
        const ch = visibleBuffer[i]
        const isSentenceEnd = STRONG_SENTENCE_BREAK.test(ch)
          || (ch === '.' && (i + 1 >= visibleBuffer.length || /\s/.test(visibleBuffer[i + 1])))
        if (isSentenceEnd && i + 1 >= minChars) {
          splitAt = i + 1
          break
        }
        if (i + 1 >= maxSegmentChars) {
          let clauseSplit = -1
          for (let j = i; j >= Math.floor(maxSegmentChars * 0.5); j -= 1) {
            if (CLAUSE_BREAK.test(visibleBuffer[j]) || visibleBuffer[j] === ' ') {
              clauseSplit = j + 1
              break
            }
          }
          splitAt = clauseSplit > 0 ? clauseSplit : i + 1
          break
        }
      }

      if (splitAt === -1) {
        if (!forceAll) break
        const rest = visibleBuffer
        visibleBuffer = ''
        emitCleaned(rest, out)
        break
      }

      const segment = visibleBuffer.slice(0, splitAt)
      visibleBuffer = visibleBuffer.slice(splitAt).replace(/^\s+/, '')
      emitCleaned(segment, out)
    }

    return out
  }

  return {
    push(delta: string): string[] {
      if (!delta || emittedWeightedChars >= maxTotalWeightedChars) return []
      consumeFilteredText(delta)
      return drainReadySegments(false)
    },
    flush(): string[] {
      if (pendingTagTail && !inCodeFence && !inThinkBlock) {
        visibleBuffer += pendingTagTail
      }
      pendingTagTail = ''
      return drainReadySegments(true)
    },
    reset(): void {
      inCodeFence = false
      inThinkBlock = false
      pendingTagTail = ''
      visibleBuffer = ''
      emittedWeightedChars = 0
    },
    getEmittedWeightedChars(): number {
      return emittedWeightedChars
    },
    isBudgetExhausted(): boolean {
      return emittedWeightedChars >= maxTotalWeightedChars
    },
  }
}

/**
 * 将语音转写结果无损插入当前会话草稿，保留已有文字与录音期间的编辑。
 */
export function insertTranscriptIntoDraft(
  currentDraft: string,
  transcript: string,
  selection?: { start: number; end: number },
): { nextDraft: string; caret: number } {
  const cleaned = transcript.trim()
  if (!cleaned) {
    return { nextDraft: currentDraft, caret: selection?.end ?? currentDraft.length }
  }
  if (!currentDraft) {
    return { nextDraft: cleaned, caret: cleaned.length }
  }
  const start = selection ? Math.max(0, Math.min(selection.start, currentDraft.length)) : currentDraft.length
  const end = selection ? Math.max(start, Math.min(selection.end, currentDraft.length)) : currentDraft.length
  const before = currentDraft.slice(0, start)
  const after = currentDraft.slice(end)
  const needLeadingSpace = before.length > 0 && !/[\s\n，。！？、；：([{"'「【]$/.test(before) && /^[A-Za-z0-9]/.test(cleaned)
  const needTrailingSpace = after.length > 0 && !/^[\s\n，。！？、；：)\]}"'」】]/.test(after) && /[A-Za-z0-9]$/.test(cleaned)
  const inserted = `${needLeadingSpace ? ' ' : ''}${cleaned}${needTrailingSpace ? ' ' : ''}`
  const nextDraft = `${before}${inserted}${after}`
  return { nextDraft, caret: before.length + inserted.length }
}

// ── Speech IPC 共享契约类型 ──

export type SpeechErrorCode =
  | 'UNCONFIGURED'
  | 'NON_OFFICIAL_CONNECTION'
  | 'MISSING_API_KEY'
  | 'CONSENT_REQUIRED'
  | 'MODE_MISMATCH'
  | 'INVALID_INPUT'
  | 'INVALID_AUDIO'
  | 'AUDIO_TOO_LARGE'
  | 'AUDIO_TOO_LONG'
  | 'INVALID_VOICE'
  | 'TEXT_TOO_LONG'
  | 'CONCURRENCY_LIMIT'
  | 'QUEUE_LIMIT_EXCEEDED'
  | 'DUPLICATE_SEGMENT'
  | 'CANCELLED'
  | 'TIMEOUT'
  | 'RATE_LIMITED'
  | 'AUTH_ERROR'
  | 'REDIRECT_BLOCKED'
  | 'UPSTREAM_ERROR'
  | 'NETWORK_ERROR'

interface SpeechOfficialConnectionSummary {
  id: string
  name: string
  baseUrl: string
  hasApiKey: boolean
}

export interface SpeechConfigStatus {
  ready: boolean
  connectionId: string
  connectionName: string
  officialConnections: SpeechOfficialConnectionSummary[]
  reason?: OfficialDeepSeekRejectReason | 'unselected'
  inputEnabled: boolean
  inputMode: SpeechInputMode
  inputCloudConsent: boolean
  inputSegmentedConsent: boolean
  ttsMode: SpeechTtsMode
  ttsCloudConsent: boolean
  autoReadEnabled: boolean
  autoReadConsent: boolean
  defaultVoice: DeepSeekSpeechVoiceId
  voiceByRole: Record<string, DeepSeekSpeechVoiceId>
}

export type MicrophonePermissionState = 'granted' | 'denied' | 'restricted' | 'not-determined' | 'unknown'

export interface MicrophonePermissionStatus {
  platform: string
  status: MicrophonePermissionState
  canRequest: boolean
  guidanceZh?: string
}

export interface SpeechPrepareMicCaptureInput {
  mode?: SpeechInputMode
}

export interface SpeechAsrRequest {
  taskId: string
  sessionId: string
  wavBytes: Uint8Array
  connectionId?: string
  /** 转写模式：'segmented'（边说边转分段）| 'whole'（结束后整段，省略时按主进程当前模式/兼容整段校验） */
  mode?: SpeechInputMode
  /** 发起本次录音的伙伴角色 ID（分段模式必填，用于窗口+角色+会话+任务隔离） */
  roleId?: string
  /** 所属录音任务 ID（分段模式下同一录音的多段共用同一个 recordingId） */
  recordingId?: string
  /** 分段序号（从 0 开始递增，分段模式必填，用于每段最多写入一次与按序重组） */
  segmentIndex?: number
  /** 是否为本次录音的最后一段 */
  isFinalSegment?: boolean
}

export type SpeechAsrResult =
  | {
      ok: true
      taskId: string
      sessionId: string
      mode?: SpeechInputMode
      roleId?: string
      recordingId?: string
      segmentIndex?: number
      text: string
      durationSec: number
      ms: number
    }
  | {
      ok: false
      taskId: string
      sessionId: string
      mode?: SpeechInputMode
      roleId?: string
      recordingId?: string
      segmentIndex?: number
      code: SpeechErrorCode
      error: string
      retryable?: boolean
      retryAfterMs?: number
    }

export type SpeechTtsPurpose = 'manual' | 'audition' | 'auto'

export interface SpeechTtsRequest {
  taskId: string
  sessionId: string
  text: string
  voiceId?: DeepSeekSpeechVoiceId
  roleId?: string
  purpose: SpeechTtsPurpose
  connectionId?: string
}

export type SpeechTtsResult =
  | {
      ok: true
      taskId: string
      sessionId: string
      voiceId: DeepSeekSpeechVoiceId
      format: typeof SPEECH_TTS_FORMAT
      mimeType: string
      sampleRate: number
      channels: 1
      bitsPerSample: 16
      totalBytes: number
      ms: number
    }
  | {
      ok: false
      taskId: string
      sessionId: string
      code: SpeechErrorCode
      error: string
      retryable?: boolean
      retryAfterMs?: number
    }

export type SpeechTtsStreamEvent =
  | {
      type: 'chunk'
      taskId: string
      sessionId: string
      seq: number
      audioBytes: Uint8Array
      mimeType: string
      sampleRate: number
      channels: 1
      bitsPerSample: 16
    }
  | {
      type: 'done'
      taskId: string
      sessionId: string
      totalBytes: number
      mimeType: string
      sampleRate: number
      channels: 1
      bitsPerSample: 16
    }
  | {
      type: 'error'
      taskId: string
      sessionId: string
      code: SpeechErrorCode
      error: string
    }
  | {
      type: 'cancelled'
      taskId: string
      sessionId: string
    }

export interface SpeechCancelInput {
  taskId?: string
  sessionId?: string
  roleId?: string
  recordingId?: string
  kind?: 'asr' | 'tts' | 'all'
}

export interface SpeechCancelResult {
  ok: true
  cancelledTaskIds: string[]
}
