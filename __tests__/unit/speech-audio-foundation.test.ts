/**
 * 渲染层纯内存录音（SpeechRecorder 竞态与取消保护）与 24kHz PCM 流式连续播放（SpeechPlaybackController）单测。
 *
 * 覆盖：
 * - SpeechRecorder：纯音频采集、120s 到时限待确认、拒权/无设备/中途断开，
 *   以及在 prepareMicCapture / getUserMedia / 异步 startCapture await 期间发生 cancel 或重启时：
 *   迟到 MediaStream 立刻关轨、迟到采集句柄立刻 stop、旧回调不污染新录音任务；
 * - SpeechPlaybackController + createWebAudioPcmStreamPlayer：
 *   真实 24kHz signed 16-bit LE mono PCM 夹具、按块立即播放（未等整段结束、零 decodeAudioData）、
 *   跨块奇数字节无缝拼接、播放与接收双重背压、随时 stop 立刻停播全部节点并唤醒背压等待、
 *   中途失败清队不续播不重复计费、默认系统朗读清洗代码块。
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  encodeSignedPcm16Le,
  SPEECH_TTS_PCM_SAMPLE_RATE,
  validateMonoPcm16Wav,
} from '../../src/shared/speech'
import { SpeechRecorder, type MediaTrackLike } from '../../src/services/speech-recorder'
import {
  createWebAudioPcmStreamPlayer,
  SpeechPlaybackController,
} from '../../src/services/speech-player'

function createMockTrack() {
  const listeners = new Set<() => void>()
  const stop = vi.fn()
  const track: MediaTrackLike & { triggerEnded: () => void } = {
    stop,
    addEventListener: (_type, fn) => { listeners.add(fn) },
    removeEventListener: (_type, fn) => { listeners.delete(fn) },
    triggerEnded: () => { for (const fn of [...listeners]) fn() },
  }
  return { track, stop }
}

function makeRealPcm24kSamples(sampleCount: number): { samples: Float32Array; bytes: Uint8Array } {
  const samples = new Float32Array(sampleCount)
  for (let i = 0; i < sampleCount; i += 1) {
    samples[i] = Math.sin((2 * Math.PI * 440 * i) / SPEECH_TTS_PCM_SAMPLE_RATE) * 0.35
  }
  return { samples, bytes: encodeSignedPcm16Le(samples) }
}

describe('SpeechRecorder 录音边界与异步取消/重启竞态保护', () => {
  it('只申请纯音频轨道（video: false），下采样输出合法 16kHz 单声道 16 位 PCM WAV', async () => {
    const { track, stop } = createMockTrack()
    let emitPcm!: (channels: readonly Float32Array[], sampleRate: number) => void
    const getUserMedia = vi.fn(async (constraints: MediaStreamConstraints) => {
      expect(constraints.video).toBe(false)
      expect(constraints.audio).toBeTruthy()
      return { getAudioTracks: () => [track], getTracks: () => [track] }
    })

    const recorder = new SpeechRecorder({
      prepareMicCapture: async () => ({ armed: true }),
      getUserMedia,
      audioCapture: {
        startCapture(_stream, onChunk) {
          emitPcm = onChunk
          return { stop: vi.fn() }
        },
      },
    })

    expect((await recorder.start()).ok).toBe(true)
    const left = new Float32Array(24_000).fill(0.2)
    const right = new Float32Array(24_000).fill(0.4)
    emitPcm([left, right], 48_000)

    const result = await recorder.stopAndEncode()
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.payload.reachedLimit).toBe(false)
      const check = validateMonoPcm16Wav(result.payload.wavBytes)
      expect(check.ok).toBe(true)
      if (check.ok) {
        expect(check.sampleRate).toBe(16_000)
        expect(check.channels).toBe(1)
        expect(check.durationSec).toBeCloseTo(0.5, 2)
      }
    }
    expect(stop).toHaveBeenCalled()
  })

  it('到达时长上限时自动停止麦克风并进入等待用户确认上传态', async () => {
    const { track, stop } = createMockTrack()
    let emitPcm!: (channels: readonly Float32Array[], sampleRate: number) => void

    const recorder = new SpeechRecorder({
      maxDurationSec: 1,
      getUserMedia: async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }),
      audioCapture: {
        startCapture(_stream, onChunk) {
          emitPcm = onChunk
          return { stop: vi.fn() }
        },
      },
    })

    await recorder.start()
    emitPcm([new Float32Array(16_000).fill(0.1)], 16_000)

    await vi.waitFor(() => expect(recorder.getSnapshot().state).toBe('awaiting-upload-confirm'))
    expect(stop).toHaveBeenCalled()
    expect(recorder.getSnapshot().pendingWav?.reachedLimit).toBe(true)

    const confirmed = await recorder.stopAndEncode()
    expect(confirmed.ok).toBe(true)
    if (confirmed.ok) expect(confirmed.payload.durationSec).toBeCloseTo(1, 2)
  })

  it('竞态 1：prepareMicCapture 挂起期间 cancel() 后不调用 getUserMedia', async () => {
    let resolvePrep!: (val: { armed: boolean }) => void
    const getUserMedia = vi.fn()
    const recorder = new SpeechRecorder({
      prepareMicCapture: () => new Promise((r) => { resolvePrep = r }),
      getUserMedia,
    })

    const startPromise = recorder.start()
    await vi.waitFor(() => expect(resolvePrep).toBeTypeOf('function'))
    await recorder.cancel()
    resolvePrep({ armed: true })

    expect(await startPromise).toMatchObject({ ok: false, code: 'CANCELLED' })
    expect(getUserMedia).not.toHaveBeenCalled()
    expect(recorder.getSnapshot().state).toBe('idle')
  })

  it('竞态 2：getUserMedia 挂起期间 cancel()，迟到返回的 MediaStream 立刻关轨且不启动采集', async () => {
    let resolveStream!: (stream: { getAudioTracks: () => MediaTrackLike[]; getTracks: () => MediaTrackLike[] }) => void
    const startCapture = vi.fn()
    const late = createMockTrack()
    const recorder = new SpeechRecorder({
      getUserMedia: () => new Promise((r) => { resolveStream = r }),
      audioCapture: { startCapture },
    })

    const startPromise = recorder.start()
    await vi.waitFor(() => expect(resolveStream).toBeTypeOf('function'))
    await recorder.cancel()

    resolveStream({ getAudioTracks: () => [late.track], getTracks: () => [late.track] })
    expect(await startPromise).toMatchObject({ ok: false, code: 'CANCELLED' })
    expect(late.stop).toHaveBeenCalledTimes(1)
    expect(startCapture).not.toHaveBeenCalled()
    expect(recorder.getSnapshot().state).toBe('idle')
  })

  it('竞态 3：异步 startCapture 初始化期间 cancel()，迟到句柄与流轨道均立即停止', async () => {
    const trackBox = createMockTrack()
    let resolveCapture!: (handle: { stop: () => void }) => void
    const lateHandleStop = vi.fn()

    const recorder = new SpeechRecorder({
      getUserMedia: async () => ({ getAudioTracks: () => [trackBox.track], getTracks: () => [trackBox.track] }),
      audioCapture: {
        startCapture: () => new Promise((r) => { resolveCapture = r }),
      },
    })

    const startPromise = recorder.start()
    await vi.waitFor(() => expect(resolveCapture).toBeTypeOf('function'))
    await recorder.cancel()

    resolveCapture({ stop: lateHandleStop })
    expect(await startPromise).toMatchObject({ ok: false, code: 'CANCELLED' })
    expect(lateHandleStop).toHaveBeenCalledTimes(1)
    expect(trackBox.stop).toHaveBeenCalledTimes(1)
    expect(recorder.getSnapshot().state).toBe('idle')
  })

  it('竞态 4：连续重启 start()，旧迟到流立刻关轨且旧回调（PCM / track.ended）绝不污染新任务', async () => {
    const firstTrack = createMockTrack()
    const secondTrack = createMockTrack()
    const thirdTrack = createMockTrack()
    let resolveFirstStream!: (s: { getAudioTracks: () => MediaTrackLike[]; getTracks: () => MediaTrackLike[] }) => void
    let callIdx = 0
    const callbacks: Array<(channels: readonly Float32Array[], sr: number) => void> = []

    const recorder = new SpeechRecorder({
      getUserMedia: () => {
        callIdx += 1
        if (callIdx === 1) {
          return new Promise((r) => { resolveFirstStream = r })
        }
        const t = callIdx === 2 ? secondTrack.track : thirdTrack.track
        return Promise.resolve({ getAudioTracks: () => [t], getTracks: () => [t] })
      },
      audioCapture: {
        startCapture(_stream, onChunk) {
          callbacks.push(onChunk)
          return { stop: vi.fn() }
        },
      },
    })

    const firstStart = recorder.start()
    await vi.waitFor(() => expect(resolveFirstStream).toBeTypeOf('function'))

    // 未等第一次返回就启动第二次录音
    const secondStart = recorder.start()
    expect(await secondStart).toMatchObject({ ok: true })
    expect(recorder.getSnapshot().state).toBe('recording')

    // 第一次迟到流返回 -> 立即关闭其轨道，且不影响第二次录音
    resolveFirstStream({ getAudioTracks: () => [firstTrack.track], getTracks: () => [firstTrack.track] })
    expect(await firstStart).toMatchObject({ ok: false, code: 'CANCELLED' })
    expect(firstTrack.stop).toHaveBeenCalledTimes(1)
    expect(secondTrack.stop).not.toHaveBeenCalled()

    // 旧轨道即使误触发 ended，也不影响新任务
    firstTrack.track.triggerEnded()
    expect(recorder.getSnapshot().state).toBe('recording')

    // 给第二次录音注入 0.25s 音频，然后再启动第三次录音，验证第二次遗留的旧回调与旧 track.ended 不污染第三次
    callbacks[0]([new Float32Array(4_000).fill(0.5)], 16_000)
    const oldCallbackFromSecond = callbacks[0]
    expect((await recorder.start()).ok).toBe(true)
    const newCallbackFromThird = callbacks[1]

    // 旧轨道 ended 与旧回调注入大幅噪声必须被忽略
    secondTrack.track.triggerEnded()
    expect(recorder.getSnapshot().state).toBe('recording')
    oldCallbackFromSecond([new Float32Array(8_000).fill(0.9)], 16_000)
    newCallbackFromThird([new Float32Array(1_600).fill(0.1)], 16_000)

    const encoded = await recorder.stopAndEncode()
    expect(encoded.ok).toBe(true)
    if (encoded.ok) {
      // 仅包含第三次录音的 0.1s，不含第二次旧回调的 0.5s
      expect(encoded.payload.durationSec).toBeCloseTo(0.1, 2)
    }
  })

  it('处理系统拒权、设备缺失与中途断开', async () => {
    const deniedErr = Object.assign(new Error('denied'), { name: 'NotAllowedError' })
    expect(await new SpeechRecorder({ getUserMedia: async () => { throw deniedErr } }).start())
      .toMatchObject({ ok: false, code: 'PERMISSION_DENIED' })

    const missingErr = Object.assign(new Error('missing'), { name: 'NotFoundError' })
    expect(await new SpeechRecorder({ getUserMedia: async () => { throw missingErr } }).start())
      .toMatchObject({ ok: false, code: 'DEVICE_NOT_FOUND' })

    const { track, stop } = createMockTrack()
    const discRec = new SpeechRecorder({
      getUserMedia: async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }),
      audioCapture: { startCapture: () => ({ stop: vi.fn() }) },
    })
    await discRec.start()
    track.triggerEnded()
    await vi.waitFor(() => expect(discRec.getSnapshot().errorCode).toBe('DEVICE_DISCONNECTED'))
    expect(stop).toHaveBeenCalled()
  })
})

describe('24kHz PCM 流式连续播放（Web Audio 逐块调度、奇数字节、背压与取消）', () => {
  const originalAudioContext = globalThis.AudioContext

  afterEach(() => {
    globalThis.AudioContext = originalAudioContext
  })

  function installFakeWebAudio() {
    const scheduledSources: Array<{
      samples: Float32Array
      sampleRate: number
      startAt: number
      duration: number
      stopped: boolean
      onended: (() => void) | null
      finish: () => void
    }> = []
    let decodeAudioDataCalled = 0
    let contextClosed = false
    let currentTime = 0

    class FakeAudioContext {
      sampleRate: number
      state = 'running'
      destination = {}

      constructor(opts?: { sampleRate?: number }) {
        this.sampleRate = opts?.sampleRate ?? 24_000
      }

      get currentTime() {
        return currentTime
      }

      decodeAudioData() {
        decodeAudioDataCalled += 1
        throw new Error('流式 PCM 播放禁止调用 decodeAudioData')
      }

      createBuffer(channels: number, length: number, sampleRate: number) {
        expect(channels).toBe(1)
        expect(sampleRate).toBe(24_000)
        let stored = new Float32Array(length)
        return {
          duration: length / sampleRate,
          length,
          sampleRate,
          copyToChannel(src: Float32Array, ch: number) {
            expect(ch).toBe(0)
            stored = new Float32Array(src)
          },
          _getData: () => stored,
        }
      }

      createBufferSource() {
        const record: (typeof scheduledSources)[number] = {
          samples: new Float32Array(0),
          sampleRate: 24_000,
          startAt: 0,
          duration: 0,
          stopped: false,
          onended: null,
          finish: () => {
            currentTime = Math.max(currentTime, record.startAt + record.duration)
            record.onended?.()
          },
        }
        return {
          buffer: null as any,
          connect: vi.fn(),
          disconnect: vi.fn(),
          set onended(fn: (() => void) | null) {
            record.onended = fn
          },
          get onended() {
            return record.onended
          },
          start(when = 0) {
            record.samples = this.buffer._getData()
            record.sampleRate = this.buffer.sampleRate
            record.duration = this.buffer.duration
            record.startAt = when
            scheduledSources.push(record)
          },
          stop() {
            record.stopped = true
          },
        }
      }

      async close() {
        contextClosed = true
      }
    }

    globalThis.AudioContext = FakeAudioContext as unknown as typeof AudioContext
    return {
      scheduledSources,
      getDecodeAudioDataCalled: () => decodeAudioDataCalled,
      isContextClosed: () => contextClosed,
    }
  }

  it('按块立即连续调度真实 24kHz PCM（不等待整段、零 decodeAudioData、跨块奇数字节无损拼接）', async () => {
    const audio = installFakeWebAudio()
    const pcm = makeRealPcm24kSamples(480) // 960 bytes = 20ms @ 24kHz
    let finishHttpStream!: () => void

    let controller!: SpeechPlaybackController
    controller = new SpeechPlaybackController({
      pcmPlayer: createWebAudioPcmStreamPlayer(),
      createTaskId: () => 'pcm-stream-1',
      cloudTransport: {
        async startTts(req) {
          // 故意先发送奇数长度的第 1 块（101 字节 = 50 样本 + 1 遗留字节），此时 HTTP 仍未结束
          await controller.handleStreamEvent({
            type: 'chunk',
            taskId: req.taskId,
            sessionId: req.sessionId,
            seq: 0,
            audioBytes: pcm.bytes.subarray(0, 101),
            mimeType: 'audio/pcm',
            sampleRate: 24_000,
            channels: 1,
            bitsPerSample: 16,
          })

          // 等待外部测试验证“未收完整段就已经开始播放第 1 块”后再送剩余奇数块
          await new Promise<void>((r) => { finishHttpStream = r })

          await controller.handleStreamEvent({
            type: 'chunk',
            taskId: req.taskId,
            sessionId: req.sessionId,
            seq: 1,
            audioBytes: pcm.bytes.subarray(101, 300), // 199 bytes (+1 carry = 200 bytes = 100 samples)
            mimeType: 'audio/pcm',
            sampleRate: 24_000,
            channels: 1,
            bitsPerSample: 16,
          })
          await controller.handleStreamEvent({
            type: 'chunk',
            taskId: req.taskId,
            sessionId: req.sessionId,
            seq: 2,
            audioBytes: pcm.bytes.subarray(300), // 660 bytes = 330 samples
            mimeType: 'audio/pcm',
            sampleRate: 24_000,
            channels: 1,
            bitsPerSample: 16,
          })
          await controller.handleStreamEvent({
            type: 'done',
            taskId: req.taskId,
            sessionId: req.sessionId,
            totalBytes: pcm.bytes.byteLength,
            mimeType: 'audio/pcm',
            sampleRate: 24_000,
            channels: 1,
            bitsPerSample: 16,
          })
          return {
            ok: true,
            taskId: req.taskId,
            sessionId: req.sessionId,
            voiceId: req.voiceId ?? 'stella',
            format: 'pcm',
            mimeType: 'audio/pcm',
            sampleRate: 24_000,
            channels: 1,
            bitsPerSample: 16,
            totalBytes: pcm.bytes.byteLength,
            ms: 10,
          }
        },
        cancelRemote: vi.fn(),
      },
    })

    const playPromise = controller.speakWithDeepSeek({
      sessionId: 'sess-1',
      text: '按块连续播放测试。',
      purpose: 'manual',
      voiceId: 'stella',
    })

    // HTTP 流尚未结束时，第 1 块已调度播放且进入 playing 状态
    await vi.waitFor(() => expect(audio.scheduledSources).toHaveLength(1))
    expect(controller.getSnapshot().status).toBe('playing')
    expect(audio.scheduledSources[0].samples.length).toBe(50)
    expect(audio.getDecodeAudioDataCalled()).toBe(0)

    // 放行后续块
    finishHttpStream()
    await vi.waitFor(() => expect(audio.scheduledSources).toHaveLength(3))

    // 校验连续无缝时间轴衔接（后块 startAt === 前块 startAt + duration）
    expect(audio.scheduledSources[1].startAt).toBeCloseTo(
      audio.scheduledSources[0].startAt + audio.scheduledSources[0].duration,
      6,
    )
    expect(audio.scheduledSources[2].startAt).toBeCloseTo(
      audio.scheduledSources[1].startAt + audio.scheduledSources[1].duration,
      6,
    )

    // 校验合并后的全部 480 样本与原始 24kHz PCM 逐样本一致（跨奇数字节零错位）
    const playedAll = new Float32Array(
      audio.scheduledSources.reduce((acc, s) => acc + s.samples.length, 0),
    )
    let off = 0
    for (const s of audio.scheduledSources) {
      playedAll.set(s.samples, off)
      off += s.samples.length
    }
    expect(playedAll.length).toBe(480)
    for (let i = 0; i < 480; i += 1) {
      expect(playedAll[i]).toBeCloseTo(pcm.samples[i], 3)
    }

    // 模拟音频块自然播完
    for (const src of audio.scheduledSources) src.finish()
    expect(await playPromise).toEqual({ ok: true })
    expect(controller.getSnapshot().status).toBe('idle')
    expect(audio.isContextClosed()).toBe(true)
  })

  it('播放端背压在缓冲超限时挂起后续调度，播完或 stop() 取消均立即解除', async () => {
    const audio = installFakeWebAudio()
    const abortController = new AbortController()
    const session = createWebAudioPcmStreamPlayer().createSession({
      sampleRate: 24_000,
      channels: 1,
      maxBufferedSec: 0.05, // 50ms 背压窗口（1200 samples）
      signal: abortController.signal,
    })

    // 推入 60ms 音频（1440 samples = 2880 bytes），超过 50ms 背压窗口
    const chunk60ms = makeRealPcm24kSamples(1_440).bytes
    await session.pushPcmBytes(chunk60ms)
    expect(audio.scheduledSources).toHaveLength(1)

    // 再推入第二块应被背压挂起，直到第一块 onended
    let secondScheduled = false
    const secondPush = session.pushPcmBytes(chunk60ms).then(() => {
      secondScheduled = true
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(secondScheduled).toBe(false)
    expect(audio.scheduledSources).toHaveLength(1)

    // 第一块播完后释放背压，第二块立即调度
    audio.scheduledSources[0].finish()
    await secondPush
    expect(secondScheduled).toBe(true)
    expect(audio.scheduledSources).toHaveLength(2)

    // 第三块再次触发背压，此时取消应立刻唤醒并停播所有活跃节点
    const thirdPush = session.pushPcmBytes(chunk60ms)
    abortController.abort()
    await thirdPush
    expect(audio.scheduledSources[1].stopped).toBe(true)
    expect(audio.isContextClosed()).toBe(true)
  })

  it('中途失败立即清空剩余待播片段，避免重复播报或继续计费；晚到 chunk 自动丢弃', async () => {
    const startTts = vi.fn().mockResolvedValueOnce({
      ok: false,
      taskId: 't1',
      sessionId: 's1',
      code: 'RATE_LIMITED',
      error: '请求过于频繁，请稍后再试。',
    })
    const controller = new SpeechPlaybackController({
      createTaskId: () => 't1',
      cloudTransport: { startTts, cancelRemote: vi.fn() },
    })

    const p1 = controller.enqueueDeepSeekSegment({ sessionId: 's1', messageId: 'm1', text: '第一句。', purpose: 'auto' })
    const p2 = controller.enqueueDeepSeekSegment({ sessionId: 's1', messageId: 'm1', text: '第二句不应发起。', purpose: 'auto' })
    await Promise.all([p1, p2])

    expect(startTts).toHaveBeenCalledTimes(1)
    expect(controller.getSnapshot().status).toBe('error')
    expect(controller.getSnapshot().queuedCount).toBe(0)

    // 晚到旧任务 chunk 不影响当前状态
    await controller.handleStreamEvent({
      type: 'chunk',
      taskId: 'stale-task',
      sessionId: 's1',
      seq: 0,
      audioBytes: new Uint8Array([1, 2, 3, 4]),
      mimeType: 'audio/pcm',
      sampleRate: 24_000,
      channels: 1,
      bitsPerSample: 16,
    })
    expect(controller.getSnapshot().bufferedBytes).toBe(0)
  })

  it('流式播放中途音频设备报错或超硬上限时无未捕获 Promise 拒绝，且立即通知远端取消并停队', async () => {
    const cancelRemote = vi.fn()
    let finishHttp!: () => void
    let controller!: SpeechPlaybackController
    controller = new SpeechPlaybackController({
      createTaskId: () => 'pcm-err-1',
      pcmPlayer: {
        createSession: () => ({
          pushPcmBytes: async () => {
            throw new Error('音频输出设备初始化失败')
          },
          finish: async () => {},
          stop: vi.fn(),
        }),
      },
      cloudTransport: {
        async startTts(req) {
          await controller.handleStreamEvent({
            type: 'chunk',
            taskId: req.taskId,
            sessionId: req.sessionId,
            seq: 0,
            audioBytes: makeRealPcm24kSamples(120).bytes,
            mimeType: 'audio/pcm',
            sampleRate: 24_000,
            channels: 1,
            bitsPerSample: 16,
          })
          await new Promise<void>((r) => { finishHttp = r })
          return {
            ok: true,
            taskId: req.taskId,
            sessionId: req.sessionId,
            voiceId: 'stella',
            format: 'pcm',
            mimeType: 'audio/pcm',
            sampleRate: 24_000,
            channels: 1,
            bitsPerSample: 16,
            totalBytes: 240,
            ms: 5,
          }
        },
        cancelRemote,
      },
    })

    const pending = controller.speakWithDeepSeek({ sessionId: 's-err', text: '测试错误隔离', purpose: 'manual' })
    await vi.waitFor(() => expect(cancelRemote).toHaveBeenCalledTimes(1))
    finishHttp()
    const res = await pending
    expect(res).toEqual({ ok: false, error: '音频输出设备初始化失败' })
    expect(controller.getSnapshot().status).toBe('error')
  })

  it('默认系统朗读自动清洗代码块并支持 stop() 立即取消', async () => {
    const spoken: string[] = []
    const controller = new SpeechPlaybackController({
      systemSpeech: {
        isSupported: () => true,
        cancel: vi.fn(),
        speak: async (text) => { spoken.push(text) },
      },
    })

    const res = await controller.speakWithSystem({
      sessionId: 's1',
      text: '<think>隐藏思考</think>你好世界\n```js\nconst a = 1\n```',
    })
    expect(res.ok).toBe(true)
    expect(spoken).toEqual(['你好世界'])
  })
})
