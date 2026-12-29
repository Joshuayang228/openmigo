import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'
import {
  buildOfficialMacDmgUrl,
  buildOfficialReleaseTagUrl,
  isAllowedOfficialReleaseUrl,
  OPENMIGO_OFFICIAL_RELEASES_URL,
  resolveRuntimeArchitecture,
} from '../../src/shared/mac-architecture'
import {
  APP_HEALTH_LIMITS,
  formatAppHealthToolText,
  formatPerformanceFeedbackMarkdown,
} from '../../src/shared/app-health'
import { buildDiagnosticReport } from '../../src/shared/diagnostic-report'
import {
  assertActualMacDownloadFileMatches,
  classifyMacArtifactArch,
  evaluateMacUpdateSelection,
  installMacExecuteDownloadGuard,
  MacUpdateArchGuardError,
  type ExecuteDownloadTaskLike,
  type GuardableUpdaterLike,
  type MinimalUpdateInfo,
} from '../../electron/main/services/mac-update-guard'
import {
  getRuntimeArchitectureInfo,
  openOfficialReleaseDownload,
} from '../../electron/main/services/runtime-architecture'
import { AppHealthMonitor } from '../../electron/main/services/app-health/monitor'
import { isAppSettingKey } from '../../electron/main/storage/settings-store'

vi.mock('electron', () => ({
  app: {
    getVersion: () => '0.1.13',
    runningUnderARM64Translation: false,
  },
  shell: {
    openExternal: vi.fn(async () => {}),
  },
}))

const localRequire = createRequire(import.meta.url)
const { MacUpdater } = localRequire('electron-updater/out/MacUpdater')
const { findFile, parseUpdateInfo, resolveFiles } = localRequire('electron-updater/out/providers/Provider')

const DUAL_ARCH_LATEST_MAC_YAML = [
  'version: 0.1.14',
  'files:',
  '  - url: OpenMigo_0.1.14_arm64.zip',
  '    sha512: arm64hashvalue==',
  '    size: 120000000',
  '  - url: OpenMigo_0.1.14_x64.zip',
  '    sha512: x64hashvalue==',
  '    size: 125000000',
  'path: OpenMigo_0.1.14_arm64.zip',
  'sha512: arm64hashvalue==',
  'releaseDate: \'2026-12-29T00:00:00.000Z\'',
  '',
].join('\n')

const DUAL_ARCH_V15_LATEST_MAC_YAML = [
  'version: 0.1.15',
  'files:',
  '  - url: OpenMigo_0.1.15_arm64.zip',
  '    sha512: arm64hashv15==',
  '    size: 121000000',
  '  - url: OpenMigo_0.1.15_x64.zip',
  '    sha512: x64hashv15==',
  '    size: 126000000',
  'path: OpenMigo_0.1.15_arm64.zip',
  'sha512: arm64hashv15==',
  'releaseDate: \'2026-12-30T00:00:00.000Z\'',
  '',
].join('\n')

const X64_ONLY_LATEST_MAC_YAML = [
  'version: 0.1.14',
  'files:',
  '  - url: OpenMigo_0.1.14_x64.zip',
  '    sha512: x64hashvalue==',
  '    size: 125000000',
  'path: OpenMigo_0.1.14_x64.zip',
  'sha512: x64hashvalue==',
  'releaseDate: \'2026-12-29T00:00:00.000Z\'',
  '',
].join('\n')

const ARM64_DMG_PLUS_X64_ZIP_YAML = [
  'version: 0.1.14',
  'files:',
  '  - url: OpenMigo_0.1.14_arm64.dmg',
  '    sha512: arm64dmghash==',
  '    size: 130000000',
  '  - url: OpenMigo_0.1.14_x64.zip',
  '    sha512: x64hashvalue==',
  '    size: 125000000',
  'path: OpenMigo_0.1.14_x64.zip',
  'sha512: x64hashvalue==',
  '',
].join('\n')

describe('Mac 架构识别、官方下载白名单与无采样诊断', () => {
  it('架构识别矩阵严格覆盖原生 arm64、原生 Intel、Rosetta、异常/缺失/矛盾与非 Mac', () => {
    const nativeArm64 = resolveRuntimeArchitecture({
      appVersion: '0.1.13',
      platform: 'darwin',
      processArch: 'arm64',
      runningUnderARM64Translation: false,
    })
    expect(nativeArm64).toMatchObject({
      osPlatform: 'darwin',
      hardwareArch: 'arm64',
      processArch: 'arm64',
      translationStatus: 'native',
      macStatus: 'native_arm64',
      shouldPromptNativeArm64: false,
      expectedUpdateArch: 'arm64',
    })

    const nativeIntel = resolveRuntimeArchitecture({
      appVersion: '0.1.13',
      platform: 'darwin',
      processArch: 'x64',
      runningUnderARM64Translation: false,
    })
    expect(nativeIntel).toMatchObject({
      osPlatform: 'darwin',
      hardwareArch: 'x64',
      processArch: 'x64',
      translationStatus: 'native',
      macStatus: 'native_x64',
      shouldPromptNativeArm64: false,
      expectedUpdateArch: 'x64',
    })

    const rosetta = resolveRuntimeArchitecture({
      appVersion: '0.1.13',
      platform: 'darwin',
      processArch: 'x64',
      runningUnderARM64Translation: true,
    })
    expect(rosetta).toMatchObject({
      osPlatform: 'darwin',
      hardwareArch: 'arm64',
      processArch: 'x64',
      translationStatus: 'rosetta2',
      macStatus: 'rosetta_x64_on_arm64',
      shouldPromptNativeArm64: true,
      expectedUpdateArch: 'arm64',
      sameVersionArm64DmgUrl: 'https://github.com/Joshuayang228/openmigo/releases/download/v0.1.13/OpenMigo_0.1.13_arm64.dmg',
    })

    const contradiction = resolveRuntimeArchitecture({
      appVersion: '0.1.13',
      platform: 'darwin',
      processArch: 'arm64',
      runningUnderARM64Translation: true,
    })
    expect(contradiction).toMatchObject({
      hardwareArch: 'unknown',
      processArch: 'arm64',
      translationStatus: 'unknown',
      macStatus: 'unknown',
      shouldPromptNativeArm64: false,
      expectedUpdateArch: null,
    })

    const missingFlag = resolveRuntimeArchitecture({
      appVersion: '0.1.13',
      platform: 'darwin',
      processArch: 'x64',
      runningUnderARM64Translation: undefined,
    })
    const erroredFlag = resolveRuntimeArchitecture({
      appVersion: '0.1.13',
      platform: 'darwin',
      processArch: 'arm64',
      runningUnderARM64Translation: false,
      runningUnderARM64TranslationError: true,
    })
    for (const item of [missingFlag, erroredFlag]) {
      expect(item.hardwareArch).toBe('unknown')
      expect(item.translationStatus).toBe('unknown')
      expect(item.macStatus).toBe('unknown')
      expect(item.shouldPromptNativeArm64).toBe(false)
      expect(item.expectedUpdateArch).toBeNull()
    }

    const winX64 = resolveRuntimeArchitecture({
      appVersion: '0.1.13',
      platform: 'win32',
      processArch: 'x64',
      isWow64: false,
    })
    expect(winX64).toMatchObject({
      osPlatform: 'win32',
      hardwareArch: 'x64',
      processArch: 'x64',
      translationStatus: 'native',
      macStatus: 'not_mac',
      shouldPromptNativeArm64: false,
      expectedUpdateArch: null,
    })

    const winWow64 = resolveRuntimeArchitecture({
      appVersion: '0.1.13',
      platform: 'win32',
      processArch: 'ia32',
      isWow64: true,
    })
    expect(winWow64).toMatchObject({
      hardwareArch: 'x64',
      processArch: 'ia32',
      translationStatus: 'wow64',
      macStatus: 'not_mac',
      shouldPromptNativeArm64: false,
      expectedUpdateArch: null,
    })

    const linux = resolveRuntimeArchitecture({
      appVersion: '0.1.13',
      platform: 'linux',
      processArch: 'x64',
    })
    expect(linux).toMatchObject({
      hardwareArch: 'x64',
      processArch: 'x64',
      translationStatus: 'native',
      macStatus: 'not_mac',
      shouldPromptNativeArm64: false,
      expectedUpdateArch: null,
    })
  })

  it('官方 Release 下载白名单严格阻断伪造域名、凭据、穿越与非目标资产', async () => {
    expect(isAllowedOfficialReleaseUrl(OPENMIGO_OFFICIAL_RELEASES_URL)).toBe(true)
    expect(isAllowedOfficialReleaseUrl(buildOfficialReleaseTagUrl('0.1.13'))).toBe(true)
    expect(isAllowedOfficialReleaseUrl(buildOfficialMacDmgUrl('0.1.13', 'arm64'))).toBe(true)
    expect(isAllowedOfficialReleaseUrl(buildOfficialMacDmgUrl('0.1.13', 'x64'))).toBe(true)

    for (const bad of [
      'http://github.com/Joshuayang228/openmigo/releases',
      'https://evil.example/Joshuayang228/openmigo/releases',
      'https://user:pass@github.com/Joshuayang228/openmigo/releases',
      'https://github.com/Joshuayang228/openmigo/releases?redirect=https://evil.test',
      'https://github.com/Joshuayang228/openmigo/releases/download/v0.1.13/../../evil.dmg',
      'https://github.com/Joshuayang228/openmigo/releases/download/v0.1.13/OpenMigo_0.1.13_arm64.exe',
      'https://github.com/Joshuayang228/other-repo/releases',
    ]) {
      expect(isAllowedOfficialReleaseUrl(bad), bad).toBe(false)
    }

    const opened: string[] = []
    const okRes = await openOfficialReleaseDownload(
      { target: 'arm64_dmg', version: '0.1.13' },
      { openExternal: async (url) => { opened.push(url) } },
    )
    expect(okRes.ok).toBe(true)
    expect(opened).toEqual([
      'https://github.com/Joshuayang228/openmigo/releases/download/v0.1.13/OpenMigo_0.1.13_arm64.dmg',
    ])

    const failRes = await openOfficialReleaseDownload(
      { target: 'arm64_dmg', version: '0.1.13' },
      { openExternal: async () => { throw new Error('browser unavailable') } },
    )
    expect(failRes.ok).toBe(false)
    expect(failRes.opened).toBe(false)
    expect(failRes.fallbackCopyAvailable).toBe(true)
    expect(failRes.url).toBe('https://github.com/Joshuayang228/openmigo/releases/download/v0.1.13/OpenMigo_0.1.13_arm64.dmg')

    const badInput = await openOfficialReleaseDownload({ target: 'evil_url' })
    expect(badInput.ok).toBe(false)
  })

  it('关闭性能监测时不启动采样即可识别架构，本地报告与 GitHub 草稿分别以枚举标注且不含机器标识', () => {
    const info = getRuntimeArchitectureInfo({
      getAppVersion: () => '0.1.13',
      getPlatform: () => 'darwin',
      getProcessArch: () => 'x64',
      readRunningUnderARM64Translation: () => ({ value: true, error: false }),
      isWindowsWow64: () => false,
    })
    expect(info.hardwareArch).toBe('arm64')
    expect(info.processArch).toBe('x64')
    expect(info.translationStatus).toBe('rosetta2')

    const getProcessMetrics = vi.fn(() => [{ type: 'Browser', cpuPercent: 5, workingSetSizeKiB: 128 * 1024 }])
    const createEventLoopMonitor = vi.fn(() => ({
      enable: vi.fn(),
      disable: vi.fn(),
      reset: vi.fn(),
      percentile: () => 0,
      max: 0,
    }))
    const monitor = new AppHealthMonitor({
      nowMonotonicMs: () => 10_000,
      nowEpochMs: () => 100_000,
      getProcessMetrics,
      getEnvironmentMeta: () => ({
        appVersion: info.appVersion,
        osPlatform: info.osPlatform,
        osRelease: '24.3.0',
        hardwareArch: info.hardwareArch,
        processArch: info.processArch,
        translationStatus: info.translationStatus,
        gpuCompositing: 'unknown',
      }),
      getActiveRoleId: () => 'lin',
      isChatGenerating: () => false,
      isRoleSwitching: () => false,
      createEventLoopMonitor,
    })

    expect(monitor.isEnabled()).toBe(false)
    const summary = monitor.getSummary('last_5m')
    expect(getProcessMetrics).not.toHaveBeenCalled()
    expect(createEventLoopMonitor).not.toHaveBeenCalled()
    expect(summary.monitoringStatus).toBe('disabled')
    expect(summary.bufferStats.sampleCount).toBe(0)
    expect(summary.hardwareArch).toBe('arm64')
    expect(summary.processArch).toBe('x64')
    expect(summary.translationStatus).toBe('rosetta2')

    const toolText = formatAppHealthToolText(summary)
    const perfMarkdown = formatPerformanceFeedbackMarkdown(summary)
    expect(toolText).toContain('硬件架构：arm64')
    expect(toolText).toContain('运行架构：x64')
    expect(toolText).toContain('转译状态：Rosetta 2 转译')
    expect(perfMarkdown).toContain('- **硬件架构**：arm64')
    expect(perfMarkdown).toContain('- **运行架构**：x64')
    expect(perfMarkdown).toContain('- **转译状态**：Rosetta 2 转译')
    expect(Buffer.byteLength(toolText, 'utf8')).toBeLessThanOrEqual(APP_HEALTH_LIMITS.maxToolOutputBytes)

    const generalReport = buildDiagnosticReport({
      appVersion: '0.1.13',
      isPackaged: true,
      platform: 'darwin',
      hardwareArch: 'arm64',
      processArch: 'x64',
      translationStatus: 'rosetta2',
    })
    expect(generalReport).toContain('- **硬件架构**：arm64')
    expect(generalReport).toContain('- **运行架构**：x64')
    expect(generalReport).toContain('- **转译状态**：Rosetta 2 转译')

    const taintedGeneral = buildDiagnosticReport({
      appVersion: '0.1.13',
      platform: 'darwin',
      hardwareArch: 'Apple-M3-Max-SN123456',
      processArch: 'MacBookPro18,2',
      translationStatus: 'custom-device-id-999',
    })
    expect(taintedGeneral).toContain('- **硬件架构**：未知')
    expect(taintedGeneral).toContain('- **运行架构**：未知')
    expect(taintedGeneral).toContain('- **转译状态**：未知')
    expect(taintedGeneral).not.toContain('SN123456')
    expect(taintedGeneral).not.toContain('MacBookPro18,2')
    expect(taintedGeneral).not.toContain('custom-device-id-999')
    expect(isAppSettingKey('macArchPromptDismissedVersion')).toBe(true)
  })
})

describe('electron-updater MacUpdater 双架构清单与实际下载文件/SHA512 保护矩阵', () => {
  const baseUrl = new URL('https://github.com/Joshuayang228/openmigo/releases/download/v0.1.14/')

  function selectWithRealElectronUpdater(yamlText: string, isArm64Mac: boolean): string | null {
    const parsed = parseUpdateInfo(yamlText, 'latest-mac.yml', 'https://github.com/Joshuayang228/openmigo/releases/latest/download/latest-mac.yml')
    const resolved = resolveFiles(parsed, baseUrl)
    const filtered = MacUpdater.filterFilesForArch(resolved, isArm64Mac)
    if (filtered.length === 0) return null
    const selected = findFile(filtered, 'zip', ['pkg', 'dmg'])
    return selected?.info?.url ?? null
  }

  it('实证 electron-updater 原生逻辑在双架构与缺包清单下的选包表现', () => {
    expect(selectWithRealElectronUpdater(DUAL_ARCH_LATEST_MAC_YAML, true)).toBe('OpenMigo_0.1.14_arm64.zip')
    expect(selectWithRealElectronUpdater(DUAL_ARCH_LATEST_MAC_YAML, false)).toBe('OpenMigo_0.1.14_x64.zip')
    // 缺 arm64 时原生逻辑会静默回退到 x64.zip，需由我们的清单核验 + 运行期 executeDownload 守卫共同拦截
    expect(selectWithRealElectronUpdater(X64_ONLY_LATEST_MAC_YAML, true)).toBe('OpenMigo_0.1.14_x64.zip')
  })

  it('零同步子进程：覆盖两类原生 Mac、Rosetta、状态未知、同版本、缺包、缺 SHA512、歧义、钩子缺失与非 Mac 矩阵', () => {
    const dualInfo = parseUpdateInfo(DUAL_ARCH_LATEST_MAC_YAML, 'latest-mac.yml', 'https://example.test/latest-mac.yml') as MinimalUpdateInfo
    const x64OnlyInfo = parseUpdateInfo(X64_ONLY_LATEST_MAC_YAML, 'latest-mac.yml', 'https://example.test/latest-mac.yml') as MinimalUpdateInfo
    const dmgOnlyArm64Info = parseUpdateInfo(ARM64_DMG_PLUS_X64_ZIP_YAML, 'latest-mac.yml', 'https://example.test/latest-mac.yml') as MinimalUpdateInfo

    // 1. 原生 arm64 Mac + 双架构清单 -> 绑定 arm64.zip 与精确 SHA512
    const arm64Ok = evaluateMacUpdateSelection({
      runtimeArch: resolveRuntimeArchitecture({ appVersion: '0.1.13', platform: 'darwin', processArch: 'arm64', runningUnderARM64Translation: false }),
      updateInfo: dualInfo,
      isUpdateAvailable: true,
      hasRuntimeDownloadGuard: true,
    })
    expect(arm64Ok).toMatchObject({
      mode: 'allow_auto_download',
      reason: 'ok',
      targetArch: 'arm64',
      expectedVersion: '0.1.14',
      selectedZipUrl: 'OpenMigo_0.1.14_arm64.zip',
      selectedZipSha512: 'arm64hashvalue==',
    })

    // 2. 原生 Intel Mac + 双架构清单 -> 绑定 x64.zip 与精确 SHA512
    const intelOk = evaluateMacUpdateSelection({
      runtimeArch: resolveRuntimeArchitecture({ appVersion: '0.1.13', platform: 'darwin', processArch: 'x64', runningUnderARM64Translation: false }),
      updateInfo: dualInfo,
      isUpdateAvailable: true,
      hasRuntimeDownloadGuard: true,
    })
    expect(intelOk).toMatchObject({
      mode: 'allow_auto_download',
      reason: 'ok',
      targetArch: 'x64',
      expectedVersion: '0.1.14',
      selectedZipUrl: 'OpenMigo_0.1.14_x64.zip',
      selectedZipSha512: 'x64hashvalue==',
    })

    // 3. Rosetta + 双架构清单 -> 仅允许 arm64.zip 并绑定其 SHA512（运行期由 executeDownload 硬拦截实际文件）
    const rosettaArch = resolveRuntimeArchitecture({ appVersion: '0.1.13', platform: 'darwin', processArch: 'x64', runningUnderARM64Translation: true })
    const rosettaOk = evaluateMacUpdateSelection({
      runtimeArch: rosettaArch,
      updateInfo: dualInfo,
      isUpdateAvailable: true,
      hasRuntimeDownloadGuard: true,
    })
    expect(rosettaOk).toMatchObject({
      mode: 'allow_auto_download',
      reason: 'ok',
      targetArch: 'arm64',
      expectedVersion: '0.1.14',
      selectedZipUrl: 'OpenMigo_0.1.14_arm64.zip',
      selectedZipSha512: 'arm64hashvalue==',
    })

    // 4. Rosetta + 缺 arm64 ZIP（仅 x64 ZIP，或 arm64 DMG + x64 ZIP）-> 阻断自动下载
    expect(evaluateMacUpdateSelection({
      runtimeArch: rosettaArch,
      updateInfo: x64OnlyInfo,
      isUpdateAvailable: true,
      hasRuntimeDownloadGuard: true,
    })).toMatchObject({ mode: 'require_manual_download', reason: 'missing_target_zip', targetArch: 'arm64' })

    expect(evaluateMacUpdateSelection({
      runtimeArch: rosettaArch,
      updateInfo: dmgOnlyArm64Info,
      isUpdateAvailable: true,
      hasRuntimeDownloadGuard: true,
    })).toMatchObject({ mode: 'require_manual_download', reason: 'missing_target_zip', targetArch: 'arm64' })

    // 5. 状态未知 -> 阻断自动下载并提供官方 Release 页面
    expect(evaluateMacUpdateSelection({
      runtimeArch: resolveRuntimeArchitecture({ appVersion: '0.1.13', platform: 'darwin', processArch: 'x64', runningUnderARM64TranslationError: true }),
      updateInfo: dualInfo,
      isUpdateAvailable: true,
      hasRuntimeDownloadGuard: true,
    })).toMatchObject({
      mode: 'require_manual_download',
      reason: 'arch_unknown',
      targetArch: null,
      manualDownloadUrl: 'https://github.com/Joshuayang228/openmigo/releases/tag/v0.1.14',
    })

    // 6. 同版本（isUpdateAvailable=false）在 Rosetta 下返回同版本 arm64 DMG 手动链接
    expect(evaluateMacUpdateSelection({
      runtimeArch: rosettaArch,
      updateInfo: { version: '0.1.13', files: [] },
      isUpdateAvailable: false,
      hasRuntimeDownloadGuard: true,
    })).toMatchObject({
      mode: 'require_manual_download',
      reason: 'same_version',
      targetArch: 'arm64',
      manualDownloadUrl: 'https://github.com/Joshuayang228/openmigo/releases/download/v0.1.13/OpenMigo_0.1.13_arm64.dmg',
    })

    // 7. 运行期钩子不可用 -> fail-closed
    expect(evaluateMacUpdateSelection({
      runtimeArch: rosettaArch,
      updateInfo: dualInfo,
      isUpdateAvailable: true,
      hasRuntimeDownloadGuard: false,
    })).toMatchObject({ mode: 'require_manual_download', reason: 'updater_hook_unavailable' })

    // 8. 歧义文件名或缺少 SHA512 -> 阻断
    expect(classifyMacArtifactArch('OpenMigo_0.1.14_arm64_x64.zip')).toBe('ambiguous')
    expect(evaluateMacUpdateSelection({
      runtimeArch: rosettaArch,
      updateInfo: { version: '0.1.14', files: [{ url: 'OpenMigo_0.1.14_arm64.zip' }] },
      isUpdateAvailable: true,
      hasRuntimeDownloadGuard: true,
    })).toMatchObject({ mode: 'require_manual_download', reason: 'ambiguous_manifest' })

    // 9. 非 Mac（Windows）透传既有更新策略，不改 Windows 行为
    expect(evaluateMacUpdateSelection({
      runtimeArch: resolveRuntimeArchitecture({ appVersion: '0.1.13', platform: 'win32', processArch: 'x64' }),
      updateInfo: { version: '0.1.14', files: [{ url: 'OpenMigo_0.1.14_x64.exe', sha512: 'winhash==' }] },
      isUpdateAvailable: true,
      hasRuntimeDownloadGuard: false,
    })).toMatchObject({ mode: 'passthrough_non_mac', reason: 'non_mac', targetArch: null })
  })

  it('运行期 executeDownload 守卫严格比对目标文件、精确 SHA512 与清单绑定，杜绝切换清单串用并保留 Windows 透传', async () => {
    const rosettaArch = resolveRuntimeArchitecture({
      appVersion: '0.1.13',
      platform: 'darwin',
      processArch: 'x64',
      runningUnderARM64Translation: true,
    })
    const v14Info = parseUpdateInfo(DUAL_ARCH_LATEST_MAC_YAML, 'latest-mac.yml', 'https://example.test/latest-mac.yml') as MinimalUpdateInfo
    const v15Info = parseUpdateInfo(DUAL_ARCH_V15_LATEST_MAC_YAML, 'latest-mac.yml', 'https://example.test/latest-mac.yml') as MinimalUpdateInfo

    let activeInfo: MinimalUpdateInfo | null = v14Info
    let activeDecision = evaluateMacUpdateSelection({
      runtimeArch: rosettaArch,
      updateInfo: v14Info,
      isUpdateAvailable: true,
      hasRuntimeDownloadGuard: true,
    })
    expect(activeDecision.mode).toBe('allow_auto_download')

    const downloadedUrls: string[] = []
    let shouldFailDownload = false
    const fakeUpdater: GuardableUpdaterLike = {
      checkForUpdates: async () => null,
      downloadUpdate: async () => [],
      executeDownload: async (taskOptions: ExecuteDownloadTaskLike) => {
        if (shouldFailDownload) throw new Error('network_timeout')
        downloadedUrls.push(taskOptions.fileInfo?.info.url ?? '')
        return ['/tmp/downloaded.zip']
      },
    }

    const guard = installMacExecuteDownloadGuard(fakeUpdater, {
      getRuntimeArch: () => rosettaArch,
      getActiveDecision: () => activeDecision,
      getActiveUpdateInfo: () => activeInfo,
    })
    expect(guard.installed).toBe(true)

    // 1. 错选 x64.zip -> 拦截
    await expect(
      fakeUpdater.executeDownload!({
        fileExtension: 'zip',
        fileInfo: {
          url: new URL('https://github.com/Joshuayang228/openmigo/releases/download/v0.1.14/OpenMigo_0.1.14_x64.zip'),
          info: { url: 'OpenMigo_0.1.14_x64.zip', sha512: 'x64hashvalue==' },
        },
        downloadUpdateOptions: { updateInfoAndProvider: { info: v14Info } },
      }),
    ).rejects.toThrow(MacUpdateArchGuardError)
    expect(downloadedUrls).toEqual([])

    // 2. 同文件名但 SHA512 被篡改/与选定 ZIP 不符 -> 必须拦截！
    await expect(
      fakeUpdater.executeDownload!({
        fileExtension: 'zip',
        fileInfo: {
          url: new URL('https://github.com/Joshuayang228/openmigo/releases/download/v0.1.14/OpenMigo_0.1.14_arm64.zip'),
          info: { url: 'OpenMigo_0.1.14_arm64.zip', sha512: 'tamperedhash==' },
        },
        downloadUpdateOptions: { updateInfoAndProvider: { info: v14Info } },
      }),
    ).rejects.toThrow(MacUpdateArchGuardError)
    expect(downloadedUrls).toEqual([])

    // 3. 缺少 SHA512、info/url 错位、非法百分号编码 -> 全部拦截
    expect(() => assertActualMacDownloadFileMatches({
      fileExtension: 'zip',
      fileInfo: {
        url: new URL('https://github.com/Joshuayang228/openmigo/releases/download/v0.1.14/OpenMigo_0.1.14_arm64.zip'),
        info: { url: 'OpenMigo_0.1.14_arm64.zip' },
      },
    }, activeDecision)).toThrow(MacUpdateArchGuardError)

    expect(() => assertActualMacDownloadFileMatches({
      fileExtension: 'zip',
      fileInfo: {
        url: new URL('https://github.com/Joshuayang228/openmigo/releases/download/v0.1.14/OtherApp_0.1.14_arm64.zip'),
        info: { url: 'OpenMigo_0.1.14_arm64.zip', sha512: 'arm64hashvalue==' },
      },
    }, activeDecision)).toThrow(MacUpdateArchGuardError)

    expect(() => assertActualMacDownloadFileMatches({
      fileExtension: 'zip',
      fileInfo: {
        url: { pathname: '/%E0%A4%A/OpenMigo_0.1.14_arm64.zip' },
        info: { url: 'OpenMigo_0.1.14_arm64.zip', sha512: 'arm64hashvalue==' },
      },
    }, activeDecision)).toThrow(MacUpdateArchGuardError)

    // 4. 切换清单（v0.1.14 已核验，但实际下载传入 v0.1.15 清单或复用了旧清单对象）-> 阻断串用
    await expect(
      fakeUpdater.executeDownload!({
        fileExtension: 'zip',
        fileInfo: {
          url: new URL('https://github.com/Joshuayang228/openmigo/releases/download/v0.1.14/OpenMigo_0.1.14_arm64.zip'),
          info: { url: 'OpenMigo_0.1.14_arm64.zip', sha512: 'arm64hashvalue==' },
        },
        downloadUpdateOptions: { updateInfoAndProvider: { info: v15Info } },
      }),
    ).rejects.toThrow(MacUpdateArchGuardError)

    // 5. 重复检查切换到 v0.1.15 后，使用 v0.1.14 的旧 fileInfo 也必须被拦截，v0.1.15 新包正常放行
    activeInfo = v15Info
    activeDecision = evaluateMacUpdateSelection({
      runtimeArch: rosettaArch,
      updateInfo: v15Info,
      isUpdateAvailable: true,
      hasRuntimeDownloadGuard: true,
    })
    await expect(
      fakeUpdater.executeDownload!({
        fileExtension: 'zip',
        fileInfo: {
          url: new URL('https://github.com/Joshuayang228/openmigo/releases/download/v0.1.14/OpenMigo_0.1.14_arm64.zip'),
          info: { url: 'OpenMigo_0.1.14_arm64.zip', sha512: 'arm64hashvalue==' },
        },
        downloadUpdateOptions: { updateInfoAndProvider: { info: v14Info } },
      }),
    ).rejects.toThrow(MacUpdateArchGuardError)

    const okFiles = await fakeUpdater.executeDownload!({
      fileExtension: 'zip',
      fileInfo: {
        url: new URL('https://github.com/Joshuayang228/openmigo/releases/download/v0.1.15/OpenMigo_0.1.15_arm64.zip'),
        info: { url: 'OpenMigo_0.1.15_arm64.zip', sha512: 'arm64hashv15==' },
      },
      downloadUpdateOptions: { updateInfoAndProvider: { info: v15Info } },
    })
    expect(okFiles).toEqual(['/tmp/downloaded.zip'])
    expect(downloadedUrls).toEqual(['OpenMigo_0.1.15_arm64.zip'])

    // 6. 下载失败路径如实上抛，不静默吞错
    shouldFailDownload = true
    await expect(
      fakeUpdater.executeDownload!({
        fileExtension: 'zip',
        fileInfo: {
          url: new URL('https://github.com/Joshuayang228/openmigo/releases/download/v0.1.15/OpenMigo_0.1.15_arm64.zip'),
          info: { url: 'OpenMigo_0.1.15_arm64.zip', sha512: 'arm64hashv15==' },
        },
        downloadUpdateOptions: { updateInfoAndProvider: { info: v15Info } },
      }),
    ).rejects.toThrow('network_timeout')

    // 7. Windows 平台不安装 Mac 拦截钩子，完全保留原方法引用
    const winArch = resolveRuntimeArchitecture({ appVersion: '0.1.13', platform: 'win32', processArch: 'x64' })
    const originalWinExecute = vi.fn(async () => ['C:\\temp\\OpenMigo_0.1.14_x64.exe'])
    const winUpdater: GuardableUpdaterLike = {
      checkForUpdates: async () => null,
      downloadUpdate: async () => [],
      executeDownload: originalWinExecute,
    }
    const winGuard = installMacExecuteDownloadGuard(winUpdater, {
      getRuntimeArch: () => winArch,
      getActiveDecision: () => null,
    })
    expect(winGuard.installed).toBe(false)
    expect(winUpdater.executeDownload).toBe(originalWinExecute)
  })

  it('真实 MacUpdater.prototype.doDownloadUpdate 经由 installMacExecuteDownloadGuard 拦截错选的 x64 ZIP，零实际下载', async () => {
    expect(typeof MacUpdater.prototype.executeDownload).toBe('function')
    expect(typeof MacUpdater.prototype.doDownloadUpdate).toBe('function')

    const rosettaArch = resolveRuntimeArchitecture({
      appVersion: '0.1.13',
      platform: 'darwin',
      processArch: 'x64',
      runningUnderARM64Translation: true,
    })
    const dualInfo = parseUpdateInfo(DUAL_ARCH_LATEST_MAC_YAML, 'latest-mac.yml', 'https://example.test/latest-mac.yml') as MinimalUpdateInfo
    const allowArm64Decision = evaluateMacUpdateSelection({
      runtimeArch: rosettaArch,
      updateInfo: dualInfo,
      isUpdateAvailable: true,
      hasRuntimeDownloadGuard: true,
    })

    const reachedBaseExecute: string[] = []
    const realShapeUpdater = Object.create(MacUpdater.prototype) as Record<string, unknown>
    realShapeUpdater._logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }
    realShapeUpdater.executeDownload = vi.fn(async (taskOptions: ExecuteDownloadTaskLike) => {
      reachedBaseExecute.push(taskOptions.fileInfo?.info.url ?? '')
      return ['/tmp/ok.zip']
    })

    const guard = installMacExecuteDownloadGuard(realShapeUpdater as unknown as GuardableUpdaterLike, {
      getRuntimeArch: () => rosettaArch,
      getActiveDecision: () => allowArm64Decision,
      getActiveUpdateInfo: () => dualInfo,
    })
    expect(guard.installed).toBe(true)

    // 场景 A：MacUpdater.doDownloadUpdate 在运行期实际选出 x64.zip（例如 Rosetta 下 sysctl 失败或回退 x64 清单）
    // -> 运行期 executeDownload 守卫必须在底层下载执行前拦截！
    const x64OnlyInfo = parseUpdateInfo(X64_ONLY_LATEST_MAC_YAML, 'latest-mac.yml', 'https://example.test/latest-mac.yml')
    await expect(
      MacUpdater.prototype.doDownloadUpdate.call(realShapeUpdater, {
        updateInfoAndProvider: {
          info: x64OnlyInfo,
          provider: {
            resolveFiles: (info: MinimalUpdateInfo) => resolveFiles(info, baseUrl),
          },
        },
        requestHeaders: {},
        cancellationToken: {},
        disableDifferentialDownload: true,
      }),
    ).rejects.toThrow(MacUpdateArchGuardError)
    expect(reachedBaseExecute).toEqual([])
  })
})
