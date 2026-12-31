import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent } from 'react'
import { FileCode2, LoaderCircle, Monitor, SlidersHorizontal, Smartphone, Tablet, X } from 'lucide-react'
import { ActionButton } from '../../../foundation/ActionButton'
import { EmptyState } from '../../../foundation/EmptyState'
import { IconButton } from '../../../foundation/IconButton'
import { SegmentedControl } from '../../../foundation/SegmentedControl'
import { WorkspaceSubtoolbar } from '../../../foundation/WorkspaceSubtoolbar'
import { AnnotationBar, type AnnotationAnchorRect } from './AnnotationBar'
import { CodeMirrorEditor } from './CodeMirrorEditor'
import { HtmlStyleInspectorBody } from './HtmlStyleInspectorBody'
import {
  PICKER_PINS_MESSAGE_TYPE,
  PICKER_PIN_CLICK_MESSAGE_TYPE,
  PICKER_STYLE_APPLY_MESSAGE_TYPE,
  PICKER_STYLE_RESET_MESSAGE_TYPE,
  PICKER_TOGGLE_MESSAGE_TYPE,
  buildHtmlPickerSrcDoc,
  diffHtmlInlineStyles,
  formatHtmlElementAnnotation,
  parseHtmlPickerMessage,
  type AnnotationQueueItem,
  type HtmlInlineStyleSnapshot,
  type HtmlPickedElement,
  type HtmlPickerPinItem,
} from './annotation-format'
import {
  setActiveWorkspaceAnnotationId,
  setFileAnnotateMode,
  subscribeHtmlStylePreview,
  toggleFileAnnotateMode,
  useFileAnnotateMode,
  useWorkspaceAnnotationState,
} from './annotation-store'
import {
  PREVIEW_DEVICE_PRESETS,
  computePreviewStageLayout,
  computePreviewVersionTag,
  detectSingleFullscreenSvgCanvas,
  injectOfflinePreviewCsp,
  mapHostPointToLogicalViewport,
  mapIframeRectToHostRect,
  type HtmlPreviewDevicePresetId,
  type HtmlPreviewViewportMode,
} from './html-viewport-utils'

interface HtmlAnnotatePreviewProps {
  filePath: string
  htmlContent: string
  mtimeMs?: number
  readOnly?: boolean
  /** 默认是否开启选元素批注模式 */
  defaultPickerActive?: boolean
  onOpenExternal?: () => void
  onDirtyChange?: (dirty: boolean) => void
  onRegisterSaveHandler?: (handler: ((opts?: { force?: boolean; recreateIfMissing?: boolean }) => Promise<{ ok: boolean; error?: string; code?: string }>) | null) => void
  onSendToChat?: (text: string) => void
  onQueueAnnotation?: (item: Omit<AnnotationQueueItem, 'id' | 'createdAt'>) => void
}

/**
 * 背景：用户在右侧工作区预览 HTML 页面时，需要直接点选页面中的元素并写批注发给 AI，或在源码模式微调保存；
 *       同时在窄侧栏中预览 1200×675 全屏 slice SVG 时不能裁切四角，而普通响应式网页仍需保持自然流式布局。
 * 设计意图：在「预览 / 源码」之上引入「适应窗口 / 实际尺寸 / 设备预览」三种画幅模式：
 *           仅当 HTML 主体为单个全屏 SVG 且具备有效 viewBox 时默认匹配画幅等比居中容纳，普通网页维持响应式铺满；
 *           缩放后的 DOM 拾取、编号图钉点击与离线 srcDoc 降级拾取统一经由 `mapIframeRectToHostRect` 换算为宿主坐标；
 *           Electron 中优先走主进程隔离协议 `myagent-preview://`，非 Electron 或超限场景回退到带离线 CSP 的 `srcDoc`。
 * 关键约束：iframe 严格保持 `sandbox="allow-scripts"`（绝不放开 `allow-same-origin`）与离线 CSP；
 *           绝不改写原文件源码；切换文件或尺寸变化时立即清理旧选区与旧通道，防止跨文件串扰。
 */
export function HtmlAnnotatePreview({
  filePath,
  htmlContent,
  mtimeMs,
  readOnly = false,
  defaultPickerActive = false,
  onOpenExternal,
  onDirtyChange,
  onRegisterSaveHandler,
  onSendToChat,
  onQueueAnnotation,
}: HtmlAnnotatePreviewProps) {
  const [viewMode, setViewMode] = useState<'preview' | 'source'>('preview')
  const [viewportMode, setViewportMode] = useState<HtmlPreviewViewportMode>('fit')
  const [devicePresetId, setDevicePresetId] = useState<HtmlPreviewDevicePresetId>('desktop')
  const [picked, setPicked] = useState<HtmlPickedElement | null>(null)
  const [styleOpen, setStyleOpen] = useState(false)
  const [styleDraft, setStyleDraft] = useState<HtmlInlineStyleSnapshot | null>(null)
  const [draftHtml, setDraftHtml] = useState(htmlContent)
  const isEmptyHtml = !draftHtml.trim()
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [conflictMtime, setConflictMtime] = useState<number | null>(null)
  const [missingOnDisk, setMissingOnDisk] = useState(false)
  const [stagedPreview, setStagedPreview] = useState<{ key: string; url: string } | null>(null)
  const [fallbackSrcDoc, setFallbackSrcDoc] = useState(false)
  const [stageBox, setStageBox] = useState<{ width: number; height: number }>({ width: 760, height: 480 })
  const [anchorTick, setAnchorTick] = useState(0)

  const stageRef = useRef<HTMLDivElement>(null)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const savedHtmlRef = useRef(htmlContent)
  const draftHtmlRef = useRef(htmlContent)
  const mtimeRef = useRef(mtimeMs)
  const prevFilePathRef = useRef(filePath)
  const prevStageBoxRef = useRef<{ width: number; height: number } | null>(null)
  const savingRef = useRef(false)
  const onDirtyChangeRef = useRef(onDirtyChange)
  onDirtyChangeRef.current = onDirtyChange

  const canSave = !readOnly && typeof window !== 'undefined' && Boolean(window.electronAPI?.project.writeFile)
  const stageHtmlPreview = typeof window !== 'undefined' ? window.electronAPI?.browser?.stageHtmlPreview : undefined

  const versionTag = useMemo(
    () => computePreviewVersionTag(filePath, draftHtml),
    [filePath, draftHtml],
  )
  const svgDetection = useMemo(
    () => detectSingleFullscreenSvgCanvas(draftHtml),
    [draftHtml],
  )
  const layout = useMemo(
    () => computePreviewStageLayout({
      mode: viewportMode,
      devicePresetId,
      availableWidth: stageBox.width,
      availableHeight: stageBox.height,
      svgDetection,
    }),
    [viewportMode, devicePresetId, stageBox.width, stageBox.height, svgDetection],
  )
  const layoutRef = useRef(layout)
  layoutRef.current = layout

  // 预览文件或内容版本切换时重新分配通道，确保旧页面的迟到 postMessage 不能进入新页面。
  const channelToken = useMemo(() => {
    const rand = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2)
    return `pick-${versionTag}-${rand}`
  }, [versionTag])

  const clearPickedSelection = useCallback(() => {
    setPicked(null)
    setStyleOpen(false)
    setStyleDraft(null)
  }, [])

  useEffect(() => {
    const switchedFile = prevFilePathRef.current !== filePath
    prevFilePathRef.current = filePath
    clearPickedSelection()
    if (switchedFile) {
      setViewMode('preview')
      setViewportMode('fit')
      setStagedPreview(null)
      setFallbackSrcDoc(false)
    }
    savedHtmlRef.current = htmlContent
    draftHtmlRef.current = htmlContent
    mtimeRef.current = mtimeMs
    setDraftHtml(htmlContent)
    setDirty(false)
    setSaveError(null)
    setConflictMtime(null)
    setMissingOnDisk(false)
    onDirtyChangeRef.current?.(false)
  }, [filePath, htmlContent, mtimeMs, clearPickedSelection])

  // 实时跟踪预览舞台尺寸；舞台尺寸真实变化时清除旧选区，防止缩放后批注胶囊错位
  useEffect(() => {
    if (viewMode !== 'preview' || isEmptyHtml) return
    const node = stageRef.current
    if (!node) return
    const updateSize = () => {
      const rect = node.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      const next = {
        width: Math.max(120, Math.floor(rect.width - 24)),
        height: Math.max(120, Math.floor(rect.height - 24)),
      }
      const prev = prevStageBoxRef.current
      if (prev && (prev.width !== next.width || prev.height !== next.height)) {
        clearPickedSelection()
      }
      prevStageBoxRef.current = next
      setStageBox((curr) => (curr.width === next.width && curr.height === next.height ? curr : next))
    }
    updateSize()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(updateSize)
    observer.observe(node)
    return () => observer.disconnect()
  }, [viewMode, viewportMode, isEmptyHtml, clearPickedSelection])

  const performSave = useCallback(async (opts?: boolean | { force?: boolean; recreateIfMissing?: boolean }): Promise<{ ok: boolean; error?: string; code?: string }> => {
    const force = typeof opts === 'boolean' ? opts : Boolean(opts?.force)
    const recreateIfMissing = typeof opts === 'object' ? Boolean(opts?.recreateIfMissing) : false
    if (!canSave) return { ok: true }
    if (savingRef.current) return { ok: false, error: '正在保存中，请稍候' }
    // 写入期间仍允许输入和撤销，只有送入 IPC 的快照能成为新基线。未完成前不能放行关闭。
    const submitted = draftHtmlRef.current
    if (submitted === savedHtmlRef.current && !force && !recreateIfMissing) return { ok: true }
    savingRef.current = true
    setSaving(true)
    setSaveError(null)
    setConflictMtime(null)
    setMissingOnDisk(false)
    try {
      const result = await window.electronAPI!.project.writeFile({
        filePath,
        content: submitted,
        expectedMtimeMs: force ? undefined : mtimeRef.current,
        force,
        ...(recreateIfMissing ? { recreateIfMissing: true } : {}),
      })
      if (!result || !result.ok) {
        const msg = result?.error || '保存失败，请重试'
        setSaveError(msg)
        if (result?.code === 'CONFLICT' && typeof result.currentMtimeMs === 'number') {
          setConflictMtime(result.currentMtimeMs)
        } else if (result?.code === 'NOT_FOUND') {
          setMissingOnDisk(true)
        }
        return { ok: false, error: msg, code: result?.code }
      }
      savedHtmlRef.current = submitted
      mtimeRef.current = result.mtimeMs
      return draftHtmlRef.current === submitted
        ? { ok: true }
        : { ok: false, error: '保存期间内容已更改，请再次保存。' }
    } catch {
      const msg = '文件保存失败，可能正被其他应用占用'
      setSaveError(msg)
      return { ok: false, error: msg }
    } finally {
      savingRef.current = false
      setSaving(false)
      const unsaved = draftHtmlRef.current !== savedHtmlRef.current
      setDirty(unsaved)
      onDirtyChangeRef.current?.(unsaved)
    }
  }, [canSave, filePath])

  const performSaveRef = useRef(performSave)
  performSaveRef.current = performSave

  useEffect(() => {
    if (!canSave) return
    onRegisterSaveHandler?.((opts) => performSaveRef.current(opts))
    return () => onRegisterSaveHandler?.(null)
  }, [canSave, onRegisterSaveHandler])

  useEffect(() => {
    if (!canSave) return
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's' && draftHtmlRef.current !== savedHtmlRef.current) {
        event.preventDefault()
        void performSaveRef.current(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [canSave])

  const { items: allAnnotations, pinsVisible } = useWorkspaceAnnotationState()
  const annotateMode = useFileAnnotateMode(filePath)

  // 与当前文件批注开关双向同步：点击工具栏批注开关或按 Ctrl+Shift+. 时零刷新开关 HTML 选元素
  const effectivePickerActive = viewMode === 'preview' && !isEmptyHtml && annotateMode

  useEffect(() => {
    if (defaultPickerActive) setFileAnnotateMode(filePath, true)
  }, [defaultPickerActive, filePath])

  useEffect(() => {
    if (viewMode !== 'preview' || isEmptyHtml) return
    const handleMessage = (event: MessageEvent) => {
      if (iframeRef.current && event.source !== iframeRef.current.contentWindow) return
      const raw = event.data as Record<string, unknown> | null
      if (raw && raw.type === PICKER_PIN_CLICK_MESSAGE_TYPE && raw.token === channelToken && typeof raw.id === 'string') {
        const rawRect = raw.rect as Record<string, unknown> | undefined
        const iframeRect = iframeRef.current?.getBoundingClientRect()
        const anchorRect = (
          rawRect
          && iframeRect
          && typeof rawRect.top === 'number'
          && typeof rawRect.left === 'number'
          && typeof rawRect.width === 'number'
          && typeof rawRect.height === 'number'
        )
          ? mapIframeRectToHostRect(
              iframeRect,
              {
                top: rawRect.top,
                left: rawRect.left,
                width: rawRect.width,
                height: rawRect.height,
                bottom: typeof rawRect.bottom === 'number' ? rawRect.bottom : undefined,
                right: typeof rawRect.right === 'number' ? rawRect.right : undefined,
              },
              layoutRef.current.virtualWidth,
              layoutRef.current.virtualHeight,
            )
          : null
        setFileAnnotateMode(filePath, true)
        setActiveWorkspaceAnnotationId(raw.id, anchorRect)
        return
      }
      if (!effectivePickerActive) return
      const parsed = parseHtmlPickerMessage(event.data, channelToken)
      if (parsed) {
        setPicked(parsed)
        setStyleOpen(false)
        setStyleDraft(parsed.styles ?? null)
      }
    }
    window.addEventListener('message', handleMessage)
    return () => window.removeEventListener('message', handleMessage)
  }, [viewMode, isEmptyHtml, effectivePickerActive, channelToken, filePath])

  const sendStyleToIframe = useCallback((selector: string, draft: HtmlInlineStyleSnapshot | null) => {
    const win = iframeRef.current?.contentWindow
    if (!win || !selector) return
    if (draft) {
      win.postMessage({
        type: PICKER_STYLE_APPLY_MESSAGE_TYPE,
        token: channelToken,
        selector,
        styles: draft,
      }, '*')
    } else {
      win.postMessage({
        type: PICKER_STYLE_RESET_MESSAGE_TYPE,
        token: channelToken,
        selector,
      }, '*')
    }
  }, [channelToken])

  useEffect(() => {
    if (viewMode !== 'preview' || isEmptyHtml) return
    return subscribeHtmlStylePreview((event) => {
      if (event.filePath !== filePath) return
      sendStyleToIframe(event.selector, event.draft)
    })
  }, [filePath, viewMode, isEmptyHtml, sendStyleToIframe])

  const srcDoc = useMemo(
    () => (isEmptyHtml ? '' : buildHtmlPickerSrcDoc(draftHtml, false, channelToken, { standby: true })),
    [draftHtml, channelToken, isEmptyHtml],
  )
  // 降级到 srcDoc 预览时注入与隔离协议一致的离线安全 CSP，阻断外部资源外传
  const offlineSafeSrcDoc = useMemo(
    () => (srcDoc ? injectOfflinePreviewCsp(srcDoc) : ''),
    [srcDoc],
  )

  const pickedAnchorRect = useMemo<AnnotationAnchorRect | null>(() => {
    void anchorTick
    if (!picked?.rect || picked.rect.top === undefined || picked.rect.left === undefined) return null
    const iframeRect = iframeRef.current?.getBoundingClientRect()
    if (!iframeRect) return null
    return mapIframeRectToHostRect(
      iframeRect,
      {
        top: picked.rect.top,
        left: picked.rect.left,
        width: picked.rect.width,
        height: picked.rect.height,
        bottom: picked.rect.bottom,
        right: picked.rect.right,
      },
      layout.virtualWidth,
      layout.virtualHeight,
    )
  }, [picked, layout.virtualWidth, layout.virtualHeight, anchorTick])

  const htmlPins = useMemo<HtmlPickerPinItem[]>(() => {
    const list: HtmlPickerPinItem[] = []
    allAnnotations.forEach((item, idx) => {
      if (item.filePath === filePath && item.selector) {
        list.push({
          id: item.id,
          num: idx + 1,
          selector: item.selector,
          comment: item.comment,
        })
      }
    })
    return list
  }, [allAnnotations, filePath])

  const syncPickerMode = useCallback(() => {
    const win = iframeRef.current?.contentWindow
    if (!win) return
    win.postMessage({
      type: PICKER_TOGGLE_MESSAGE_TYPE,
      token: channelToken,
      active: effectivePickerActive,
    }, '*')
    win.postMessage({
      type: PICKER_PINS_MESSAGE_TYPE,
      token: channelToken,
      pins: htmlPins,
      visible: effectivePickerActive && pinsVisible,
    }, '*')
  }, [channelToken, effectivePickerActive, htmlPins, pinsVisible])

  useEffect(() => {
    if (viewMode !== 'preview' || isEmptyHtml) return
    syncPickerMode()
  }, [viewMode, isEmptyHtml, syncPickerMode])

  const stageCacheKey = `${readOnly ? 'ro' : filePath}\0${srcDoc}`

  useEffect(() => {
    if (viewMode !== 'preview' || isEmptyHtml || !stageHtmlPreview || !srcDoc) {
      setFallbackSrcDoc(false)
      return
    }
    let cancelled = false
    setFallbackSrcDoc(false)
    // 生产预览传入授权项目内的 filePath，使主进程签发独占源 `myagent-preview://dock-<token>/<relPath>`
    // 以离线加载同目录/子目录相对图片与静态资源；Playground 只读样张不传 filePath，保持完全隔离。
    void stageHtmlPreview(srcDoc, readOnly ? undefined : filePath).then((res) => {
      if (cancelled) return
      if (res && res.ok) {
        setStagedPreview({ key: stageCacheKey, url: res.url })
      } else {
        setFallbackSrcDoc(true)
      }
    }).catch(() => {
      if (!cancelled) setFallbackSrcDoc(true)
    })
    return () => {
      cancelled = true
    }
  }, [viewMode, isEmptyHtml, srcDoc, stageHtmlPreview, readOnly, filePath, stageCacheKey])

  const stagedUrl = stageHtmlPreview && stagedPreview?.key === stageCacheKey ? stagedPreview.url : null
  const useSrcDocFallback = !stageHtmlPreview || fallbackSrcDoc

  const pickLogicalPointAtHostCoords = useCallback((clientX: number, clientY: number) => {
    if (!effectivePickerActive || !useSrcDocFallback) return
    const iframeRect = iframeRef.current?.getBoundingClientRect()
    if (!iframeRect || iframeRect.width <= 0 || iframeRect.height <= 0) return
    const logical = mapHostPointToLogicalViewport(
      iframeRect,
      { x: clientX, y: clientY },
      layout.virtualWidth,
      layout.virtualHeight,
    )
    const exactLogicalX = Math.max(0, Math.min(layout.virtualWidth, ((clientX - iframeRect.left) / iframeRect.width) * layout.virtualWidth))
    const exactLogicalY = Math.max(0, Math.min(layout.virtualHeight, ((clientY - iframeRect.top) / iframeRect.height) * layout.virtualHeight))
    const halfW = Math.max(6, (10 / iframeRect.width) * layout.virtualWidth)
    const halfH = Math.max(6, (10 / iframeRect.height) * layout.virtualHeight)
    setPicked({
      tagName: layout.matchedSvgCanvas ? 'svg' : 'viewport',
      selector: `viewport(${logical.x},${logical.y})`,
      textSnippet: `逻辑视口坐标 (${logical.x}, ${logical.y}) / ${layout.virtualWidth}×${layout.virtualHeight}`,
      htmlSnippet: '',
      rect: {
        left: exactLogicalX - halfW,
        top: exactLogicalY - halfH,
        right: exactLogicalX + halfW,
        bottom: exactLogicalY + halfH,
        width: halfW * 2,
        height: halfH * 2,
      },
    })
    setStyleOpen(false)
    setStyleDraft(null)
  }, [effectivePickerActive, useSrcDocFallback, layout.matchedSvgCanvas, layout.virtualWidth, layout.virtualHeight])

  // 离线 srcDoc 降级（非 Electron 浏览器或主进程 stage 失败）下宿主 CSP 会阻断 iframe 内联拾取脚本；
  // 仅在批注模式开启且处于 srcDoc 降级态启用逆变换点击层，保证缩放画布仍可精准锚定逻辑视口坐标。
  const handleFallbackOverlayPick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    pickLogicalPointAtHostCoords(event.clientX, event.clientY)
  }, [pickLogicalPointAtHostCoords])

  const handleFallbackOverlayKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    const iframeRect = iframeRef.current?.getBoundingClientRect()
    if (!iframeRect || iframeRect.width <= 0 || iframeRect.height <= 0) return
    pickLogicalPointAtHostCoords(iframeRect.left + iframeRect.width / 2, iframeRect.top + iframeRect.height / 2)
  }, [pickLogicalPointAtHostCoords])

  const scalePercent = Math.round(layout.scale * 100)

  const iframeElement = useSrcDocFallback ? (
    <iframe
      ref={iframeRef}
      title={filePath}
      sandbox="allow-scripts"
      srcDoc={offlineSafeSrcDoc}
      onLoad={syncPickerMode}
      className={layout.responsiveFill ? 'h-full min-h-[220px] w-full border-0 bg-white' : 'block border-0 bg-white'}
      style={layout.responsiveFill
        ? undefined
        : {
            width: layout.virtualWidth,
            height: layout.virtualHeight,
            transform: layout.scale < 1 ? `scale(${layout.scale})` : undefined,
            transformOrigin: 'top left',
          }}
      data-testid="html-annotate-iframe"
    />
  ) : stagedUrl ? (
    <iframe
      key={stagedUrl}
      ref={iframeRef}
      title={filePath}
      sandbox="allow-scripts"
      src={stagedUrl}
      onLoad={syncPickerMode}
      className={layout.responsiveFill ? 'h-full min-h-[220px] w-full border-0 bg-white' : 'block border-0 bg-white'}
      style={layout.responsiveFill
        ? undefined
        : {
            width: layout.virtualWidth,
            height: layout.virtualHeight,
            transform: layout.scale < 1 ? `scale(${layout.scale})` : undefined,
            transformOrigin: 'top left',
          }}
      data-testid="html-annotate-iframe"
    />
  ) : (
    <div
      role="status"
      data-testid="html-annotate-loading"
      className={layout.responsiveFill ? 'flex h-full min-h-[220px] w-full items-center justify-center gap-2 text-[12px]' : 'flex items-center justify-center gap-2 text-[12px]'}
      style={{
        ...(layout.responsiveFill ? {} : { width: layout.displayWidth, height: layout.displayHeight }),
        background: 'var(--card-bg)',
        color: 'var(--text-muted)',
      }}
    >
      <LoaderCircle size={14} className="shrink-0 animate-spin" aria-hidden="true" />
      <span>正在准备预览…</span>
    </div>
  )

  return (
    <div
      className="relative flex h-full min-h-0 flex-col"
      data-testid="html-annotate-preview"
      data-file-path={filePath}
      data-file-version={versionTag}
    >
      <WorkspaceSubtoolbar
        className="!h-auto min-h-10 flex-wrap gap-y-1.5 py-1.5"
        leading={
          <SegmentedControl
            ariaLabel="HTML 视图切换"
            value={viewMode}
            onChange={(id) => {
              const next = id as 'preview' | 'source'
              setViewMode(next)
              if (next === 'source') clearPickedSelection()
            }}
            items={[
              { id: 'preview', label: '预览' },
              { id: 'source', label: '源码' },
            ]}
          />
        }
        annotateAction={viewMode === 'preview' && !isEmptyHtml && (onSendToChat || onQueueAnnotation)
          ? {
              active: effectivePickerActive,
              onToggle: () => {
                clearPickedSelection()
                toggleFileAnnotateMode(filePath)
              },
            }
          : undefined}
        saveAction={canSave ? { dirty, saving, onSave: () => { void performSave(false) } } : undefined}
        trailing={viewMode === 'preview' && !isEmptyHtml ? (
          <SegmentedControl
            ariaLabel="HTML 画幅模式"
            value={viewportMode}
            onChange={(id) => {
              setViewportMode(id as HtmlPreviewViewportMode)
              clearPickedSelection()
            }}
            items={[
              { id: 'fit', label: '适应窗口' },
              { id: 'actual', label: '实际尺寸' },
              { id: 'device', label: '设备预览' },
            ]}
          />
        ) : undefined}
        onOpenExternal={onOpenExternal}
      />

      {viewMode === 'preview' && !isEmptyHtml && viewportMode === 'device' && (
        <div
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5 text-[11px]"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-secondary)' }}
          data-testid="html-annotate-device-bar"
        >
          <SegmentedControl
            ariaLabel="设备尺寸预设"
            value={devicePresetId}
            onChange={(id) => {
              setDevicePresetId(id as HtmlPreviewDevicePresetId)
              clearPickedSelection()
            }}
            items={PREVIEW_DEVICE_PRESETS.map((preset) => ({
              id: preset.id,
              // 窄栏容不下三组尺寸，保留设备名，当前分辨率由下方随视口更新的读数提供。
              label: stageBox.width < 375 ? preset.label.split(' ')[0] : preset.label,
              icon: preset.id === 'desktop'
                ? <Monitor size={12} aria-hidden="true" />
                : preset.id === 'tablet'
                  ? <Tablet size={12} aria-hidden="true" />
                  : <Smartphone size={12} aria-hidden="true" />,
            }))}
          />
          <span className="shrink-0 font-mono text-[11px]" style={{ color: 'var(--text-muted)' }}>
            {layout.virtualWidth}×{layout.virtualHeight} · {scalePercent}%
          </span>
        </div>
      )}

      {viewMode === 'preview' ? (
        isEmptyHtml ? (
          <div className="workspace-surface-stage flex min-h-0 flex-1 flex-col" data-testid="html-annotate-empty">
            <EmptyState
              variant="minimal"
              icon={<FileCode2 size={18} />}
              title="HTML 文件为空"
              description="当前文件暂无可渲染内容，可切换到源码视图编辑。"
              action={
                <ActionButton size="sm" onClick={() => setViewMode('source')}>
                  切换到源码
                </ActionButton>
              }
            />
          </div>
        ) : (
          <div
            ref={stageRef}
            onScroll={() => {
              if (picked) setAnchorTick((t) => t + 1)
            }}
            className={`workspace-surface-stage flex min-h-0 flex-1 p-3 ${layout.scrollable ? 'overflow-auto scrollbar-hover' : 'overflow-hidden'}`}
            data-testid="html-annotate-stage"
            data-viewport-mode={viewportMode}
            data-matched-svg={String(layout.matchedSvgCanvas)}
            data-responsive-fill={String(layout.responsiveFill)}
            data-scale={String(Math.round(layout.scale * 1000) / 1000)}
            data-virtual-width={String(layout.virtualWidth)}
            data-virtual-height={String(layout.virtualHeight)}
          >
            {layout.responsiveFill ? (
              <div className="workspace-surface-paper relative h-full w-full overflow-hidden rounded-[var(--radius-card)] border">
                {iframeElement}
                {effectivePickerActive && useSrcDocFallback && (
                  <div
                    role="button"
                    tabIndex={0}
                    aria-label="在预览画布上点击以定位批注坐标"
                    data-testid="html-annotate-pick-overlay"
                    className="absolute inset-0 cursor-crosshair bg-transparent outline-none focus-visible:shadow-[inset_0_0_0_2px_color-mix(in_srgb,var(--accent)_55%,transparent)]"
                    onClick={handleFallbackOverlayPick}
                    onKeyDown={handleFallbackOverlayKeyDown}
                  />
                )}
              </div>
            ) : (
              <div
                className="workspace-surface-paper relative m-auto shrink-0 overflow-hidden rounded-[var(--radius-card)] border shadow-[var(--shadow-sm)]"
                style={{ width: layout.displayWidth, height: layout.displayHeight }}
                data-testid="html-annotate-canvas-shell"
              >
                {iframeElement}
                {effectivePickerActive && useSrcDocFallback && (
                  <div
                    role="button"
                    tabIndex={0}
                    aria-label="在缩放画布上点击以定位批注坐标"
                    data-testid="html-annotate-pick-overlay"
                    className="absolute inset-0 cursor-crosshair bg-transparent outline-none focus-visible:shadow-[inset_0_0_0_2px_color-mix(in_srgb,var(--accent)_55%,transparent)]"
                    onClick={handleFallbackOverlayPick}
                    onKeyDown={handleFallbackOverlayKeyDown}
                  />
                )}
              </div>
            )}
          </div>
        )
      ) : (
        <div className="min-h-0 flex-1 overflow-hidden">
          <CodeMirrorEditor
            filePath={filePath}
            content={draftHtml}
            languageHint="html"
            readOnly={readOnly}
            embedded
            onSendToChat={onSendToChat}
            onQueueAnnotation={onQueueAnnotation}
            onChange={(next) => {
              draftHtmlRef.current = next
              setDraftHtml(next)
              const nextDirty = savingRef.current || next !== savedHtmlRef.current
              setDirty(nextDirty)
              onDirtyChangeRef.current?.(nextDirty)
            }}
          />
        </div>
      )}

      {saveError && (
        <div
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t px-3 py-2 text-[12px] leading-5"
          style={{
            borderColor: 'color-mix(in srgb, var(--danger) 30%, var(--border-subtle))',
            background: 'color-mix(in srgb, var(--danger) 8%, transparent)',
            color: 'var(--danger)',
          }}
          role="alert"
        >
          <span className="min-w-[160px] flex-1 break-words [overflow-wrap:anywhere]">{saveError}</span>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {conflictMtime !== null && (
              <ActionButton size="sm" tone="danger" disabled={saving} aria-busy={saving} onClick={() => { void performSave(true) }}>
                {saving ? '保存中…' : '强制覆盖'}
              </ActionButton>
            )}
            {missingOnDisk && (
              <ActionButton size="sm" tone="accent" disabled={saving} aria-busy={saving} onClick={() => { void performSave({ recreateIfMissing: true }) }}>
                {saving ? '保存中…' : '重新保存'}
              </ActionButton>
            )}
            <IconButton label="关闭保存错误" size={24} disabled={saving} onClick={() => { setSaveError(null); setMissingOnDisk(false) }}>
              <X size={12} />
            </IconButton>
          </div>
        </div>
      )}

      {viewMode === 'preview' && !isEmptyHtml && (onSendToChat || onQueueAnnotation) && (() => {
        const pickedStyleDiffs = picked?.styles && styleDraft
          ? diffHtmlInlineStyles(picked.styles, styleDraft)
          : []
        return (
          <AnnotationBar
            testId="html-annotation-bar"
            filePath={filePath}
            anchorLabel={picked ? picked.selector : null}
            anchorRect={pickedAnchorRect}
            excerpt={picked ? (picked.textSnippet || `<${picked.tagName}>`) : undefined}
            emptyHint={effectivePickerActive ? '请在上方页面中点击任意元素以锁定批注目标' : '点击上方批注图标（Ctrl+Shift+.）后，即可点选页面任意元素'}
            placeholder="例如：把这个按钮改成次要样式并减小上下边距…"
            allowEmptyComment={pickedStyleDiffs.length > 0}
            leadingAction={picked?.styles ? (
              <IconButton
                type="button"
                label="样式试调"
                title="调整文本与样式"
                aria-pressed={styleOpen}
                size={28}
                className="!rounded-full border transition"
                style={{
                  borderColor: styleOpen ? 'color-mix(in srgb, var(--accent) 45%, transparent)' : 'var(--border-subtle)',
                  background: styleOpen ? 'var(--accent-subtle)' : 'var(--bg-secondary)',
                  color: styleOpen ? 'var(--accent-fg)' : 'var(--text-secondary)',
                }}
                onClick={() => setStyleOpen((prev) => !prev)}
              >
                <SlidersHorizontal size={13} aria-hidden="true" />
              </IconButton>
            ) : undefined}
            expandedPanel={styleOpen && picked?.styles && styleDraft ? (
              <HtmlStyleInspectorBody
                tagName={picked.tagName}
                baseStyles={picked.styles}
                draft={styleDraft}
                onChange={(next) => {
                  setStyleDraft(next)
                  sendStyleToIframe(picked.selector, next)
                }}
                onReset={() => {
                  const base = { ...picked.styles! }
                  setStyleDraft(base)
                  sendStyleToIframe(picked.selector, null)
                }}
              />
            ) : undefined}
            onClearAnchor={() => {
              if (picked?.selector) sendStyleToIframe(picked.selector, null)
              clearPickedSelection()
            }}
            onAddToQueue={onQueueAnnotation ? (comment) => {
              if (!picked) return
              const resolvedComment = comment.trim() || '调整元素样式'
              onQueueAnnotation({
                filePath,
                anchorLabel: picked.selector,
                selector: picked.selector,
                tagName: picked.tagName,
                excerpt: picked.textSnippet || `<${picked.tagName}>`,
                comment: resolvedComment,
                baseStyles: picked.styles,
                styleDraft: pickedStyleDiffs.length > 0 && styleDraft ? styleDraft : undefined,
                formattedText: formatHtmlElementAnnotation({
                  filePath,
                  element: picked,
                  comment: resolvedComment,
                  styleDiffs: pickedStyleDiffs,
                }),
              })
            } : undefined}
            onSubmit={(comment) => {
              if (!picked) return
              const resolvedComment = comment.trim() || '调整元素样式'
              onSendToChat?.(formatHtmlElementAnnotation({
                filePath,
                element: picked,
                comment: resolvedComment,
                styleDiffs: pickedStyleDiffs,
              }))
            }}
          />
        )
      })()}
    </div>
  )
}
