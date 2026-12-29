import { useEffect, useRef, useState } from 'react'
import { ChevronRight, Download, ExternalLink, LoaderCircle, RefreshCw, Sparkles } from 'lucide-react'
import {
  buildOfficialMacDmgUrl,
  buildOfficialReleaseTagUrl,
  OPENMIGO_OFFICIAL_RELEASES_URL,
  type MacUpdateGuardReason,
  type MacUpdateTargetArch,
  type ManualDownloadTarget,
  type RuntimeArchitectureInfo,
} from '../shared/mac-architecture'
import { ActionButton } from './foundation/ActionButton'
import { InlineNotice } from './foundation/InlineNotice'
import { ModalShell } from './foundation/ModalShell'
import {
  MacArchFeedbackNotice,
  MacArchManualStepsPanel,
  type MacArchActionFeedback,
} from './updater/MacArchStartupBanner'
import { setUpdatePromptActive } from './updater/updater-prompt-coordination'

type UpdateModalPhase = 'available' | 'manual-only' | 'downloading' | 'downloaded' | 'error'

interface UpdateModalState {
  phase: UpdateModalPhase
  version: string
  releaseNotesText: string
  percent: number
  errorMessage?: string
  manualDownloadOnly: boolean
  manualDownloadUrl?: string
  manualReleasePageUrl?: string
  targetArch?: MacUpdateTargetArch | null
  guardReason?: MacUpdateGuardReason
  guardMessage?: string
}

/**
 * 根据目标架构解析主进程受控手动下载目标枚举（绝不信任任意外链）。
 */
export function resolveUpdaterManualTarget(targetArch?: MacUpdateTargetArch | null): ManualDownloadTarget {
  if (targetArch === 'arm64') return 'arm64_dmg'
  if (targetArch === 'x64') return 'x64_dmg'
  return 'release_page'
}

/**
 * 清洗自动更新下载异常为用户可读中文提示，绝不透传堆栈、内部路径或原始 IPC 前缀。
 */
export function formatUpdaterDownloadError(err: unknown, fallback = '下载更新失败，请检查网络后重试。'): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  const stripped = raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim()
  if (
    stripped
    && stripped.length <= 160
    && /[\u4e00-\u9fa5]/.test(stripped)
    && !/(?:stack|at\s+\S+\.(?:ts|js)|\/Users\/|C:\\|SELECT\s+)/i.test(stripped)
  ) {
    return stripped
  }
  return fallback
}

/**
 * 将 GitHub Release / electron-updater 返回的更新说明清洗为安全纯文本。
 *
 * 背景：electron-updater 的 `releaseNotes` 可能是 HTML 字符串或版本数组，直接注入 DOM 存在 XSS 风险。
 * 设计意图：剥离 HTML 标签、解码常见实体并规整空行，仅以纯文本安全展示更新摘要。
 * 关键约束：绝不使用 `dangerouslySetInnerHTML`，超长内容截断在 1500 字以内保持弹窗可读。
 */
export function formatReleaseNotesText(raw: unknown): string {
  let text = ''
  if (typeof raw === 'string') {
    text = raw
  } else if (Array.isArray(raw)) {
    text = raw
      .map((entry) => {
        if (typeof entry === 'string') return entry
        if (entry && typeof entry === 'object' && 'note' in entry && typeof entry.note === 'string') {
          return entry.note
        }
        return ''
      })
      .filter(Boolean)
      .join('\n\n')
  }
  if (!text.trim()) return ''
  const cleaned = text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|h[1-6]|ul|ol)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return cleaned.length > 1500 ? `${cleaned.slice(0, 1500)}…` : cleaned
}

/**
 * 全局应用更新模态弹窗宿主。
 *
 * 背景：主进程启动 3 秒后会自动检查更新并推送 `updater:available`；在 macOS 下还承载架构选包保护的
 *       手动下载回退与 Rosetta 提示合并互斥，避免与启动架构轻提示双弹叠加。
 * 设计意图：挂载于应用根部，复用 Foundation `ModalShell` 与 `ActionButton` 完整承接「发现新版本 →
 *           下载进度 / 手动回退 → 重启安装」闭环；非 Mac 平台行为完全不变。
 * 关键约束：同一次应用运行内用户点击「稍后再说」的版本不再重复打扰；弹窗活跃时通过
 *           `setUpdatePromptActive` 通知启动架构轻提示让位；所有外链均走受控 `updater.openManualDownload`。
 */
export function AppUpdateModalHost() {
  const [state, setState] = useState<UpdateModalState | null>(null)
  const [open, setOpen] = useState(false)
  const [runtimeArch, setRuntimeArch] = useState<RuntimeArchitectureInfo | null>(null)
  const [showManualSteps, setShowManualSteps] = useState(false)
  const [manualBusy, setManualBusy] = useState(false)
  const [manualFeedback, setManualFeedback] = useState<MacArchActionFeedback | null>(null)
  const dismissedVersionRef = useRef<string | null>(null)

  useEffect(() => {
    const updater = typeof window !== 'undefined' ? window.electronAPI?.updater : undefined
    if (!updater) return

    let cancelled = false
    void updater.getRuntimeArch?.().then((info) => {
      if (!cancelled && info) setRuntimeArch(info)
    }).catch(() => {})

    const offAvailable = updater.onAvailable?.((info) => {
      const version = String(info?.version || '').trim()
      if (!version) return
      const releaseNotesText = formatReleaseNotesText(info?.releaseNotes)
      const manualDownloadOnly = info?.manualDownloadOnly === true
      setManualFeedback(null)
      setShowManualSteps(false)
      setState((prev) => {
        if (prev && (prev.phase === 'downloading' || prev.phase === 'downloaded') && prev.version === version) {
          return prev
        }
        return {
          phase: manualDownloadOnly ? 'manual-only' : 'available',
          version,
          releaseNotesText,
          percent: 0,
          manualDownloadOnly,
          manualDownloadUrl: info?.manualDownloadUrl,
          manualReleasePageUrl: info?.manualReleasePageUrl,
          targetArch: info?.targetArch ?? null,
          guardReason: info?.guardReason,
          guardMessage: info?.guardMessage,
        }
      })
      if (dismissedVersionRef.current !== version) {
        setOpen(true)
      }
    })

    const offProgress = updater.onProgress?.((info) => {
      const percent = Math.max(0, Math.min(100, Math.round(Number(info?.percent) || 0)))
      setState((prev) => (prev ? { ...prev, phase: 'downloading', percent } : prev))
    })

    const offDownloaded = updater.onDownloaded?.((info) => {
      const version = String(info?.version || '').trim()
      setState((prev) => ({
        phase: 'downloaded',
        version: version || prev?.version || '',
        releaseNotesText: prev?.releaseNotesText || '',
        percent: 100,
        manualDownloadOnly: false,
        manualDownloadUrl: prev?.manualDownloadUrl,
        manualReleasePageUrl: prev?.manualReleasePageUrl,
        targetArch: prev?.targetArch ?? null,
      }))
      setOpen(true)
    })

    return () => {
      cancelled = true
      offAvailable?.()
      offProgress?.()
      offDownloaded?.()
      setUpdatePromptActive(false)
    }
  }, [])

  // 只要本运行期已收到新版本更新（已合并 Rosetta 引导），即保持互斥让位；关闭更新弹窗后不再反弹出重复启动轻提示
  useEffect(() => {
    setUpdatePromptActive(Boolean(state))
  }, [state])

  if (!state || !open) return null

  const isMac = runtimeArch?.osPlatform === 'darwin'
    || state.manualDownloadOnly
    || state.targetArch === 'arm64'
    || state.targetArch === 'x64'
  const isRosetta = runtimeArch?.shouldPromptNativeArm64 === true
  const resolvedTargetArch = state.targetArch ?? (isMac ? runtimeArch?.expectedUpdateArch ?? null : null)
  const resolvedManualTarget = resolveUpdaterManualTarget(resolvedTargetArch)
  const fallbackManualUrl = state.manualDownloadUrl
    ?? (resolvedTargetArch ? buildOfficialMacDmgUrl(state.version, resolvedTargetArch) : null)
    ?? state.manualReleasePageUrl
    ?? buildOfficialReleaseTagUrl(state.version)
    ?? OPENMIGO_OFFICIAL_RELEASES_URL

  const handleDismiss = () => {
    if (state.phase === 'available' || state.phase === 'manual-only' || state.phase === 'error') {
      dismissedVersionRef.current = state.version
    }
    setOpen(false)
  }

  const handleDownload = async () => {
    const updater = window.electronAPI?.updater
    if (!updater) return
    setManualFeedback(null)
    setState((prev) => (prev ? { ...prev, phase: 'downloading', percent: 0, errorMessage: undefined } : prev))
    try {
      await updater.download()
    } catch (err) {
      const message = formatUpdaterDownloadError(err, '下载更新失败，请检查网络后重试。')
      setState((prev) => (prev ? { ...prev, phase: 'error', errorMessage: message } : prev))
    }
  }

  const handleManualDownload = async () => {
    const openManual = window.electronAPI?.updater?.openManualDownload
    if (!openManual) {
      setManualFeedback({
        tone: 'danger',
        text: '当前环境无法拉起系统浏览器，请复制下方官方链接后手动下载安装包。',
        url: fallbackManualUrl,
      })
      return
    }
    setManualBusy(true)
    setManualFeedback(null)
    try {
      const result = await openManual({ target: resolvedManualTarget, version: state.version })
      if (result.ok) {
        setManualFeedback({
          tone: 'success',
          text: '已在系统浏览器打开官方 Release 下载地址，请下载完成后手动替换应用。',
          url: result.url ?? fallbackManualUrl,
        })
      } else {
        setManualFeedback({
          tone: 'danger',
          text: result.message || '无法拉起系统浏览器打开官方下载地址，可复制下方官方链接手动下载。',
          url: result.url ?? fallbackManualUrl,
        })
      }
    } catch {
      setManualFeedback({
        tone: 'danger',
        text: '无法拉起系统浏览器打开官方下载地址，可复制下方官方链接手动下载。',
        url: fallbackManualUrl,
      })
    } finally {
      setManualBusy(false)
    }
  }

  const handleCopyManualUrl = (url: string) => {
    if (!navigator.clipboard?.writeText) {
      setManualFeedback({ tone: 'warning', text: '无法写入剪贴板，请手动选中复制下方官方链接。', url })
      return
    }
    void navigator.clipboard.writeText(url).then(
      () => setManualFeedback({ tone: 'success', text: '已复制官方下载链接，请粘贴到浏览器打开。', url }),
      () => setManualFeedback({ tone: 'warning', text: '无法写入剪贴板，请手动选中复制下方官方链接。', url }),
    )
  }

  const handleInstall = () => {
    void window.electronAPI?.updater?.install()
  }

  const title = state.phase === 'downloaded'
    ? `新版本 v${state.version} 已准备就绪`
    : `发现新版本 v${state.version}`

  const subtitle = state.phase === 'downloading'
    ? `正在下载安装包（${state.percent}%），可切到后台继续使用。`
    : state.phase === 'downloaded'
      ? '重启 OpenMigo 即可完成更新安装，你的本地对话与伙伴数据不会丢失。'
      : state.phase === 'manual-only'
        ? (isRosetta
            ? '本机为 Apple 芯片（当前经 Rosetta 运行），本次需手动下载 Apple 芯片版替换。'
            : '当前无法自动匹配本机芯片安装包，请手动下载对应版本替换。')
        : state.phase === 'error'
          ? (isMac
              ? (isRosetta
                  ? '本机为 Apple 芯片，建议手动下载 Apple 芯片版替换，或稍后重试。'
                  : '自动下载未完成，可手动下载对应芯片安装包，或稍后重试。')
              : '自动下载未完成，请检查网络后重试。')
          : isRosetta
            ? '本机为 Apple 芯片（当前经 Rosetta 运行）。本次将下载 Apple 芯片版（arm64），如受系统限制可改用安装包手动替换。'
            : '建议更新以获得最新功能优化与稳定性修复。'

  const manualButtonLabel = resolvedManualTarget === 'arm64_dmg'
    ? '前往官方下载 Apple 芯片版'
    : resolvedManualTarget === 'x64_dmg'
      ? '前往官方下载 Intel 版'
      : '前往官方 Release 下载'

  const showManualFallback = isMac && (state.phase === 'manual-only' || state.phase === 'error')

  return (
    <ModalShell
      open={open}
      onClose={handleDismiss}
      ariaLabel={title}
      panelClassName="flex max-h-[min(88vh,calc(100vh-2rem))] w-full max-w-[480px] flex-col overflow-hidden p-0"
      closeOnBackdrop={state.phase !== 'downloading'}
      closeOnEscape
      testId="app-update-modal"
    >
      <div
        className="flex shrink-0 items-start gap-3 border-b px-4 py-3.5 sm:px-5"
        style={{ borderColor: 'var(--border-subtle)' }}
        data-testid="app-update-modal-header"
      >
        <div
          className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
          style={{ background: 'var(--accent-subtle)', color: 'var(--accent-fg)' }}
        >
          <Sparkles size={16} aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="m-0 text-[15px] font-semibold leading-5" style={{ color: 'var(--text-primary)' }}>
            {title}
          </h2>
          <p className="mt-1 mb-0 text-[12px] leading-5" style={{ color: 'var(--text-secondary)' }}>
            {subtitle}
          </p>
        </div>
      </div>

      <div
        className="scrollbar-hover min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3.5 sm:px-5"
        data-testid="app-update-modal-body"
      >
        {state.phase === 'downloading' && (
          <div className="space-y-1.5" role="status" aria-live="polite">
            <div className="flex items-center justify-between text-[12px]" style={{ color: 'var(--text-secondary)' }}>
              <span>下载进度</span>
              <span className="tabular-nums font-medium" style={{ color: 'var(--text-primary)' }}>{state.percent}%</span>
            </div>
            <div
              className="h-2 w-full overflow-hidden rounded-full"
              style={{ background: 'var(--bg-secondary)' }}
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={state.percent}
              aria-label="更新下载进度"
            >
              <div
                className="h-full rounded-full transition-[width] duration-200"
                style={{ width: `${state.percent}%`, background: 'var(--accent)' }}
              />
            </div>
          </div>
        )}

        {!manualFeedback && state.phase === 'error' && state.errorMessage && (
          <InlineNotice tone="danger" testId="app-update-error">
            {state.errorMessage}
          </InlineNotice>
        )}

        {!manualFeedback && state.phase === 'manual-only' && (
          <InlineNotice tone="warning" testId="app-update-manual-only-notice">
            {state.guardMessage || '已停止自动下载，请点击下方按钮前往官方 Release 手动下载对应芯片安装包。'}
          </InlineNotice>
        )}

        {manualFeedback && (
          <MacArchFeedbackNotice
            feedback={manualFeedback}
            onCopyUrl={handleCopyManualUrl}
            testId="app-update-manual-feedback"
            copyTestId="app-update-copy-manual-url"
          />
        )}

        {showManualFallback && (
          <div className="space-y-2">
            <ActionButton
              size="sm"
              variant="plain"
              aria-expanded={showManualSteps}
              onClick={() => setShowManualSteps((v) => !v)}
              data-testid="app-update-manual-steps-toggle"
            >
              <ChevronRight
                size={13}
                aria-hidden="true"
                className={`transition-transform ${showManualSteps ? 'rotate-90' : ''}`}
              />
              {showManualSteps ? '收起手动替换说明' : '查看手动替换说明'}
            </ActionButton>
            {showManualSteps && (
              <MacArchManualStepsPanel testId="app-update-manual-steps" />
            )}
          </div>
        )}

        {state.releaseNotesText ? (
          <div
            className="whitespace-pre-wrap break-words rounded-[var(--radius-control)] border px-3 py-2.5 text-[12px] leading-5"
            style={{
              borderColor: 'var(--border-subtle)',
              background: 'var(--bg-primary)',
              color: 'var(--text-secondary)',
            }}
            data-testid="app-update-release-notes"
          >
            {state.releaseNotesText}
          </div>
        ) : null}
      </div>

      <div
        className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t px-4 py-3 sm:px-5"
        style={{ borderColor: 'var(--border-subtle)' }}
        data-testid="app-update-modal-footer"
      >
        <ActionButton variant="plain" onClick={handleDismiss} data-testid="app-update-dismiss">
          {state.phase === 'downloading' ? '后台下载' : state.phase === 'downloaded' ? '稍后重启' : '稍后再说'}
        </ActionButton>
        {state.phase === 'downloaded' ? (
          <ActionButton tone="accent" variant="solid" onClick={handleInstall} data-testid="app-update-install">
            <RefreshCw size={13} aria-hidden="true" />
            立即重启并安装
          </ActionButton>
        ) : state.phase === 'downloading' ? (
          <ActionButton tone="accent" disabled data-testid="app-update-downloading">
            <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
            下载中 {state.percent}%
          </ActionButton>
        ) : state.phase === 'manual-only' ? (
          <ActionButton
            tone="accent"
            variant="solid"
            disabled={manualBusy}
            onClick={() => { void handleManualDownload() }}
            data-testid="app-update-manual-download"
          >
            <ExternalLink size={13} aria-hidden="true" />
            {manualButtonLabel}
          </ActionButton>
        ) : state.phase === 'error' && showManualFallback ? (
          <>
            <ActionButton onClick={() => { void handleDownload() }} data-testid="app-update-download">
              <Download size={13} aria-hidden="true" />
              重试下载
            </ActionButton>
            <ActionButton
              tone="accent"
              variant="solid"
              disabled={manualBusy}
              onClick={() => { void handleManualDownload() }}
              data-testid="app-update-manual-download"
            >
              <ExternalLink size={13} aria-hidden="true" />
              {manualButtonLabel}
            </ActionButton>
          </>
        ) : (
          <ActionButton tone="accent" variant="solid" onClick={() => { void handleDownload() }} data-testid="app-update-download">
            <Download size={13} aria-hidden="true" />
            {state.phase === 'error' ? '重试下载' : '立即下载'}
          </ActionButton>
        )}
      </div>
    </ModalShell>
  )
}
