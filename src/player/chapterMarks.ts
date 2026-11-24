/**
 * Chapter marks made safe to look positions up in.
 *
 * ABS hands chapters through as the file's metadata wrote them, and some books
 * carry junk: zero-length marks (start == end), several marks at the same start,
 * marks out of order, ends that stop short of the next start (a gap), and starts
 * past the end of the book. "Mage Tank 2" (HS-MOBILEAPP-4R / 4X) has 68 marks of
 * that kind: at 0s the first two marks did not contain the playhead and the third
 * was a sub-second sliver, and ~105s sat in no chapter at all.
 *
 * Every lookup in the app is `start <= pos < end`, and a position no chapter
 * contained fell back to the LAST chapter. That read as "the chapters are all
 * off" (the bar showed the closing credits), and previous-chapter from there
 * stepped to the second-to-last chapter's start: the playhead jumped from ~105s
 * to 70030s of a 70048s book, and that position was then saved.
 *
 * The fix is to make the list contiguous before anything sees it: ordered,
 * one mark per start, each ending where the next begins, the last ending at the
 * book's end. Then every position in the book has exactly one chapter.
 */
import type { ChapterMark } from './store'

/** Marks starting closer than this to the previous one are the same mark
 *  written twice (or a sliver), not a chapter anyone can listen to. */
const MIN_CHAPTER_SEC = 1

export interface RawChapter {
  title?: unknown
  start: unknown
  end: unknown
}

/**
 * Turn raw chapter data into a contiguous, ordered list covering [first start,
 * duration]. `duration` is the book length in seconds; pass 0 when unknown and
 * the last chapter keeps its own end.
 *
 * `onBadTitle` is told about each mark whose title was not a string (the
 * caller logs it); `onRepaired` once, when the list had to be changed.
 */
export function normalizeChapters(
  raw: readonly RawChapter[] | null | undefined,
  duration: number,
  hooks: {
    onBadTitle?: (index: number, title: unknown) => void
    onRepaired?: (summary: string) => void
  } = {},
): ChapterMark[] {
  if (!raw || raw.length === 0) return []
  const total =
    typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? duration : 0

  let dropped = 0
  const marks: (ChapterMark & { rawEnd: number; order: number })[] = []
  raw.forEach((c, i) => {
    let title = ''
    if (typeof c.title === 'string') title = c.title
    else hooks.onBadTitle?.(i, c.title)
    const start = Number(c.start)
    const end = Number(c.end)
    if (!Number.isFinite(start) || (total > 0 && start >= total)) {
      dropped += 1
      return
    }
    const s = Math.max(0, start)
    marks.push({ title, start: s, end: s, rawEnd: Number.isFinite(end) ? end : s, order: i })
  })
  if (marks.length === 0) return []

  // Stable: equal starts keep their file order.
  let reordered = false
  for (let i = 1; i < marks.length; i += 1)
    if (marks[i].start < marks[i - 1].start) reordered = true
  marks.sort((a, b) => a.start - b.start || a.order - b.order)

  // One mark per start. Of a cluster, keep the one the file gave the longest
  // span (the real chapter; the rest are zero-length or sliver duplicates).
  const kept: typeof marks = []
  let merged = 0
  for (const m of marks) {
    const prev = kept[kept.length - 1]
    if (prev && m.start - prev.start < MIN_CHAPTER_SEC) {
      merged += 1
      if (m.rawEnd - m.start > prev.rawEnd - prev.start) {
        kept[kept.length - 1] = { ...m, start: prev.start }
      }
      continue
    }
    kept.push(m)
  }

  let reEnded = 0
  const out: ChapterMark[] = kept.map((m, i) => {
    const next = kept[i + 1]
    const end = next ? next.start : total > 0 ? total : Math.max(m.rawEnd, m.start)
    if (next && Math.abs(end - m.rawEnd) > 0.5) reEnded += 1
    return { title: m.title, start: m.start, end }
  })
  // Only the last mark can still be empty (no duration known, no end given).
  const last = out[out.length - 1]
  if (last && last.end <= last.start && out.length > 1) {
    out.pop()
    out[out.length - 1].end = last.start
    dropped += 1
  }

  if (dropped || merged || reordered || reEnded) {
    hooks.onRepaired?.(
      `${raw.length} -> ${out.length} marks (dropped ${dropped}, merged ${merged}, ${reordered ? 'reordered, ' : ''}ends fixed ${reEnded})`,
    )
  }
  return out
}

/**
 * The index of the chapter a position belongs to: the one containing it, else
 * the last one that has started (a gap belongs to the chapter before it, and
 * the very end of the book to the last chapter), else the first. -1 only for an
 * empty list.
 *
 * Never "the last chapter" just because nothing matched: that is what turned a
 * position near the start of a book into one near its end.
 */
export function chapterIndexAt(chapters: readonly ChapterMark[], position: number): number {
  if (chapters.length === 0) return -1
  let started = -1
  for (let i = 0; i < chapters.length; i += 1) {
    const c = chapters[i]
    if (position >= c.start && position < c.end) return i
    if (position >= c.start && (started < 0 || c.start >= chapters[started].start)) started = i
  }
  return started >= 0 ? started : 0
}
