/**
 * 正式应用启动 Mac 原生版轻提示宿主。
 *
 * 背景：Apple Silicon 用户误装 Intel（x64）包在 Rosetta 2 下运行时，同版本不会触发自动更新事件；
 *       需要在首屏就绪后展示非阻塞轻提示，且满足：同版本关闭后重启不再打扰、与更新提示互斥、
 *       关闭监测无需采样即可识别、仅在用户点击后打开固定官方 Release 下载地址。
 * 设计意图：复用单源展示组件 `MacArchStartupBanner`，通过 `updater.getRuntimeArch()` 与
 *           `settings.get()` 加载真实架构与持久关闭版本，并订阅 `updater-prompt-coordination`
 *           与 `updater.onAvailable` 自动让位给更新弹窗。
 * 关键约束：
 * - 非 macOS、原生 arm64、原生 Intel、状态未知或读取失败一律静默不渲染。
 * - 不直接调用 `window.open`，仅通过主进程白名单通道 `updater.openManualDownload` 打开官方地址。
 */

import { useCallback, useEffect, useState } from 'react'
import { LAYOUT_CLASSES } from '../../shared/content-layout'
import {
  OPENMIGO_OFFICIAL_RELEASES_URL,
  type RuntimeArchitectureInfo,
} from '../../shared/mac-architecture'
import {
  MacArchStartupBanner,
  type MacArchActionFeedback,
} from './MacArchStartupBanner'
import {
  isUpdatePromptActive,
  subscribeUpdatePromptActive,
} from './updater-prompt-coordination'

export interface MacArchStartupHostProps {
  /** 仅在首屏主视图就绪且无遮挡态（如冷启引导或全屏设置）时显示。 */
  visible: boolean
}

export function MacArchStartupHost({ visible }: MacArchStartupHostProps) {
  const [archInfo, setArchInfo] = useState<RuntimeArchitectureInfo | null>(null)
  const [dismissedVersion, setDismissedVersion] = useState<string>('')
  const [loaded, setLoaded] = useState(false)
  const [updateActive, setUpdateActive] = useState<boolean>(() => isUpdatePromptActive())
  const [showSteps, setShowSteps] = useState(false)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<MacArchActionFeedback | null>(null)

  useEffect(() => {
    let cancelled = false
    const api = typeof window !== 'undefined' ? window.electronAPI : undefined
    const getArch = api?.updater?.getRuntimeArch
    if (!getArch) return

    const loadInitial = async () => {
      try {
        const arch = await getArch()
        // 设置读取还会装配模型配置。只有确认需要换包时才查关闭记录，卸载后不再发起 IPC。
        if (cancelled || arch?.osPlatform !== 'darwin' || !arch.shouldPromptNativeArm64) return
        const settingsData = await api?.settings?.get?.()
        if (cancelled) return
        setArchInfo(arch ?? null)
        const storedDismissed = settingsData && typeof settingsData.macArchPromptDismissedVersion === 'string'
          ? settingsData.macArchPromptDismissedVersion.trim()
          : ''
        setDismissedVersion(storedDismissed)
      } catch {
        if (!cancelled) setArchInfo(null)
      } finally {
        if (!cancelled) setLoaded(true)
      }
    }

    queueMicrotask(() => {
      if (!cancelled) void loadInitial()
    })

    const offCoord = subscribeUpdatePromptActive((active) => {
      if (!cancelled) setUpdateActive(active)
    })
    const offAvailable = api?.updater?.onAvailable?.(() => {
      if (!cancelled) setUpdateActive(true)
    })

    return () => {
      cancelled = true
      offCoord()
      offAvailable?.()
    }
  }, [])

  const handleDownloadArm64 = useCallback(async () => {
    if (!archInfo) return
    const openManual = window.electronAPI?.updater?.openManualDownload
    const fallbackUrl = archInfo.sameVersionArm64DmgUrl ?? archInfo.sameVersionReleasePageUrl ?? OPENMIGO_OFFICIAL_RELEASES_URL
    if (!openManual) {
      setFeedback({
        tone: 'danger',
        text: '当前环境无法直接打开官方下载地址，请复制下方固定官方链接后在浏览器手动下载。',
        url: fallbackUrl,
      })
      return
    }
    setBusy(true)
    setFeedback(null)
    try {
      const result = await openManual({
        target: 'arm64_dmg',
        version: archInfo.appVersion !== 'unknown' ? archInfo.appVersion : undefined,
      })
      if (result.ok) {
        setFeedback({
          tone: 'success',
          text: '已在系统浏览器打开官方 Apple 芯片安装包下载，请下载后按「替换说明」手动替换应用。',
          url: result.url ?? fallbackUrl,
        })
      } else {
        setFeedback({
          tone: 'danger',
          text: result.message || '无法拉起系统浏览器打开官方下载地址，可复制下方官方链接手动下载。',
          url: result.url ?? fallbackUrl,
        })
      }
    } catch {
      setFeedback({
        tone: 'danger',
        text: '无法拉起系统浏览器打开官方下载地址，可复制下方官方链接手动下载。',
        url: fallbackUrl,
      })
    } finally {
      setBusy(false)
    }
  }, [archInfo])

  const handleDismissForVersion = useCallback(() => {
    if (!archInfo) return
    const targetVersion = archInfo.appVersion
    setDismissedVersion(targetVersion)
    setFeedback(null)
    if (targetVersion !== 'unknown') {
      void window.electronAPI?.settings?.set?.('macArchPromptDismissedVersion', targetVersion).catch(() => {
        // 持久化失败时当前运行期仍保持关闭，不反复弹窗打扰
      })
    }
  }, [archInfo])

  const handleCopyFallbackUrl = useCallback((url: string) => {
    if (!navigator.clipboard?.writeText) {
      setFeedback({ tone: 'warning', text: '无法写入剪贴板，请手动选中复制下方官方链接。', url })
      return
    }
    void navigator.clipboard.writeText(url).then(
      () => setFeedback({ tone: 'success', text: '已复制官方下载链接，请粘贴到浏览器打开。', url }),
      () => setFeedback({ tone: 'warning', text: '无法写入剪贴板，请手动选中复制下方官方链接。', url }),
    )
  }, [])

  if (!visible || !loaded || !archInfo) return null
  if (archInfo.osPlatform !== 'darwin' || !archInfo.shouldPromptNativeArm64) return null
  if (updateActive) return null
  if (archInfo.appVersion !== 'unknown' && dismissedVersion === archInfo.appVersion) return null

  return (
    <div
      className={`relative z-[var(--z-floating)] shrink-0 ${LAYOUT_CLASSES.gutter} pt-14`}
      data-testid="mac-arch-startup-host"
    >
      <div className="mx-auto w-full" style={{ maxWidth: 'var(--layout-width)' }}>
        <MacArchStartupBanner
          busy={busy}
          showSteps={showSteps}
          feedback={feedback}
          onDownloadArm64={() => { void handleDownloadArm64() }}
          onToggleSteps={() => setShowSteps((prev) => !prev)}
          onDismissForVersion={handleDismissForVersion}
          onCopyFallbackUrl={handleCopyFallbackUrl}
        />
      </div>
    </div>
  )
}
