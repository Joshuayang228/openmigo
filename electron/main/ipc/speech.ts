/**
 * 语音输入（ASR）与伙伴朗读（TTS）主进程 IPC 处理器。
 *
 * 背景：语音服务需向受信任主窗口提供状态查询、麦克风采集准备、ASR 转写、流式 TTS 与取消控制，
 *       且任何窗口关闭、刷新或导航都必须立即取消在途请求与音频采集租约。
 * 设计意图：全部通道经 registerSecureIpcHandler 强制校验受信任主文档来源，
 *           通过 watchIpcDocument 绑定文档生命周期，音频与文本只在内存流转。
 * 关键约束：
 * - 绝不向 Renderer 返回 API Key；
 * - 同步维护 src/shared/types.ts、electron/preload/index.ts、electron/main/ipc/speech.ts、src/vite-env.d.ts 四处契约。
 */

import { BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import {
  DEFAULT_SPEECH_INPUT_MODE,
  isValidSpeechInputMode,
  type MicrophonePermissionStatus,
  type SpeechAsrRequest,
  type SpeechAsrResult,
  type SpeechCancelInput,
  type SpeechCancelResult,
  type SpeechConfigStatus,
  type SpeechPrepareMicCaptureInput,
  type SpeechTtsRequest,
  type SpeechTtsResult,
  type SpeechTtsStreamEvent,
} from '../../../src/shared/speech'
import { isTrustedIpcSender, registerSecureIpcHandler, watchIpcDocument } from './ipc-security'
import * as settingsStore from '../storage/settings-store'
import { speechService } from '../services/speech-service'
import {
  armMicrophoneCaptureLease,
  beginMicrophoneLeaseAttempt,
  getSystemMicrophonePermissionStatus,
  requestSystemMicrophonePermission,
  revokeMicrophoneCaptureLease,
} from '../services/speech-permissions'

function bindSenderLifecycle(event: IpcMainInvokeEvent, onCancel: () => void) {
  const sender = event.sender
  const win = BrowserWindow.fromWebContents(sender)
  const isActive = () =>
    !sender.isDestroyed()
    && Boolean(win && !win.isDestroyed())
    && isTrustedIpcSender(event)
  const unwatch = watchIpcDocument(sender, onCancel)
  return { windowId: sender.id, isActive, unwatch }
}

export function registerSpeechIPC(): void {
  registerSecureIpcHandler('speech:get-status', async (): Promise<SpeechConfigStatus> => {
    return speechService.getConfigStatus()
  })

  registerSecureIpcHandler('speech:get-mic-permission', async (): Promise<MicrophonePermissionStatus> => {
    return getSystemMicrophonePermissionStatus()
  })

  registerSecureIpcHandler(
    'speech:prepare-mic-capture',
    async (
      event,
      input?: SpeechPrepareMicCaptureInput,
    ): Promise<MicrophonePermissionStatus & { armed: boolean; error?: string }> => {
      const attemptGen = beginMicrophoneLeaseAttempt(event.sender.id)
      const binding = bindSenderLifecycle(event, () => {
        revokeMicrophoneCaptureLease(event.sender.id)
      })
      try {
        if (input?.mode !== undefined && !isValidSpeechInputMode(input.mode)) {
          revokeMicrophoneCaptureLease(event.sender.id)
          return { ...getSystemMicrophonePermissionStatus(), armed: false, error: '语音输入模式无效。' }
        }
        const enabled = await settingsStore.getSetting('speechInputEnabled')
        if (!binding.isActive()) {
          revokeMicrophoneCaptureLease(event.sender.id)
          return { ...getSystemMicrophonePermissionStatus(), armed: false, error: '窗口已关闭或切换，已取消麦克风授权。' }
        }
        const storedModeRaw = await settingsStore.getSetting('speechInputMode')
        if (!binding.isActive()) {
          revokeMicrophoneCaptureLease(event.sender.id)
          return { ...getSystemMicrophonePermissionStatus(), armed: false, error: '窗口已关闭或切换，已取消麦克风授权。' }
        }
        const effectiveMode = isValidSpeechInputMode(storedModeRaw) ? storedModeRaw : DEFAULT_SPEECH_INPUT_MODE
        if (input?.mode !== undefined && input.mode !== effectiveMode) {
          revokeMicrophoneCaptureLease(event.sender.id)
          return {
            ...getSystemMicrophonePermissionStatus(),
            armed: false,
            error: '当前语音输入模式已切换，请重新发起录音。',
          }
        }
        const consentKey = effectiveMode === 'segmented'
          ? 'speechInputSegmentedConsent'
          : 'speechInputCloudConsent'
        const consent = await settingsStore.getSetting(consentKey)
        if (!binding.isActive()) {
          revokeMicrophoneCaptureLease(event.sender.id)
          return { ...getSystemMicrophonePermissionStatus(), armed: false, error: '窗口已关闭或切换，已取消麦克风授权。' }
        }
        if (enabled !== 'true' || consent !== 'true') {
          revokeMicrophoneCaptureLease(event.sender.id)
          const current = getSystemMicrophonePermissionStatus()
          return {
            ...current,
            armed: false,
            error: effectiveMode === 'segmented'
              ? '尚未确认「边说边转」分段上传与按段计费授权，无法启动麦克风。'
              : '语音输入尚未开启或未确认云端转写授权，无法启动麦克风。',
          }
        }
        const perm = await requestSystemMicrophonePermission()
        if (!binding.isActive()) {
          revokeMicrophoneCaptureLease(event.sender.id)
          return { ...perm, armed: false, error: '窗口已关闭或切换，已取消麦克风授权。' }
        }
        if (perm.status === 'denied' || perm.status === 'restricted') {
          revokeMicrophoneCaptureLease(event.sender.id)
          return { ...perm, armed: false, error: perm.guidanceZh || '系统拒绝了麦克风访问权限。' }
        }
        const armed = armMicrophoneCaptureLease(event.sender.id, Date.now(), attemptGen)
        if (!armed) {
          return { ...perm, armed: false, error: '麦克风授权已被取消，请重新发起录音。' }
        }
        return { ...perm, armed: true }
      } finally {
        binding.unwatch()
      }
    },
  )

  registerSecureIpcHandler(
    'speech:asr',
    async (event, req: SpeechAsrRequest): Promise<SpeechAsrResult> => {
      const taskId = typeof req?.taskId === 'string' ? req.taskId.trim() : ''
      const recordingId = typeof req?.recordingId === 'string' ? req.recordingId.trim() : ''
      const binding = bindSenderLifecycle(event, () => {
        revokeMicrophoneCaptureLease(event.sender.id)
        if (recordingId) speechService.cancel(event.sender.id, { recordingId, kind: 'asr' })
        else if (taskId) speechService.cancel(event.sender.id, { taskId, kind: 'asr' })
        else speechService.cancel(event.sender.id, { kind: 'asr' })
      })
      try {
        return await speechService.transcribe(
          { windowId: binding.windowId, isActive: binding.isActive },
          req,
        )
      } finally {
        binding.unwatch()
      }
    },
  )

  registerSecureIpcHandler(
    'speech:tts',
    async (event, req: SpeechTtsRequest): Promise<SpeechTtsResult> => {
      const taskId = typeof req?.taskId === 'string' ? req.taskId.trim() : ''
      const binding = bindSenderLifecycle(event, () => {
        if (taskId) speechService.cancel(event.sender.id, { taskId, kind: 'tts' })
        else speechService.cancel(event.sender.id, { kind: 'tts' })
      })
      try {
        return await speechService.synthesizeStream(
          { windowId: binding.windowId, isActive: binding.isActive },
          req,
          (streamEvent: SpeechTtsStreamEvent) => {
            if (!binding.isActive()) return
            event.sender.send('speech:tts-event', streamEvent)
          },
        )
      } finally {
        binding.unwatch()
      }
    },
  )

  registerSecureIpcHandler(
    'speech:cancel',
    async (event, input?: SpeechCancelInput): Promise<SpeechCancelResult> => {
      if (!input || input.kind === 'all' || input.kind === 'asr') {
        revokeMicrophoneCaptureLease(event.sender.id)
      }
      return speechService.cancel(event.sender.id, input)
    },
  )
}
