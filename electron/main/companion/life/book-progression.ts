/**
 * 文化角书籍 8–12 章连载大纲与单调递增阅读进度引擎（v0.1.1）。
 *
 * 背景：此前书架上的书仅有静态标题和零散笔记，缺少真实章节结构、页码推进和“同时只精读一本”的连载感。
 * 设计意图：在书籍建档或首次推进时生成 8–12 章目录与 120–360 总页数；每次推进严格单调增加 10–40 页，
 * 附带带页码/章节的读书笔记，读至尾页自动完结并允许切换下一本。
 * 关键约束：所有数据落盘在既有 `companion_assets.payload_json` 内，零 SQLite Schema 变更，自动兼容备份恢复链。
 */

import { COMPANION_CADENCE_DEFAULTS, shouldTriggerImperfectDay } from './cadence-policy'

export interface BookChapter {
  index: number
  title: string
  startPage: number
  endPage: number
  hook: string
}

export interface BookOutline {
  totalPages: number
  chapters: BookChapter[]
}

export interface SerializedReadingNote {
  id: string
  text: string
  page: number
  chapter: string
  occurredAt: number
}

const DEFAULT_CHAPTER_ARCS: readonly { title: string; hook: string }[] = [
  { title: '启程与序幕', hook: '故事的世界观与主角的第一个悬念浮出水面。' },
  { title: '暗流初现', hook: '看似平静的日常背后露出不寻常的线索。' },
  { title: '旧港重逢', hook: '一位关键人物带来意想不到的转折。' },
  { title: '迷雾中的约定', hook: '同行者之间的信任经受第一次考验。' },
  { title: '逆风航段', hook: '局势骤然紧张，必须做出艰难抉择。' },
  { title: '隐秘手记', hook: '翻开尘封的记录，过去的真相拼出关键一角。' },
  { title: '风暴前夜', hook: '各方势力在黎明前汇聚，气氛紧绷。' },
  { title: '破局时刻', hook: '正面交锋打响，沉寂已久的伏笔开始收束。' },
  { title: '余波与抉择', hook: '代价显现，人物内心完成真正的蜕变。' },
  { title: '星海归途', hook: '主线尘埃落定，留下耐人寻味的回响。' },
  { title: '番外札记', hook: '换个视角回望旅途中的细碎温情。' },
  { title: '尾声与新航路', hook: '合上书页时，下一段旅程已经在远处发亮。' },
]

function stableHash(input: string): number {
  let h = 2166136261
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return Math.abs(h >>> 0)
}

export function buildBookOutline(input: {
  title: string
  author?: string
  seed?: number
  chapterCount?: number
  totalPages?: number
}): BookOutline {
  const cfg = COMPANION_CADENCE_DEFAULTS.culture
  const hash = stableHash(`${input.title}|${input.author ?? ''}|${input.seed ?? 0}`)
  const chapterRange = cfg.maxChapters - cfg.minChapters + 1
  const chapterCount = Math.min(
    cfg.maxChapters,
    Math.max(cfg.minChapters, input.chapterCount ?? (cfg.minChapters + (hash % chapterRange))),
  )
  const pageRange = cfg.maxTotalPages - cfg.minTotalPages + 1
  const rawPages = input.totalPages ?? (cfg.minTotalPages + ((hash >> 4) % pageRange))
  const totalPages = Math.min(cfg.maxTotalPages, Math.max(cfg.minTotalPages, Math.round(rawPages / 10) * 10))

  const basePagesPerChapter = Math.floor(totalPages / chapterCount)
  const remainder = totalPages % chapterCount
  const chapters: BookChapter[] = []
  let cursor = 1

  for (let i = 0; i < chapterCount; i++) {
    const length = basePagesPerChapter + (i < remainder ? 1 : 0)
    const startPage = cursor
    const endPage = i === chapterCount - 1 ? totalPages : cursor + length - 1
    cursor = endPage + 1
    const template = DEFAULT_CHAPTER_ARCS[i % DEFAULT_CHAPTER_ARCS.length]
    chapters.push({
      index: i + 1,
      title: `第 ${i + 1} 章 · ${template.title}`,
      startPage,
      endPage,
      hook: template.hook,
    })
  }

  return { totalPages, chapters }
}

export function normalizeBookChapters(raw: unknown): BookChapter[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item, idx) => ({
      index: typeof item.index === 'number' && Number.isFinite(item.index) ? Math.max(1, Math.floor(item.index)) : idx + 1,
      title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : `第 ${idx + 1} 章`,
      startPage: typeof item.startPage === 'number' && Number.isFinite(item.startPage) ? Math.max(1, Math.floor(item.startPage)) : 1,
      endPage: typeof item.endPage === 'number' && Number.isFinite(item.endPage) ? Math.max(1, Math.floor(item.endPage)) : 1,
      hook: typeof item.hook === 'string' ? item.hook.trim() : '',
    }))
}

export function findChapterForPage(chapters: readonly BookChapter[], page: number): BookChapter | null {
  if (!chapters.length) return null
  const clamped = Math.max(1, Math.floor(page))
  return chapters.find((ch) => clamped >= ch.startPage && clamped <= ch.endPage) ?? chapters[chapters.length - 1]
}

export function formatBookProgressLabel(payload: Record<string, unknown>): string | null {
  const currentPage = typeof payload.currentPage === 'number' && Number.isFinite(payload.currentPage) ? Math.floor(payload.currentPage) : null
  const totalPages = typeof payload.totalPages === 'number' && Number.isFinite(payload.totalPages) ? Math.floor(payload.totalPages) : null
  const chapters = normalizeBookChapters(payload.chapters)
  if (currentPage === null || totalPages === null || totalPages <= 0) return null
  if (chapters.length > 0) {
    const chapter = findChapterForPage(chapters, currentPage)
    const chapterIndex = chapter?.index ?? 1
    return `第 ${chapterIndex}/${chapters.length} 章 · p.${currentPage}/${totalPages}`
  }
  return `p.${currentPage}/${totalPages}`
}

export function advanceBookReadingProgress(
  bookName: string,
  payload: Record<string, unknown>,
  opts?: { stepPages?: number; now?: number; noteText?: string; imperfectDay?: boolean },
): {
  nextPayload: Record<string, unknown>
  advancedPages: number
  finishedNow: boolean
  imperfectDay: boolean
  note: SerializedReadingNote | null
} {
  const now = opts?.now ?? Date.now()
  const cfg = COMPANION_CADENCE_DEFAULTS.culture
  const existingChapters = normalizeBookChapters(payload.chapters)
  const existingTotal = typeof payload.totalPages === 'number' && payload.totalPages >= cfg.minTotalPages
    ? Math.floor(payload.totalPages)
    : null

  const outline = existingChapters.length >= cfg.minChapters && existingTotal
    ? { totalPages: existingTotal, chapters: existingChapters }
    : buildBookOutline({
        title: bookName,
        author: typeof payload.author === 'string' ? payload.author : undefined,
        totalPages: existingTotal ?? undefined,
      })

  const currentPage = typeof payload.currentPage === 'number' && Number.isFinite(payload.currentPage)
    ? Math.max(0, Math.min(outline.totalPages, Math.floor(payload.currentPage)))
    : 0

  if (currentPage >= outline.totalPages) {
    return {
      nextPayload: {
        ...payload,
        totalPages: outline.totalPages,
        chapters: outline.chapters,
        currentPage: outline.totalPages,
        currentChapter: outline.chapters.length,
        readingStatus: 'finished',
      },
      advancedPages: 0,
      finishedNow: false,
      imperfectDay: false,
      note: null,
    }
  }

  const hash = stableHash(`${bookName}|${currentPage}|${now}`)
  const imperfectDay = typeof opts?.imperfectDay === 'boolean'
    ? opts.imperfectDay
    : (opts?.stepPages === undefined && shouldTriggerImperfectDay({ seed: `${bookName}|${currentPage}|${Math.floor(now / 86_400_000)}` }))
  const defaultStep = imperfectDay
    ? 5 + (hash % 4) // 犯懒/犯困短推进：5–8 页，依然严格单调递增
    : cfg.pagesPerStepMin + (hash % (cfg.pagesPerStepMax - cfg.pagesPerStepMin + 1))
  const clampedStep = imperfectDay && opts?.stepPages === undefined
    ? defaultStep
    : Math.min(
        cfg.pagesPerStepMax,
        Math.max(cfg.pagesPerStepMin, Math.floor(opts?.stepPages ?? defaultStep)),
      )
  const nextPage = Math.min(outline.totalPages, currentPage + clampedStep)
  const advancedPages = nextPage - currentPage
  const chapter = findChapterForPage(outline.chapters, nextPage)
  const finishedNow = nextPage >= outline.totalPages

  const note: SerializedReadingNote = {
    id: `note-${now}-${nextPage}`,
    page: nextPage,
    chapter: chapter ? chapter.title : `第 1 章`,
    occurredAt: now,
    text: opts?.noteText?.trim() || (
      finishedNow
        ? `合上《${bookName}》最后一页（p.${nextPage}/${outline.totalPages}），${chapter?.hook || '整段旅程终于收束，心里余韵还在。'}`
        : imperfectDay
          ? `本来想多看几页《${bookName}》，翻到 p.${nextPage} 就犯困了，先折个角下次接着看。`
          : `今天把《${bookName}》推进到 ${chapter?.title ?? '新章节'}（p.${nextPage}/${outline.totalPages}）：${chapter?.hook || '情节越来越有意思了。'}`
    ),
  }

  const prevNotes = Array.isArray(payload.readingNotes) ? payload.readingNotes : []
  return {
    nextPayload: {
      ...payload,
      totalPages: outline.totalPages,
      chapters: outline.chapters,
      currentPage: nextPage,
      currentChapter: chapter?.index ?? 1,
      readingStatus: finishedNow ? 'finished' : 'reading',
      lastReadAt: now,
      readingNotes: [...prevNotes, note],
    },
    advancedPages,
    finishedNow,
    imperfectDay,
    note,
  }
}

export function selectActiveReadingBook<T extends { id: string; kind: string; payload: Record<string, unknown> }>(
  assets: readonly T[],
): T | null {
  const books = assets.filter((asset) =>
    (asset.kind === 'bookshelf' || (asset.kind === 'culture' && asset.payload.type === 'reading'))
    && asset.payload.visibility !== 'archived',
  )
  const reading = books.find((book) => book.payload.readingStatus === 'reading')
  if (reading) return reading
  return books.find((book) => !book.payload.readingStatus || book.payload.readingStatus === 'planned') ?? null
}
