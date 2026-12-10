import { describe, expect, it } from 'vitest'
import {
  advanceBookReadingProgress,
  buildBookOutline,
  findChapterForPage,
  formatBookProgressLabel,
  selectActiveReadingBook,
} from '../../electron/main/companion/life/book-progression'

describe('book-reading-progression (v0.1.1)', () => {
  it('generates a contiguous 8-12 chapter outline covering 1..totalPages in 120-360', () => {
    const outline = buildBookOutline({ title: '伟大航路航海志', author: '老船长', seed: 42 })
    expect(outline.totalPages).toBeGreaterThanOrEqual(120)
    expect(outline.totalPages).toBeLessThanOrEqual(360)
    expect(outline.chapters.length).toBeGreaterThanOrEqual(8)
    expect(outline.chapters.length).toBeLessThanOrEqual(12)
    expect(outline.chapters[0]?.startPage).toBe(1)
    expect(outline.chapters[outline.chapters.length - 1]?.endPage).toBe(outline.totalPages)

    for (let i = 0; i < outline.chapters.length; i++) {
      const ch = outline.chapters[i]
      expect(ch.index).toBe(i + 1)
      expect(ch.startPage).toBeLessThanOrEqual(ch.endPage)
      if (i > 0) {
        expect(ch.startPage).toBe(outline.chapters[i - 1].endPage + 1)
      }
    }
  })

  it('advances strictly monotonically by 10-40 pages per step until finished', () => {
    let payload: Record<string, unknown> = { author: '海风出版社', readingStatus: 'planned' }
    let prevPage = 0
    let steps = 0

    while (payload.readingStatus !== 'finished' && steps < 30) {
      const res = advanceBookReadingProgress('东海怪谈录', payload, {
        stepPages: 25,
        now: 1_700_000_000_000 + steps * 48 * 3600 * 1000,
      })
      expect(res.advancedPages).toBeGreaterThan(0)
      expect(res.advancedPages).toBeLessThanOrEqual(40)
      const currentPage = Number(res.nextPayload.currentPage)
      expect(currentPage).toBeGreaterThan(prevPage)
      expect(res.note?.page).toBe(currentPage)
      expect(res.note?.chapter).toBeTruthy()
      prevPage = currentPage
      payload = res.nextPayload
      steps++
    }

    expect(payload.readingStatus).toBe('finished')
    expect(payload.currentPage).toBe(payload.totalPages)
    expect(Array.isArray(payload.readingNotes)).toBe(true)
    expect((payload.readingNotes as unknown[]).length).toBe(steps)

    const label = formatBookProgressLabel(payload)
    expect(label).toMatch(/^第 \d+\/\d+ 章 · p\.\d+\/\d+$/)
    const chapter = findChapterForPage(payload.chapters as never[], Number(payload.currentPage))
    expect(chapter?.index).toBe((payload.chapters as unknown[]).length)
  })

  it('enforces single active reading book and promotes planned book only after finish', () => {
    const books = [
      { id: 'b1', kind: 'bookshelf', payload: { readingStatus: 'finished' } },
      { id: 'b2', kind: 'bookshelf', payload: { readingStatus: 'reading' } },
      { id: 'b3', kind: 'bookshelf', payload: { readingStatus: 'planned' } },
    ]
    expect(selectActiveReadingBook(books)?.id).toBe('b2')

    const afterFinish = [
      { id: 'b1', kind: 'bookshelf', payload: { readingStatus: 'finished' } },
      { id: 'b2', kind: 'bookshelf', payload: { readingStatus: 'finished' } },
      { id: 'b3', kind: 'bookshelf', payload: { readingStatus: 'planned' } },
    ]
    expect(selectActiveReadingBook(afterFinish)?.id).toBe('b3')
  })
})
