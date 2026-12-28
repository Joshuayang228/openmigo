/**
 * 生产态冻结性能反馈预览与受控 GitHub 草稿弹窗控制器。
 *
 * 背景：设置关于页、伙伴卡顿轻提示与 `app_diagnostics` 本地查看入口均需要走主进程冻结预览与
 *       SHA-256 指纹校验链路，保证用户审阅的报告与打开草稿的内容逐字节一致。
 * 设计意图：封装 `health:prepare-feedback-preview` 与 `health:open-feedback-draft` IPC 生命周期、
 *           5 分钟过期定时器、剪贴板复制降级及失败处理，内部复用单源 `HealthFeedbackPreviewModal`。
 * 关键约束：
 * - 取消或关闭弹窗绝不调用 `openFeedbackDraft`，绝不访问外部地址。
 * - 过期、指纹不匹配、URL 超长或浏览器打开失败时清晰提示并提供手动复制，绝不显示「已提交」。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { AppHealthScope, FrozenFeedbackPreview } from '../../shared/app-health'
import { HealthFeedbackPreviewModal, type HealthFeedbackNotice } from './HealthFeedbackPreviewModal'

export interface RealHealthFeedbackPreviewModalProps {
  open: boolean
  scope?: AppHealthScope
  onClose: () => void
  onNotice?: (notice: HealthFeedbackNotice) => void
}

export function RealHealthFeedbackPreviewModal({
  open,
  scope = 'last_5m',
  onClose,
  onNotice,
}: RealHealthFeedbackPreviewModalProps) {
  const [preview, setPreview] = useState<FrozenFeedbackPreview | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [expired, setExpired] = useState(false)
  const [opening, setOpening] = useState(false)
  const [notice, setNotice] = useState<HealthFeedbackNotice | null>(null)
  const [openFailedBanner, setOpenFailedBanner] = useState<string | null>(null)
  const generationRef = useRef(0)

  const loadPreview = useCallback(async () => {
    const api = window.electronAPI?.health
    if (!api?.prepareFeedbackPreview) {
      setPreview(null)
      setLoadError('当前环境暂不可读取本地性能诊断预览，请在桌面应用内查看。')
      return
    }
    const gen = ++generationRef.current
    setLoading(true)
    setLoadError(null)
    setExpired(false)
    setNotice(null)
    setOpenFailedBanner(null)
    try {
      const next = await api.prepareFeedbackPreview(scope)
      if (gen !== generationRef.current) return
      setPreview(next)
    } catch {
      if (gen !== generationRef.current) return
      setLoadError('生成脱敏性能报告预览失败，请点击「重新生成预览」重试。')
    } finally {
      if (gen === generationRef.current) setLoading(false)
    }
  }, [scope])

  useEffect(() => {
    if (!open) {
      generationRef.current += 1
      setPreview(null)
      setLoading(false)
      setLoadError(null)
      setExpired(false)
      setOpening(false)
      setNotice(null)
      setOpenFailedBanner(null)
      return
    }
    void loadPreview()
  }, [open, loadPreview])

  useEffect(() => {
    if (!open || !preview || expired) return
    const remaining = preview.expiresAt - Date.now()
    if (remaining <= 0) {
      setExpired(true)
      setNotice(null)
      setOpenFailedBanner(null)
      return
    }
    const timer = window.setTimeout(() => {
      setExpired(true)
      setNotice(null)
      setOpenFailedBanner(null)
    }, remaining)
    return () => window.clearTimeout(timer)
  }, [open, preview, expired])

  const handleClose = useCallback(() => {
    const cancelNotice: HealthFeedbackNotice = { tone: 'info', text: '已取消外发，未访问任何外部地址。' }
    onNotice?.(cancelNotice)
    onClose()
  }, [onClose, onNotice])

  const handleCopy = useCallback(async () => {
    if (!preview?.markdown) return
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(preview.markdown)
        const next: HealthFeedbackNotice = { tone: 'success', text: '已复制完整脱敏报告，可直接粘贴到 GitHub 反馈页。' }
        setOpenFailedBanner(null)
        setNotice(next)
        onNotice?.(next)
        return
      }
      throw new Error('clipboard unavailable')
    } catch {
      const next: HealthFeedbackNotice = { tone: 'warning', text: '剪贴板暂不可用，请展开「核对完整脱敏原文」手动复制。' }
      setOpenFailedBanner(null)
      setNotice(next)
      onNotice?.(next)
    }
  }, [preview, onNotice])

  const handleOpenDraft = useCallback(async () => {
    if (!preview || opening) return
    if (expired || Date.now() >= preview.expiresAt) {
      setExpired(true)
      setOpenFailedBanner(null)
      setNotice({ tone: 'warning', text: '当前冻结预览已过期，请先点击「重新生成预览」再打开草稿。' })
      return
    }
    const api = window.electronAPI?.health
    if (!api?.openFeedbackDraft) {
      setNotice(null)
      setOpenFailedBanner('当前环境无法调用系统浏览器打开草稿，请先点击「复制脱敏报告」手动提交；当前尚未提交。')
      return
    }

    setOpening(true)
    setOpenFailedBanner(null)
    try {
      const result = await api.openFeedbackDraft({
        previewId: preview.previewId,
        fingerprint: preview.fingerprint,
      })
      if (result.ok && result.status === 'opened_draft') {
        const next: HealthFeedbackNotice = { tone: 'success', text: result.message }
        setNotice(next)
        onNotice?.(next)
        return
      }
      if (result.status === 'expired' || result.status === 'not_found' || result.status === 'fingerprint_mismatch') {
        setExpired(true)
        const next: HealthFeedbackNotice = { tone: 'warning', text: result.message }
        setNotice(next)
        onNotice?.(next)
        return
      }
      if (result.status === 'url_too_long') {
        const next: HealthFeedbackNotice = { tone: 'warning', text: result.message }
        setNotice(next)
        onNotice?.(next)
        return
      }
      setNotice(null)
      setOpenFailedBanner(result.message)
      onNotice?.({ tone: 'danger', text: result.message })
    } catch {
      const fallback = '无法在系统浏览器打开 GitHub 草稿页（可能处于离线状态或系统未关联浏览器），可先复制脱敏报告手动提交；当前尚未提交。'
      setNotice(null)
      setOpenFailedBanner(fallback)
      onNotice?.({ tone: 'danger', text: fallback })
    } finally {
      setOpening(false)
    }
  }, [expired, onNotice, opening, preview])

  return (
    <HealthFeedbackPreviewModal
      open={open}
      onClose={handleClose}
      targetRepo={preview?.targetRepo}
      disclosure={preview?.disclosure}
      summary={preview?.summary ?? null}
      markdown={preview?.markdown ?? null}
      loading={loading}
      loadError={loadError}
      expired={expired}
      urlTooLong={Boolean(preview?.urlTooLong)}
      opening={opening}
      notice={notice}
      openFailedBanner={openFailedBanner}
      onCopy={() => { void handleCopy() }}
      onRefresh={() => { void loadPreview() }}
      onOpenDraft={() => { void handleOpenDraft() }}
    />
  )
}
