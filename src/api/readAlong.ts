/**
 * Read with audio sentence timings (GET /hs/readalong/:itemId on the HearthShelf
 * server). The last answer is kept beside the reader's cached copy of the book,
 * so a book that opens offline also follows the narration offline. For a downloaded
 * book both live in its download folder.
 */
import {
  cacheDirectory,
  deleteAsync,
  documentDirectory,
  getInfoAsync,
  readAsStringAsync,
  writeAsStringAsync,
} from 'expo-file-system/legacy'
import {
  parseReadAlongTimings,
  type HSReadAlongBooks,
  type HSReadAlongResponse,
  type ReadAlongTimings,
} from '@hearthshelf/core'
import { isOfflineMode } from '@/player/syncState'
import { absRequest } from './abs'

/** Where a downloaded book's files live (see itemDir in src/player/downloads.ts). */
export const downloadFolderUri = (itemId: string) => `${documentDirectory}downloads/${itemId}/`

const cacheFile = (itemId: string) => `${cacheDirectory}reader-${itemId}.readalong.json`
const downloadFile = (itemId: string) => `${downloadFolderUri(itemId)}readalong.json`

async function fileFor(itemId: string): Promise<string> {
  const folder = await getInfoAsync(downloadFolderUri(itemId)).catch(() => null)
  return folder?.exists ? downloadFile(itemId) : cacheFile(itemId)
}

async function cached(itemId: string): Promise<ReadAlongTimings | null> {
  for (const file of [downloadFile(itemId), cacheFile(itemId)]) {
    try {
      const timings = parseReadAlongTimings(JSON.parse(await readAsStringAsync(file)))
      if (timings) return timings
    } catch {
      // Not there; try the other place.
    }
  }
  return null
}

/** Null when the book has no timings; the reader is then a plain reader. */
export async function getReadAlong(itemId: string): Promise<ReadAlongTimings | null> {
  if (isOfflineMode()) return cached(itemId)
  let answer: HSReadAlongResponse
  try {
    answer = await absRequest<HSReadAlongResponse>(`/hs/readalong/${encodeURIComponent(itemId)}`)
  } catch {
    // Unreachable, or a server from before the feature (which has no copy here).
    return cached(itemId)
  }
  const timings = answer?.available ? parseReadAlongTimings(answer.timings) : null
  if (timings) {
    await writeAsStringAsync(await fileFor(itemId), JSON.stringify(timings)).catch(() => {})
  } else {
    for (const file of [downloadFile(itemId), cacheFile(itemId)]) {
      await deleteAsync(file, { idempotent: true }).catch(() => {})
    }
  }
  return timings
}

/** Ids of the books that can follow their audio. Throws when the server cannot say. */
export async function getReadAlongBooks(): Promise<string[]> {
  return (await absRequest<HSReadAlongBooks>('/hs/readalong'))?.items ?? []
}
