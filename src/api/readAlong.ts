/**
 * Read with audio sentence timings (GET /hs/readalong/:itemId on the HearthShelf
 * server). The last answer is kept beside the reader's cached copy of the book,
 * so a book that opens offline also follows the narration offline.
 */
import {
  cacheDirectory,
  deleteAsync,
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

const fileFor = (itemId: string) => `${cacheDirectory}reader-${itemId}.readalong.json`

async function cached(itemId: string): Promise<ReadAlongTimings | null> {
  try {
    return parseReadAlongTimings(JSON.parse(await readAsStringAsync(fileFor(itemId))))
  } catch {
    return null
  }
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
  if (timings) await writeAsStringAsync(fileFor(itemId), JSON.stringify(timings)).catch(() => {})
  else await deleteAsync(fileFor(itemId), { idempotent: true }).catch(() => {})
  return timings
}

/** Ids of the books that can follow their audio. Throws when the server cannot say. */
export async function getReadAlongBooks(): Promise<string[]> {
  return (await absRequest<HSReadAlongBooks>('/hs/readalong'))?.items ?? []
}
