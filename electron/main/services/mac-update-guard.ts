/**
 * macOS 自动更新选包保护：基于主进程架构快照的清单核验 + 下载执行期实际文件/SHA512 硬拦截。
 *
 * 背景：`electron-updater` 的 `MacUpdater.doDownloadUpdate` 在运行时自行解析架构并调用
 *       `this.executeDownload({ fileInfo: zipFileInfo, ... })`。如果只检查清单列表里「存在 arm64」，
 *       清单缺包、歧义、切换清单串用或 `MacUpdater` 实际选错文件时仍可能下载非目标架构包。
 * 设计意图：不引入额外同步子进程探针（零主线程阻塞），也不重复模拟 `MacUpdater` 内部壳命令逻辑；
 *   1. 前置校验 `evaluateMacUpdateSelection`：直接基于已有主进程架构快照核验远端清单中唯一匹配的
 *      目标架构 ZIP 与其完整 `sha512`，绑定当前清单的 `expectedVersion`、`selectedZipUrl` 与 `selectedZipSha512`。
 *   2. 运行期硬拦截 `installMacExecuteDownloadGuard`：包裹 `MacUpdater.executeDownload`，在任何 HTTP/差分
 *      下载与 Squirrel.Mac 代理启动前校验实际 `fileInfo` 的架构、URL 路径、清单版本与 `sha512` 是否与当次
 *      核验结果完全相符，任何漂移、篡改或跨清单串用立即抛错中止。
 * 关键约束：
 * - 仅对 `darwin` 生效；Windows 与其他非 Mac 平台透传既有逻辑，不做任何行为变更。
 * - 绝不执行同步子进程，绝不绕过校验和、macOS 签名要求或自动覆盖应用。
 */

import {
  buildOfficialMacDmgUrl,
  buildOfficialReleaseTagUrl,
  macUpdateGuardDecisionSchema,
  OPENMIGO_OFFICIAL_RELEASES_URL,
  type MacUpdateGuardDecision,
  type MacUpdateTargetArch,
  type RuntimeArchitectureInfo,
} from '../../../src/shared/mac-architecture'
import { normalizeAppVersion } from '../../../src/shared/app-health'

interface MinimalUpdateFileInfo {
  url: string
  sha512?: string
  sha2?: string
  size?: number
}

export interface MinimalUpdateInfo {
  version?: string
  files?: readonly MinimalUpdateFileInfo[]
  path?: string
  sha512?: string
  sha2?: string
  releaseNotes?: unknown
}

interface ResolvedLikeFileInfo {
  url: URL | { pathname: string; href?: string }
  info: MinimalUpdateFileInfo
}

export interface ExecuteDownloadTaskLike {
  fileExtension?: string
  fileInfo?: ResolvedLikeFileInfo
  downloadUpdateOptions?: {
    updateInfoAndProvider?: {
      info?: MinimalUpdateInfo
    }
  }
}

export class MacUpdateArchGuardError extends Error {
  readonly code = 'ERR_OPENMIGO_MAC_UPDATE_ARCH_GUARD' as const
  readonly decision: MacUpdateGuardDecision

  constructor(decision: MacUpdateGuardDecision) {
    super(decision.userMessage)
    this.name = 'MacUpdateArchGuardError'
    this.decision = decision
  }
}

const ARM64_TOKEN_RE = /(?:^|[_\-./])arm64(?:$|[_\-./])/i
const X64_TOKEN_RE = /(?:^|[_\-./])x64(?:$|[_\-./])/i

function safeDecodePath(raw: string): string | null {
  try {
    return decodeURIComponent(raw)
  } catch {
    return null
  }
}

/** 严格按文件名/路径段边界识别 macOS 更新产物架构，同时命中两种架构或非法编码判为歧义/未知。 */
export function classifyMacArtifactArch(rawUrlOrPath: string): 'arm64' | 'x64' | 'ambiguous' | 'unknown' {
  const normalized = rawUrlOrPath.trim()
  if (!normalized) return 'unknown'
  let rawPath = normalized
  try {
    if (/^https?:\/\//i.test(normalized)) {
      rawPath = new URL(normalized).pathname
    }
  } catch {
    return 'unknown'
  }
  const target = safeDecodePath(rawPath)
  if (target === null) return 'unknown'
  const hasArm64 = ARM64_TOKEN_RE.test(target)
  const hasX64 = X64_TOKEN_RE.test(target)
  if (hasArm64 && hasX64) return 'ambiguous'
  if (hasArm64) return 'arm64'
  if (hasX64) return 'x64'
  return 'unknown'
}

function isZipFilePath(rawUrlOrPath: string): boolean {
  const cleaned = rawUrlOrPath.trim().split('?')[0].split('#')[0].toLowerCase()
  return cleaned.endsWith('.zip')
}

function readNormalizedSha512(file: MinimalUpdateFileInfo | undefined): string | null {
  if (!file || typeof file.sha512 !== 'string') return null
  const trimmed = file.sha512.trim()
  return trimmed.length > 0 ? trimmed : null
}

/** 提取 `electron-updater` 风格文件列表（兼容 `files` 与旧字段 `path`）。 */
function extractUpdateFileEntries(updateInfo: MinimalUpdateInfo | null | undefined): MinimalUpdateFileInfo[] {
  if (!updateInfo) return []
  if (Array.isArray(updateInfo.files) && updateInfo.files.length > 0) {
    return updateInfo.files.filter((entry): entry is MinimalUpdateFileInfo =>
      Boolean(entry && typeof entry.url === 'string' && entry.url.trim().length > 0),
    )
  }
  if (typeof updateInfo.path === 'string' && updateInfo.path.trim().length > 0) {
    return [{
      url: updateInfo.path,
      sha512: updateInfo.sha512,
      sha2: updateInfo.sha2,
    }]
  }
  return []
}

function resolveManualUrls(version: unknown, targetArch: MacUpdateTargetArch | null): {
  manualDownloadUrl: string
  manualReleasePageUrl: string
} {
  const releasePage = buildOfficialReleaseTagUrl(version)
  const dmg = targetArch ? buildOfficialMacDmgUrl(version, targetArch) : null
  return {
    manualDownloadUrl: dmg ?? releasePage ?? OPENMIGO_OFFICIAL_RELEASES_URL,
    manualReleasePageUrl: releasePage ?? OPENMIGO_OFFICIAL_RELEASES_URL,
  }
}

/**
 * 基于已有主进程架构快照与远端更新清单生成选包保护决策（纯函数、零同步子进程）。
 *
 * 关键约束：
 * - 非 macOS 平台返回 `passthrough_non_mac`，保留 Windows 既有策略不变。
 * - macOS 必须确认运行期 `executeDownload` 硬拦截已安装，并唯一绑定目标架构 ZIP 的 URL、版本与 SHA512；
 *   任何缺包、歧义、缺少 SHA512 或架构未知均 fail-closed 停止自动下载并提供官方手动入口。
 */
export function evaluateMacUpdateSelection(input: {
  runtimeArch: RuntimeArchitectureInfo
  updateInfo?: MinimalUpdateInfo | null
  isUpdateAvailable: boolean
  hasRuntimeDownloadGuard: boolean
}): MacUpdateGuardDecision {
  const { runtimeArch, updateInfo, isUpdateAvailable, hasRuntimeDownloadGuard } = input
  const rawTargetVersion = updateInfo?.version ?? runtimeArch.appVersion
  const normalizedTargetVersion = normalizeAppVersion(rawTargetVersion)
  const expectedVersion = normalizedTargetVersion === 'unknown' ? null : normalizedTargetVersion

  if (runtimeArch.osPlatform !== 'darwin') {
    const urls = resolveManualUrls(rawTargetVersion, null)
    return macUpdateGuardDecisionSchema.parse({
      mode: 'passthrough_non_mac',
      reason: 'non_mac',
      targetArch: null,
      expectedVersion: null,
      selectedZipUrl: null,
      selectedZipSha512: null,
      manualDownloadUrl: urls.manualDownloadUrl,
      manualReleasePageUrl: urls.manualReleasePageUrl,
      userMessage: '非 macOS 平台沿用既有更新策略。',
    })
  }

  const targetArch = runtimeArch.expectedUpdateArch

  if (!isUpdateAvailable) {
    const urls = resolveManualUrls(runtimeArch.appVersion, targetArch)
    return macUpdateGuardDecisionSchema.parse({
      mode: 'require_manual_download',
      reason: 'same_version',
      targetArch,
      expectedVersion: null,
      selectedZipUrl: null,
      selectedZipSha512: null,
      manualDownloadUrl: urls.manualDownloadUrl,
      manualReleasePageUrl: urls.manualReleasePageUrl,
      userMessage: runtimeArch.shouldPromptNativeArm64
        ? '当前已是最新版本，不会触发应用内更新；如需切换原生 Apple 芯片版，请从官方 Release 下载同版本 arm64 DMG 手动替换。'
        : '当前已是最新版本。',
    })
  }

  if (targetArch === null) {
    const urls = resolveManualUrls(rawTargetVersion, null)
    return macUpdateGuardDecisionSchema.parse({
      mode: 'require_manual_download',
      reason: 'arch_unknown',
      targetArch: null,
      expectedVersion: null,
      selectedZipUrl: null,
      selectedZipSha512: null,
      manualDownloadUrl: urls.manualDownloadUrl,
      manualReleasePageUrl: urls.manualReleasePageUrl,
      userMessage: '无法确定当前 Mac 芯片或转译状态，已停止自动下载更新；请前往官方 Release 页面按本机芯片手动下载安装包。',
    })
  }

  const urls = resolveManualUrls(rawTargetVersion, targetArch)

  if (!hasRuntimeDownloadGuard) {
    return macUpdateGuardDecisionSchema.parse({
      mode: 'require_manual_download',
      reason: 'updater_hook_unavailable',
      targetArch,
      expectedVersion: null,
      selectedZipUrl: null,
      selectedZipSha512: null,
      manualDownloadUrl: urls.manualDownloadUrl,
      manualReleasePageUrl: urls.manualReleasePageUrl,
      userMessage: '无法验证自动更新实际下载文件与本机架构一致，已停止自动下载；请前往官方 Release 页面手动下载对应安装包。',
    })
  }

  const entries = extractUpdateFileEntries(updateInfo)
  const zipEntries = entries.filter((entry) => isZipFilePath(entry.url))
  const ambiguousZips = zipEntries.filter((entry) => classifyMacArtifactArch(entry.url) === 'ambiguous')
  const matchingZips = zipEntries.filter((entry) => classifyMacArtifactArch(entry.url) === targetArch)

  if (ambiguousZips.length > 0 || matchingZips.length > 1) {
    return macUpdateGuardDecisionSchema.parse({
      mode: 'require_manual_download',
      reason: 'ambiguous_manifest',
      targetArch,
      expectedVersion: null,
      selectedZipUrl: null,
      selectedZipSha512: null,
      manualDownloadUrl: urls.manualDownloadUrl,
      manualReleasePageUrl: urls.manualReleasePageUrl,
      userMessage: `更新清单存在冲突的 ${targetArch} 安装包条目，已停止自动下载；请前往官方 Release 页面手动下载对应安装包。`,
    })
  }

  if (matchingZips.length === 0) {
    return macUpdateGuardDecisionSchema.parse({
      mode: 'require_manual_download',
      reason: 'missing_target_zip',
      targetArch,
      expectedVersion: null,
      selectedZipUrl: null,
      selectedZipSha512: null,
      manualDownloadUrl: urls.manualDownloadUrl,
      manualReleasePageUrl: urls.manualReleasePageUrl,
      userMessage: targetArch === 'arm64'
        ? '当前更新清单缺少 Apple 芯片（arm64）自动更新包，已停止自动下载；请前往官方 Release 页面手动下载 arm64 安装包。'
        : '当前更新清单缺少 Intel（x64）自动更新包，已停止自动下载；请前往官方 Release 页面手动下载 x64 安装包。',
    })
  }

  const expectedZip = matchingZips[0]
  const expectedSha512 = readNormalizedSha512(expectedZip)
  if (!expectedSha512 || !expectedVersion) {
    return macUpdateGuardDecisionSchema.parse({
      mode: 'require_manual_download',
      reason: 'ambiguous_manifest',
      targetArch,
      expectedVersion: null,
      selectedZipUrl: null,
      selectedZipSha512: null,
      manualDownloadUrl: urls.manualDownloadUrl,
      manualReleasePageUrl: urls.manualReleasePageUrl,
      userMessage: `更新清单中的 ${targetArch} 安装包缺少完整版本号或 SHA512 校验和，已停止自动下载；请前往官方 Release 页面手动下载。`,
    })
  }

  return macUpdateGuardDecisionSchema.parse({
    mode: 'allow_auto_download',
    reason: 'ok',
    targetArch,
    expectedVersion,
    selectedZipUrl: expectedZip.url,
    selectedZipSha512: expectedSha512,
    manualDownloadUrl: urls.manualDownloadUrl,
    manualReleasePageUrl: urls.manualReleasePageUrl,
    userMessage: `已核验更新包为 ${targetArch} 架构（${expectedZip.url}）。`,
  })
}

/**
 * 校验 `MacUpdater.executeDownload` 运行期即将下载的实际 `fileInfo` 是否与当次核验结果完全相符。
 *
 * 关键约束：
 * - 核对目标架构、实际下载路径、文件名、`sha512` 精确相等，以及若存在 `downloadUpdateOptions.updateInfoAndProvider.info`
 *   时的清单版本号一致，杜绝重复检查或切换清单后的串用。
 */
export function assertActualMacDownloadFileMatches(
  taskOptions: ExecuteDownloadTaskLike | null | undefined,
  decision: MacUpdateGuardDecision,
): void {
  if (decision.mode === 'passthrough_non_mac') return
  if (
    decision.mode !== 'allow_auto_download'
    || !decision.targetArch
    || !decision.selectedZipUrl
    || !decision.selectedZipSha512
    || !decision.expectedVersion
  ) {
    throw new MacUpdateArchGuardError(decision)
  }

  const fileInfo = taskOptions?.fileInfo
  const urlPath = fileInfo?.url?.pathname ?? ''
  const infoUrl = fileInfo?.info?.url ?? ''
  const candidateName = urlPath || infoUrl
  const actualSha512 = readNormalizedSha512(fileInfo?.info)

  if (!fileInfo || !candidateName || !isZipFilePath(candidateName) || !actualSha512) {
    throw new MacUpdateArchGuardError(macUpdateGuardDecisionSchema.parse({
      ...decision,
      mode: 'require_manual_download',
      reason: 'updater_selection_mismatch',
      expectedVersion: null,
      selectedZipUrl: null,
      selectedZipSha512: null,
      userMessage: '自动更新实际下载目标不是带 SHA512 校验和的 ZIP 包，已拦截下载；请前往官方 Release 页面手动下载。',
    }))
  }

  const runtimeManifestVersion = taskOptions?.downloadUpdateOptions?.updateInfoAndProvider?.info?.version
  if (runtimeManifestVersion !== undefined) {
    const normalizedRuntimeVersion = normalizeAppVersion(runtimeManifestVersion)
    if (normalizedRuntimeVersion !== decision.expectedVersion) {
      throw new MacUpdateArchGuardError(macUpdateGuardDecisionSchema.parse({
        ...decision,
        mode: 'require_manual_download',
        reason: 'updater_selection_mismatch',
        expectedVersion: null,
        selectedZipUrl: null,
        selectedZipSha512: null,
        userMessage: '自动更新清单版本与已核验版本不一致，已拦截下载；请重新检查更新或前往官方 Release 页面手动下载。',
      }))
    }
  }

  const decodedUrlPath = urlPath ? safeDecodePath(urlPath) : ''
  const pathArch = decodedUrlPath ? classifyMacArtifactArch(decodedUrlPath) : 'unknown'
  const infoArch = infoUrl ? classifyMacArtifactArch(infoUrl) : pathArch
  const matchesTarget = decodedUrlPath !== null && pathArch === decision.targetArch && infoArch === decision.targetArch

  const expectedBase = decision.selectedZipUrl.split('/').pop() || decision.selectedZipUrl
  const infoMatches = !infoUrl || infoUrl === decision.selectedZipUrl || infoUrl.endsWith(`/${expectedBase}`)
  const urlPathMatches = decodedUrlPath !== null
    && (!urlPath || decodedUrlPath === expectedBase || decodedUrlPath.endsWith(`/${expectedBase}`))
  const sha512Matches = actualSha512 === decision.selectedZipSha512

  if (!matchesTarget || !infoMatches || !urlPathMatches || !sha512Matches) {
    throw new MacUpdateArchGuardError(macUpdateGuardDecisionSchema.parse({
      ...decision,
      mode: 'require_manual_download',
      reason: 'updater_selection_mismatch',
      expectedVersion: null,
      selectedZipUrl: null,
      selectedZipSha512: null,
      userMessage: `自动更新实际选中的文件或 SHA512 与已核验的 ${decision.targetArch} 更新包不一致，已拦截下载；请前往官方 Release 页面手动下载对应安装包。`,
    }))
  }
}

export interface GuardableUpdaterLike {
  checkForUpdates: () => Promise<{ isUpdateAvailable?: boolean; updateInfo?: MinimalUpdateInfo } | null>
  downloadUpdate: () => Promise<string[]>
  executeDownload?: (taskOptions: ExecuteDownloadTaskLike) => Promise<string[]>
}

const GUARDED_EXECUTE_DOWNLOAD_MARK = Symbol('openmigo.macExecuteDownloadGuarded')

/**
 * 为 `electron-updater` 实例安装运行期下载文件硬拦截器（仅在 macOS 安装，Windows 保持原样）。
 *
 * 关键约束：
 * - 若 macOS 更新器实例不存在可拦截的 `executeDownload`，返回 `installed: false`，上层必须 fail-closed 停止自动下载。
 * - 幂等安装，重复调用不会叠包；通过 `getActiveDecision` 与 `getActiveUpdateInfo` 绑定当次检查，防止切换清单串用。
 */
export function installMacExecuteDownloadGuard(
  updater: GuardableUpdaterLike,
  deps: {
    getRuntimeArch: () => RuntimeArchitectureInfo
    getActiveDecision: () => MacUpdateGuardDecision | null
    getActiveUpdateInfo?: () => MinimalUpdateInfo | null
  },
): { installed: boolean } {
  if (deps.getRuntimeArch().osPlatform !== 'darwin') {
    return { installed: false }
  }

  const candidate = updater as GuardableUpdaterLike & {
    executeDownload?: ((taskOptions: ExecuteDownloadTaskLike) => Promise<string[]>) & {
      [GUARDED_EXECUTE_DOWNLOAD_MARK]?: boolean
    }
  }

  if (typeof candidate.executeDownload !== 'function') {
    return { installed: false }
  }

  if (candidate.executeDownload[GUARDED_EXECUTE_DOWNLOAD_MARK]) {
    return { installed: true }
  }

  const originalExecuteDownload = candidate.executeDownload
  const guardedExecuteDownload = async function guarded(
    this: unknown,
    taskOptions: ExecuteDownloadTaskLike,
  ): Promise<string[]> {
    const runtimeArch = deps.getRuntimeArch()
    const decision = deps.getActiveDecision()
    if (runtimeArch.osPlatform === 'darwin') {
      if (!decision) {
        const urls = resolveManualUrls(runtimeArch.appVersion, runtimeArch.expectedUpdateArch)
        throw new MacUpdateArchGuardError(macUpdateGuardDecisionSchema.parse({
          mode: 'require_manual_download',
          reason: 'updater_selection_mismatch',
          targetArch: runtimeArch.expectedUpdateArch,
          expectedVersion: null,
          selectedZipUrl: null,
          selectedZipSha512: null,
          manualDownloadUrl: urls.manualDownloadUrl,
          manualReleasePageUrl: urls.manualReleasePageUrl,
          userMessage: '缺少已校验的更新架构决策，已拦截自动下载；请先重新检查更新或前往官方 Release 页面手动下载。',
        }))
      }
      const boundUpdateInfo = deps.getActiveUpdateInfo?.()
      const runtimeUpdateInfo = taskOptions?.downloadUpdateOptions?.updateInfoAndProvider?.info
      if (boundUpdateInfo && runtimeUpdateInfo && boundUpdateInfo !== runtimeUpdateInfo) {
        throw new MacUpdateArchGuardError(macUpdateGuardDecisionSchema.parse({
          ...decision,
          mode: 'require_manual_download',
          reason: 'updater_selection_mismatch',
          expectedVersion: null,
          selectedZipUrl: null,
          selectedZipSha512: null,
          userMessage: '自动更新清单已变化，已拦截跨清单下载；请重新检查更新或前往官方 Release 页面手动下载。',
        }))
      }
      assertActualMacDownloadFileMatches(taskOptions, decision)
    }
    return originalExecuteDownload.call(this, taskOptions)
  } as ((taskOptions: ExecuteDownloadTaskLike) => Promise<string[]>) & {
    [GUARDED_EXECUTE_DOWNLOAD_MARK]?: boolean
  }

  guardedExecuteDownload[GUARDED_EXECUTE_DOWNLOAD_MARK] = true
  candidate.executeDownload = guardedExecuteDownload
  return { installed: true }
}
