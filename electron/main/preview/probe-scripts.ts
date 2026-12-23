/**
 * 隔离预览页面的固定受限探测脚本与图像编码/帧差分析纯函数。
 *
 * 背景：preview_inspect 与 preview_interact 禁止执行模型传入的任意脚本，只能运行经过审计的固定只读/受限动作；
 *       preview_screenshot 与 preview_frames 需要统一的 JPEG 压缩、像素与字节预算控制、空白帧检测及相邻帧像素差计算。
 * 设计意图：把页面内受限脚本模板和 sharp 图像处理提取为独立纯模块，既降低 Electron 引擎复杂度，
 *           又方便单元测试直接验证边界与编码预算。
 * 关键约束：所有来自工具参数的字符串（selector/text）必须经 JSON.stringify 作为数据字面量嵌入，
 *           严禁拼接可执行语句或调用 eval/Function；页面返回的所有文本统一截断并视作不可信数据。
 */

import sharp from 'sharp'
import type { ImageAttachment } from '../../../src/shared/types'

/**
 * 构建固定只读 DOM 结构/尺寸/溢出/SVG 裁切探测脚本。
 */
export function buildInspectPageScript(input: { selector?: string; maxElements: number }): string {
  const payload = JSON.stringify({
    selector: input.selector ?? null,
    maxElements: Math.max(1, Math.min(60, Math.floor(input.maxElements))),
  })
  return `(() => {
    const cfg = ${payload};
    const clipText = (value, max) => {
      const normalized = String(value ?? '').replace(/\\s+/g, ' ').trim();
      return normalized.length > max ? normalized.slice(0, max - 1) + '…' : normalized;
    };
    const round = (n) => Number.isFinite(n) ? Math.round(n * 10) / 10 : 0;
    const toRect = (r) => ({ x: round(r.left), y: round(r.top), width: round(r.width), height: round(r.height) });
    const cssEscape = (s) => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
      ? CSS.escape(s)
      : String(s).replace(/[^a-zA-Z0-9_-]/g, '\\\\$&');
    const buildSelector = (el) => {
      if (!el || !el.tagName) return '';
      const tag = el.tagName.toLowerCase();
      if (el.id) return '#' + cssEscape(el.id);
      const testId = el.getAttribute && el.getAttribute('data-testid');
      if (testId) return tag + '[data-testid="' + String(testId).replace(/"/g, '\\\\"') + '"]';
      const aria = el.getAttribute && el.getAttribute('aria-label');
      if (aria && aria.length <= 40) return tag + '[aria-label="' + String(aria).replace(/"/g, '\\\\"') + '"]';
      const classes = typeof el.className === 'string'
        ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2).map(cssEscape).join('.')
        : '';
      let sel = classes ? (tag + '.' + classes) : tag;
      try {
        if (document.querySelectorAll(sel).length === 1) return sel;
      } catch {}
      const parent = el.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter((c) => c.tagName === el.tagName);
        if (siblings.length > 1) {
          sel += ':nth-of-type(' + (siblings.indexOf(el) + 1) + ')';
        }
      }
      return sel.slice(0, 120);
    };
    const isVisible = (el, rect, style) => {
      if (!rect || (rect.width <= 0 && rect.height <= 0)) return false;
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
      return true;
    };
    const computeClipped = (rect, vw, vh) => {
      const edges = [];
      const overflowPx = {
        left: round(Math.max(0, -rect.left)),
        right: round(Math.max(0, rect.right - vw)),
        top: round(Math.max(0, -rect.top)),
        bottom: round(Math.max(0, rect.bottom - vh)),
      };
      if (overflowPx.left > 1) edges.push('left');
      if (overflowPx.right > 1) edges.push('right');
      if (overflowPx.top > 1) edges.push('top');
      if (overflowPx.bottom > 1) edges.push('bottom');
      return { edges, overflowPx };
    };

    const docEl = document.documentElement;
    const body = document.body;
    const vw = window.innerWidth || (docEl ? docEl.clientWidth : 0);
    const vh = window.innerHeight || (docEl ? docEl.clientHeight : 0);
    const clientWidth = docEl ? docEl.clientWidth : vw;
    const clientHeight = docEl ? docEl.clientHeight : vh;
    const scrollWidth = Math.max(docEl ? docEl.scrollWidth : 0, body ? body.scrollWidth : 0, clientWidth);
    const scrollHeight = Math.max(docEl ? docEl.scrollHeight : 0, body ? body.scrollHeight : 0, clientHeight);
    const horizontalOverflowPx = Math.max(0, Math.round(scrollWidth - clientWidth));
    const verticalOverflowPx = Math.max(0, Math.round(scrollHeight - clientHeight));

    // 检测主体是否为单个全屏 SVG 及是否被裁切（含 slice 裁切风险检查）
    const svgs = Array.from(document.querySelectorAll('svg'));
    let svgSummary = null;
    if (svgs.length > 0) {
      const primarySvg = svgs[0];
      const svgRect = primarySvg.getBoundingClientRect();
      const bodyChildren = body ? Array.from(body.children).filter((el) => {
        const tag = el.tagName.toLowerCase();
        return tag !== 'script' && tag !== 'style' && tag !== 'link';
      }) : [];
      const isSingleFullscreenSvg = svgs.length === 1
        && bodyChildren.length <= 2
        && svgRect.width >= vw * 0.75
        && svgRect.height >= vh * 0.5;
      const viewBox = primarySvg.getAttribute('viewBox');
      const preserveAspectRatio = primarySvg.getAttribute('preserveAspectRatio');
      const clipped = computeClipped(svgRect, vw, vh);
      // 当 SVG 使用 slice 缩放且画幅宽高比与容器宽高比明显不同时，图形有效内容两端会被裁切
      if (viewBox && preserveAspectRatio && /\\bslice\\b/i.test(preserveAspectRatio)) {
        const parts = viewBox.trim().split(/[\\s,]+/).map(Number);
        if (parts.length === 4 && parts[2] > 0 && parts[3] > 0 && svgRect.width > 0 && svgRect.height > 0) {
          const vbRatio = parts[2] / parts[3];
          const boxRatio = svgRect.width / svgRect.height;
          if (vbRatio > boxRatio * 1.02) {
            if (!clipped.edges.includes('left')) clipped.edges.push('left');
            if (!clipped.edges.includes('right')) clipped.edges.push('right');
          } else if (vbRatio < boxRatio * 0.98) {
            if (!clipped.edges.includes('top')) clipped.edges.push('top');
            if (!clipped.edges.includes('bottom')) clipped.edges.push('bottom');
          }
        }
      }
      svgSummary = {
        isSingleFullscreenSvg,
        svgCount: svgs.length,
        viewBox: viewBox ? clipText(viewBox, 80) : null,
        preserveAspectRatio: preserveAspectRatio ? clipText(preserveAspectRatio, 80) : null,
        rect: toRect(svgRect),
        clippedEdges: clipped.edges,
      };
    }

    // 扫描可见溢出或被视口裁切的元素（上限 15）
    const clippedOrOverflowingElements = [];
    const allElements = body ? Array.from(body.querySelectorAll('*')) : [];
    for (let i = 0; i < allElements.length && clippedOrOverflowingElements.length < 15; i++) {
      const el = allElements[i];
      const tag = el.tagName.toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'meta' || tag === 'link') continue;
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (!isVisible(el, rect, style)) continue;
      const clipped = computeClipped(rect, vw, vh);
      if (clipped.edges.length > 0) {
        clippedOrOverflowingElements.push({
          tag,
          selector: buildSelector(el),
          rect: toRect(rect),
          clippedEdges: clipped.edges,
          overflowPx: clipped.overflowPx,
        });
      }
    }

    // 扫描关键交互/地标元素
    const interactiveQuery = 'a,button,input,textarea,select,[role="button"],[role="tab"],[role="link"],[tabindex],h1,h2,h3,main,header,nav,svg,canvas';
    const interactiveCandidates = Array.from(document.querySelectorAll(interactiveQuery));
    const interactiveElements = [];
    for (let i = 0; i < interactiveCandidates.length && interactiveElements.length < cfg.maxElements; i++) {
      const el = interactiveCandidates[i];
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const visible = isVisible(el, rect, style);
      if (!visible) continue;
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute('role') || undefined;
      const type = el.getAttribute('type') || undefined;
      const disabled = 'disabled' in el ? Boolean(el.disabled) : undefined;
      const text = clipText(
        el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '',
        80,
      );
      interactiveElements.push({
        tag,
        ...(role ? { role: clipText(role, 40) } : {}),
        ...(type ? { type: clipText(type, 40) } : {}),
        selector: buildSelector(el),
        text,
        rect: toRect(rect),
        visible,
        ...(disabled !== undefined ? { disabled } : {}),
      });
    }

    let targetElement = undefined;
    if (cfg.selector) {
      try {
        const el = document.querySelector(cfg.selector);
        if (!el) {
          targetElement = { found: false, selector: cfg.selector };
        } else {
          const style = window.getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          const clipped = computeClipped(rect, vw, vh);
          const value = 'value' in el && typeof el.value === 'string' ? clipText(el.value, 200) : undefined;
          targetElement = {
            found: true,
            selector: cfg.selector,
            tag: el.tagName.toLowerCase(),
            text: clipText(el.innerText || el.textContent || '', 200),
            ...(value !== undefined ? { value } : {}),
            rect: toRect(rect),
            visible: isVisible(el, rect, style),
            display: clipText(style.display, 40),
            visibility: clipText(style.visibility, 40),
            opacity: clipText(style.opacity, 20),
            overflow: clipText(style.overflow, 40),
            clippedEdges: clipped.edges,
            childCount: el.children ? el.children.length : 0,
          };
        }
      } catch (err) {
        return { __invalidSelector: true, message: String(err && err.message ? err.message : err) };
      }
    }

    return {
      title: clipText(document.title || '', 120),
      readyState: String(document.readyState || 'unknown'),
      viewport: {
        innerWidth: vw,
        innerHeight: vh,
        clientWidth,
        clientHeight,
        scrollWidth,
        scrollHeight,
        scrollX: Math.round(window.scrollX || 0),
        scrollY: Math.round(window.scrollY || 0),
      },
      overflow: {
        horizontalOverflowPx,
        verticalOverflowPx,
        hasHorizontalOverflow: horizontalOverflowPx > 1,
        hasVerticalOverflow: verticalOverflowPx > 1,
      },
      svgSummary,
      clippedOrOverflowingElements,
      interactiveElements,
      ...(targetElement ? { targetElement } : {}),
    };
  })()`
}

/**
 * 构建安全定位目标元素脚本（自动滚动入视口并返回点击中心坐标与元素矩形）。
 */
export function buildLocateElementScript(selector: string): string {
  const encoded = JSON.stringify(selector)
  return `(() => {
    const selector = ${encoded};
    let el;
    try {
      el = document.querySelector(selector);
    } catch (err) {
      return { ok: false, reason: 'invalid_selector', message: String(err && err.message ? err.message : err) };
    }
    if (!el) return { ok: false, reason: 'not_found' };
    if (typeof el.scrollIntoView === 'function') {
      try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
    }
    const style = window.getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    if (style.display === 'none' || style.visibility === 'hidden' || rect.width <= 0 || rect.height <= 0) {
      return { ok: false, reason: 'not_visible' };
    }
    const vw = window.innerWidth || document.documentElement.clientWidth || 1;
    const vh = window.innerHeight || document.documentElement.clientHeight || 1;
    const left = Math.max(0, Math.min(vw - 1, rect.left));
    const top = Math.max(0, Math.min(vh - 1, rect.top));
    const right = Math.max(left + 1, Math.min(vw, rect.right));
    const bottom = Math.max(top + 1, Math.min(vh, rect.bottom));
    return {
      ok: true,
      tag: el.tagName.toLowerCase(),
      centerX: Math.round((left + right) / 2),
      centerY: Math.round((top + bottom) / 2),
      rect: { x: Math.round(left), y: Math.round(top), width: Math.max(1, Math.round(right - left)), height: Math.max(1, Math.round(bottom - top)) },
    };
  })()`
}

/**
 * 构建受限文本输入脚本（仅允许对 input/textarea/contenteditable 元素写入纯文本并派发标准输入事件）。
 */
export function buildSafeInputScript(input: { selector: string; text: string; clear: boolean }): string {
  const payload = JSON.stringify(input)
  return `(() => {
    const cfg = ${payload};
    let el;
    try {
      el = document.querySelector(cfg.selector);
    } catch (err) {
      return { ok: false, reason: 'invalid_selector', message: String(err && err.message ? err.message : err) };
    }
    if (!el) return { ok: false, reason: 'not_found' };
    const tag = el.tagName.toLowerCase();
    const isInput = tag === 'input' || tag === 'textarea';
    const isEditable = el.isContentEditable === true;
    if (!isInput && !isEditable) {
      return { ok: false, reason: 'not_editable', tag };
    }
    if ('disabled' in el && el.disabled) {
      return { ok: false, reason: 'disabled', tag };
    }
    if (typeof el.focus === 'function') el.focus();
    if (isInput) {
      const nextVal = cfg.clear ? cfg.text : (String(el.value ?? '') + cfg.text);
      const proto = tag === 'textarea' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, nextVal);
      else el.value = nextVal;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, tag, length: nextVal.length };
    }
    const nextText = cfg.clear ? cfg.text : ((el.textContent || '') + cfg.text);
    el.textContent = nextText;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return { ok: true, tag, length: nextText.length };
  })()`
}

/**
 * 构建受限滚动脚本（仅允许对窗口或目标元素执行有限数值的 scrollBy / scrollTo）。
 */
export function buildSafeScrollScript(input: { selector?: string; x: number; y: number; mode: 'by' | 'to' }): string {
  const payload = JSON.stringify(input)
  return `(() => {
    const cfg = ${payload};
    if (cfg.selector) {
      let el;
      try {
        el = document.querySelector(cfg.selector);
      } catch (err) {
        return { ok: false, reason: 'invalid_selector', message: String(err && err.message ? err.message : err) };
      }
      if (!el) return { ok: false, reason: 'not_found' };
      if (cfg.mode === 'to') {
        el.scrollLeft = cfg.x;
        el.scrollTop = cfg.y;
      } else {
        el.scrollLeft += cfg.x;
        el.scrollTop += cfg.y;
      }
      return { ok: true, target: cfg.selector, scrollX: Math.round(el.scrollLeft), scrollY: Math.round(el.scrollTop) };
    }
    if (cfg.mode === 'to') {
      window.scrollTo(cfg.x, cfg.y);
    } else {
      window.scrollBy(cfg.x, cfg.y);
    }
    return { ok: true, target: 'window', scrollX: Math.round(window.scrollX || 0), scrollY: Math.round(window.scrollY || 0) };
  })()`
}

export interface EncodedPreviewFrame {
  image: ImageAttachment
  width: number
  height: number
  byteLength: number
  possiblyBlank: boolean
  fingerprintRaw: Buffer
}

const DIFF_GRID_SIZE = 48

/**
 * 将原始截屏 PNG/Buffer 压缩为有界 JPEG 预览图，并输出空白帧检测与 48×48 帧差指纹。
 *
 * 背景：原始高分屏 PNG 可达数 MB，直接塞入 previewImages 会拖慢多模态请求并超预算；
 *       同时多帧动画检查需要客观像素差异指标与空白帧告警。
 * 设计意图：用 sharp 一次性完成有界缩放、阶梯降质满足 maxBytes、通道标准差判空及 48×48 缩略指纹。
 * 关键约束：不写入磁盘，不打印 dataUrl；编码失败直接抛错交给调用方按空帧/失败处理。
 */
export async function encodePreviewFrame(input: {
  rawImageBytes: Buffer
  fileName: string
  maxEdgePx: number
  maxBytes: number
}): Promise<EncodedPreviewFrame> {
  if (!input.rawImageBytes || input.rawImageBytes.byteLength === 0) {
    throw new Error('empty_frame_buffer')
  }

  const base = sharp(input.rawImageBytes)
  const meta = await base.metadata()
  if (!meta.width || !meta.height || meta.width <= 0 || meta.height <= 0) {
    throw new Error('invalid_frame_dimensions')
  }

  // 空白/纯色帧检测（通道标准差均极低表示整帧接近纯色）
  const stats = await sharp(input.rawImageBytes).stats()
  const maxStdev = stats.channels.slice(0, 3).reduce((max, ch) => Math.max(max, ch.stdev), 0)
  const possiblyBlank = maxStdev < 1.5

  // 48×48 RGB 指纹用于跨帧像素变化率计算（极轻量 ~6.9KB 内存）
  const fingerprintRaw = await sharp(input.rawImageBytes)
    .resize(DIFF_GRID_SIZE, DIFF_GRID_SIZE, { fit: 'fill' })
    .removeAlpha()
    .raw()
    .toBuffer()

  const qualitySteps = [82, 68, 54, 42]
  let currentEdge = input.maxEdgePx
  let encodedBuffer: Buffer | null = null
  let outWidth = meta.width
  let outHeight = meta.height

  for (let scaleAttempt = 0; scaleAttempt < 3; scaleAttempt++) {
    for (const quality of qualitySteps) {
      const { data, info } = await sharp(input.rawImageBytes)
        .resize({ width: currentEdge, height: currentEdge, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality })
        .toBuffer({ resolveWithObject: true })
      encodedBuffer = data
      outWidth = info.width
      outHeight = info.height
      if (data.byteLength <= input.maxBytes) {
        return {
          image: {
            dataUrl: `data:image/jpeg;base64,${data.toString('base64')}`,
            mimeType: 'image/jpeg',
            fileName: input.fileName,
          },
          width: outWidth,
          height: outHeight,
          byteLength: data.byteLength,
          possiblyBlank,
          fingerprintRaw,
        }
      }
    }
    currentEdge = Math.max(256, Math.round(currentEdge * 0.72))
  }

  if (!encodedBuffer || encodedBuffer.byteLength > input.maxBytes) {
    throw new Error('frame_exceeds_byte_budget')
  }
  return {
    image: {
      dataUrl: `data:image/jpeg;base64,${encodedBuffer.toString('base64')}`,
      mimeType: 'image/jpeg',
      fileName: input.fileName,
    },
    width: outWidth,
    height: outHeight,
    byteLength: encodedBuffer.byteLength,
    possiblyBlank,
    fingerprintRaw,
  }
}

/**
 * 计算两帧 48×48 RGB 指纹的平均归一化像素差（0 = 完全相同，1 = 完全相反）。
 */
export function computeFrameDiffRatio(prev: Buffer, curr: Buffer): number {
  const len = Math.min(prev.byteLength, curr.byteLength)
  if (len === 0) return 0
  let totalDelta = 0
  for (let i = 0; i < len; i++) {
    totalDelta += Math.abs(prev[i] - curr[i])
  }
  return Math.round((totalDelta / (len * 255)) * 10_000) / 10_000
}
