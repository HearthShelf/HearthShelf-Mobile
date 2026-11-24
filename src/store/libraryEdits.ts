/**
 * Tells the rest of the app that a book was changed on the server from this
 * phone (details edited, matched, re-covered, rescanned or removed).
 *
 * Library lists and Home load once and keep their copy, so without this an edit
 * would only show after a pull-to-refresh. Screens that list books read the
 * version below in their load effect's deps and reload when it moves.
 *
 * Covers need more than a reload. Cover URLs carry no version (see coverUrl in
 * api/abs.ts), so the native image cache keeps drawing the old picture for the
 * same URL. A changed cover is given a cache-busting stamp, saved on the phone
 * so the new cover still shows after the app restarts.
 */
import AsyncStorage from '@react-native-async-storage/async-storage'

const COVER_STAMPS_KEY = 'hs.coverStamps'
/** Old stamps only matter until the image cache forgets the old picture. */
const MAX_STAMPS = 200

let version = 0
const listeners = new Set<() => void>()

let coverStamps: Record<string, number> = {}

void AsyncStorage.getItem(COVER_STAMPS_KEY)
  .then((raw) => {
    if (!raw) return
    const saved = JSON.parse(raw) as Record<string, number>
    // A stamp set during this run is newer than anything saved.
    coverStamps = { ...saved, ...coverStamps }
    bump()
  })
  .catch(() => {})

function bump(): void {
  version += 1
  for (const fn of listeners) fn()
}

/** Something about this book changed on the server: reload lists showing it. */
export function notifyLibraryChanged(): void {
  bump()
}

/** The book's cover changed: draw it fresh everywhere, then reload lists. */
export function notifyCoverChanged(itemId: string): void {
  coverStamps[itemId] = Date.now()
  const ids = Object.keys(coverStamps)
  if (ids.length > MAX_STAMPS) {
    ids
      .sort((a, b) => coverStamps[a] - coverStamps[b])
      .slice(0, ids.length - MAX_STAMPS)
      .forEach((id) => delete coverStamps[id])
  }
  void AsyncStorage.setItem(COVER_STAMPS_KEY, JSON.stringify(coverStamps)).catch(() => {})
  bump()
}

/** The cache-busting stamp for a cover changed from this phone, if any. */
export function coverStampFor(itemId: string): number | undefined {
  return coverStamps[itemId]
}

export function getLibraryEditVersion(): number {
  return version
}

export function subscribeLibraryEdits(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}
