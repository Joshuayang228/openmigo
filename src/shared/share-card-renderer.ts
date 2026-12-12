/**
 * 朋友圈与深夜日记「一键生成精美分享长图」渲染器（v0.1.2）。
 *
 * 背景：人物世界的朋友圈与日记是 OpenMigo 最具传播力的核心体验，用户此前只能手动系统截屏。
 * 设计意图：纯前端 Canvas 2D 零依赖渲染高分辨率（960px 宽）暖纸张风格长图 PNG，
 * 包含角色头像/署名、正文、可选配图/评语/感悟与极简 OpenMigo 角标，点击即可保存分享。
 * 关键约束：不发起外部网络请求（仅加载已有 dataUrl/同源图，加载失败优雅降级为文字卡）；不写入数据库。
 */

export interface ShareCardComment {
  author: string
  text: string
}

export interface ShareCardInput {
  kind: 'moment' | 'journal'
  roleName: string
  avatarSrc?: string | null
  title?: string
  subtitle?: string
  body: string
  imageSrc?: string | null
  epiphany?: string
  comments?: readonly ShareCardComment[]
}

export function wrapTextLines(
  text: string,
  maxCharsPerLine: number,
  measure?: (candidate: string) => number,
  maxWidthPx?: number,
): string[] {
  const paragraphs = text.replace(/\r\n/g, '\n').split('\n')
  const lines: string[] = []
  for (const rawParagraph of paragraphs) {
    const paragraph = rawParagraph.trimEnd()
    if (!paragraph) {
      lines.push('')
      continue
    }
    let current = ''
    for (const ch of paragraph) {
      const candidate = current + ch
      const exceeds = measure && maxWidthPx
        ? measure(candidate) > maxWidthPx
        : candidate.length > maxCharsPerLine
      if (exceeds && current.length > 0) {
        lines.push(current)
        current = ch
      } else {
        current = candidate
      }
    }
    if (current) lines.push(current)
  }
  return lines
}

function loadImageSafe(src?: string | null): Promise<HTMLImageElement | null> {
  if (!src) return Promise.resolve(null)
  return new Promise((resolve) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = () => resolve(null)
    img.src = src
  })
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.arcTo(x + w, y, x + w, y + h, radius)
  ctx.arcTo(x + w, y + h, x, y + h, radius)
  ctx.arcTo(x, y + h, x, y, radius)
  ctx.arcTo(x, y, x + w, y, radius)
  ctx.closePath()
}

export async function renderShareCardPng(input: ShareCardInput): Promise<string> {
  const width = 960
  const outerPad = 48
  const cardPad = 48
  const cardWidth = width - outerPad * 2
  const contentWidth = cardWidth - cardPad * 2
  const fontFamily = '"PingFang SC", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, sans-serif'

  const [avatarImg, photoImg] = await Promise.all([
    loadImageSafe(input.avatarSrc),
    loadImageSafe(input.imageSrc),
  ])

  // 预测量文本高度
  const probeCanvas = document.createElement('canvas')
  const probeCtx = probeCanvas.getContext('2d')
  if (!probeCtx) throw new Error('当前环境不支持 Canvas 2D 渲染')

  probeCtx.font = `600 34px ${fontFamily}`
  const titleLines = input.title?.trim()
    ? wrapTextLines(input.title.trim(), 22, (s) => probeCtx.measureText(s).width, contentWidth)
    : []

  probeCtx.font = `400 26px ${fontFamily}`
  const bodyLines = wrapTextLines(input.body.trim(), 28, (s) => probeCtx.measureText(s).width, contentWidth)

  probeCtx.font = `400 23px ${fontFamily}`
  const epiphanyLines = input.epiphany?.trim()
    ? wrapTextLines(`“${input.epiphany.trim()}”`, 28, (s) => probeCtx.measureText(s).width, contentWidth - 44)
    : []

  probeCtx.font = `400 22px ${fontFamily}`
  const commentBlocks = (input.comments ?? []).slice(0, 3).map((c) => {
    const lineText = `${c.author}：${c.text.trim()}`
    return wrapTextLines(lineText, 30, (s) => probeCtx.measureText(s).width, contentWidth - 40)
  })

  let photoHeight = 0
  if (photoImg && photoImg.naturalWidth > 0 && photoImg.naturalHeight > 0) {
    const ratio = photoImg.naturalHeight / photoImg.naturalWidth
    photoHeight = Math.min(560, Math.max(240, Math.round(contentWidth * ratio)))
  }

  // 计算总高度
  let y = outerPad + cardPad
  y += 80 // Header (avatar + name + subtitle)
  if (titleLines.length) y += 22 + titleLines.length * 48
  y += 24 + Math.max(1, bodyLines.length) * 44
  if (photoHeight > 0) y += 28 + photoHeight
  if (epiphanyLines.length) y += 32 + (epiphanyLines.length * 38 + 44)
  if (commentBlocks.length) {
    const commentLinesTotal = commentBlocks.reduce((acc, lines) => acc + lines.length, 0)
    y += 28 + (commentLinesTotal * 34 + (commentBlocks.length - 1) * 12 + 36)
  }
  y += 44 + 54 // Divider + footer watermark
  const totalHeight = y + cardPad + outerPad

  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = totalHeight
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('当前环境不支持 Canvas 2D 渲染')

  // 外层暖灰纸张背景
  ctx.fillStyle = '#f4f1ea'
  ctx.fillRect(0, 0, width, totalHeight)

  // 卡片主体阴影与纸白底
  ctx.save()
  ctx.shadowColor = 'rgba(23, 33, 45, 0.08)'
  ctx.shadowBlur = 36
  ctx.shadowOffsetY = 12
  drawRoundedRect(ctx, outerPad, outerPad, cardWidth, totalHeight - outerPad * 2, 28)
  ctx.fillStyle = '#ffffff'
  ctx.fill()
  ctx.restore()

  drawRoundedRect(ctx, outerPad, outerPad, cardWidth, totalHeight - outerPad * 2, 28)
  ctx.strokeStyle = '#e7e2d8'
  ctx.lineWidth = 1.5
  ctx.stroke()

  const left = outerPad + cardPad
  let cursorY = outerPad + cardPad

  // 1. 头部：头像 + 角色名 + 标签 + 日期
  const avatarSize = 64
  if (avatarImg) {
    ctx.save()
    ctx.beginPath()
    ctx.arc(left + avatarSize / 2, cursorY + avatarSize / 2, avatarSize / 2, 0, Math.PI * 2)
    ctx.closePath()
    ctx.clip()
    ctx.drawImage(avatarImg, left, cursorY, avatarSize, avatarSize)
    ctx.restore()
  } else {
    ctx.beginPath()
    ctx.arc(left + avatarSize / 2, cursorY + avatarSize / 2, avatarSize / 2, 0, Math.PI * 2)
    ctx.fillStyle = '#eaf2ff'
    ctx.fill()
    ctx.fillStyle = '#2476ee'
    ctx.font = `700 28px ${fontFamily}`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText((input.roleName || '伙').slice(0, 1), left + avatarSize / 2, cursorY + avatarSize / 2 + 1)
    ctx.textAlign = 'left'
    ctx.textBaseline = 'alphabetic'
  }

  ctx.fillStyle = '#17212d'
  ctx.font = `700 28px ${fontFamily}`
  ctx.fillText(input.roleName || 'OpenMigo', left + avatarSize + 20, cursorY + 30)

  const badgeText = input.kind === 'journal' ? '深夜日记' : '朋友圈'
  ctx.font = `600 18px ${fontFamily}`
  const badgeW = ctx.measureText(badgeText).width + 24
  const badgeX = left + contentWidth - badgeW
  drawRoundedRect(ctx, badgeX, cursorY + 6, badgeW, 34, 17)
  ctx.fillStyle = input.kind === 'journal' ? '#fff4e9' : '#eaf2ff'
  ctx.fill()
  ctx.fillStyle = input.kind === 'journal' ? '#b86820' : '#2476ee'
  ctx.fillText(badgeText, badgeX + 12, cursorY + 29)

  if (input.subtitle) {
    ctx.fillStyle = '#7b8794'
    ctx.font = `400 20px ${fontFamily}`
    ctx.fillText(input.subtitle, left + avatarSize + 20, cursorY + 58)
  }

  cursorY += 80

  // 2. 标题（日记）
  if (titleLines.length) {
    cursorY += 22
    ctx.fillStyle = '#17212d'
    ctx.font = `700 34px ${fontFamily}`
    for (const line of titleLines) {
      ctx.fillText(line, left, cursorY + 34)
      cursorY += 48
    }
  }

  // 3. 正文
  cursorY += 24
  ctx.fillStyle = '#25313f'
  ctx.font = `400 26px ${fontFamily}`
  for (const line of bodyLines) {
    if (line) ctx.fillText(line, left, cursorY + 28)
    cursorY += 44
  }

  // 4. 配图（若有）
  if (photoImg && photoHeight > 0) {
    cursorY += 28
    ctx.save()
    drawRoundedRect(ctx, left, cursorY, contentWidth, photoHeight, 18)
    ctx.clip()
    const scale = Math.max(contentWidth / photoImg.naturalWidth, photoHeight / photoImg.naturalHeight)
    const drawW = photoImg.naturalWidth * scale
    const drawH = photoImg.naturalHeight * scale
    const dx = left + (contentWidth - drawW) / 2
    const dy = cursorY + (photoHeight - drawH) / 2
    ctx.drawImage(photoImg, dx, dy, drawW, drawH)
    ctx.restore()
    cursorY += photoHeight
  }

  // 5. 深夜感悟引用块
  if (epiphanyLines.length) {
    cursorY += 32
    const boxH = epiphanyLines.length * 38 + 44
    drawRoundedRect(ctx, left, cursorY, contentWidth, boxH, 16)
    ctx.fillStyle = '#faf7f1'
    ctx.fill()
    ctx.fillStyle = '#d49a5a'
    ctx.fillRect(left + 16, cursorY + 18, 4, boxH - 36)
    ctx.fillStyle = '#5a4e3e'
    ctx.font = `400 23px ${fontFamily}`
    let ey = cursorY + 22
    for (const line of epiphanyLines) {
      ctx.fillText(line, left + 34, ey + 24)
      ey += 38
    }
    cursorY += boxH
  }

  // 6. 精选评论块
  if (commentBlocks.length) {
    cursorY += 28
    const totalLines = commentBlocks.reduce((acc, lines) => acc + lines.length, 0)
    const boxH = totalLines * 34 + (commentBlocks.length - 1) * 12 + 36
    drawRoundedRect(ctx, left, cursorY, contentWidth, boxH, 16)
    ctx.fillStyle = '#f7f8fa'
    ctx.fill()
    ctx.fillStyle = '#4a5568'
    ctx.font = `400 22px ${fontFamily}`
    let cy = cursorY + 18
    for (let i = 0; i < commentBlocks.length; i++) {
      for (const line of commentBlocks[i]) {
        ctx.fillText(line, left + 20, cy + 23)
        cy += 34
      }
      if (i < commentBlocks.length - 1) cy += 12
    }
    cursorY += boxH
  }

  // 7. 底部极简 OpenMigo 品牌角标
  cursorY += 44
  ctx.strokeStyle = '#ece8df'
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(left, cursorY)
  ctx.lineTo(left + contentWidth, cursorY)
  ctx.stroke()

  cursorY += 38
  ctx.fillStyle = '#17212d'
  ctx.font = `700 22px ${fontFamily}`
  ctx.fillText('OpenMigo', left, cursorY)

  ctx.fillStyle = '#7b8794'
  ctx.font = `400 18px ${fontFamily}`
  ctx.fillText('白天陪你干活，晚上过自己的日子', left + 124, cursorY)

  ctx.textAlign = 'right'
  ctx.fillStyle = '#9aa5b1'
  ctx.font = `400 17px ${fontFamily}`
  ctx.fillText('github.com/Joshuayang228/openmigo', left + contentWidth, cursorY)
  ctx.textAlign = 'left'

  return canvas.toDataURL('image/png')
}

export function triggerPngDownload(dataUrl: string, fileName: string): void {
  const link = document.createElement('a')
  link.href = dataUrl
  link.download = fileName.endsWith('.png') ? fileName : `${fileName}.png`
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
}
