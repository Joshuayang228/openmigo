import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { Loader2, Monitor, RotateCcw, Smartphone, Tablet } from 'lucide-react'
import { ActionButton } from '../foundation/ActionButton'
import { EmptyState } from '../foundation/EmptyState'
import { ErrorState } from '../foundation/ErrorState'
import { SegmentedControl } from '../foundation/SegmentedControl'
import { WorkspaceSubtoolbar } from '../foundation/WorkspaceSubtoolbar'
import { AnnotationBar, type AnnotationAnchorRect } from '../chat/right-dock/preview/AnnotationBar'
import { CodeMirrorEditor } from '../chat/right-dock/preview/CodeMirrorEditor'
import {
  PICKER_PINS_MESSAGE_TYPE,
  PICKER_TOGGLE_MESSAGE_TYPE,
  buildHtmlPickerSrcDoc,
  formatHtmlElementAnnotation,
  parseHtmlPickerMessage,
  type HtmlPickedElement,
  type HtmlPickerPinItem,
} from '../chat/right-dock/preview/annotation-format'
import {
  HTML_PREVIEW_CANDIDATE_FIXTURES,
  PREVIEW_DEVICE_PRESETS,
  computePreviewStageLayout,
  computePreviewVersionTag,
  detectSingleFullscreenSvgCanvas,
  injectOfflinePreviewCsp,
  mapHostPointToLogicalViewport,
  mapIframeRectToHostRect,
  type HtmlPreviewDevicePresetId,
  type HtmlPreviewViewportMode,
} from './html-preview-candidate-utils'

type CandidatePageState = 'ready' | 'loading' | 'empty' | 'error'
type StageContainerPreset = 'standard' | 'narrow-510'

interface CandidateVersionedAnnotation {
  id: string
  filePath: string
  versionTag: string
  selector: string
  comment: string
  formattedText: string
}

/**
 * Playground P0 隔离候选：本地 HTML 预览（适应窗口 / 实际尺寸 / 设备预览 / 缩放标注 / 版本同步）。
 *
 * 背景：在正式回流 HtmlAnnotatePreview 前，须先在 Playground 验证 1200×675 全屏 slice SVG
 *       在 510×1323 窄侧栏四角完整可见、普通网页保持响应式、缩放后标注坐标换算、快速换文件防串扰与四态覆盖。
 * 设计意图：复用正式 WorkspaceSubtoolbar / SegmentedControl / AnnotationBar / CodeMirrorEditor / EmptyState / ErrorState，
 *           零正式 UI 改动、零真实 IPC 调用；仅在确认后才按 playground-to-production 回流正式页面。
 * 关键约束：iframe 严格保持 sandbox="allow-scripts" 与离线安全 CSP；原文件正文永不改写；
 *           标题、渲染内容、标注与工具证据严格绑定同一 (filePath, versionTag)。
 */
export function HtmlPreviewViewportCandidate() {
  const [selectedFilePath, setSelectedFilePath] = useState<string>(HTML_PREVIEW_CANDIDATE_FIXTURES[0].filePath)
  const [pageState, setPageState] = useState<CandidatePageState>('ready')
  const [stagePreset, setStagePreset] = useState<StageContainerPreset>('standard')
  const [viewMode, setViewMode] = useState<'preview' | 'source'>('preview')
  const [viewportMode, setViewportMode] = useState<HtmlPreviewViewportMode>('fit')
  const [devicePresetId, setDevicePresetId] = useState<HtmlPreviewDevicePresetId>('mobile')
  const [annotateActive, setAnnotateActive] = useState(false)
  const [picked, setPicked] = useState<HtmlPickedElement | null>(null)
  const [pickedHostPoint, setPickedHostPoint] = useState<{ x: number; y: number } | null>(null)
  const [annotations, setAnnotations] = useState<CandidateVersionedAnnotation[]>([])
  const [lastDispatched, setLastDispatched] = useState<{ filePath: string; versionTag: string; text: string } | null>(null)
  const [stageBox, setStageBox] = useState<{ width: number; height: number }>({ width: 760, height: 480 })

  const stageRef = useRef<HTMLDivElement>(null)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const switchGenerationRef = useRef(0)

  const currentFixture = useMemo(
    () => HTML_PREVIEW_CANDIDATE_FIXTURES.find((f) => f.filePath === selectedFilePath) ?? HTML_PREVIEW_CANDIDATE_FIXTURES[0],
    [selectedFilePath],
  )

  const effectiveHtml = pageState === 'empty' ? '' : currentFixture.html
  const versionTag = useMemo(
    () => computePreviewVersionTag(currentFixture.filePath, effectiveHtml),
    [currentFixture.filePath, effectiveHtml],
  )
  const svgDetection = useMemo(
    () => detectSingleFullscreenSvgCanvas(effectiveHtml),
    [effectiveHtml],
  )

  // 每次切换文件或版本立即分配新的随机 channelToken（versionTag 已绑定 filePath+内容哈希），彻底隔离旧 iframe 迟到消息
  const channelToken = useMemo(() => {
    const seq = ++switchGenerationRef.current
    const rand = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2)
    return `pg-html-${seq}-${versionTag}-${rand}`
  }, [versionTag])

  const clearPickedSelection = useCallback(() => {
    setPicked(null)
    setPickedHostPoint(null)
  }, [])

  // 快速切文件时立即清掉上一文件的选区与未提交状态，保持标题/内容/标注/工具证据同版本
  const handleSelectFixture = useCallback((nextPath: string) => {
    setSelectedFilePath(nextPath)
    clearPickedSelection()
    setViewMode('preview')
    setViewportMode('fit')
    if (pageState === 'error') setPageState('ready')
  }, [pageState, clearPickedSelection])

  useEffect(() => {
    const node = stageRef.current
    if (!node) return
    const updateSize = () => {
      const rect = node.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        // 留出舞台内边距（左右各 12px，上下各 12px）
        setStageBox({
          width: Math.max(120, Math.floor(rect.width - 24)),
          height: Math.max(120, Math.floor(rect.height - 24)),
        })
      }
    }
    updateSize()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(updateSize)
    observer.observe(node)
    return () => observer.disconnect()
  }, [stagePreset, pageState, viewMode])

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

  const offlinePickerSrcDoc = useMemo(() => {
    if (!effectiveHtml.trim()) return ''
    const withPicker = buildHtmlPickerSrcDoc(effectiveHtml, false, channelToken, { standby: true })
    return injectOfflinePreviewCsp(withPicker)
  }, [effectiveHtml, channelToken])

  // 仅保留与当前 (filePath, versionTag) 匹配的标注，杜绝跨文件/跨版本串扰
  const currentVersionAnnotations = useMemo(
    () => annotations.filter((item) => item.filePath === currentFixture.filePath && item.versionTag === versionTag),
    [annotations, currentFixture.filePath, versionTag],
  )

  const htmlPins = useMemo<HtmlPickerPinItem[]>(
    () => currentVersionAnnotations.map((item, idx) => ({
      id: item.id,
      num: idx + 1,
      selector: item.selector,
      comment: item.comment,
    })),
    [currentVersionAnnotations],
  )

  const syncPickerToIframe = useCallback(() => {
    const win = iframeRef.current?.contentWindow
    if (!win) return
    win.postMessage({
      type: PICKER_TOGGLE_MESSAGE_TYPE,
      token: channelToken,
      active: viewMode === 'preview' && pageState === 'ready' && annotateActive,
    }, '*')
    win.postMessage({
      type: PICKER_PINS_MESSAGE_TYPE,
      token: channelToken,
      pins: htmlPins,
      visible: viewMode === 'preview' && pageState === 'ready' && annotateActive && htmlPins.length > 0,
    }, '*')
  }, [channelToken, viewMode, pageState, annotateActive, htmlPins])

  useEffect(() => {
    syncPickerToIframe()
  }, [syncPickerToIframe])

  useEffect(() => {
    if (viewMode !== 'preview' || pageState !== 'ready' || !annotateActive) return
    const onMessage = (event: MessageEvent) => {
      if (iframeRef.current && event.source !== iframeRef.current.contentWindow) return
      const parsed = parseHtmlPickerMessage(event.data, channelToken)
      if (parsed) {
        setPicked(parsed)
        setPickedHostPoint(null)
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [viewMode, pageState, annotateActive, channelToken])

  // 离线 CSP（如浏览器 srcDoc 降级）会阻断 iframe 内联脚本，使用宿主覆盖层按实际视口逆变换定位标注
  const handleOverlayPickClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    if (!annotateActive) return
    const iframeRect = iframeRef.current?.getBoundingClientRect()
    if (!iframeRect) return
    const logical = mapHostPointToLogicalViewport(
      iframeRect,
      { x: event.clientX, y: event.clientY },
      layout.virtualWidth,
      layout.virtualHeight,
    )
    setPickedHostPoint({ x: event.clientX, y: event.clientY })
    setPicked({
      tagName: layout.matchedSvgCanvas ? 'svg' : 'viewport',
      selector: `viewport(${logical.x},${logical.y})`,
      textSnippet: `逻辑视口坐标 (${logical.x}, ${logical.y}) / ${layout.virtualWidth}×${layout.virtualHeight}`,
      htmlSnippet: '',
      rect: {
        left: logical.x,
        top: logical.y,
        right: Math.min(layout.virtualWidth, logical.x + 24),
        bottom: Math.min(layout.virtualHeight, logical.y + 24),
        width: 24,
        height: 24,
      },
    })
  }, [annotateActive, layout.matchedSvgCanvas, layout.virtualWidth, layout.virtualHeight])

  const pickedAnchorRect = useMemo<AnnotationAnchorRect | null>(() => {
    if (!picked) return null
    if (pickedHostPoint) {
      return {
        top: pickedHostPoint.y - 10,
        left: pickedHostPoint.x - 10,
        bottom: pickedHostPoint.y + 10,
        right: pickedHostPoint.x + 10,
        width: 20,
        height: 20,
      }
    }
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
  }, [picked, pickedHostPoint, layout.virtualWidth, layout.virtualHeight])

  const handleDispatchAnnotation = useCallback((comment: string, queueOnly: boolean) => {
    if (!picked) return
    const resolvedComment = comment.trim() || '请检查该区域排版'
    const formatted = `${formatHtmlElementAnnotation({
      filePath: currentFixture.filePath,
      element: picked,
      comment: resolvedComment,
    })}\n版本：${versionTag} · 视口：${layout.virtualWidth}×${layout.virtualHeight}（缩放 ${Math.round(layout.scale * 100)}%）`

    if (queueOnly) {
      setAnnotations((prev) => [
        ...prev,
        {
          id: `ann-${Date.now()}-${prev.length + 1}`,
          filePath: currentFixture.filePath,
          versionTag,
          selector: picked.selector,
          comment: resolvedComment,
          formattedText: formatted,
        },
      ])
    } else {
      setLastDispatched({
        filePath: currentFixture.filePath,
        versionTag,
        text: formatted,
      })
    }
    clearPickedSelection()
  }, [clearPickedSelection, picked, currentFixture.filePath, versionTag, layout.virtualWidth, layout.virtualHeight, layout.scale])

  const scalePercent = Math.round(layout.scale * 100)
  const layoutModeBadge = layout.matchedSvgCanvas
    ? `画幅匹配 ${layout.virtualWidth}×${layout.virtualHeight} · ${scalePercent}%`
    : layout.responsiveFill
      ? `响应式 ${layout.virtualWidth}×${layout.virtualHeight}`
      : `${viewportMode === 'device' ? '设备视口' : '实际尺寸'} ${layout.virtualWidth}×${layout.virtualHeight} · ${scalePercent}%`

  return (
    <div className="space-y-3" data-testid="html-preview-viewport-candidate">
      {/* 候选实验控制条（仅属于 Playground，不回流正式 UI） */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div data-playground-switcher role="tablist" aria-label="预览样张文件">
          {HTML_PREVIEW_CANDIDATE_FIXTURES.map((fixture) => (
            <button
              key={fixture.filePath}
              type="button"
              role="tab"
              aria-selected={currentFixture.filePath === fixture.filePath}
              data-testid={`html-candidate-file-${fixture.filePath.replace(/[^a-z0-9]/gi, '-')}`}
              onClick={() => handleSelectFixture(fixture.filePath)}
            >
              {fixture.label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div data-playground-switcher role="tablist" aria-label="预览页面状态">
            {([
              { id: 'ready', label: '默认' },
              { id: 'loading', label: '加载中' },
              { id: 'empty', label: '空白' },
              { id: 'error', label: '失败' },
            ] as const).map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={pageState === item.id}
                data-testid={`html-candidate-state-${item.id}`}
                onClick={() => {
                  setPageState(item.id)
                  clearPickedSelection()
                }}
              >
                {item.label}
              </button>
            ))}
          </div>
          <div data-playground-switcher role="group" aria-label="验证舞台尺寸">
            <button
              type="button"
              aria-pressed={stagePreset === 'standard'}
              data-testid="html-candidate-stage-standard"
              onClick={() => { clearPickedSelection(); setStagePreset('standard') }}
            >
              标准舞台
            </button>
            <button
              type="button"
              aria-pressed={stagePreset === 'narrow-510'}
              data-testid="html-candidate-stage-narrow-510"
              onClick={() => { clearPickedSelection(); setStagePreset('narrow-510') }}
            >
              510×1323 窄栏
            </button>
          </div>
        </div>
      </div>

      {/* 预览工作区候选外壳 */}
      <div
        className="relative flex flex-col overflow-hidden rounded-[var(--radius-card)] border shadow-[var(--shadow-sm)]"
        style={{
          width: stagePreset === 'narrow-510' ? 510 : '100%',
          height: stagePreset === 'narrow-510' ? 1323 : 'clamp(480px, calc(100vh - 280px), 640px)',
          borderColor: 'var(--border-color)',
          background: 'color-mix(in srgb, var(--bg-primary) 55%, var(--bg-secondary))',
        }}
        data-testid="html-candidate-frame"
        data-file-path={currentFixture.filePath}
        data-file-version={versionTag}
      >
        {/* 统一文件标题与同版本证据栏 */}
        <div
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-2 text-[12px]"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-primary)' }}
          data-testid="html-candidate-header"
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }} data-testid="html-candidate-title">
              {currentFixture.title}
            </span>
            <span
              className="shrink-0 rounded-[var(--radius-sm)] px-1.5 py-0.5 font-mono text-[11px]"
              style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
              data-testid="html-candidate-version"
            >
              {versionTag}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2 text-[11px]" style={{ color: 'var(--text-muted)' }}>
            <span data-testid="html-candidate-layout-meta">{layoutModeBadge}</span>
            <span aria-hidden="true">·</span>
            <span data-testid="html-candidate-tool-evidence">{currentFixture.toolEvidenceSummary}</span>
          </div>
        </div>

        {/* 复用正式 WorkspaceSubtoolbar：预览/源码 + 批注开关 + 适应窗口/实际尺寸/设备预览 */}
        <WorkspaceSubtoolbar
          testId="html-candidate-subtoolbar"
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
          annotateAction={viewMode === 'preview' && pageState === 'ready'
            ? {
                active: annotateActive,
                onToggle: () => {
                  clearPickedSelection()
                  setAnnotateActive(!annotateActive)
                },
              }
            : undefined}
          trailing={viewMode === 'preview' ? (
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
        />

        {/* 设备预设二级选择条（仅在设备预览模式出现） */}
        {viewMode === 'preview' && viewportMode === 'device' && (
          <div
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5 text-[11.5px]"
            style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-secondary)' }}
            data-testid="html-candidate-device-bar"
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
                label: preset.label,
                icon: preset.id === 'desktop'
                  ? <Monitor size={12} />
                  : preset.id === 'tablet'
                    ? <Tablet size={12} />
                    : <Smartphone size={12} />,
              }))}
            />
            <span style={{ color: 'var(--text-muted)' }}>缩放 {scalePercent}%</span>
          </div>
        )}

        {/* 同版本标注摘要条（仅展示属于当前文件版本的已发送/已入队标注） */}
        {(lastDispatched && lastDispatched.filePath === currentFixture.filePath && lastDispatched.versionTag === versionTag) && (
          <div
            className="shrink-0 border-b px-3 py-1.5 text-[11px]"
            style={{ borderColor: 'var(--border-subtle)', background: 'var(--accent-subtle)', color: 'var(--accent-fg)' }}
            data-testid="html-candidate-dispatched"
          >
            已绑定 {lastDispatched.versionTag} 发出批注：{lastDispatched.text.split('\n')[0]}
          </div>
        )}

        {/* 主体区域：源码视图 / 加载态 / 空态 / 失败态 / 居中缩放预览舞台 */}
        {viewMode === 'source' ? (
          <div className="min-h-0 flex-1 overflow-hidden" data-testid="html-candidate-source">
            <CodeMirrorEditor
              filePath={currentFixture.filePath}
              content={effectiveHtml}
              languageHint="html"
              readOnly
              embedded
            />
          </div>
        ) : pageState === 'loading' ? (
          <div
            className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-[12.5px]"
            style={{ color: 'var(--text-muted)' }}
            data-testid="html-candidate-loading"
          >
            <Loader2 size={20} className="animate-spin" aria-hidden="true" />
            <span>正在离线沙箱中加载预览…</span>
          </div>
        ) : pageState === 'empty' ? (
          <div className="min-h-0 flex-1 overflow-auto p-4" data-testid="html-candidate-empty">
            <EmptyState
              variant="minimal"
              title="HTML 文件为空"
              description="当前文件没有可渲染的 HTML 内容，可切回默认样张或编辑源码后再预览。"
              action={(
                <ActionButton size="sm" onClick={() => setPageState('ready')}>
                  载入默认样张
                </ActionButton>
              )}
            />
          </div>
        ) : pageState === 'error' ? (
          <div className="min-h-0 flex-1 overflow-auto p-4" data-testid="html-candidate-error">
            <ErrorState
              title="离线预览渲染失败"
              description="隔离预览实例未能完成本次渲染，请重试或切换源码视图检查标记语法。"
              action={(
                <ActionButton size="sm" tone="accent" onClick={() => setPageState('ready')}>
                  <RotateCcw size={13} />
                  <span>重试渲染</span>
                </ActionButton>
              )}
            />
          </div>
        ) : (
          <div
            ref={stageRef}
            className={`workspace-surface-stage min-h-0 flex-1 p-3 ${layout.scrollable ? 'overflow-auto' : 'flex items-center justify-center overflow-hidden'}`}
            data-testid="html-candidate-stage"
            data-viewport-mode={viewportMode}
            data-matched-svg={String(layout.matchedSvgCanvas)}
            data-responsive-fill={String(layout.responsiveFill)}
            data-scale={String(layout.scale)}
            data-virtual-width={String(layout.virtualWidth)}
            data-virtual-height={String(layout.virtualHeight)}
          >
            <div
              className="workspace-surface-paper relative shrink-0 overflow-hidden rounded-[var(--radius-card)] border shadow-[var(--shadow-sm)]"
              style={{
                width: layout.responsiveFill ? '100%' : layout.displayWidth,
                height: layout.responsiveFill ? '100%' : layout.displayHeight,
                borderColor: 'var(--border-color)',
                background: '#ffffff',
              }}
              data-testid="html-candidate-canvas-shell"
            >
              <iframe
                key={channelToken}
                ref={iframeRef}
                title={currentFixture.title}
                sandbox="allow-scripts"
                srcDoc={offlinePickerSrcDoc}
                onLoad={syncPickerToIframe}
                className="border-0 bg-white"
                style={layout.responsiveFill
                  ? { width: '100%', height: '100%', display: 'block' }
                  : {
                      width: layout.virtualWidth,
                      height: layout.virtualHeight,
                      transform: `scale(${layout.scale})`,
                      transformOrigin: 'top left',
                      display: 'block',
                    }}
                data-testid="html-candidate-iframe"
              />
              {annotateActive && (
                <div
                  role="button"
                  tabIndex={0}
                  aria-label="在缩放预览画布上点击标注"
                  className="absolute inset-0 cursor-crosshair"
                  data-testid="html-candidate-annotate-overlay"
                  onClick={handleOverlayPickClick}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      clearPickedSelection()
                    }
                  }}
                >
                  {picked && picked.rect && picked.rect.left !== undefined && picked.rect.top !== undefined && (
                    <span
                      className="pointer-events-none absolute h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow"
                      style={{
                        left: `${(picked.rect.left / Math.max(1, layout.virtualWidth)) * 100}%`,
                        top: `${(picked.rect.top / Math.max(1, layout.virtualHeight)) * 100}%`,
                        background: 'var(--accent-emphasis)',
                      }}
                      data-testid="html-candidate-pick-marker"
                    />
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {/* 悬浮标注栏（按缩放视口坐标换算定位） */}
        {viewMode === 'preview' && pageState === 'ready' && (
          <AnnotationBar
            testId="html-candidate-annotation-bar"
            filePath={currentFixture.filePath}
            annotateActive={annotateActive}
            anchorLabel={picked ? `${picked.selector} · ${versionTag}` : null}
            anchorRect={pickedAnchorRect}
            excerpt={picked ? (picked.textSnippet || `<${picked.tagName}>`) : undefined}
            emptyHint={annotateActive ? '请在上方画布中点击任意元素进行缩放定位标注' : '开启上方批注图标后，即可点选页面元素'}
            placeholder="输入修改建议（将附带当前版本与实际视口信息）…"
            onClearAnchor={() => {
              clearPickedSelection()
            }}
            onAddToQueue={(comment) => handleDispatchAnnotation(comment, true)}
            onSubmit={(comment) => handleDispatchAnnotation(comment, false)}
          />
        )}
      </div>

      {/* 本版本已入队标注数反馈 */}
      {currentVersionAnnotations.length > 0 && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-card)] border px-3 py-2 text-[12px]"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--card-bg)', color: 'var(--text-secondary)' }}
          data-testid="html-candidate-annotation-list"
        >
          <span>
            当前版本（{versionTag}）已记录 {currentVersionAnnotations.length} 条标注：
            {currentVersionAnnotations.map((a) => a.selector).join('、')}
          </span>
          <ActionButton
            size="sm"
            variant="plain"
            onClick={() => setAnnotations((prev) => prev.filter((a) => !(a.filePath === currentFixture.filePath && a.versionTag === versionTag)))}
          >
            清空当前版本标注
          </ActionButton>
        </div>
      )}
    </div>
  )
}
