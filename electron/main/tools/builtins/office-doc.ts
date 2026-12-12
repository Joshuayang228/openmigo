import { promises as fs } from 'node:fs'
import path from 'node:path'
import { inflateRawSync } from 'node:zlib'
import ExcelJS from 'exceljs'
import mammoth from 'mammoth'
import PptxGenJS from 'pptxgenjs'
import { extractText as extractPdfText } from 'unpdf'
import { buildTool } from '../builder'
import { createLogger, hashForLog } from '../../utils/logger'
import {
  checkFileReadSandbox,
  checkFileWriteSandbox,
  resolveToolFilePath,
  resolveToolReadPath,
  resolveToolWriteBoundaryPath,
} from '../../sandbox/file-path-guard'
import { resolveToolSandboxMode } from '../../sandbox/effective-sandbox'
import { getWorkspaceRoot } from '../../workspace/workspace-root'
import type { ToolContext } from '../../../../src/shared/types'

const log = createLogger('OfficeDoc')

const MAX_OFFICE_READ_BYTES = 20 * 1024 * 1024
const MAX_RESULT_CHARS = 50_000
const MAX_PATH_LENGTH = 4_096
const MAX_PPTX_SLIDES = 80
const MAX_PPTX_ENTRY_BYTES = 2 * 1024 * 1024

interface XlsxSheetInput {
  name: string
  headers?: Array<string | number>
  rows?: Array<Array<string | number | boolean | null>>
}

interface PptxSlideInput {
  title: string
  bullets?: string[]
  table?: Array<Array<string | number>>
  notes?: string
}

const PPTX_THEMES = {
  warm: { bg: 'FAF8F4', title: '1E242B', body: '3B4450', accent: '216F8B', muted: '7A8694', cardBg: 'F1EEE7' },
  light: { bg: 'FFFFFF', title: '141C24', body: '334155', accent: '2563EB', muted: '64748B', cardBg: 'F1F5F9' },
  dark: { bg: '151922', title: 'F4F1EA', body: 'CBD5E1', accent: 'C6A878', muted: '94A3B8', cardBg: '1F2533' },
} as const

/**
 * 极简只读 ZIP 解析器，用于无外部依赖地提取 .pptx 内的幻灯片 XML。
 * 约束：仅处理标准 STORE/DEFLATE 条目并限制单文件解压上限，防范 Zip-Bomb。
 */
function extractPptxSlideXmls(zipBytes: Buffer): Array<{ index: number; xml: string }> {
  let eocdOffset = -1
  for (let i = zipBytes.length - 22; i >= Math.max(0, zipBytes.length - 65_557); i--) {
    if (zipBytes.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) throw new Error('文件不是有效的 PPTX（ZIP）压缩包')

  const totalEntries = zipBytes.readUInt16LE(eocdOffset + 10)
  let offset = zipBytes.readUInt32LE(eocdOffset + 16)
  const slides: Array<{ index: number; xml: string }> = []

  for (let i = 0; i < totalEntries && offset + 46 <= zipBytes.length; i++) {
    if (zipBytes.readUInt32LE(offset) !== 0x02014b50) break
    const method = zipBytes.readUInt16LE(offset + 10)
    const compressedSize = zipBytes.readUInt32LE(offset + 20)
    const uncompressedSize = zipBytes.readUInt32LE(offset + 24)
    const nameLen = zipBytes.readUInt16LE(offset + 28)
    const extraLen = zipBytes.readUInt16LE(offset + 30)
    const commentLen = zipBytes.readUInt16LE(offset + 32)
    const localHeaderOffset = zipBytes.readUInt32LE(offset + 42)
    const entryName = zipBytes.toString('utf8', offset + 46, offset + 46 + nameLen)
    offset += 46 + nameLen + extraLen + commentLen

    const match = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(entryName)
    if (!match) continue
    if (uncompressedSize > MAX_PPTX_ENTRY_BYTES || slides.length >= MAX_PPTX_SLIDES) continue
    if (localHeaderOffset + 30 > zipBytes.length) continue
    if (zipBytes.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue

    const localNameLen = zipBytes.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = zipBytes.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataEnd > zipBytes.length) continue

    const raw = zipBytes.subarray(dataStart, dataEnd)
    const content = method === 0
      ? raw
      : method === 8
        ? inflateRawSync(raw, { maxOutputLength: MAX_PPTX_ENTRY_BYTES })
        : null
    if (!content) continue
    slides.push({ index: Number(match[1]), xml: content.toString('utf8') })
  }

  return slides.sort((a, b) => a.index - b.index)
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
}

function extractSlideText(xml: string): string {
  const paragraphs: string[] = []
  const pMatches = xml.match(/<a:p\b[\s\S]*?<\/a:p>/g) ?? []
  for (const p of pMatches) {
    const runs = [...p.matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/g)]
      .map((m) => decodeXmlEntities(m[1] ?? ''))
      .join('')
      .trim()
    if (runs) paragraphs.push(runs)
  }
  return paragraphs.join('\n')
}

function formatCellValue(value: ExcelJS.CellValue): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') {
    if ('result' in value && value.result !== undefined) return String(value.result)
    if ('richText' in value && Array.isArray(value.richText)) {
      return value.richText.map((r) => r.text).join('')
    }
    if ('text' in value && typeof value.text === 'string') return value.text
    if (value instanceof Date) return value.toISOString().slice(0, 10)
    return JSON.stringify(value)
  }
  return String(value)
}

async function readOfficeFile(realPath: string, sheetFilter?: string, maxRows = 200): Promise<string> {
  const ext = path.extname(realPath).toLowerCase()
  const stat = await fs.stat(realPath)
  if (!stat.isFile()) return '错误：目标路径不是普通文件'
  if (stat.size > MAX_OFFICE_READ_BYTES) {
    return `错误：文件过大（${(stat.size / 1024 / 1024).toFixed(1)} MB，最大支持 20 MB）`
  }

  const buf = await fs.readFile(realPath)

  if (ext === '.pdf') {
    const result = await extractPdfText(new Uint8Array(buf), { mergePages: false })
    const pages = Array.isArray(result.text) ? result.text : [String(result.text ?? '')]
    const output = pages
      .map((p, idx) => `## 第 ${idx + 1} 页\n${p.trim()}`)
      .filter((s) => s.length > 10)
      .join('\n\n')
    if (!output.trim()) return '（PDF 中未提取到文本，可能是纯扫描图片型 PDF）'
    return output.length > MAX_RESULT_CHARS ? `${output.slice(0, MAX_RESULT_CHARS)}\n\n…（内容过长，已截断至 50,000 字符）` : output
  }

  if (ext === '.docx') {
    const result = await mammoth.extractRawText({ buffer: buf })
    const text = (result.value || '').trim()
    if (!text) return '（Word 文档内容为空）'
    return text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n\n…（内容过长，已截断至 50,000 字符）` : text
  }

  if (ext === '.xlsx') {
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(buf as unknown as ArrayBuffer)
    const targetSheets = sheetFilter
      ? wb.worksheets.filter((ws) => ws.name === sheetFilter)
      : wb.worksheets
    if (!targetSheets.length) {
      return `错误：未找到工作表「${sheetFilter}」，可用工作表：${wb.worksheets.map((ws) => ws.name).join('、')}`
    }
    const parts: string[] = []
    for (const ws of targetSheets) {
      const lines: string[] = [`## 工作表：${ws.name}（共 ${ws.rowCount} 行 × ${ws.columnCount} 列）`]
      const limit = Math.min(ws.rowCount, Math.max(1, maxRows))
      for (let r = 1; r <= limit; r++) {
        const row = ws.getRow(r)
        const cells: string[] = []
        for (let c = 1; c <= ws.columnCount; c++) {
          cells.push(formatCellValue(row.getCell(c).value).replace(/\r?\n/g, ' '))
        }
        if (cells.some((v) => v.length > 0)) {
          lines.push(`| ${cells.join(' | ')} |`)
        }
      }
      if (ws.rowCount > limit) {
        lines.push(`…（仅展示前 ${limit} 行，可通过 max_rows 参数调整）`)
      }
      parts.push(lines.join('\n'))
    }
    const output = parts.join('\n\n')
    return output.length > MAX_RESULT_CHARS ? `${output.slice(0, MAX_RESULT_CHARS)}\n\n…（内容过长，已截断）` : output
  }

  if (ext === '.pptx') {
    const slides = extractPptxSlideXmls(buf)
    if (!slides.length) return '（PPTX 中未解析到幻灯片内容）'
    const parts = slides.map((slide) => {
      const text = extractSlideText(slide.xml)
      return `## 第 ${slide.index} 页\n${text || '（无文本）'}`
    })
    const output = parts.join('\n\n')
    return output.length > MAX_RESULT_CHARS ? `${output.slice(0, MAX_RESULT_CHARS)}\n\n…（内容过长，已截断）` : output
  }

  return `错误：不支持的文档格式「${ext || '无后缀'}」，office_doc 支持 .pdf / .docx / .xlsx / .pptx`
}

async function writeXlsxFile(targetPath: string, sheetsRaw: string): Promise<string> {
  let sheets: XlsxSheetInput[]
  try {
    const parsed = JSON.parse(sheetsRaw)
    if (!Array.isArray(parsed) || parsed.length === 0) return '错误：sheets_json 必须是非空数组'
    sheets = parsed as XlsxSheetInput[]
  } catch {
    return '错误：sheets_json 不是合法的 JSON 格式'
  }

  const wb = new ExcelJS.Workbook()
  let totalRows = 0
  for (const sheet of sheets) {
    const name = String(sheet.name || 'Sheet1').slice(0, 31)
    const ws = wb.addWorksheet(name)
    if (Array.isArray(sheet.headers) && sheet.headers.length > 0) {
      const headerRow = ws.addRow(sheet.headers)
      headerRow.font = { bold: true }
      headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEAF1F6' } }
    }
    const rows = Array.isArray(sheet.rows) ? sheet.rows : []
    for (const row of rows) {
      if (Array.isArray(row)) {
        ws.addRow(row)
        totalRows++
      }
    }
    ws.columns.forEach((col) => {
      let maxLen = 10
      col.eachCell?.({ includeEmpty: false }, (cell) => {
        const len = String(cell.value ?? '').length
        if (len > maxLen) maxLen = Math.min(42, len + 4)
      })
      col.width = maxLen
    })
  }

  await fs.mkdir(path.dirname(targetPath), { recursive: true })
  await wb.xlsx.writeFile(targetPath)
  return `已成功生成 Excel 文件：${targetPath}（${sheets.length} 个工作表，共 ${totalRows} 行数据）`
}

async function createPptxFile(
  targetPath: string,
  title: string,
  subtitle: string | undefined,
  slidesRaw: string,
  themeName: string | undefined,
): Promise<string> {
  let slides: PptxSlideInput[]
  try {
    const parsed = JSON.parse(slidesRaw)
    if (!Array.isArray(parsed) || parsed.length === 0) return '错误：slides_json 必须是非空数组'
    slides = parsed.slice(0, MAX_PPTX_SLIDES) as PptxSlideInput[]
  } catch {
    return '错误：slides_json 不是合法的 JSON 格式'
  }

  const palette = themeName === 'dark'
    ? PPTX_THEMES.dark
    : themeName === 'light'
      ? PPTX_THEMES.light
      : PPTX_THEMES.warm

  const pptx = new PptxGenJS()
  pptx.layout = 'LAYOUT_16x9'
  pptx.title = title

  // 封面页
  const cover = pptx.addSlide()
  cover.background = { color: palette.bg }
  cover.addShape(pptx.ShapeType.rect, { x: 0.7, y: 1.75, w: 0.9, h: 0.08, fill: { color: palette.accent } })
  cover.addText(title, {
    x: 0.7, y: 2.0, w: 8.6, h: 1.2,
    fontSize: 34, bold: true, color: palette.title, fontFace: 'Microsoft YaHei',
  })
  if (subtitle) {
    cover.addText(subtitle, {
      x: 0.7, y: 3.3, w: 8.2, h: 0.8,
      fontSize: 16, color: palette.muted, fontFace: 'Microsoft YaHei',
    })
  }

  // 内容页
  slides.forEach((item, idx) => {
    const slide = pptx.addSlide()
    slide.background = { color: palette.bg }
    slide.addText(String(item.title || `第 ${idx + 1} 页`), {
      x: 0.7, y: 0.45, w: 8.6, h: 0.65,
      fontSize: 22, bold: true, color: palette.title, fontFace: 'Microsoft YaHei',
    })
    slide.addShape(pptx.ShapeType.rect, { x: 0.7, y: 1.15, w: 8.6, h: 0.02, fill: { color: palette.accent } })

    let nextY = 1.4
    if (Array.isArray(item.bullets) && item.bullets.length > 0) {
      const bulletRuns = item.bullets.map((line) => ({
        text: String(line),
        options: { bullet: true, breakLine: true, paraSpaceAfter: 8 },
      }))
      const h = item.table?.length ? 2.1 : 3.6
      slide.addText(bulletRuns, {
        x: 0.75, y: nextY, w: 8.5, h,
        fontSize: 15, color: palette.body, fontFace: 'Microsoft YaHei', valign: 'top',
      })
      nextY += h + 0.15
    }

    if (Array.isArray(item.table) && item.table.length > 0) {
      const tableRows = item.table.map((row, rowIdx) =>
        (Array.isArray(row) ? row : [row]).map((cell) => ({
          text: String(cell ?? ''),
          options: {
            fontSize: 12,
            fontFace: 'Microsoft YaHei',
            bold: rowIdx === 0,
            color: rowIdx === 0 ? palette.title : palette.body,
            fill: { color: rowIdx === 0 ? palette.cardBg : palette.bg },
          },
        })),
      )
      slide.addTable(tableRows, {
        x: 0.7, y: nextY, w: 8.6,
        border: { type: 'solid', pt: 0.5, color: palette.muted },
      })
    }

    slide.addText(`${idx + 2} / ${slides.length + 1}`, {
      x: 8.5, y: 5.18, w: 0.85, h: 0.25,
      fontSize: 10, color: palette.muted, align: 'right', fontFace: 'Microsoft YaHei',
    })
    if (item.notes) slide.addNotes(String(item.notes))
  })

  await fs.mkdir(path.dirname(targetPath), { recursive: true })
  await pptx.writeFile({ fileName: targetPath })
  return `已成功生成 PPTX 演示文稿：${targetPath}（封面 + ${slides.length} 页内容）`
}

/**
 * 零 Python 依赖的原生办公文档工具（office_doc）。
 *
 * 背景：普通桌面用户往往未安装 Python 或 openpyxl/python-pptx，遇到 Excel/Word/PDF/PPT 任务时易在 shell_exec 卡壳。
 * 设计意图：基于主进程内置的 exceljs / mammoth / unpdf / pptxgenjs 与只读 ZIP 解析，开箱提供读 PDF/Word/Excel/PPT 及生成 Excel/PPT 能力。
 * 关键约束：严格复用沙箱读写路径校验与动态只读/可写 metadata，写操作必须经过标准权限门禁。
 */
export const officeDocTool = buildTool({
  name: 'office_doc',
  description:
    '免 Python 原生读写办公文档与表格：支持读取 .pdf / .docx / .xlsx / .pptx，以及创建或导出 .xlsx Excel 表格和 .pptx PPT 演示文稿。',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['read', 'write_xlsx', 'create_pptx'],
        description: '操作类型：read（读 PDF/Word/Excel/PPT）、write_xlsx（生成 Excel）、create_pptx（生成 PPT）。',
      },
      path: {
        type: 'string',
        description: '工作区内的目标文件路径（相对或绝对路径）。',
      },
      sheet: {
        type: 'string',
        description: 'read 读取 .xlsx 时可选指定工作表名。',
      },
      max_rows: {
        type: 'string',
        description: 'read 读取 .xlsx 时最多返回的行数，默认 200。',
      },
      sheets_json: {
        type: 'string',
        description: 'write_xlsx 必填：JSON 数组，格式 [{"name":"进度","headers":["任务","状态"],"rows":[["需求评审","完成"]]}]。',
      },
      title: {
        type: 'string',
        description: 'create_pptx 必填：PPT 封面主标题。',
      },
      subtitle: {
        type: 'string',
        description: 'create_pptx 可选：PPT 封面副标题。',
      },
      slides_json: {
        type: 'string',
        description: 'create_pptx 必填：JSON 数组，格式 [{"title":"页标题","bullets":["要点1","要点2"],"table":[["列1","列2"]],"notes":"演讲备注"}]。',
      },
      theme: {
        type: 'string',
        enum: ['warm', 'light', 'dark'],
        description: 'create_pptx 可选配色主题（warm 暖纸 / light 清爽 / dark 深色，默认 warm）。',
      },
    },
    required: ['action', 'path'],
  },
  metadata: {
    isReadOnly: false,
    isConcurrencySafe: false,
  },
  resolveMetadata: (args) => {
    const isRead = args.action === 'read'
    return {
      isReadOnly: isRead,
      isConcurrencySafe: isRead,
      isDestructive: false,
    }
  },
  execute: async (args, ctx?: ToolContext) => {
    const action = typeof args.action === 'string' ? args.action.trim() : ''
    const filePath = typeof args.path === 'string' ? args.path.trim() : ''
    if (!filePath || filePath.length > MAX_PATH_LENGTH) return '错误：必须提供有效的文件路径'

    const workspaceRoot = ctx?.workdir?.trim() || getWorkspaceRoot()
    const resolved = resolveToolFilePath(filePath, workspaceRoot)
    const mode = await resolveToolSandboxMode(ctx)

    if (action === 'read') {
      const realPath = resolveToolReadPath(resolved)
      if (!realPath) return '错误：文件不存在或无法解析'
      const blocked = checkFileReadSandbox(realPath, mode, workspaceRoot)
      if (blocked) return blocked
      log.info('Reading office doc', { pathHash: hashForLog(realPath), ext: path.extname(realPath) })
      const maxRows = Math.min(1000, Math.max(1, parseInt(String(args.max_rows || '200'), 10) || 200))
      return readOfficeFile(realPath, typeof args.sheet === 'string' ? args.sheet.trim() : undefined, maxRows)
    }

    if (action === 'write_xlsx' || action === 'create_pptx') {
      const boundary = resolveToolWriteBoundaryPath(resolved)
      if (!boundary) return '错误：无法解析目标写入路径'
      const blocked = checkFileWriteSandbox(boundary, mode, workspaceRoot)
      if (blocked) return blocked
      log.info('Writing office doc', { action, pathHash: hashForLog(boundary) })

      if (action === 'write_xlsx') {
        if (typeof args.sheets_json !== 'string' || !args.sheets_json.trim()) {
          return '错误：write_xlsx 必须提供 sheets_json 参数'
        }
        return writeXlsxFile(resolved, args.sheets_json)
      }

      const title = typeof args.title === 'string' ? args.title.trim() : ''
      if (!title) return '错误：create_pptx 必须提供 title 封面标题'
      if (typeof args.slides_json !== 'string' || !args.slides_json.trim()) {
        return '错误：create_pptx 必须提供 slides_json 参数'
      }
      return createPptxFile(
        resolved,
        title,
        typeof args.subtitle === 'string' ? args.subtitle.trim() : undefined,
        args.slides_json,
        typeof args.theme === 'string' ? args.theme : undefined,
      )
    }

    return `错误：不支持的 action「${action}」，可选值为 read / write_xlsx / create_pptx`
  },
})
