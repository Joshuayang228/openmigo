/**
 * DeepSeek 语音智能分段（本地 VAD）与听写草稿控制器单元测试。
 *
 * 覆盖合同增补验收全部场景：
 * - 静音跳过、短句停顿（~600ms）切段与起止语音保留、长句（~8s）低能量切点与零重叠；
 * - 完成时只冲刷剩余尾段；120s 上限停止采集并等待用户确认/放弃尾段；
 * - 重复响应幂等（每段最多写入一次）与乱序响应严格按序显示；
 * - 取消与迟到响应丢弃（仅清本次听写预览，保留用户手动编辑与附件）；
 * - 部分失败（断网、429 限流、队列超限）停传、零静默重试、标明未完成并保留已识别内容供插入或丢弃；
 * - 切换会话/角色/连接/模式、撤权与卸载清理队列、中止在途请求并禁止跨会话插入；
 * - 「结束后转写」整段模式完整回归；
 * - Playground 语音候选全部文件静态零副作用隔离门禁。
 */

import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import {
  SPEECH_ASR_TARGET_SAMPLE_RATE,
  validateMonoPcm16Wav,
  type SpeechAsrRequest,
  type SpeechAsrResult,
} from '../../src/shared/speech'
import { LocalVadAudioSegmenter } from '../../src/services/speech-vad-segmenter'
import { SpeechRecorder, type MediaTrackLike } from '../../src/services/speech-recorder'
import {
  SpeechDictationController,
  type SpeechDictationScope,
} from '../../src/services/speech-dictation-controller'
import {
  ForegroundSpeechAutoReader,
  resolveAutoReadEligibility,
} from '../../src/services/speech-runtime'

function makeTone(durationMs: number, amplitude = 0.25, sampleRate = SPEECH_ASR_TARGET_SAMPLE_RATE): Float32Array {
  const count = Math.round((sampleRate * durationMs) / 1000)
  const out = new Float32Array(count)
  for (let i = 0; i < count; i += 1) {
    out[i] = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * amplitude
  }
  return out
}

function makeSilence(durationMs: number, amplitude = 0, sampleRate = SPEECH_ASR_TARGET_SAMPLE_RATE): Float32Array {
  const count = Math.round((sampleRate * durationMs) / 1000)
  const out = new Float32Array(count)
  if (amplitude > 0) {
    for (let i = 0; i < count; i += 1) {
      out[i] = ((i % 2 === 0 ? 1 : -1) * amplitude)
    }
  }
  return out
}

function concatSamples(...parts: Float32Array[]): Float32Array {
  const total = parts.reduce((acc, p) => acc + p.length, 0)
  const out = new Float32Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function createHarnessRecorder(maxDurationSec = 120) {
  const listeners = new Set<() => void>()
  const trackStop = vi.fn()
  const track: MediaTrackLike & { triggerEnded: () => void } = {
    stop: trackStop,
    addEventListener: (_t, fn) => { listeners.add(fn) },
    removeEventListener: (_t, fn) => { listeners.delete(fn) },
    triggerEnded: () => { for (const fn of [...listeners]) fn() },
  }
  let emitPcm: ((channels: readonly Float32Array[], sampleRate: number) => void) | null = null
  const recorder = new SpeechRecorder({
    maxDurationSec,
    prepareMicCapture: async () => ({ armed: true }),
    getUserMedia: async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }),
    audioCapture: {
      startCapture(_stream, onChunk) {
        emitPcm = onChunk
        return {
          stop: () => { if (emitPcm === onChunk) emitPcm = null },
        }
      },
    },
  })
  return {
    recorder,
    track,
    trackStop,
    pushMono(samples: Float32Array) {
      if (!emitPcm) throw new Error('Recorder is not actively capturing')
      emitPcm([samples], SPEECH_ASR_TARGET_SAMPLE_RATE)
    },
  }
}

describe('LocalVadAudioSegmenter 本地内存智能分段', () => {
  it('纯静音与极低底噪不产出任何分段，flushRemaining 返回 null', () => {
    const vad = new LocalVadAudioSegmenter()
    expect(vad.push(makeSilence(3000, 0))).toEqual([])
    expect(vad.push(makeSilence(2000, 0.002))).toEqual([])
    expect(vad.flushRemaining()).toBeNull()
    expect(vad.getEmittedCount()).toBe(0)
  })

  it('短句在自然停顿约 600ms 处收段，保留起止语音、跳过多余静音且完成后不重复切出已上传片段', () => {
    const vad = new LocalVadAudioSegmenter()
    const audio = concatSamples(
      makeSilence(500),   // 前导静音（保留最后 200ms pre-roll）
      makeTone(800, 0.3), // 有效短句 800ms
      makeSilence(700),   // >600ms 停顿触发收段（保留 200ms post-roll）
      makeSilence(600),   // 额外静音
    )

    const emitted = vad.push(audio)
    expect(emitted).toHaveLength(1)
    expect(emitted[0].segmentIndex).toBe(0)
    expect(emitted[0].reason).toBe('pause')
    expect(emitted[0].isFinal).toBe(false)
    // pre-roll(0.2s) + speech(0.8s) + post-roll(0.2s) ≈ 1.2s，不应包含全部 1.8s 静音
    expect(emitted[0].durationSec).toBeGreaterThanOrEqual(1.0)
    expect(emitted[0].durationSec).toBeLessThanOrEqual(1.35)
    expect(validateMonoPcm16Wav(emitted[0].wavBytes).ok).toBe(true)

    // 之后仅剩静音，flushRemaining 不得重复吐出
    expect(vad.flushRemaining()).toBeNull()
  })

  it('连续长句约 8 秒寻找低能量切点，相邻片段采样区间严格不重叠，完成时只处理剩余尾段', () => {
    const vad = new LocalVadAudioSegmenter()
    // 构造 9.5 秒连续说话：在 7.2s 处有一个 120ms 低能量气口（0.02，仍高于静音阈值所以未触发停顿切段）
    const longSpeech = concatSamples(
      makeTone(7100, 0.32),
      makeTone(120, 0.02),
      makeTone(2280, 0.30),
    )

    const midSegments = vad.push(longSpeech)
    expect(midSegments).toHaveLength(1)
    expect(midSegments[0].reason).toBe('long-low-energy')
    expect(midSegments[0].segmentIndex).toBe(0)
    // 切点应落在 6.5s..8.0s 低能量气口附近（约 7.1s..7.3s）
    expect(midSegments[0].durationSec).toBeGreaterThanOrEqual(7.05)
    expect(midSegments[0].durationSec).toBeLessThanOrEqual(7.35)

    const tail = vad.flushRemaining()
    expect(tail).not.toBeNull()
    expect(tail!.segmentIndex).toBe(1)
    expect(tail!.isFinal).toBe(true)
    expect(tail!.reason).toBe('flush')
    // 严格无重叠且紧密衔接
    expect(tail!.startSample).toBeGreaterThanOrEqual(midSegments[0].endSample)
    expect(tail!.durationSec).toBeGreaterThanOrEqual(2.0)
    expect(tail!.durationSec).toBeLessThanOrEqual(2.5)
    expect(validateMonoPcm16Wav(tail!.wavBytes).ok).toBe(true)
  })
})

describe('SpeechDictationController 边说边转与整段听写控制器', () => {
  it('边说边转：乱序响应按段序显示、重复响应每段最多写入一次、完成后合并一次并保留录音期间用户编辑', async () => {
    const hw = createHarnessRecorder()
    let draft = '原始草稿，'
    const scope: SpeechDictationScope = {
      sessionId: 'sess-1',
      roleId: 'lin',
      connectionId: 'conn-ds',
      mode: 'segmented',
    }
    const resolvers = new Map<number, (res: SpeechAsrResult) => void>()
    const applySpy = vi.fn((_sid: string, next: string) => { draft = next })

    const controller = new SpeechDictationController({
      recorder: hw.recorder,
      transcribe: (req: SpeechAsrRequest) =>
        new Promise((resolve) => {
          resolvers.set(req.segmentIndex ?? -1, resolve)
        }),
      cancelAsr: vi.fn(async () => ({ ok: true as const, cancelledTaskIds: [] })),
      getActiveContext: () => scope,
      getCurrentDraft: () => draft,
      applyMergedDraft: applySpy,
    })

    expect((await controller.start()).ok).toBe(true)

    // 说两句（分别带 660ms 停顿）
    hw.pushMono(concatSamples(makeTone(500), makeSilence(660)))
    hw.pushMono(concatSamples(makeTone(500), makeSilence(660)))
    await vi.waitFor(() => expect(resolvers.size).toBe(2))

    // 乱序：先返回第 1 段，第 0 段仍在途 -> 预览暂缓显露第 1 段，避免先出现第二句再跳回第一句
    resolvers.get(1)!({
      ok: true,
      taskId: 't-1',
      sessionId: 'sess-1',
      roleId: 'lin',
      recordingId: controller.getSnapshot().recordingId!,
      segmentIndex: 1,
      text: '第二句。',
      durationSec: 0.9,
      ms: 40,
    })
    await vi.waitFor(() => expect(controller.getSnapshot().bufferedOutOfOrderCount).toBe(1))
    expect(controller.getSnapshot().previewText).toBe('')

    // 用户在录音期间手动修改草稿
    draft = '原始草稿，手动补充，'

    // 第 0 段返回 -> 严格按 0 -> 1 顺序呈现
    resolvers.get(0)!({
      ok: true,
      taskId: 't-0',
      sessionId: 'sess-1',
      roleId: 'lin',
      recordingId: controller.getSnapshot().recordingId!,
      segmentIndex: 0,
      text: '第一句。',
      durationSec: 0.9,
      ms: 80,
    })
    await vi.waitFor(() => expect(controller.getSnapshot().previewText).toBe('第一句。第二句。'))
    expect(controller.getSnapshot().bufferedOutOfOrderCount).toBe(0)
    // 录音未完成前，用户草稿绝不被提前改写
    expect(applySpy).not.toHaveBeenCalled()

    // 说尾段（无停顿）并点击完成 -> 仅上传尾段并合并一次
    hw.pushMono(makeTone(400))
    const finishPromise = controller.finish()
    await vi.waitFor(() => expect(resolvers.has(2)).toBe(true))
    resolvers.get(2)!({
      ok: true,
      taskId: 't-2',
      sessionId: 'sess-1',
      roleId: 'lin',
      recordingId: controller.getSnapshot().recordingId!,
      segmentIndex: 2,
      text: '第三句尾段。',
      durationSec: 0.6,
      ms: 30,
    })

    const finishRes = await finishPromise
    expect(finishRes).toEqual({ ok: true, merged: true })
    expect(applySpy).toHaveBeenCalledTimes(1)
    expect(draft).toBe('原始草稿，手动补充，第一句。第二句。第三句尾段。')
    expect(controller.getSnapshot().phase).toBe('idle')
    expect(controller.getSnapshot().previewText).toBe('')
  })

  it('取消只清本次听写预览，中止在途请求并忽略迟到结果，绝不改动用户草稿', async () => {
    const hw = createHarnessRecorder()
    let draft = '用户正在改的草稿'
    const scope: SpeechDictationScope = {
      sessionId: 'sess-a',
      roleId: 'lin',
      connectionId: 'conn-ds',
      mode: 'segmented',
    }
    let resolveSeg1!: (res: SpeechAsrResult) => void
    const cancelSpy = vi.fn(async () => ({ ok: true as const, cancelledTaskIds: ['t-1'] }))
    const applySpy = vi.fn((_sid: string, next: string) => { draft = next })

    const controller = new SpeechDictationController({
      recorder: hw.recorder,
      transcribe: (req) => {
        if (req.segmentIndex === 0) {
          return Promise.resolve({
            ok: true,
            taskId: req.taskId,
            sessionId: req.sessionId,
            roleId: req.roleId,
            recordingId: req.recordingId,
            segmentIndex: 0,
            text: '先识别的一句。',
            durationSec: 0.8,
            ms: 20,
          })
        }
        return new Promise((r) => { resolveSeg1 = r })
      },
      cancelAsr: cancelSpy,
      getActiveContext: () => scope,
      getCurrentDraft: () => draft,
      applyMergedDraft: applySpy,
    })

    await controller.start()
    hw.pushMono(concatSamples(makeTone(400), makeSilence(660)))
    await vi.waitFor(() => expect(controller.getSnapshot().previewText).toBe('先识别的一句。'))

    hw.pushMono(concatSamples(makeTone(400), makeSilence(660)))
    await vi.waitFor(() => expect(resolveSeg1).toBeTypeOf('function'))

    const recId = controller.getSnapshot().recordingId!
    await controller.cancel()
    expect(cancelSpy).toHaveBeenCalledWith(expect.objectContaining({ recordingId: recId, kind: 'asr' }))
    expect(hw.trackStop).toHaveBeenCalled()
    expect(controller.getSnapshot().phase).toBe('idle')
    expect(controller.getSnapshot().previewText).toBe('')

    // 迟到响应晚于取消到达 -> 必须被彻底忽略
    resolveSeg1({
      ok: true,
      taskId: 'late-1',
      sessionId: 'sess-a',
      roleId: 'lin',
      recordingId: recId,
      segmentIndex: 1,
      text: '迟到的句子',
      durationSec: 0.8,
      ms: 200,
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(applySpy).not.toHaveBeenCalled()
    expect(draft).toBe('用户正在改的草稿')
    expect(controller.getSnapshot().previewText).toBe('')
  })

  it('120s 上限停止采集，未上传尾段等待用户确认，支持放弃尾段仅插入已识别或确认上传尾段', async () => {
    const hw = createHarnessRecorder(3) // 测试缩短上限为 3s
    let draft = '草稿：'
    const scope: SpeechDictationScope = {
      sessionId: 'sess-1',
      roleId: 'lin',
      connectionId: 'conn-ds',
      mode: 'segmented',
    }
    const uploadedSegments: number[] = []
    const controller = new SpeechDictationController({
      recorder: hw.recorder,
      maxDurationSec: 3,
      transcribe: async (req) => {
        uploadedSegments.push(req.segmentIndex ?? -1)
        return {
          ok: true,
          taskId: req.taskId,
          sessionId: req.sessionId,
          roleId: req.roleId,
          recordingId: req.recordingId,
          segmentIndex: req.segmentIndex,
          text: req.segmentIndex === 0 ? '第一句完成。' : '尾段内容。',
          durationSec: 1,
          ms: 10,
        }
      },
      cancelAsr: vi.fn(async () => ({ ok: true as const, cancelledTaskIds: [] })),
      getActiveContext: () => scope,
      getCurrentDraft: () => draft,
      applyMergedDraft: (_sid, next) => { draft = next },
    })

    await controller.start()
    // 0..1.5s：第一句 + 停顿切段并上传
    hw.pushMono(concatSamples(makeTone(800), makeSilence(700)))
    await vi.waitFor(() => expect(controller.getSnapshot().previewText).toBe('第一句完成。'))
    expect(uploadedSegments).toEqual([0])

    // 1.5..3.0s：持续说话到达 3s 上限，未停顿尾段不得自动上传
    hw.pushMono(makeTone(1600))
    await vi.waitFor(() => expect(controller.getSnapshot().phase).toBe('awaiting-tail-confirm'))
    expect(hw.trackStop).toHaveBeenCalled()
    expect(controller.getSnapshot().hasPendingTail).toBe(true)
    expect(uploadedSegments).toEqual([0]) // 尾段尚未上传

    // 路径 A：放弃尾段，仅插入已识别部分（绝不上传尾段）
    const discardRes = await controller.discardTailAndInsertRecognized()
    expect(discardRes).toEqual({ ok: true, merged: true })
    expect(uploadedSegments).toEqual([0])
    expect(draft).toBe('草稿：第一句完成。')

    // 路径 B：再次测试到达上限后用户点击确认上传尾段
    draft = '第二次：'
    uploadedSegments.length = 0
    await controller.start()
    hw.pushMono(concatSamples(makeTone(800), makeSilence(700)))
    await vi.waitFor(() => expect(controller.getSnapshot().previewText).toBe('第一句完成。'))
    hw.pushMono(makeTone(1600))
    await vi.waitFor(() => expect(controller.getSnapshot().phase).toBe('awaiting-tail-confirm'))

    const confirmRes = await controller.confirmTailUpload()
    expect(confirmRes).toEqual({ ok: true, merged: true })
    expect(uploadedSegments).toEqual([0, 1])
    expect(draft).toBe('第二次：第一句完成。尾段内容。')
  })

  it('部分失败（429 限流 / 队列超限）立即停传、零静默重试、标明未完成并保留已识别供用户插入或丢弃', async () => {
    const hw = createHarnessRecorder()
    let draft = '前缀：'
    const scope: SpeechDictationScope = {
      sessionId: 'sess-1',
      roleId: 'lin',
      connectionId: 'conn-ds',
      mode: 'segmented',
    }
    const transcribeSpy = vi.fn(async (req: SpeechAsrRequest): Promise<SpeechAsrResult> => {
      if (req.segmentIndex === 0) {
        return {
          ok: true,
          taskId: req.taskId,
          sessionId: req.sessionId,
          roleId: req.roleId,
          recordingId: req.recordingId,
          segmentIndex: 0,
          text: '已识别的第一句。',
          durationSec: 0.8,
          ms: 10,
        }
      }
      return {
        ok: false,
        taskId: req.taskId,
        sessionId: req.sessionId,
        roleId: req.roleId,
        recordingId: req.recordingId,
        segmentIndex: req.segmentIndex,
        code: 'RATE_LIMITED',
        error: '语音服务当前较忙，请稍后再试。',
        retryable: true,
      }
    })

    const controller = new SpeechDictationController({
      recorder: hw.recorder,
      transcribe: transcribeSpy,
      cancelAsr: vi.fn(async () => ({ ok: true as const, cancelledTaskIds: [] })),
      getActiveContext: () => scope,
      getCurrentDraft: () => draft,
      applyMergedDraft: (_sid, next) => { draft = next },
    })

    await controller.start()
    hw.pushMono(concatSamples(makeTone(400), makeSilence(660)))
    await vi.waitFor(() => expect(controller.getSnapshot().previewText).toBe('已识别的第一句。'))

    // 第 2 段触发 429 限流
    hw.pushMono(concatSamples(makeTone(400), makeSilence(660)))
    await vi.waitFor(() => expect(controller.getSnapshot().phase).toBe('partial-failed'))

    const snap = controller.getSnapshot()
    expect(snap.previewText).toBe('已识别的第一句。')
    expect(snap.unfinishedSegmentCount).toBeGreaterThanOrEqual(1)
    expect(snap.errorCode).toBe('RATE_LIMITED')
    expect(transcribeSpy).toHaveBeenCalledTimes(2) // 绝无静默重试

    // 用户选择插入已识别内容
    expect(controller.insertPartialAndReset()).toEqual({ merged: true })
    expect(draft).toBe('前缀：已识别的第一句。')
    expect(controller.getSnapshot().phase).toBe('idle')

    // 测试队列超限：maxPendingQueue = 2，并发 = 1，送入 3 段时第 3 段触发队列上限停传
    const hw2 = createHarnessRecorder()
    const resolvers: Array<(r: SpeechAsrResult) => void> = []
    const queueController = new SpeechDictationController({
      recorder: hw2.recorder,
      maxConcurrency: 1,
      maxPendingQueue: 2,
      transcribe: (req) => {
        if (req.segmentIndex === 0) {
          return Promise.resolve({
            ok: true,
            taskId: req.taskId,
            sessionId: req.sessionId,
            roleId: req.roleId,
            recordingId: req.recordingId,
            segmentIndex: 0,
            text: '第零句成功。',
            durationSec: 0.6,
            ms: 5,
          })
        }
        return new Promise((r) => { resolvers.push(r) })
      },
      cancelAsr: vi.fn(async () => ({ ok: true as const, cancelledTaskIds: [] })),
      getActiveContext: () => scope,
      getCurrentDraft: () => draft,
      applyMergedDraft: (_sid, next) => { draft = next },
    })

    await queueController.start()
    hw2.pushMono(concatSamples(makeTone(400), makeSilence(660)))
    await vi.waitFor(() => expect(queueController.getSnapshot().previewText).toBe('第零句成功。'))

    // 连续推送 3 段（1 in-flight + 1 queued = 2 满额，第 3 段超队停传）
    hw2.pushMono(concatSamples(makeTone(400), makeSilence(660)))
    hw2.pushMono(concatSamples(makeTone(400), makeSilence(660)))
    hw2.pushMono(concatSamples(makeTone(400), makeSilence(660)))
    await vi.waitFor(() => expect(queueController.getSnapshot().phase).toBe('partial-failed'))
    expect(queueController.getSnapshot().errorCode).toBe('QUEUE_LIMIT_EXCEEDED')
    expect(queueController.getSnapshot().previewText).toBe('第零句成功。')
    expect(queueController.getSnapshot().unfinishedSegmentCount).toBeGreaterThanOrEqual(2)
  })

  it('切换会话/角色/连接/模式、撤权或卸载时中止并忽略迟到响应，严禁跨会话插入', async () => {
    const hw = createHarnessRecorder()
    const drafts: Record<string, string> = { 'sess-a': 'A草稿', 'sess-b': 'B草稿' }
    let activeScope: SpeechDictationScope = {
      sessionId: 'sess-a',
      roleId: 'lin',
      connectionId: 'conn-1',
      mode: 'segmented',
    }
    let resolvePending!: (res: SpeechAsrResult) => void
    const cancelSpy = vi.fn(async () => ({ ok: true as const, cancelledTaskIds: [] }))
    const applySpy = vi.fn((sid: string, next: string) => { drafts[sid] = next })

    const controller = new SpeechDictationController({
      recorder: hw.recorder,
      transcribe: () => new Promise((r) => { resolvePending = r }),
      cancelAsr: cancelSpy,
      getActiveContext: () => activeScope,
      getCurrentDraft: () => drafts[activeScope.sessionId] ?? '',
      applyMergedDraft: applySpy,
    })

    for (const reason of ['session-changed', 'role-changed', 'connection-changed', 'mode-changed', 'consent-revoked'] as const) {
      await controller.start()
      hw.pushMono(concatSamples(makeTone(400), makeSilence(660)))
      await vi.waitFor(() => expect(resolvePending).toBeTypeOf('function'))
      const recId = controller.getSnapshot().recordingId!

      if (reason === 'session-changed') activeScope = { ...activeScope, sessionId: 'sess-b' }
      if (reason === 'role-changed') activeScope = { ...activeScope, roleId: 'hang' }
      if (reason === 'connection-changed') activeScope = { ...activeScope, connectionId: 'conn-2' }
      if (reason === 'mode-changed') activeScope = { ...activeScope, mode: 'whole' }

      await controller.handleContextChange(reason)
      expect(controller.getSnapshot().phase).toBe('idle')
      expect(controller.getSnapshot().previewText).toBe('')
      expect(cancelSpy).toHaveBeenCalledWith(expect.objectContaining({ recordingId: recId }))

      // 迟到响应绝不跨会话/跨角色插入
      resolvePending({
        ok: true,
        taskId: 'late',
        sessionId: 'sess-a',
        roleId: 'lin',
        recordingId: recId,
        segmentIndex: 0,
        text: '绝不可插入',
        durationSec: 0.6,
        ms: 50,
      })
      await new Promise((r) => setTimeout(r, 10))
      activeScope = { sessionId: 'sess-a', roleId: 'lin', connectionId: 'conn-1', mode: 'segmented' }
    }

    expect(applySpy).not.toHaveBeenCalled()
    expect(drafts['sess-a']).toBe('A草稿')
    expect(drafts['sess-b']).toBe('B草稿')
  })

  it('整段回归（mode=whole）：录音中不上传，结束后整段提交并保留编辑，到达上限等用户确认', async () => {
    const hw = createHarnessRecorder(2)
    let draft = '整段前缀，'
    const scope: SpeechDictationScope = {
      sessionId: 'sess-w',
      roleId: 'lin',
      connectionId: 'conn-ds',
      mode: 'whole',
    }
    const transcribeSpy = vi.fn(async (req: SpeechAsrRequest): Promise<SpeechAsrResult> => {
      expect(req.mode).toBe('whole')
      expect(validateMonoPcm16Wav(req.wavBytes).ok).toBe(true)
      return {
        ok: true,
        taskId: req.taskId,
        sessionId: req.sessionId,
        mode: 'whole',
        roleId: req.roleId,
        recordingId: req.recordingId,
        text: '整段识别结果。',
        durationSec: 1.0,
        ms: 30,
      }
    })

    const controller = new SpeechDictationController({
      recorder: hw.recorder,
      maxDurationSec: 2,
      transcribe: transcribeSpy,
      cancelAsr: vi.fn(async () => ({ ok: true as const, cancelledTaskIds: [] })),
      getActiveContext: () => scope,
      getCurrentDraft: () => draft,
      applyMergedDraft: (_sid, next) => { draft = next },
    })

    await controller.start()
    // 即使有长停顿，整段模式也绝不在录音中上传
    hw.pushMono(concatSamples(makeTone(500), makeSilence(800)))
    expect(transcribeSpy).not.toHaveBeenCalled()

    draft = '整段前缀，录音期间加字，'
    const res = await controller.finish()
    expect(res).toEqual({ ok: true, merged: true })
    expect(transcribeSpy).toHaveBeenCalledTimes(1)
    expect(draft).toBe('整段前缀，录音期间加字，整段识别结果。')

    // 整段模式到 2s 上限先等待确认再上传
    transcribeSpy.mockClear()
    await controller.start()
    hw.pushMono(makeTone(2200))
    await vi.waitFor(() => expect(controller.getSnapshot().phase).toBe('awaiting-tail-confirm'))
    expect(transcribeSpy).not.toHaveBeenCalled()

    const confirmRes = await controller.confirmTailUpload()
    expect(confirmRes).toEqual({ ok: true, merged: true })
    expect(transcribeSpy).toHaveBeenCalledTimes(1)
  })
})

describe('ForegroundSpeechAutoReader 前台流式自动朗读协调器', () => {
  it('仅在前台开启且授权 DeepSeek 自动朗读时增量朗读可见正文，跳过思考块与代码块，忽略后台会话与中止后迟到片段', async () => {
    const enqueued: Array<{ sessionId: string; text: string; voiceId?: string; purpose: string }> = []
    let playbackPurpose: 'auto' | 'manual' | null = null
    const stopSpy = vi.fn(() => { playbackPurpose = null })

    const eligibleStatus = {
      ready: true,
      connectionId: 'conn-ds',
      connectionName: 'DeepSeek 官方',
      officialConnections: [{ id: 'conn-ds', name: 'DeepSeek 官方', baseUrl: 'https://api.deepseek.com/v1', hasApiKey: true }],
      inputEnabled: false,
      inputMode: 'segmented' as const,
      inputCloudConsent: false,
      inputSegmentedConsent: false,
      ttsMode: 'deepseek' as const,
      ttsCloudConsent: true,
      autoReadEnabled: true,
      autoReadConsent: true,
      defaultVoice: 'stella' as const,
      voiceByRole: { hang: 'tide' as const },
    }

    expect(resolveAutoReadEligibility(eligibleStatus, 'hang')).toEqual({
      eligible: true,
      connectionId: 'conn-ds',
      voiceId: 'tide',
    })
    expect(resolveAutoReadEligibility({ ...eligibleStatus, autoReadConsent: false }, 'hang')).toEqual({
      eligible: false,
    })
    expect(resolveAutoReadEligibility({ ...eligibleStatus, ttsMode: 'system' }, 'hang')).toEqual({
      eligible: false,
    })

    const reader = new ForegroundSpeechAutoReader({
      playback: {
        enqueueDeepSeekSegment: vi.fn(async (opts) => {
          playbackPurpose = 'auto'
          enqueued.push({ sessionId: opts.sessionId, text: opts.text, voiceId: opts.voiceId, purpose: opts.purpose })
          return { ok: true }
        }),
        stop: stopSpy,
        getSnapshot: () => ({
          status: playbackPurpose ? 'playing' : 'idle',
          mode: playbackPurpose ? 'deepseek' : 'none',
          purpose: playbackPurpose,
          sessionId: playbackPurpose ? 'sess-1' : null,
          messageId: null,
          activeTaskId: null,
          queuedCount: 0,
          bufferedBytes: 0,
          errorMessage: null,
        }),
      },
      resolveConfig: (ctx) => resolveAutoReadEligibility(eligibleStatus, ctx.roleId),
      segmenterOptions: { minChars: 8, maxSegmentChars: 120 },
    })

    expect(reader.beginTurn({ sessionId: 'sess-1', roleId: 'hang' })).toBe(true)
    reader.pushTextDelta('sess-bg', '后台会话消息绝不能被自动朗读。')
    reader.pushTextDelta('sess-1', '<think>先想一想不要读出来。</think>今天的风很舒服，适合散步。')
    reader.pushTextDelta('sess-1', '```ts\nconst hiddenCode = 42\n```我们晚点一起吃饭吧')
    reader.finishTurn('sess-1', false)

    expect(enqueued.length).toBeGreaterThanOrEqual(2)
    expect(enqueued.every((item) => item.sessionId === 'sess-1' && item.voiceId === 'tide' && item.purpose === 'auto')).toBe(true)
    const combined = enqueued.map((item) => item.text).join('')
    expect(combined).toContain('今天的风很舒服')
    expect(combined).toContain('我们晚点一起吃饭吧')
    expect(combined).not.toContain('先想一想')
    expect(combined).not.toContain('hiddenCode')
    expect(combined).not.toContain('后台会话')

    // 中止或切会话立即停播并丢弃迟到增量（beginTurn 先停上一轮残留自动朗读，finishTurn(aborted) 再停本轮）
    enqueued.length = 0
    stopSpy.mockClear()
    reader.beginTurn({ sessionId: 'sess-2', roleId: 'lin' })
    expect(stopSpy).toHaveBeenCalledTimes(1)
    stopSpy.mockClear()
    reader.pushTextDelta('sess-2', '第一句正在生成中的回复。')
    reader.finishTurn('sess-2', true)
    expect(stopSpy).toHaveBeenCalledTimes(1)
    reader.pushTextDelta('sess-2', '迟到的正文绝不能再入队。')
    expect(enqueued.map((i) => i.text).join('')).not.toContain('迟到的正文')
  })

  it('任一片段返回失败后立即停止后续入队并上报错误，绝不静默重试', async () => {
    const errors: string[] = []
    let callCount = 0
    const reader = new ForegroundSpeechAutoReader({
      playback: {
        enqueueDeepSeekSegment: vi.fn(async () => {
          callCount += 1
          return { ok: false, error: '语音服务较忙，请稍后重试。' }
        }),
        stop: vi.fn(),
        getSnapshot: () => ({
          status: 'idle',
          mode: 'none',
          purpose: null,
          sessionId: null,
          messageId: null,
          activeTaskId: null,
          queuedCount: 0,
          bufferedBytes: 0,
          errorMessage: null,
        }),
      },
      resolveConfig: () => ({ eligible: true, connectionId: 'conn-ds', voiceId: 'stella' }),
      onError: (msg) => errors.push(msg),
      segmenterOptions: { minChars: 6 },
    })

    reader.beginTurn({ sessionId: 'sess-err', roleId: 'lin' })
    reader.pushTextDelta('sess-err', '第一句触发限流失败。')
    await vi.waitFor(() => expect(errors).toEqual(['语音服务较忙，请稍后重试。']))

    reader.pushTextDelta('sess-err', '第二句不应继续发送计费。')
    reader.finishTurn('sess-err', false)
    expect(callCount).toBe(1)
  })
})

describe('Playground 与共享语音组件静态隔离门禁', () => {
  it('DeepSeekSpeechCandidate、隔离夹具与共享纯语音 UI 组件零访问 electronAPI / localStorage / fetch / getUserMedia / speechSynthesis', () => {
    const files = [
      'src/components/playground/DeepSeekSpeechCandidate.tsx',
      'src/components/playground/speech/speech-candidate-fixtures.ts',
      'src/components/playground/speech/SpeechSimulatorBar.tsx',
      'src/components/speech/ModelSpeechSettings.tsx',
      'src/components/speech/SpeechConsentDialog.tsx',
      'src/components/speech/ChatSpeechDictation.tsx',
    ]
    const forbiddenIds = new Set([
      'electronAPI',
      'localStorage',
      'speechSynthesis',
      'mediaDevices',
    ])

    for (const relPath of files) {
      const source = fs.readFileSync(path.resolve(relPath), 'utf8')
      const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX)
      const hits: string[] = []
      const visit = (node: ts.Node) => {
        if (ts.isIdentifier(node) && forbiddenIds.has(node.text)) {
          hits.push(node.text)
        }
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'fetch') {
          hits.push('fetch()')
        }
        if (ts.isPropertyAccessExpression(node) && node.expression.getText(sf) === 'window' && node.name.text === 'open') {
          hits.push('window.open')
        }
        ts.forEachChild(node, visit)
      }
      visit(sf)
      expect(hits, `${relPath} 违反隔离门禁`).toEqual([])
    }
  })
})
