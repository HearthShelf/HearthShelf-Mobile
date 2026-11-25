/**
 * Which id to open for a book: the copy the app keeps when `itemId` is a
 * duplicate entry of one folder (see src/api/duplicateIndex.ts), otherwise
 * `itemId` itself.
 *
 * One exception keeps offline listening safe: a duplicate whose download has not
 * moved to the kept copy yet (it was playing, or the move failed) opens as
 * itself, because the kept copy has nothing on this device to play.
 */
import { resolveKeeperId } from '@hearthshelf/core'
import { duplicateIndexFor } from '@/api/duplicateIndex'
import { currentServerId } from '@/api/session'
import { downloadFor } from './downloads'

export function resolveOpenId(itemId: string): string {
  if (!itemId) return itemId
  const keeperId = resolveKeeperId(duplicateIndexFor(currentServerId()), itemId)
  if (keeperId === itemId) return itemId
  if (downloadFor(itemId)?.status === 'done' && !downloadFor(keeperId)) return itemId
  return keeperId
}
