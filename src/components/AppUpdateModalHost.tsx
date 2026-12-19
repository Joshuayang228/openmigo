import { useEffect, useRef, useState } from 'react'
import { Download, LoaderCircle, RefreshCw, Sparkles } from 'lucide-react'
import { ActionButton } from './foundation/ActionButton'
import { ModalShell } from './foundation/ModalShell'

type UpdateModalPhase = 'available' | 'downloading' | 'downloaded' | 'error'

interface UpdateModalState {
  phase: UpdateModalPhase
  version: string
  releaseNotesText: string
  percent: number
  errorMessage?: string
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
 * 背景：主进程启动 3 秒后会自动检查更新并推送 `updater:available`，此前仅设置页监听导致启动更新提示丢失。
 * 设计意图：挂载于应用根部，复用 Foundation `ModalShell` 与 `ActionButton` 完整承接「发现新版本 → 下载进度 → 重启安装」闭环。
 * 关键约束：同一次应用运行内用户点击「稍后再说」的版本不再重复打扰；下载完成时若在后台下载则自动唤起安装确认。
 */
export function AppUpdateModalHost() {
  const [state, setState] = useState<UpdateModalState | null>(null)
  const [open, setOpen] = useState(false)
  const dismissedVersionRef = useRef<string | null>(null)

  useEffect(() => {
    const updater = typeof window !== 'undefined' ? window.electronAPI?.updater : undefined
    if (!updater) return

    const offAvailable = updater.onAvailable?.((info) => {
      const version = String(info?.version || '').trim()
      if (!version) return
      const releaseNotesText = formatReleaseNotesText(info?.releaseNotes)
      setState((prev) => {
        if (prev && (prev.phase === 'downloading' || prev.phase === 'downloaded') && prev.version === version) {
          return prev
        }
        return {
          phase: 'available',
          version,
          releaseNotesText,
          percent: 0,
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
      }))
      setOpen(true)
    })

    return () => {
      offAvailable?.()
      offProgress?.()
      offDownloaded?.()
    }
  }, [])

  if (!state || !open) return null

  const handleDismiss = () => {
    if (state.phase === 'available' || state.phase === 'error') {
      dismissedVersionRef.current = state.version
    }
    setOpen(false)
  }

  const handleDownload = async () => {
    const updater = window.electronAPI?.updater
    if (!updater) return
    setState((prev) => (prev ? { ...prev, phase: 'downloading', percent: 0, errorMessage: undefined } : prev))
    try {
      await updater.download()
    } catch {
      setState((prev) => (prev ? { ...prev, phase: 'error', errorMessage: '下载更新失败，请检查网络后重试。' } : prev))
    }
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
      : '建议更新以获得最新功能优化与稳定性修复。'

  return (
    <ModalShell
      open={open}
      onClose={handleDismiss}
      ariaLabel={title}
      panelClassName="w-full max-w-[440px] p-5"
      closeOnBackdrop={state.phase !== 'downloading'}
      closeOnEscape
      testId="app-update-modal"
    >
      <div className="space-y-4">
        <div className="flex items-start gap-3">
          <div
            className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
            style={{ background: 'var(--accent-subtle)', color: 'var(--accent-fg)' }}
          >
            <Sparkles size={16} aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="text-[15px] font-semibold leading-5" style={{ color: 'var(--text-primary)' }}>
              {title}
            </h2>
            <p className="mt-1 text-[12px] leading-5" style={{ color: 'var(--text-secondary)' }}>
              {subtitle}
            </p>
          </div>
        </div>

        <div className="space-y-3">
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

          {state.phase === 'error' && state.errorMessage && (
            <p role="alert" className="text-[12px] leading-5" style={{ color: 'var(--danger)' }}>
              {state.errorMessage}
            </p>
          )}

          {state.releaseNotesText ? (
            <div
              className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-[var(--radius-control)] border px-3 py-2.5 text-[12px] leading-5"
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

        <div className="flex items-center justify-end gap-2 border-t pt-3.5" style={{ borderColor: 'var(--border-subtle)' }}>
          <ActionButton onClick={handleDismiss} data-testid="app-update-dismiss">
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
          ) : (
            <ActionButton tone="accent" variant="solid" onClick={() => { void handleDownload() }} data-testid="app-update-download">
              <Download size={13} aria-hidden="true" />
              {state.phase === 'error' ? '重试下载' : '立即下载'}
            </ActionButton>
          )}
        </div>
      </div>
    </ModalShell>
  )
}
