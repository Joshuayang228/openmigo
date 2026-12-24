/**
 * Playground HTML 预览隔离样张数据（仅留在 Playground 与测试中，不进入正式生产路径）。
 *
 * 背景：P1 回流后，正式画幅与缩放纯函数已收敛到 `src/components/chat/right-dock/preview/html-viewport-utils.ts`，
 *       Playground 通过复用正式 `HtmlAnnotatePreview` 验证 1200×675 全屏 slice SVG、普通响应式网页与多 SVG 组合页。
 * 设计意图：将三份静态隔离 HTML 样张与正式预览内核彻底解耦，防止测试夹具混入生产包。
 * 关键约束：保留原样 `preserveAspectRatio="xMidYMid slice"` 与四角标记，用于持续回归窄栏画幅适配。
 */

export interface HtmlPreviewFixtureItem {
  filePath: string
  label: string
  title: string
  html: string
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

export const HTML_PREVIEW_FIXTURES: readonly HtmlPreviewFixtureItem[] = [
  {
    filePath: 'preview/hero-svg.html',
    label: '全屏 SVG (1200×675)',
    title: '1200×675 全屏横版 SVG 样张',
    html: HERO_SVG_SLICE_HTML,
  },
  {
    filePath: 'preview/landing-page.html',
    label: '普通响应式网页',
    title: '普通响应式网页样张',
    html: RESPONSIVE_LANDING_HTML,
  },
  {
    filePath: 'preview/multi-svg.html',
    label: '多 SVG 组合页',
    title: '双图表多 SVG 网页样张',
    html: MULTI_SVG_PAGE_HTML,
  },
] as const
