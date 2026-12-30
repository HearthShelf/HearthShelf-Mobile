/** Getting a book's EPUB onto the phone, for the reader and the player. */
import {
  cacheDirectory,
  createDownloadResumable,
  deleteAsync,
  documentDirectory,
  getInfoAsync,
  moveAsync,
} from 'expo-file-system/legacy'
import { ABS_ENDPOINTS, type ABSLibraryItemDetail } from '@hearthshelf/core'
import { downloadFolderUri, getReadAlong } from '@/api/readAlong'
import { getSession } from '@/api/session'
import { isOfflineMode } from '@/player/syncState'

// Download the EPUB with the ABS token to a cache file and return its file://
// URI. The reader detects a ".epub" file source and loads it with epub.js/jszip
// straight from the file (WebView file access is enabled). We deliberately do
// NOT base64-inline the book: that bloats index.html to the book's size and
// crashes the WebView renderer on large books (DCC). We also can't use
// fetch().blob() - RN can't build a Blob from the response ArrayBuffer.
//
// The last copy opened stays in the cache, so a book read before still opens
// with no connection (or on Wi-Fi that hangs instead of failing).
//
// A downloaded audiobook keeps its EPUB in its download folder instead, where the
// system never clears it and deleting the download removes it.

/** Give up on a download that has received nothing for this long. A whole-file
 *  deadline would cut off a big book on a slow but working link. */
const EBOOK_STALL_MS = 20000
/** With a cached copy on hand, wait only this long for a fresh one. */
const EBOOK_FRESH_WAIT_MS = 8000

export class EbookError extends Error {}

async function cachedEbookUri(fileUri: string): Promise<string | null> {
  try {
    const info = await getInfoAsync(fileUri)
    return info.exists && !info.isDirectory && (info.size ?? 0) > 0 ? fileUri : null
  } catch {
    return null
  }
}

async function downloadEbook(url: string, token: string, fileUri: string): Promise<string> {
  // Downloaded beside the cached copy and moved over it only when complete, so a
  // dropped connection never leaves a broken book in place of a good one.
  const partUri = `${fileUri}.part`
  let lastProgressAt = Date.now()
  const task = createDownloadResumable(
    url,
    partUri,
    { headers: { Authorization: `Bearer ${token}`, Accept: 'application/epub+zip' } },
    () => {
      lastProgressAt = Date.now()
    },
  )
  let stalled = false
  const watchdog = setInterval(() => {
    if (Date.now() - lastProgressAt > EBOOK_STALL_MS) {
      stalled = true
      void task.cancelAsync().catch(() => {})
    }
  }, 2000)
  try {
    const dl = await task.downloadAsync()
    if (stalled || !dl) throw new EbookError('stalled')
    if (dl.status !== 200) throw new EbookError(`ebook ${dl.status}`)
    // iOS refuses to move onto an existing file.
    await deleteAsync(fileUri, { idempotent: true })
    await moveAsync({ from: partUri, to: fileUri })
    return fileUri
  } catch (e) {
    void deleteAsync(partUri, { idempotent: true }).catch(() => {})
    throw stalled ? new EbookError('stalled') : e
  } finally {
    clearInterval(watchdog)
  }
}

/** Books being saved now: two runs would write one file at once. */
const saving = new Set<string>()

const downloadedEbookUri = (itemId: string) => `${downloadFolderUri(itemId)}book.epub`

/**
 * Keep a downloaded audiobook's EPUB and read-along timings with it, so the page
 * opens with no connection. Fetches the EPUB only when it is new or changed on
 * the server. With `wanted` false it only keeps an already saved one current.
 * Best-effort: the next metadata sweep tries again.
 */
export async function saveEbookWithDownload(
  detail: ABSLibraryItemDetail,
  wanted: boolean,
): Promise<void> {
  const session = getSession()
  const book = detail.media?.ebookFile
  if (!session || book?.ebookFormat?.toLowerCase() !== 'epub' || saving.has(detail.id)) return
  saving.add(detail.id)
  try {
    const folder = await getInfoAsync(downloadFolderUri(detail.id))
    if (!folder.exists) return
    const fileUri = downloadedEbookUri(detail.id)
    const have = await getInfoAsync(fileUri)
    if (!have.exists && !wanted) return
    const size = book.metadata?.size
    if (!have.exists || (size && have.size !== size)) {
      await downloadEbook(
        `${session.serverUrl}${ABS_ENDPOINTS.itemEbook(detail.id)}`,
        session.token,
        fileUri,
      )
    }
    await getReadAlong(detail.id)
  } catch {
    // The page still opens online.
  } finally {
    saving.delete(detail.id)
  }
}

export async function fetchEbookFileUri(itemId: string): Promise<string> {
  const saved = await cachedEbookUri(downloadedEbookUri(itemId))
  if (saved) return saved
  const dir = cacheDirectory ?? documentDirectory
  if (!dir) throw new EbookError('no_cache_dir')
  const fileUri = `${dir}reader-${itemId}.epub`
  const cached = await cachedEbookUri(fileUri)
  const session = getSession()
  if (isOfflineMode() || !session) {
    if (cached) return cached
    throw new EbookError('offline')
  }
  const url = `${session.serverUrl}${ABS_ENDPOINTS.itemEbook(itemId)}`
  const fresh = downloadEbook(url, session.token, fileUri)
  if (!cached) return fresh
  // Prefer a fresh copy, but don't keep the reader waiting on bad Wi-Fi when a
  // good one is already here.
  fresh.catch(() => {})
  try {
    return await Promise.race([
      fresh,
      new Promise<string>((_, reject) =>
        setTimeout(() => reject(new EbookError('slow')), EBOOK_FRESH_WAIT_MS),
      ),
    ])
  } catch {
    return cached
  }
}

/** Plain words for why the book didn't open. */
export function ebookErrorText(code: string): string {
  if (code === 'offline') {
    return "You're offline, and this book hasn't been opened on this phone before. Open it once while online to read it anywhere."
  }
  if (code === 'stalled') return 'The download stopped. Check your connection and try again.'
  if (code.startsWith('ebook ')) return 'Your server could not send this book.'
  return 'Check your connection and try again.'
}
