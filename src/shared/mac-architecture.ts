/**
 * macOS 架构识别、官方 Release 下载链接白名单与自动更新选包保护的共享纯契约。
 *
 * 背景：Apple Silicon 用户误装 x64 包后会在 Rosetta 2 下运行；同时同版本没有自动更新事件，
 *       且自动更新必须核实目标架构 ZIP 与更新器实际选包一致，缺包、状态未知或矛盾时须停止自动下载并提供官方手动入口。
 * 设计意图：将平台/硬件/运行架构/转译状态枚举推导、官方 Release 固定链接白名单及手动替换说明收口为无 Node/Electron 依赖的纯模块，
 *           供主进程单源服务、app-health 诊断报告、Playground 隔离候选与单测共同消费，避免规则分叉。
 * 关键约束：
 * - 仅使用固定枚举与规范化版本号，绝不采集或拼接任何机器标识、主机名或自由文本。
 * - 仅 `darwin` + `processArch === 'x64'` + 明确 `runningUnderARM64Translation === true` 才标记 `shouldPromptNativeArm64 = true`。
 * - 任何缺失、异常或矛盾（如 `arm64` 同时报告转译）一律判定为 `unknown`，绝不猜测硬件。
 * - 固定官方下载目标限定为 `https://github.com/Joshuayang228/openmigo/releases` 及其规范 tag/asset 路径。
 */

import { z } from 'zod'
import {
  APP_HEALTH_ARCHES,
  APP_HEALTH_GITHUB_REPO,
  APP_HEALTH_PLATFORMS,
  APP_HEALTH_TRANSLATION_STATUSES,
  normalizeAppVersion,
  normalizeOsPlatform,
  normalizeProcessArch,
  type AppHealthArch,
  type AppHealthPlatform,
  type AppHealthTranslationStatus,
} from './app-health'

export const OPENMIGO_OFFICIAL_RELEASES_URL = `https://github.com/${APP_HEALTH_GITHUB_REPO}/releases` as const

const MAC_ARCH_STATUSES = [
  'not_mac',
  'native_arm64',
  'native_x64',
  'rosetta_x64_on_arm64',
  'unknown',
] as const
type MacArchStatus = typeof MAC_ARCH_STATUSES[number]

const MAC_UPDATE_TARGET_ARCHES = ['arm64', 'x64'] as const
export type MacUpdateTargetArch = typeof MAC_UPDATE_TARGET_ARCHES[number]

const MAC_UPDATE_GUARD_MODES = [
  'allow_auto_download',
  'require_manual_download',
  'passthrough_non_mac',
] as const

const MAC_UPDATE_GUARD_REASONS = [
  'ok',
  'non_mac',
  'same_version',
  'arch_unknown',
  'missing_target_zip',
  'ambiguous_manifest',
  'updater_selection_mismatch',
  'updater_hook_unavailable',
] as const
export type MacUpdateGuardReason = typeof MAC_UPDATE_GUARD_REASONS[number]

const MANUAL_DOWNLOAD_TARGETS = ['arm64_dmg', 'x64_dmg', 'release_page'] as const
export type ManualDownloadTarget = typeof MANUAL_DOWNLOAD_TARGETS[number]

const SAFE_SEMVER_RE = /^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}(?:[-+][0-9A-Za-z.-]{1,24})?$/
const ALLOWED_RELEASE_TAG_PATH_RE = new RegExp(
  `^/${APP_HEALTH_GITHUB_REPO}/releases/tag/v[0-9]{1,3}\\.[0-9]{1,3}\\.[0-9]{1,3}(?:[-+][0-9A-Za-z.-]{1,24})?$`,
)
const ALLOWED_RELEASE_ASSET_PATH_RE = new RegExp(
  `^/${APP_HEALTH_GITHUB_REPO}/releases/download/v([0-9]{1,3}\\.[0-9]{1,3}\\.[0-9]{1,3}(?:[-+][0-9A-Za-z.-]{1,24})?)/OpenMigo_\\1_(arm64|x64)\\.(dmg|zip)$`,
)

const runtimeArchitectureInfoSchema = z.object({
  appVersion: z.union([z.literal('unknown'), z.string().regex(SAFE_SEMVER_RE)]),
  osPlatform: z.enum(APP_HEALTH_PLATFORMS),
  hardwareArch: z.enum(APP_HEALTH_ARCHES),
  processArch: z.enum(APP_HEALTH_ARCHES),
  translationStatus: z.enum(APP_HEALTH_TRANSLATION_STATUSES),
  macStatus: z.enum(MAC_ARCH_STATUSES),
  shouldPromptNativeArm64: z.boolean(),
  expectedUpdateArch: z.enum(MAC_UPDATE_TARGET_ARCHES).nullable(),
  officialReleasesUrl: z.literal(OPENMIGO_OFFICIAL_RELEASES_URL),
  sameVersionReleasePageUrl: z.string().min(1),
  sameVersionArm64DmgUrl: z.string().nullable(),
  sameVersionX64DmgUrl: z.string().nullable(),
}).strict()

export type RuntimeArchitectureInfo = z.infer<typeof runtimeArchitectureInfoSchema>

export const macUpdateGuardDecisionSchema = z.object({
  mode: z.enum(MAC_UPDATE_GUARD_MODES),
  reason: z.enum(MAC_UPDATE_GUARD_REASONS),
  targetArch: z.enum(MAC_UPDATE_TARGET_ARCHES).nullable(),
  expectedVersion: z.string().nullable(),
  selectedZipUrl: z.string().nullable(),
  selectedZipSha512: z.string().nullable(),
  manualDownloadUrl: z.string().min(1),
  manualReleasePageUrl: z.string().min(1),
  userMessage: z.string().min(1),
}).strict()

export type MacUpdateGuardDecision = z.infer<typeof macUpdateGuardDecisionSchema>

export const openOfficialReleaseInputSchema = z.object({
  target: z.enum(MANUAL_DOWNLOAD_TARGETS),
  version: z.string().max(64).optional(),
}).strict()

export type OpenOfficialReleaseInput = z.infer<typeof openOfficialReleaseInputSchema>

export interface OpenOfficialReleaseResult {
  ok: boolean
  opened: boolean
  url: string | null
  message: string
  fallbackCopyAvailable: boolean
}

export interface UpdaterCheckResult {
  available: boolean
  version?: string
  error?: string
  manualDownloadOnly?: boolean
  manualDownloadUrl?: string
  manualReleasePageUrl?: string
  targetArch?: MacUpdateTargetArch | null
  guardReason?: MacUpdateGuardReason
  guardMessage?: string
}

export interface ResolveRuntimeArchitectureInput {
  appVersion?: unknown
  platform?: unknown
  processArch?: unknown
  /**
   * 仅 macOS 有意义：由主进程安全读取 `app.runningUnderARM64Translation`。
   * 缺失、非布尔或读取抛错时必须传入 `undefined` 或标记 `runningUnderARM64TranslationError: true`。
   */
  runningUnderARM64Translation?: unknown
  runningUnderARM64TranslationError?: boolean
  /** 仅 Windows 有意义：是否存在 WoW64 32 位转译环境。 */
  isWow64?: boolean
}

export const MAC_ARM64_MANUAL_REPLACEMENT_STEPS: readonly string[] = [
  '下载同版本的 Apple 芯片版安装包，文件名以 _arm64.dmg 结尾。',
  '先完全退出当前正在运行的 OpenMigo（菜单栏或 Cmd+Q）。',
  '打开安装包，将 OpenMigo 拖入「应用程序」，选择「替换」。无需删除本地数据。',
  '若提示「应用已损坏」，请停止安装，核对官方来源后重新下载。',
] as const

export const MAC_CHIP_IDENTIFY_HINT =
  '在 Apple 菜单的「关于本机」中查看芯片。Apple M 系列选 arm64.dmg，Intel 选 x64.dmg。' as const

export function buildOfficialReleaseTagUrl(rawVersion?: unknown): string {
  const version = normalizeAppVersion(rawVersion)
  if (version === 'unknown') return OPENMIGO_OFFICIAL_RELEASES_URL
  return `${OPENMIGO_OFFICIAL_RELEASES_URL}/tag/v${version}`
}

export function buildOfficialMacDmgUrl(rawVersion: unknown, arch: MacUpdateTargetArch): string | null {
  const version = normalizeAppVersion(rawVersion)
  if (version === 'unknown') return null
  return `${OPENMIGO_OFFICIAL_RELEASES_URL}/download/v${version}/OpenMigo_${version}_${arch}.dmg`
}

/**
 * 校验外部下载链接是否严格落在 OpenMigo 官方 GitHub Releases 固定路径内。
 *
 * 背景：应用仅允许在用户明确点击后打开官方 Release 下载页或对应架构安装包，绝不接受渲染进程或远端清单注入任意 URL。
 * 设计意图：用 `new URL()` 与精确路径正则收口，拒绝凭据、查询参数、锚点、路径穿越与非 HTTPS 协议。
 * 关键约束：任何变更资产命名规则时必须同步更新本正则与 `electron-builder.json`。
 */
export function isAllowedOfficialReleaseUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 512) return false
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false
    if (parsed.origin !== 'https://github.com') return false
    if (parsed.search || parsed.hash) return false
    if (parsed.pathname.includes('..') || parsed.pathname.includes('//')) return false
    if (parsed.pathname === `/${APP_HEALTH_GITHUB_REPO}/releases`) return true
    if (ALLOWED_RELEASE_TAG_PATH_RE.test(parsed.pathname)) return true
    if (ALLOWED_RELEASE_ASSET_PATH_RE.test(parsed.pathname)) return true
    return false
  } catch {
    return false
  }
}

/**
 * 构造用户点击下载时要打开的受控官方 Release URL。
 * 找不到合法版本号时安全降级到官方 Releases 列表页，绝不拼出无效或越界链接。
 */
export function resolveOfficialReleaseTargetUrl(target: ManualDownloadTarget, rawVersion?: unknown): string {
  if (target === 'arm64_dmg') {
    const dmg = buildOfficialMacDmgUrl(rawVersion, 'arm64')
    if (dmg && isAllowedOfficialReleaseUrl(dmg)) return dmg
    return buildOfficialReleaseTagUrl(rawVersion)
  }
  if (target === 'x64_dmg') {
    const dmg = buildOfficialMacDmgUrl(rawVersion, 'x64')
    if (dmg && isAllowedOfficialReleaseUrl(dmg)) return dmg
    return buildOfficialReleaseTagUrl(rawVersion)
  }
  return buildOfficialReleaseTagUrl(rawVersion)
}

/**
 * 根据平台、进程架构与转译状态推导权威运行时架构事实（零采样、零硬件猜测）。
 *
 * 背景：不同入口（启动提示、关于页、自动更新守卫、本地卡顿报告与 GitHub 反馈）需要共享同一套架构判断口径。
 * 设计意图：纯函数覆盖原生 arm64、原生 Intel、Rosetta 转译、状态缺失/异常/矛盾及非 Mac 场景。
 * 关键约束：
 * - 仅 `darwin` + `x64` + `runningUnderARM64Translation === true` 时 `shouldPromptNativeArm64 = true`。
 * - `darwin` 下 `arm64` 且 `runningUnderARM64Translation === true` 属于矛盾，返回 `unknown` 且不猜测硬件。
 * - `darwin` 下转译状态缺失、非布尔或读取异常时一律返回 `unknown`，`expectedUpdateArch = null`。
 */
export function resolveRuntimeArchitecture(input: ResolveRuntimeArchitectureInput): RuntimeArchitectureInfo {
  const appVersion = normalizeAppVersion(input.appVersion)
  const osPlatform: AppHealthPlatform = normalizeOsPlatform(input.platform)
  const processArch: AppHealthArch = normalizeProcessArch(input.processArch)
  const sameVersionReleasePageUrl = buildOfficialReleaseTagUrl(appVersion)
  const sameVersionArm64DmgUrl = buildOfficialMacDmgUrl(appVersion, 'arm64')
  const sameVersionX64DmgUrl = buildOfficialMacDmgUrl(appVersion, 'x64')

  let hardwareArch: AppHealthArch = 'unknown'
  let translationStatus: AppHealthTranslationStatus = 'unknown'
  let macStatus: MacArchStatus = 'unknown'
  let shouldPromptNativeArm64 = false
  let expectedUpdateArch: MacUpdateTargetArch | null = null

  if (osPlatform === 'darwin') {
    const translationBool =
      !input.runningUnderARM64TranslationError && typeof input.runningUnderARM64Translation === 'boolean'
        ? input.runningUnderARM64Translation
        : null

    if (translationBool === null) {
      // 转译状态缺失、非布尔或读取异常：不猜测硬件，保守标记未知
      hardwareArch = 'unknown'
      translationStatus = 'unknown'
      macStatus = 'unknown'
      expectedUpdateArch = null
    } else if (processArch === 'arm64' && translationBool === false) {
      hardwareArch = 'arm64'
      translationStatus = 'native'
      macStatus = 'native_arm64'
      expectedUpdateArch = 'arm64'
    } else if (processArch === 'x64' && translationBool === false) {
      hardwareArch = 'x64'
      translationStatus = 'native'
      macStatus = 'native_x64'
      expectedUpdateArch = 'x64'
    } else if (processArch === 'x64' && translationBool === true) {
      hardwareArch = 'arm64'
      translationStatus = 'rosetta2'
      macStatus = 'rosetta_x64_on_arm64'
      shouldPromptNativeArm64 = true
      expectedUpdateArch = 'arm64'
    } else {
      // 含 arm64 + runningUnderARM64Translation=true 矛盾态，或 ia32/unknown 非法进程架构
      hardwareArch = 'unknown'
      translationStatus = 'unknown'
      macStatus = 'unknown'
      expectedUpdateArch = null
    }
  } else if (osPlatform === 'win32') {
    macStatus = 'not_mac'
    if (processArch === 'ia32' && input.isWow64 === true) {
      hardwareArch = 'x64'
      translationStatus = 'wow64'
    } else if (processArch !== 'unknown') {
      hardwareArch = processArch
      translationStatus = 'native'
    }
  } else if (osPlatform === 'linux') {
    macStatus = 'not_mac'
    if (processArch !== 'unknown') {
      hardwareArch = processArch
      translationStatus = 'native'
    }
  }

  return runtimeArchitectureInfoSchema.parse({
    appVersion,
    osPlatform,
    hardwareArch,
    processArch,
    translationStatus,
    macStatus,
    shouldPromptNativeArm64,
    expectedUpdateArch,
    officialReleasesUrl: OPENMIGO_OFFICIAL_RELEASES_URL,
    sameVersionReleasePageUrl,
    sameVersionArm64DmgUrl,
    sameVersionX64DmgUrl,
  })
}

export function formatHardwareArchLabel(arch: AppHealthArch, platform?: AppHealthPlatform): string {
  if (arch === 'arm64') return platform === 'darwin' ? 'arm64（Apple 芯片）' : 'arm64'
  if (arch === 'x64') return platform === 'darwin' ? 'x64（Intel）' : 'x64'
  if (arch === 'ia32') return 'ia32'
  return '未知'
}

export function formatProcessArchLabel(arch: AppHealthArch): string {
  if (arch === 'arm64' || arch === 'x64' || arch === 'ia32') return arch
  return '未知'
}

export function formatTranslationStatusLabel(status: AppHealthTranslationStatus): string {
  switch (status) {
    case 'native':
      return '原生运行'
    case 'rosetta2':
      return 'Rosetta 2 转译'
    case 'wow64':
      return 'WoW64 转译'
    default:
      return '未知'
  }
}
