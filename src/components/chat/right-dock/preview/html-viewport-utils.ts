/**
 * 正式工作区 HTML 预览画幅适配、缩放几何、离线安全 CSP 与坐标换算纯函数内核。
 *
 * 背景：右侧工作区窄栏（如 510×1323）直接按容器尺寸渲染 1200×675 全屏 slice SVG 时会裁切左右两侧；
 *       而普通响应式网页不能被强行锁定在固定宽高比中，否则会破坏自然换行与纵向滚动。
 * 设计意图：将单全屏 SVG 画幅检测、适应窗口 / 实际尺寸 / 设备预览布局计算、缩放后 iframe 标注坐标正逆换算、
 *           离线安全 CSP 注入与确定性文件版本指纹全部收敛为无副作用纯函数，由正式 HtmlAnnotatePreview 与测试单源复用。
 * 关键约束：绝不修改原始 HTML 正文；仅当主体为单个全屏 SVG 且具备有效四段正数 viewBox 时默认匹配画幅；
 *           离线 CSP 禁止放宽 connect-src / frame-src / object-src / base-uri。
 */

export type HtmlPreviewViewportMode = 'fit' | 'actual' | 'device'
export type HtmlPreviewDevicePresetId = 'desktop' | 'tablet' | 'mobile'

export interface HtmlPreviewDevicePreset {
  id: HtmlPreviewDevicePresetId
  label: string
  width: number
  height: number
}

export const PREVIEW_DEVICE_PRESETS: readonly HtmlPreviewDevicePreset[] = [
  { id: 'desktop', label: '桌面 1280×720', width: 1280, height: 720 },
  { id: 'tablet', label: '平板 768×1024', width: 768, height: 1024 },
  { id: 'mobile', label: '手机 390×844', width: 390, height: 844 },
] as const

export const OFFLINE_PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' data: blob:",
  "style-src 'unsafe-inline' data: blob:",
  "img-src data: blob:",
  "font-src data: blob:",
  "media-src data: blob:",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
].join('; ')

export interface SingleFullscreenSvgDetection {
  isSingleFullscreenSvg: boolean
  canvasWidth?: number
  canvasHeight?: number
  viewBox?: string
  hasSliceAspectRatio?: boolean
}

/**
 * 判断 HTML 主体是否为「单个全屏 SVG 且具有有效 viewBox」。
 *
 * 背景：单全屏 SVG 海报/架构图常使用 `preserveAspectRatio="xMidYMid slice"` 铺满视口，在窄栏中会被严重裁切。
 * 设计意图：忽略 <head>、<script>、<style>、<meta>、<link>、注释与无内容布局壳，仅在正文存在恰好 1 个含正数 viewBox 的顶级 <svg> 且无其他可见文本/元素时命中画幅匹配。
 * 关键约束：含多个 <svg>、无有效正数 viewBox 或图文混排的普通网页一律返回 false，确保普通网页保持响应式。
 */
export function detectSingleFullscreenSvgCanvas(html: string): SingleFullscreenSvgDetection {
  if (!html || !html.trim()) return { isSingleFullscreenSvg: false }

  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html)
  const rawBody = bodyMatch ? bodyMatch[1] : html
  const cleaned = rawBody
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<(?:meta|link|title)\b[^>]*\/?>/gi, '')
    .trim()

  const svgOpenMatches = [...cleaned.matchAll(/<svg\b([^>]*)>/gi)]
  if (svgOpenMatches.length !== 1) return { isSingleFullscreenSvg: false }

  const outsideSvg = cleaned
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/i, '')
    .replace(/<\/?(?:html|body|main|div|section)\b[^>]*>/gi, '')
    .trim()
  if (outsideSvg.length > 0) return { isSingleFullscreenSvg: false }

  const attrs = svgOpenMatches[0][1] || ''
  const viewBoxMatch = /\bviewBox\s*=\s*["']([^"']+)["']/i.exec(attrs)
  if (!viewBoxMatch) return { isSingleFullscreenSvg: false }

  const parts = viewBoxMatch[1].trim().split(/[\s,]+/).map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n)) || parts[2] <= 0 || parts[3] <= 0) {
    return { isSingleFullscreenSvg: false }
  }

  const parMatch = /\bpreserveAspectRatio\s*=\s*["']([^"']+)["']/i.exec(attrs)
  const hasSliceAspectRatio = Boolean(parMatch && /\bslice\b/i.test(parMatch[1]))

  return {
    isSingleFullscreenSvg: true,
    canvasWidth: Math.round(parts[2]),
    canvasHeight: Math.round(parts[3]),
    viewBox: viewBoxMatch[1].trim(),
    hasSliceAspectRatio,
  }
}

export interface PreviewStageLayout {
  /** 是否处于响应填满容器模式（普通网页适应窗口态） */
  responsiveFill: boolean
  /** iframe 内部逻辑视口宽高（px） */
  virtualWidth: number
  virtualHeight: number
  /** 缩放倍率（actual 与 responsiveFill 恒为 1） */
  scale: number
  /** 缩放后在舞台中占据的实际外框宽高（px） */
  displayWidth: number
  displayHeight: number
  /** 舞台是否需要可滚动查看 1:1 像素 */
  scrollable: boolean
  /** 是否启用了单全屏 SVG 画幅匹配 */
  matchedSvgCanvas: boolean
}

export function computePreviewStageLayout(input: {
  mode: HtmlPreviewViewportMode
  devicePresetId: HtmlPreviewDevicePresetId
  availableWidth: number
  availableHeight: number
  svgDetection: SingleFullscreenSvgDetection
}): PreviewStageLayout {
  const safeW = Math.max(120, Math.floor(input.availableWidth))
  const safeH = Math.max(120, Math.floor(input.availableHeight))
  const hasSvgCanvas = Boolean(
    input.svgDetection.isSingleFullscreenSvg
    && input.svgDetection.canvasWidth
    && input.svgDetection.canvasHeight,
  )

  if (input.mode === 'device') {
    const preset = PREVIEW_DEVICE_PRESETS.find((p) => p.id === input.devicePresetId) ?? PREVIEW_DEVICE_PRESETS[0]
    const scale = Math.min(1, safeW / preset.width, safeH / preset.height)
    return {
      responsiveFill: false,
      virtualWidth: preset.width,
      virtualHeight: preset.height,
      scale,
      displayWidth: Math.max(1, Math.round(preset.width * scale)),
      displayHeight: Math.max(1, Math.round(preset.height * scale)),
      scrollable: false,
      matchedSvgCanvas: false,
    }
  }

  if (input.mode === 'actual') {
    const vw = hasSvgCanvas ? input.svgDetection.canvasWidth! : 1280
    const vh = hasSvgCanvas ? input.svgDetection.canvasHeight! : 720
    return {
      responsiveFill: false,
      virtualWidth: vw,
      virtualHeight: vh,
      scale: 1,
      displayWidth: vw,
      displayHeight: vh,
      scrollable: true,
      matchedSvgCanvas: hasSvgCanvas,
    }
  }

  // mode === 'fit'：仅当主体为单个全屏 SVG 且 viewBox 有效时匹配画幅，普通网页保持响应式布局
  if (hasSvgCanvas) {
    const vw = input.svgDetection.canvasWidth!
    const vh = input.svgDetection.canvasHeight!
    const scale = Math.min(1, safeW / vw, safeH / vh)
    return {
      responsiveFill: false,
      virtualWidth: vw,
      virtualHeight: vh,
      scale,
      displayWidth: Math.max(1, Math.round(vw * scale)),
      displayHeight: Math.max(1, Math.round(vh * scale)),
      scrollable: false,
      matchedSvgCanvas: true,
    }
  }

  return {
    responsiveFill: true,
    virtualWidth: safeW,
    virtualHeight: safeH,
    scale: 1,
    displayWidth: safeW,
    displayHeight: safeH,
    scrollable: false,
    matchedSvgCanvas: false,
  }
}

export interface HostRectLike {
  top: number
  left: number
  width: number
  height: number
}

export interface InnerRectLike {
  top: number
  left: number
  width: number
  height: number
  bottom?: number
  right?: number
}

/**
 * 将缩放后 iframe 内部上报的逻辑视口矩形换算为宿主视口坐标，供悬浮标注条与图钉详情卡精准定位。
 */
export function mapIframeRectToHostRect(
  iframeRect: HostRectLike,
  innerRect: InnerRectLike,
  virtualWidth: number,
  virtualHeight: number,
): { top: number; left: number; bottom: number; right: number; width: number; height: number } {
  const scaleX = virtualWidth > 0 ? iframeRect.width / virtualWidth : 1
  const scaleY = virtualHeight > 0 ? iframeRect.height / virtualHeight : 1
  const top = iframeRect.top + innerRect.top * scaleY
  const left = iframeRect.left + innerRect.left * scaleX
  const width = innerRect.width * scaleX
  const height = innerRect.height * scaleY
  const bottom = innerRect.bottom !== undefined ? iframeRect.top + innerRect.bottom * scaleY : top + height
  const right = innerRect.right !== undefined ? iframeRect.left + innerRect.right * scaleX : left + width
  return {
    top: Math.round(top * 10) / 10,
    left: Math.round(left * 10) / 10,
    bottom: Math.round(bottom * 10) / 10,
    right: Math.round(right * 10) / 10,
    width: Math.round(width * 10) / 10,
    height: Math.round(height * 10) / 10,
  }
}

/**
 * 将宿主屏幕点击坐标按当前缩放倍率逆变换回 iframe 逻辑视口坐标，供离线 CSP srcDoc 降级下精准标注。
 */
export function mapHostPointToLogicalViewport(
  iframeRect: HostRectLike,
  clientPoint: { x: number; y: number },
  virtualWidth: number,
  virtualHeight: number,
): { x: number; y: number; clamped: boolean } {
  const safeRectW = Math.max(1, iframeRect.width)
  const safeRectH = Math.max(1, iframeRect.height)
  const rawX = ((clientPoint.x - iframeRect.left) / safeRectW) * virtualWidth
  const rawY = ((clientPoint.y - iframeRect.top) / safeRectH) * virtualHeight
  const x = Math.round(Math.max(0, Math.min(virtualWidth, rawX)))
  const y = Math.round(Math.max(0, Math.min(virtualHeight, rawY)))
  return {
    x,
    y,
    clamped: rawX < 0 || rawX > virtualWidth || rawY < 0 || rawY > virtualHeight,
  }
}

export function injectOfflinePreviewCsp(html: string): string {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${OFFLINE_PREVIEW_CSP}">`
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (match) => `${match}\n${cspMeta}`)
  }
  return `${cspMeta}\n${html}`
}

/**
 * 为当前文件与正文内容计算确定性短版本指纹（FNV-1a 32-bit 双路十六进制），用于通道隔离与版本一致性校验。
 */
export function computePreviewVersionTag(filePath: string, content: string): string {
  const input = `${filePath}\0${content}`
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i)
    h1 ^= code
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= code + i
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return `v-${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(4, '0').slice(0, 4)}`
}
