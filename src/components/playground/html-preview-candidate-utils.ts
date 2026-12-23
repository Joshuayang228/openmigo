/**
 * Playground HTML 适应画幅与设备预览候选的纯函数内核与隔离样张。
 *
 * 背景：窄侧栏直接按容器宽高渲染 1200×675 全屏 slice SVG 时会裁掉画面左右两端；
 *       普通响应式网页又不能被强行锁死在固定宽高比中。
 * 设计意图：将单全屏 SVG 识别、适应窗口/实际尺寸/设备预览几何计算、缩放后标注坐标换算、
 *           离线安全 CSP 注入与确定性文件版本指纹全部收口为纯函数，既便于单测与 E2E 验证，
 *           也为后续经用户确认后回流正式 HtmlAnnotatePreview 做好零分叉准备。
 * 关键约束：绝不修改原始 HTML 文本；仅当主体为单个全屏 SVG 且 viewBox 有效时默认匹配画幅；
 *           iframe 必须保持 sandbox="allow-scripts" 与纯离线 CSP。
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
 * 规则：
 * - 忽略 <head>、<script>、<style>、<meta>、<link>、注释；
 * - 仅允许存在 1 个顶级 <svg> 且该 <svg> 具有 4 段正数 viewBox（width > 0, height > 0）；
 * - 其余正文区域不得包含其他可见内容标签或非空正文文本，避免普通图文网页被误判为单全屏 SVG。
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

  // 移除整个 <svg>...</svg> 后，剩下的外层包装壳不得含可见内容标签或非空文本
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
 * 将缩放后 iframe 内部上报的逻辑视口矩形换算为宿主视口坐标，供悬浮标注条精准定位。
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
 * 将宿主屏幕点击坐标按当前缩放倍率逆变换回 iframe 逻辑视口坐标，供离线 CSP 下缩放画布精准标注。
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
 * 为隔离候选文件计算确定性短版本指纹（FNV-1a 32-bit 双路十六进制），用于确保标题、内容、标注和工具证据同版本绑定。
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

export interface PreviewCandidateFixture {
  filePath: string
  label: string
  title: string
  html: string
  toolEvidenceSummary: string
}

/** 1200×675 横向全屏 SVG（原始保留 preserveAspectRatio="xMidYMid slice"，四角有显式角标供几何验收） */
export const HERO_SVG_SLICE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>1200×675 全屏横版 SVG 样张</title>
<style>
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #0f172a; }
  svg { display: block; width: 100vw; height: 100vh; }
</style>
</head>
<body>
<svg id="hero-svg-canvas" viewBox="0 0 1200 675" preserveAspectRatio="xMidYMid slice" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="bg-grad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0f172a" />
      <stop offset="55%" stop-color="#1e3a5f" />
      <stop offset="100%" stop-color="#14532d" />
    </linearGradient>
  </defs>
  <rect x="0" y="0" width="1200" height="675" fill="url(#bg-grad)" />
  <rect x="12" y="12" width="1176" height="651" rx="18" fill="none" stroke="#38bdf8" stroke-width="4" stroke-dasharray="14 8" />
  <g id="corner-top-left">
    <rect x="24" y="24" width="136" height="48" rx="10" fill="#facc15" />
    <text x="92" y="54" text-anchor="middle" font-size="18" font-weight="700" fill="#0f172a">左上角 TL</text>
  </g>
  <g id="corner-top-right">
    <rect x="1040" y="24" width="136" height="48" rx="10" fill="#4ade80" />
    <text x="1108" y="54" text-anchor="middle" font-size="18" font-weight="700" fill="#0f172a">右上角 TR</text>
  </g>
  <g id="corner-bottom-left">
    <rect x="24" y="603" width="136" height="48" rx="10" fill="#38bdf8" />
    <text x="92" y="633" text-anchor="middle" font-size="18" font-weight="700" fill="#0f172a">左下角 BL</text>
  </g>
  <g id="corner-bottom-right">
    <rect x="1040" y="603" width="136" height="48" rx="10" fill="#fb923c" />
    <text x="1108" y="633" text-anchor="middle" font-size="18" font-weight="700" fill="#0f172a">右下角 BR</text>
  </g>
  <g id="center-badge">
    <rect x="330" y="220" width="540" height="235" rx="22" fill="rgba(15,23,42,0.72)" stroke="rgba(148,163,184,0.4)" stroke-width="2" />
    <text x="600" y="305" text-anchor="middle" font-size="40" font-weight="800" fill="#f8fafc">1200 × 675 全屏画幅</text>
    <text x="600" y="362" text-anchor="middle" font-size="22" fill="#cbd5e1">保留原文件 slice · 适应窗口四角完整可见</text>
    <text x="600" y="410" text-anchor="middle" font-size="17" fill="#38bdf8">支持点击缩放画布直接标注</text>
  </g>
</svg>
</body>
</html>`

/** 普通响应式网页（无全屏单 SVG，适应窗口默认保持响应式流式布局并支持滚动与交互） */
export const RESPONSIVE_LANDING_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>普通响应式网页样张</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif; color: #1e293b; background: #f8fafc; }
  header { padding: 20px 24px; border-bottom: 1px solid #e2e8f0; background: #ffffff; display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
  main { padding: 24px; max-width: 820px; margin: 0 auto; display: grid; gap: 16px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; }
  .card { background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 16px; }
  button { border: 0; border-radius: 8px; padding: 8px 14px; font-size: 13px; font-weight: 600; background: #0f766e; color: #ffffff; cursor: pointer; }
  .tall-block { min-height: 1100px; background: linear-gradient(180deg, #ffffff, #f1f5f9); border: 1px dashed #cbd5e1; border-radius: 12px; padding: 20px; }
</style>
</head>
<body>
  <header>
    <strong id="page-brand">普通响应式工作区页面</strong>
    <button id="counter-btn" type="button">点击计数：0</button>
  </header>
  <main>
    <h1 id="landing-heading" style="margin:0;font-size:22px;">普通网页默认保持响应式布局</h1>
    <p style="margin:0;color:#475569;line-height:1.6;">本页不是单全屏 SVG，因此在「适应窗口」下直接填满当前可用宽度并自然换行，不强行按 16:9 缩放。</p>
    <div class="grid">
      <div class="card"><strong>布局自适</strong><p style="margin:6px 0 0;color:#64748b;font-size:13px;">窄屏自动叠放，宽屏并排展示。</p></div>
      <div class="card">
        <strong>交互直通</strong>
        <p style="margin:6px 0 0;color:#64748b;font-size:13px;">关闭批注时可直接展开交互区块与纵向滚动。</p>
        <details id="interactive-details" style="margin-top:8px;">
          <summary id="interactive-summary" style="cursor:pointer;color:#0f766e;font-weight:600;">展开布局校验说明</summary>
          <p id="interactive-detail-body" style="margin:6px 0 0;color:#334155;font-size:12.5px;">已展开：响应式页面保持原生滚动与交互。</p>
        </details>
      </div>
    </div>
    <div class="tall-block" id="scroll-section">
      <strong>纵向滚动校验区</strong>
      <p style="color:#64748b;font-size:13px;">用于验证响应式页面与实际尺寸下的自然滚动行为。</p>
    </div>
  </main>
  <script>
    let count = 0;
    document.getElementById('counter-btn').addEventListener('click', () => {
      count += 1;
      document.getElementById('counter-btn').textContent = '点击计数：' + count;
    });
  </script>
</body>
</html>`

/** 含多个 SVG 的页面（验证只有单全屏 SVG 才匹配画幅，多 SVG 页面保持响应式） */
export const MULTI_SVG_PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>双图表多 SVG 网页样张</title>
<style>
  body { margin: 0; padding: 20px; font-family: system-ui, sans-serif; background: #ffffff; color: #0f172a; }
  .row { display: flex; flex-wrap: wrap; gap: 16px; margin-top: 12px; }
  .box { flex: 1 1 200px; border: 1px solid #cbd5e1; border-radius: 10px; padding: 12px; }
</style>
</head>
<body>
  <h2 id="multi-svg-title" style="margin:0;font-size:18px;">多 SVG 组合页（保持响应式）</h2>
  <div class="row">
    <div class="box">
      <svg viewBox="0 0 200 100" width="100%" height="90"><rect width="200" height="100" rx="8" fill="#dbeafe"/><text x="100" y="56" text-anchor="middle" font-size="14" fill="#1e3a8a">图表 A</text></svg>
    </div>
    <div class="box">
      <svg viewBox="0 0 200 100" width="100%" height="90"><rect width="200" height="100" rx="8" fill="#dcfce7"/><text x="100" y="56" text-anchor="middle" font-size="14" fill="#14532d">图表 B</text></svg>
    </div>
  </div>
</body>
</html>`

export const HTML_PREVIEW_CANDIDATE_FIXTURES: readonly PreviewCandidateFixture[] = [
  {
    filePath: 'preview/hero-svg.html',
    label: '全屏 SVG (1200×675)',
    title: '1200×675 全屏横版 SVG 样张',
    html: HERO_SVG_SLICE_HTML,
    toolEvidenceSummary: '单帧观察 + 结构检查 · 视口 1200×675 · 四角无裁切',
  },
  {
    filePath: 'preview/landing-page.html',
    label: '普通响应式网页',
    title: '普通响应式网页样张',
    html: RESPONSIVE_LANDING_HTML,
    toolEvidenceSummary: '结构检查 · 响应式流式布局 · 0 横向溢出',
  },
  {
    filePath: 'preview/multi-svg.html',
    label: '多 SVG 组合页',
    title: '双图表多 SVG 网页样张',
    html: MULTI_SVG_PAGE_HTML,
    toolEvidenceSummary: '结构检查 · 含 2 个 SVG · 按普通网页渲染',
  },
] as const
