/**
 * 主进程统一运行时架构识别与受控官方下载入口服务（零采样、不依赖性能监测开关）。
 *
 * 背景：此前仅 app-health 内部服务读取 `app.runningUnderARM64Translation`，且缺少硬件架构推导与统一查询入口；
 *       施工合同要求关闭性能监测时无需启动采样即可识别架构，且外链只能在用户明确点击后打开固定官方 Release 地址。
 * 设计意图：把 Electron 宿主读取封装为可注入测试替身的单源模块，供自动更新守卫、app-health 诊断、
 *           Debug 系统快照与受控 IPC 处理器共同消费。
 * 关键约束：
 * - 读取 `app.runningUnderARM64Translation` 必须防异常并检查布尔类型，缺失或异常一律交由 `resolveRuntimeArchitecture` 归为未知。
 * - 不采集任何设备序列号、主机名或 CPU 型号字符串。
 * - 绝不启动任何定时器、采样器或后台网络请求。
 */

import { app, shell } from 'electron'
import {
  isAllowedOfficialReleaseUrl,
  openOfficialReleaseInputSchema,
  resolveOfficialReleaseTargetUrl,
  resolveRuntimeArchitecture,
  type OpenOfficialReleaseResult,
  type RuntimeArchitectureInfo,
} from '../../../src/shared/mac-architecture'

export interface RuntimeArchitectureHostReader {
  getAppVersion: () => unknown
  getPlatform: () => unknown
  getProcessArch: () => unknown
  readRunningUnderARM64Translation: () => { value?: unknown; error: boolean }
  isWindowsWow64: () => boolean
}

function createElectronRuntimeArchitectureReader(): RuntimeArchitectureHostReader {
  return {
    getAppVersion: () => {
      try {
        return app.getVersion()
      } catch {
        return 'unknown'
      }
    },
    getPlatform: () => process.platform,
    getProcessArch: () => process.arch,
    readRunningUnderARM64Translation: () => {
      try {
        if (!app || typeof app !== 'object' || !('runningUnderARM64Translation' in app)) {
          return { value: undefined, error: true }
        }
        const raw = app.runningUnderARM64Translation
        if (typeof raw !== 'boolean') {
          return { value: undefined, error: true }
        }
        return { value: raw, error: false }
      } catch {
        return { value: undefined, error: true }
      }
    },
    isWindowsWow64: () => process.platform === 'win32' && process.arch === 'ia32' && Boolean(process.env.PROCESSOR_ARCHITEW6432),
  }
}

/** 读取当前主进程运行时架构事实（纯只读、零采样、可安全依赖注入测试）。 */
export function getRuntimeArchitectureInfo(
  reader: RuntimeArchitectureHostReader = createElectronRuntimeArchitectureReader(),
): RuntimeArchitectureInfo {
  const translationRead = reader.readRunningUnderARM64Translation()
  return resolveRuntimeArchitecture({
    appVersion: reader.getAppVersion(),
    platform: reader.getPlatform(),
    processArch: reader.getProcessArch(),
    runningUnderARM64Translation: translationRead.value,
    runningUnderARM64TranslationError: translationRead.error,
    isWow64: reader.isWindowsWow64(),
  })
}

/**
 * 在用户明确点击后打开固定的 OpenMigo 官方 GitHub Release 下载链接。
 *
 * 背景：渲染进程不得自由传入外部 URL；即使在架构未知或自动更新被拦截时，用户也必须能直达官方手动下载入口。
 * 设计意图：先用严格 Zod 校验目标枚举，再由主进程构造并复验官方白名单 URL 后交给 `shell.openExternal`。
 * 关键约束：绝不绕过 macOS 签名校验或自动覆盖应用，打开失败返回明确文案并允许用户手动复制链接。
 */
export async function openOfficialReleaseDownload(
  rawInput: unknown,
  deps?: {
    getAppVersion?: () => unknown
    openExternal?: (url: string) => Promise<void>
  },
): Promise<OpenOfficialReleaseResult> {
  const parsed = openOfficialReleaseInputSchema.safeParse(rawInput)
  if (!parsed.success) {
    return {
      ok: false,
      opened: false,
      url: null,
      message: '下载目标参数无效，请前往 OpenMigo 官方 GitHub Releases 页面手动选择安装包。',
      fallbackCopyAvailable: false,
    }
  }

  const version = parsed.data.version ?? (deps?.getAppVersion ? deps.getAppVersion() : (() => {
    try {
      return app.getVersion()
    } catch {
      return 'unknown'
    }
  })())

  const url = resolveOfficialReleaseTargetUrl(parsed.data.target, version)
  if (!isAllowedOfficialReleaseUrl(url)) {
    return {
      ok: false,
      opened: false,
      url: null,
      message: '下载地址未通过官方白名单校验，已阻止打开。',
      fallbackCopyAvailable: false,
    }
  }

  const openExternal = deps?.openExternal ?? ((targetUrl: string) => shell.openExternal(targetUrl))
  try {
    await openExternal(url)
    return {
      ok: true,
      opened: true,
      url,
      message: '已在系统浏览器打开 OpenMigo 官方下载页面。',
      fallbackCopyAvailable: true,
    }
  } catch {
    return {
      ok: false,
      opened: false,
      url,
      message: '无法拉起系统浏览器打开官方下载地址，可复制链接后在浏览器手动下载。',
      fallbackCopyAvailable: true,
    }
  }
}
