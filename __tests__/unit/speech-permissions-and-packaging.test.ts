/**
 * 语音麦克风权限守卫、Speech IPC 来源校验与 macOS 打包声明检查单测。
 */

import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { trustedIpcEvent } from '../helpers/trusted-ipc-event'

const { handlers, getSettingMock } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  getSettingMock: vi.fn(),
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: any[]) => any) => handlers.set(channel, handler)),
  },
  BrowserWindow: {
    fromWebContents: () => ({ isDestroyed: () => false }),
  },
  systemPreferences: {
    getMediaAccessStatus: vi.fn(() => 'granted'),
    askForMediaAccess: vi.fn(async () => true),
  },
}))

vi.mock('../../electron/main/storage/settings-store', () => ({
  getSetting: getSettingMock,
  getAllSettings: vi.fn(async () => ({
    modelConnections: '[]',
    speechConnectionId: '',
    speechInputEnabled: 'false',
    speechInputCloudConsent: 'false',
    speechTtsMode: 'system',
    speechTtsCloudConsent: 'false',
    speechAutoReadEnabled: 'false',
    speechAutoReadConsent: 'false',
    speechDefaultVoice: 'stella',
    speechVoiceByRole: '{}',
  })),
  getAllSettingsReadOnly: vi.fn(),
}))

import {
  armMicrophoneCaptureLease,
  clearAllMicrophoneCaptureLeases,
  evaluateMediaPermissionDecision,
  getSystemMicrophonePermissionStatus,
  hasActiveMicrophoneCaptureLease,
  installSpeechMediaPermissionHandlers,
  MIC_CAPTURE_LEASE_MS,
  requestSystemMicrophonePermission,
  revokeMicrophoneCaptureLease,
} from '../../electron/main/services/speech-permissions'
import { registerSpeechIPC } from '../../electron/main/ipc/speech'

describe('麦克风与媒体权限守卫（speech-permissions）', () => {
  beforeEach(() => {
    clearAllMicrophoneCaptureLeases()
  })

  it('仅放行受信任聊天主窗口顶层页面用户触发后的纯音频输入', () => {
    const allowed = evaluateMediaPermissionDecision({
      permission: 'media',
      mediaTypes: ['audio'],
      isMainFrame: true,
      webContentsType: 'window',
      requestingUrl: 'file:///app/index.html',
      isTrustedMainDocument: true,
      hasUserGestureLease: true,
    })
    expect(allowed).toEqual({ allowed: true, reason: 'allowed-trusted-audio' })
  })

  it('严格拒绝摄像头、第三方网页、webview、子框架、HTML 预览及无用户操作租约', () => {
    const base = {
      permission: 'media',
      mediaTypes: ['audio'] as readonly string[],
      isMainFrame: true,
      webContentsType: 'window',
      requestingUrl: 'file:///app/index.html',
      isTrustedMainDocument: true,
      hasUserGestureLease: true,
    }

    expect(evaluateMediaPermissionDecision({ ...base, mediaTypes: ['video'] }))
      .toEqual({ allowed: false, reason: 'video-or-camera-denied' })
    expect(evaluateMediaPermissionDecision({ ...base, mediaTypes: ['audio', 'video'] }))
      .toEqual({ allowed: false, reason: 'video-or-camera-denied' })
    expect(evaluateMediaPermissionDecision({ ...base, webContentsType: 'webview' }))
      .toEqual({ allowed: false, reason: 'webview-denied' })
    expect(evaluateMediaPermissionDecision({ ...base, isMainFrame: false }))
      .toEqual({ allowed: false, reason: 'subframe-denied' })
    expect(evaluateMediaPermissionDecision({ ...base, requestingUrl: 'myagent-preview://html/token-1' }))
      .toEqual({ allowed: false, reason: 'preview-protocol-denied' })
    expect(evaluateMediaPermissionDecision({ ...base, isTrustedMainDocument: false, requestingUrl: 'https://third-party.example' }))
      .toEqual({ allowed: false, reason: 'untrusted-origin-denied' })
    expect(evaluateMediaPermissionDecision({ ...base, hasUserGestureLease: false }))
      .toEqual({ allowed: false, reason: 'missing-user-gesture' })
    expect(evaluateMediaPermissionDecision({ ...base, permission: 'geolocation' }))
      .toEqual({ allowed: false, reason: 'unsupported-permission' })

    // 受信任主窗口顶层保留既有剪贴板/全屏权限，但 webview/子框架/预览/第三方来源全部拒绝
    expect(evaluateMediaPermissionDecision({ ...base, permission: 'clipboard-sanitized-write', hasUserGestureLease: false }))
      .toEqual({ allowed: true, reason: 'allowed-trusted-ui-permission' })
    expect(evaluateMediaPermissionDecision({ ...base, permission: 'fullscreen', hasUserGestureLease: false }))
      .toEqual({ allowed: true, reason: 'allowed-trusted-ui-permission' })
    expect(evaluateMediaPermissionDecision({ ...base, permission: 'clipboard-sanitized-write', isMainFrame: false }))
      .toEqual({ allowed: false, reason: 'subframe-denied' })
    expect(evaluateMediaPermissionDecision({ ...base, permission: 'clipboard-sanitized-write', webContentsType: 'webview' }))
      .toEqual({ allowed: false, reason: 'webview-denied' })
    expect(evaluateMediaPermissionDecision({ ...base, permission: 'clipboard-sanitized-write', requestingUrl: 'myagent-preview://html/abc' }))
      .toEqual({ allowed: false, reason: 'preview-protocol-denied' })
  })

  it('麦克风采集租约按时效过期并可显式撤销', () => {
    armMicrophoneCaptureLease(42, 1000)
    expect(hasActiveMicrophoneCaptureLease(42, 1000 + MIC_CAPTURE_LEASE_MS)).toBe(true)
    expect(hasActiveMicrophoneCaptureLease(42, 1000 + MIC_CAPTURE_LEASE_MS + 1)).toBe(false)

    armMicrophoneCaptureLease(42, 5000)
    revokeMicrophoneCaptureLease(42)
    expect(hasActiveMicrophoneCaptureLease(42, 5001)).toBe(false)
  })

  it('installSpeechMediaPermissionHandlers 彻底封禁 workspace-browser 分区，并对 defaultSession 执行白名单拦截', () => {
    let defaultReqHandler: any
    let defaultCheckHandler: any
    let webviewReqHandler: any
    let webviewCheckHandler: any

    const defaultSession = {
      setPermissionRequestHandler: vi.fn((fn) => { defaultReqHandler = fn }),
      setPermissionCheckHandler: vi.fn((fn) => { defaultCheckHandler = fn }),
    }
    const workspaceSession = {
      setPermissionRequestHandler: vi.fn((fn) => { webviewReqHandler = fn }),
      setPermissionCheckHandler: vi.fn((fn) => { webviewCheckHandler = fn }),
    }

    installSpeechMediaPermissionHandlers(
      defaultSession as any,
      workspaceSession as any,
      (_wc, url) => url === 'file:///app/index.html',
    )

    // workspace-browser 任何权限一律拒绝
    const webviewCb = vi.fn()
    webviewReqHandler({}, 'media', webviewCb, { requestingUrl: 'https://example.com', mediaTypes: ['audio'], isMainFrame: true })
    expect(webviewCb).toHaveBeenCalledWith(false)
    expect(webviewCheckHandler({}, 'media', 'https://example.com', {})).toBe(false)

    // defaultSession 主窗口在授予租约前拒绝，授予租约后仅放行音频
    const wc = { id: 99, getType: () => 'window', getURL: () => 'file:///app/index.html' }
    const cb1 = vi.fn()
    defaultReqHandler(wc, 'media', cb1, { requestingUrl: 'file:///app/index.html', mediaTypes: ['audio'], isMainFrame: true })
    expect(cb1).toHaveBeenCalledWith(false)

    armMicrophoneCaptureLease(99)
    const cb2 = vi.fn()
    defaultReqHandler(wc, 'media', cb2, { requestingUrl: 'file:///app/index.html', mediaTypes: ['audio'], isMainFrame: true })
    expect(cb2).toHaveBeenCalledWith(true)

    const cbCam = vi.fn()
    defaultReqHandler(wc, 'media', cbCam, { requestingUrl: 'file:///app/index.html', mediaTypes: ['audio', 'video'], isMainFrame: true })
    expect(cbCam).toHaveBeenCalledWith(false)

    expect(defaultCheckHandler(wc, 'media', 'file:///app/index.html', { requestingUrl: 'file:///app/index.html', mediaType: 'audio', isMainFrame: true })).toBe(true)
    expect(defaultCheckHandler(wc, 'media', 'file:///app/index.html', { requestingUrl: 'file:///app/index.html', mediaType: 'video', isMainFrame: true })).toBe(false)
    // 缺失 isMainFrame 时 fail-closed
    expect(defaultCheckHandler(wc, 'media', 'file:///app/index.html', { requestingUrl: 'file:///app/index.html', mediaType: 'audio' })).toBe(false)
  })

  it('macOS 系统麦克风权限状态探测与 askForMediaAccess 桥接', async () => {
    const denied = getSystemMicrophonePermissionStatus('darwin', {
      getMediaAccessStatus: () => 'denied',
    })
    expect(denied.status).toBe('denied')
    expect(denied.canRequest).toBe(false)
    expect(denied.guidanceZh).toContain('麦克风')

    const askMock = vi.fn(async () => true)
    const granted = await requestSystemMicrophonePermission('darwin', {
      getMediaAccessStatus: () => 'not-determined',
      askForMediaAccess: askMock,
    })
    expect(askMock).toHaveBeenCalledWith('microphone')
    expect(granted.status).toBe('granted')
  })
})

describe('Speech IPC 安全来源与授权守卫', () => {
  beforeEach(() => {
    handlers.clear()
    clearAllMicrophoneCaptureLeases()
    registerSpeechIPC()
  })

  it('拒绝子框架与非受信任来源调用 speech:* IPC', () => {
    const sender = Object.assign(new EventEmitter(), { id: 10, isDestroyed: () => false, mainFrame: {} })
    const event = trustedIpcEvent(sender)
    event.senderFrame = {} // 非主框架

    for (const channel of ['speech:get-status', 'speech:prepare-mic-capture', 'speech:asr', 'speech:tts', 'speech:cancel']) {
      expect(() => handlers.get(channel)!(event, {})).toThrow('无效的请求来源')
    }
  })

  it('未开启语音输入或未授权时 speech:prepare-mic-capture 拒绝激活麦克风租约', async () => {
    const sender = Object.assign(new EventEmitter(), { id: 11, isDestroyed: () => false, mainFrame: {} })
    const event = trustedIpcEvent(sender)
    getSettingMock.mockImplementation(async (key: string) => (key === 'speechInputEnabled' ? 'false' : 'false'))

    const res = await handlers.get('speech:prepare-mic-capture')!(event)
    expect(res.armed).toBe(false)
    expect(hasActiveMicrophoneCaptureLease(11)).toBe(false)
  })

  it('竞态：speech:prepare-mic-capture 等待设置期间触发 speech:cancel，不得激活麦克风租约', async () => {
    const sender = Object.assign(new EventEmitter(), { id: 12, isDestroyed: () => false, mainFrame: {} })
    const event = trustedIpcEvent(sender)
    let resolveEnabled!: (v: string) => void
    getSettingMock.mockImplementation((key: string) => {
      if (key === 'speechInputEnabled') return new Promise<string>((r) => { resolveEnabled = r })
      return Promise.resolve('true')
    })

    const prepPending = handlers.get('speech:prepare-mic-capture')!(event)
    await vi.waitFor(() => expect(resolveEnabled).toBeTypeOf('function'))

    // 等待期间收到 cancel -> 递增代际撤销租约
    await handlers.get('speech:cancel')!(event, { kind: 'asr' })
    resolveEnabled('true')

    const res = await prepPending
    expect(res.armed).toBe(false)
    expect(hasActiveMicrophoneCaptureLease(12)).toBe(false)
  })

  it('授权隔离：speech:prepare-mic-capture 在 segmented 模式下不接受仅有的整段授权，且拒绝模式不匹配', async () => {
    const sender = Object.assign(new EventEmitter(), { id: 13, isDestroyed: () => false, mainFrame: {} })
    const event = trustedIpcEvent(sender)

    getSettingMock.mockImplementation(async (key: string) => {
      if (key === 'speechInputEnabled') return 'true'
      if (key === 'speechInputMode') return 'segmented'
      if (key === 'speechInputCloudConsent') return 'true'
      if (key === 'speechInputSegmentedConsent') return 'false'
      return 'false'
    })

    // 仅有整段授权时启动边说边转必须被拒
    const blocked = await handlers.get('speech:prepare-mic-capture')!(event, { mode: 'segmented' })
    expect(blocked.armed).toBe(false)
    expect(hasActiveMicrophoneCaptureLease(13)).toBe(false)

    // 请求模式与已保存模式不匹配必须被拒
    const mismatch = await handlers.get('speech:prepare-mic-capture')!(event, { mode: 'whole' })
    expect(mismatch.armed).toBe(false)
    expect(hasActiveMicrophoneCaptureLease(13)).toBe(false)

    // 补齐分段独立授权后放行
    getSettingMock.mockImplementation(async (key: string) => {
      if (key === 'speechInputEnabled') return 'true'
      if (key === 'speechInputMode') return 'segmented'
      if (key === 'speechInputSegmentedConsent') return 'true'
      return 'false'
    })
    const allowed = await handlers.get('speech:prepare-mic-capture')!(event, { mode: 'segmented' })
    expect(allowed.armed).toBe(true)
    expect(hasActiveMicrophoneCaptureLease(13)).toBe(true)
  })
})

describe('macOS 打包配置与麦克风用途声明校验', () => {
  it('electron-builder.json、entitlements.mac.plist 与 check-mac-package.sh 完整声明音频输入且不声明摄像头', () => {
    const builderConfig = JSON.parse(fs.readFileSync(path.resolve('electron-builder.json'), 'utf8'))
    expect(builderConfig.mac?.extendInfo?.NSMicrophoneUsageDescription).toBeTruthy()
    expect(builderConfig.mac?.extendInfo?.NSCameraUsageDescription).toBeUndefined()
    expect(builderConfig.mac?.entitlements).toBe('build/entitlements.mac.plist')
    expect(builderConfig.mac?.entitlementsInherit).toBe('build/entitlements.mac.plist')

    const plistPath = path.resolve('build/entitlements.mac.plist')
    expect(fs.existsSync(plistPath)).toBe(true)
    const plistContent = fs.readFileSync(plistPath, 'utf8')
    expect(plistContent).toContain('com.apple.security.device.audio-input')
    expect(plistContent).not.toContain('com.apple.security.device.camera')

    const macCheckScript = fs.readFileSync(path.resolve('scripts/check-mac-package.sh'), 'utf8')
    expect(macCheckScript).toContain('NSMicrophoneUsageDescription')
    expect(macCheckScript).toContain('NSCameraUsageDescription')
  })
})
