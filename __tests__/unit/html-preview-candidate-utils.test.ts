import { describe, expect, it } from 'vitest'
import {
  OFFLINE_PREVIEW_CSP,
  PREVIEW_DEVICE_PRESETS,
  computePreviewStageLayout,
  computePreviewVersionTag,
  detectSingleFullscreenSvgCanvas,
  injectOfflinePreviewCsp,
  mapHostPointToLogicalViewport,
  mapIframeRectToHostRect,
} from '../../src/components/chat/right-dock/preview/html-viewport-utils'
import {
  HERO_SVG_SLICE_HTML,
  MULTI_SVG_PAGE_HTML,
  RESPONSIVE_LANDING_HTML,
} from '../../src/components/playground/html-preview-fixtures'

describe('工作区 HTML 预览画幅适配与视口换算纯函数单测', () => {
  it('仅当主体为单个全屏 SVG 且 viewBox 有效时识别为画幅匹配，普通网页与多 SVG 页不误判', () => {
    const hero = detectSingleFullscreenSvgCanvas(HERO_SVG_SLICE_HTML)
    expect(hero).toEqual({
      isSingleFullscreenSvg: true,
      canvasWidth: 1200,
      canvasHeight: 675,
      viewBox: '0 0 1200 675',
      hasSliceAspectRatio: true,
    })

    expect(detectSingleFullscreenSvgCanvas(RESPONSIVE_LANDING_HTML).isSingleFullscreenSvg).toBe(false)
    expect(detectSingleFullscreenSvgCanvas(MULTI_SVG_PAGE_HTML).isSingleFullscreenSvg).toBe(false)
    expect(detectSingleFullscreenSvgCanvas('<html><body><svg viewBox="0 0 -10 100"></svg></body></html>').isSingleFullscreenSvg).toBe(false)
    expect(detectSingleFullscreenSvgCanvas('<html><body><svg></svg></body></html>').isSingleFullscreenSvg).toBe(false)
    expect(detectSingleFullscreenSvgCanvas('').isSingleFullscreenSvg).toBe(false)
  })

  it('1200×675 全屏 SVG 在 510×1323 窄栏（净可用 486×1299）适应窗口完整容纳且保持 16:9', () => {
    const svg = detectSingleFullscreenSvgCanvas(HERO_SVG_SLICE_HTML)
    const fitLayout = computePreviewStageLayout({
      mode: 'fit',
      devicePresetId: 'desktop',
      availableWidth: 486,
      availableHeight: 1299,
      svgDetection: svg,
    })
    expect(fitLayout.matchedSvgCanvas).toBe(true)
    expect(fitLayout.responsiveFill).toBe(false)
    expect(fitLayout.virtualWidth).toBe(1200)
    expect(fitLayout.virtualHeight).toBe(675)
    expect(fitLayout.scale).toBeCloseTo(486 / 1200, 4)
    expect(fitLayout.displayWidth).toBeLessThanOrEqual(486)
    expect(fitLayout.displayHeight).toBeLessThanOrEqual(1299)
    expect(fitLayout.displayWidth / fitLayout.displayHeight).toBeCloseTo(1200 / 675, 1)

    // 实际尺寸保持 1:1 并允许滚动
    const actualLayout = computePreviewStageLayout({
      mode: 'actual',
      devicePresetId: 'desktop',
      availableWidth: 486,
      availableHeight: 1299,
      svgDetection: svg,
    })
    expect(actualLayout).toMatchObject({
      virtualWidth: 1200,
      virtualHeight: 675,
      scale: 1,
      displayWidth: 1200,
      displayHeight: 675,
      scrollable: true,
    })

    // 设备预览依次覆盖桌面 / 平板 / 手机
    expect(PREVIEW_DEVICE_PRESETS.map((p) => p.id)).toEqual(['desktop', 'tablet', 'mobile'])
    const tabletLayout = computePreviewStageLayout({
      mode: 'device',
      devicePresetId: 'tablet',
      availableWidth: 486,
      availableHeight: 1299,
      svgDetection: svg,
    })
    expect(tabletLayout).toMatchObject({
      virtualWidth: 768,
      virtualHeight: 1024,
      matchedSvgCanvas: false,
    })
    expect(tabletLayout.displayWidth).toBeLessThanOrEqual(486)

    const mobileLayout = computePreviewStageLayout({
      mode: 'device',
      devicePresetId: 'mobile',
      availableWidth: 486,
      availableHeight: 1299,
      svgDetection: svg,
    })
    expect(mobileLayout).toMatchObject({
      virtualWidth: 390,
      virtualHeight: 844,
      scale: 1,
      displayWidth: 390,
      displayHeight: 844,
      matchedSvgCanvas: false,
    })
  })

  it('普通网页在适应窗口下保持响应式填满，不锁死画幅', () => {
    const landing = detectSingleFullscreenSvgCanvas(RESPONSIVE_LANDING_HTML)
    const fitLayout = computePreviewStageLayout({
      mode: 'fit',
      devicePresetId: 'desktop',
      availableWidth: 486,
      availableHeight: 900,
      svgDetection: landing,
    })
    expect(fitLayout.responsiveFill).toBe(true)
    expect(fitLayout.matchedSvgCanvas).toBe(false)
    expect(fitLayout.scale).toBe(1)
    expect(fitLayout.displayWidth).toBe(486)
    expect(fitLayout.displayHeight).toBe(900)
  })

  it('缩放标注坐标转换与离线 CSP / 文件版本指纹保持不变量', () => {
    // 模拟 1200×675 缩放到 480×270 (scale=0.4)，位于宿主 (100, 200)
    const mapped = mapIframeRectToHostRect(
      { left: 100, top: 200, width: 480, height: 270 },
      { left: 1040, top: 603, width: 136, height: 48 },
      1200,
      675,
    )
    expect(mapped).toEqual({
      left: 516,
      top: 441.2,
      width: 54.4,
      height: 19.2,
      right: 570.4,
      bottom: 460.4,
    })

    // 逆变换：宿主点击右下角 (543.2, 450.8) 精确还原回 1200×675 逻辑坐标 (1108, 627)
    const logical = mapHostPointToLogicalViewport(
      { left: 100, top: 200, width: 480, height: 270 },
      { x: 543.2, y: 450.8 },
      1200,
      675,
    )
    expect(logical).toEqual({ x: 1108, y: 627, clamped: false })

    const withCsp = injectOfflinePreviewCsp('<!doctype html><html><head><title>X</title></head><body></body></html>')
    expect(withCsp).toContain(OFFLINE_PREVIEW_CSP)
    expect(withCsp).toContain("connect-src 'none'")
    expect(withCsp).toContain("frame-src 'none'")

    const v1 = computePreviewVersionTag('preview/hero-svg.html', HERO_SVG_SLICE_HTML)
    const v2 = computePreviewVersionTag('preview/hero-svg.html', HERO_SVG_SLICE_HTML.replace('slice', 'meet'))
    expect(v1).toMatch(/^v-[0-9a-f]{12}$/)
    expect(v1).not.toBe(v2)
    expect(v1).not.toBe(computePreviewVersionTag('preview/copy.html', HERO_SVG_SLICE_HTML))
  })
})
