/**
 * 语音输入麦克风权限守卫（Electron Session 权限拦截 + 系统级麦克风授权检测）。
 *
 * 背景：应用启用了工作区 <webview>（persist:workspace-browser）与本地 HTML 预览协议（myagent-preview:），
 *       若不显式收敛媒体权限，第三方网页、子框架或预览页面可能发起麦克风或摄像头权限申请。
 * 设计意图：
 * - 在主进程统一拦截默认会话与工作区浏览器分区的权限请求和权限检查；
 * - 仅允许受信任聊天主窗口顶层页面在用户显式点击语音输入（持有短时效音频采集租约）后请求纯音频输入；
 * - 明确拒绝摄像头（video）、第三方网页、子框架、HTML 预览及未授权的后台静默采集；
 * - 提供系统级麦克风权限查询与 macOS askForMediaAccess 桥接，返回可操作的中文恢复引导。
 * 关键约束：
 * - 不得在无用户操作时常驻打开麦克风租约；租约默认 15 秒自动过期，取消或切页立即撤销。
 * - 不得放行任何视频/摄像头、地理定位或其他非音频媒体权限。
 */

import { systemPreferences, type Session, type WebContents } from 'electron'
import type { MicrophonePermissionState, MicrophonePermissionStatus } from '../../../src/shared/speech'
import { createLogger } from '../utils/logger'

const log = createLogger('SpeechPermissions')

export const MIC_CAPTURE_LEASE_MS = 15_000

export interface MediaPermissionEvaluationInput {
  permission: string
  mediaTypes?: readonly string[]
  isMainFrame: boolean
  webContentsType: string
  requestingUrl: string
  isTrustedMainDocument: boolean
  hasUserGestureLease: boolean
}

export interface MediaPermissionEvaluationResult {
  allowed: boolean
  reason:
    | 'allowed-trusted-audio'
    | 'allowed-trusted-ui-permission'
    | 'unsupported-permission'
    | 'webview-denied'
    | 'subframe-denied'
    | 'preview-protocol-denied'
    | 'untrusted-origin-denied'
    | 'video-or-camera-denied'
    | 'missing-audio-media-type'
    | 'missing-user-gesture'
}

/** 受信任主窗口顶层文档既有依赖的非媒体基础 UI 权限，安装媒体守卫时必须保留以防剪贴板/全屏回归。 */
const TRUSTED_MAIN_WINDOW_UI_PERMISSIONS = new Set([
  'clipboard-sanitized-write',
  'clipboard-read',
  'fullscreen',
])

/**
 * 评估一次 Electron 媒体权限请求或检查是否允许放行。
 *
 * 背景：权限判断逻辑必须可独立单测，覆盖主窗口顶层音频、摄像头、webview、iframe 与预览协议，
 *       同时不能误拦受信任主窗口既有的剪贴板与全屏权限。
 * 设计意图：纯函数判定，默认 fail-closed；先统一拦截 webview/子框架/预览协议/非受信任来源，
 *           再放行主窗口白名单 UI 权限或持有用户操作租约的纯音频请求。
 */
export function evaluateMediaPermissionDecision(
  input: MediaPermissionEvaluationInput,
): MediaPermissionEvaluationResult {
  if (input.webContentsType === 'webview') {
    return { allowed: false, reason: 'webview-denied' }
  }
  if (!input.isMainFrame) {
    return { allowed: false, reason: 'subframe-denied' }
  }
  const normalizedUrl = (input.requestingUrl || '').trim().toLowerCase()
  if (normalizedUrl.startsWith('myagent-preview:')) {
    return { allowed: false, reason: 'preview-protocol-denied' }
  }
  if (!input.isTrustedMainDocument) {
    return { allowed: false, reason: 'untrusted-origin-denied' }
  }

  if (TRUSTED_MAIN_WINDOW_UI_PERMISSIONS.has(input.permission)) {
    return { allowed: true, reason: 'allowed-trusted-ui-permission' }
  }

  if (input.permission !== 'media' && input.permission !== 'audioCapture') {
    return { allowed: false, reason: 'unsupported-permission' }
  }

  if (input.permission === 'media') {
    const types = Array.isArray(input.mediaTypes) ? input.mediaTypes : []
    if (types.includes('video')) {
      return { allowed: false, reason: 'video-or-camera-denied' }
    }
    if (types.length === 0 || !types.every((item) => item === 'audio')) {
      return { allowed: false, reason: 'missing-audio-media-type' }
    }
  }

  if (!input.hasUserGestureLease) {
    return { allowed: false, reason: 'missing-user-gesture' }
  }

  return { allowed: true, reason: 'allowed-trusted-audio' }
}

const activeMicLeases = new Map<number, number>()
const micLeaseGenerations = new Map<number, number>()

export function beginMicrophoneLeaseAttempt(webContentsId: number): number {
  const next = (micLeaseGenerations.get(webContentsId) ?? 0) + 1
  micLeaseGenerations.set(webContentsId, next)
  return next
}

export function armMicrophoneCaptureLease(
  webContentsId: number,
  nowMs: number = Date.now(),
  expectedGeneration?: number,
): boolean {
  if (expectedGeneration !== undefined && micLeaseGenerations.get(webContentsId) !== expectedGeneration) {
    return false
  }
  activeMicLeases.set(webContentsId, nowMs + MIC_CAPTURE_LEASE_MS)
  return true
}

export function revokeMicrophoneCaptureLease(webContentsId: number): void {
  micLeaseGenerations.set(webContentsId, (micLeaseGenerations.get(webContentsId) ?? 0) + 1)
  activeMicLeases.delete(webContentsId)
}

export function hasActiveMicrophoneCaptureLease(webContentsId: number, nowMs: number = Date.now()): boolean {
  const expiresAt = activeMicLeases.get(webContentsId)
  if (expiresAt === undefined) return false
  if (nowMs > expiresAt) {
    activeMicLeases.delete(webContentsId)
    return false
  }
  return true
}

export function clearAllMicrophoneCaptureLeases(): void {
  for (const id of micLeaseGenerations.keys()) {
    micLeaseGenerations.set(id, (micLeaseGenerations.get(id) ?? 0) + 1)
  }
  activeMicLeases.clear()
}

export interface SystemPreferencesLike {
  getMediaAccessStatus?: (mediaType: 'microphone' | 'camera' | 'screen') => string
  askForMediaAccess?: (mediaType: 'microphone' | 'camera') => Promise<boolean>
}

function normalizeMediaStatus(raw: string): MicrophonePermissionState {
  if (raw === 'granted' || raw === 'denied' || raw === 'restricted' || raw === 'not-determined') {
    return raw
  }
  return 'unknown'
}

function buildMicGuidance(platform: string, status: MicrophonePermissionState): string | undefined {
  if (status === 'granted') return undefined
  if (platform === 'darwin') {
    if (status === 'denied') {
      return '系统已拒绝 OpenMigo 使用麦克风，请前往「系统设置 → 隐私与安全性 → 麦克风」开启权限后重试。'
    }
    if (status === 'restricted') {
      return '当前设备的麦克风权限受系统策略限制，无法录音。'
    }
    if (status === 'not-determined') {
      return '首次使用语音输入时，系统将弹出麦克风授权请求。'
    }
  }
  if (platform === 'win32' && (status === 'denied' || status === 'restricted')) {
    return '系统已禁止桌面应用访问麦克风，请在 Windows「设置 → 隐私和安全性 → 麦克风」中允许桌面应用访问。'
  }
  return undefined
}

export function getSystemMicrophonePermissionStatus(
  platform: string = process.platform,
  sysPrefs: SystemPreferencesLike = systemPreferences,
): MicrophonePermissionStatus {
  if (platform === 'darwin' && typeof sysPrefs.getMediaAccessStatus === 'function') {
    try {
      const status = normalizeMediaStatus(sysPrefs.getMediaAccessStatus('microphone'))
      return {
        platform,
        status,
        canRequest: status === 'not-determined',
        guidanceZh: buildMicGuidance(platform, status),
      }
    } catch {
      return { platform, status: 'unknown', canRequest: false }
    }
  }
  if (platform === 'win32' && typeof sysPrefs.getMediaAccessStatus === 'function') {
    try {
      const status = normalizeMediaStatus(sysPrefs.getMediaAccessStatus('microphone'))
      return {
        platform,
        status,
        canRequest: false,
        guidanceZh: buildMicGuidance(platform, status),
      }
    } catch {
      return { platform, status: 'unknown', canRequest: false }
    }
  }
  return { platform, status: 'unknown', canRequest: false }
}

export async function requestSystemMicrophonePermission(
  platform: string = process.platform,
  sysPrefs: SystemPreferencesLike = systemPreferences,
): Promise<MicrophonePermissionStatus> {
  const current = getSystemMicrophonePermissionStatus(platform, sysPrefs)
  if (platform === 'darwin' && current.status === 'not-determined' && typeof sysPrefs.askForMediaAccess === 'function') {
    try {
      const granted = await sysPrefs.askForMediaAccess('microphone')
      const nextStatus: MicrophonePermissionState = granted ? 'granted' : 'denied'
      return {
        platform,
        status: nextStatus,
        canRequest: false,
        guidanceZh: buildMicGuidance(platform, nextStatus),
      }
    } catch {
      return {
        platform,
        status: 'denied',
        canRequest: false,
        guidanceZh: buildMicGuidance(platform, 'denied'),
      }
    }
  }
  return current
}

/**
 * 为默认会话和工作区浏览器独立分区安装媒体权限拦截器。
 *
 * 背景：默认会话承载主窗口与 HTML 预览 iframe，工作区分区承载外部网页 <webview>。
 * 设计意图：工作区分区无条件拒绝所有媒体权限；默认会话仅放行受信任主窗口顶层文档在显式操作后的音频采集。
 * 关键约束：必须在 app.whenReady() 阶段、创建窗口之前调用，避免启动竞态窗口期漏拦。
 */
export function installSpeechMediaPermissionHandlers(
  defaultSession: Session,
  workspaceBrowserSession: Session,
  isTrustedMainDocument: (webContents: WebContents, url: string) => boolean,
): void {
  workspaceBrowserSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false)
  })
  workspaceBrowserSession.setPermissionCheckHandler(() => false)

  defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const permissionName: string = permission
    const requestingUrl = details.requestingUrl || webContents.getURL()
    const isMainFrame = details.isMainFrame === true
    const mediaTypes = 'mediaTypes' in details && Array.isArray(details.mediaTypes) ? details.mediaTypes : undefined
    const decision = evaluateMediaPermissionDecision({
      permission: permissionName,
      mediaTypes,
      isMainFrame,
      webContentsType: typeof webContents.getType === 'function' ? webContents.getType() : 'unknown',
      requestingUrl,
      isTrustedMainDocument: isTrustedMainDocument(webContents, requestingUrl),
      hasUserGestureLease: hasActiveMicrophoneCaptureLease(webContents.id),
    })
    if (!decision.allowed && (permissionName === 'media' || permissionName === 'audioCapture' || permissionName === 'mediaKeySystem')) {
      log.warn('Denied media permission request', { permission: permissionName, reason: decision.reason })
    }
    callback(decision.allowed)
  })

  defaultSession.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    if (!webContents) return false
    const requestingUrl = details.requestingUrl || requestingOrigin || webContents.getURL()
    const isMainFrame = details.isMainFrame === true
    const mediaType = 'mediaType' in details && typeof details.mediaType === 'string' ? details.mediaType : undefined
    const mediaTypes = mediaType === 'audio' ? ['audio'] : mediaType === 'video' ? ['video'] : undefined
    const decision = evaluateMediaPermissionDecision({
      permission,
      mediaTypes,
      isMainFrame,
      webContentsType: typeof webContents.getType === 'function' ? webContents.getType() : 'unknown',
      requestingUrl,
      isTrustedMainDocument: isTrustedMainDocument(webContents, requestingUrl),
      hasUserGestureLease: hasActiveMicrophoneCaptureLease(webContents.id),
    })
    return decision.allowed
  })
}
