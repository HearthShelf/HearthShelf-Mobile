/**
 * "Download again": swap a book's local copy for the server's current one.
 *
 * One place for the wording and the outcomes, shared by the cover badge, the
 * player and book-page notices, and the downloads screen, so every surface
 * explains a replaced or removed book the same way.
 */
import { downloadFor, isGoneFromServer, redownloadItem } from '@/player/downloads'
import { isOfflineMode } from '@/player/syncState'
import { confirm } from './confirm'
import { showToast } from './Toast'
import { haptics } from './haptics'

export async function promptRedownload(itemId: string): Promise<void> {
  haptics.select()
  const entry = downloadFor(itemId)
  const title = entry?.title || 'this book'
  if (isOfflineMode()) {
    showToast("You're offline. Try again when you're back online.")
    return
  }
  const gone = isGoneFromServer(itemId)
  // A copy that still plays is worth a question before it is replaced.
  if (entry?.status === 'done') {
    const ok = await confirm({
      title: gone ? `${title} was removed from the server` : `Download ${title} again?`,
      message: gone
        ? "Your downloaded copy still plays. Look for the server's new copy and download it instead? Your place in the book is kept."
        : "This replaces the copy on your phone with the server's current one. Your place in the book is kept.",
      confirmLabel: gone ? 'Find new copy' : 'Download again',
    })
    if (!ok) return
  }
  try {
    const result = await redownloadItem(itemId)
    if (result.kind === 'not_found') {
      showToast(`Couldn't find ${title} on the server. Your copy is kept so you can still listen.`)
    } else {
      showToast(
        result.replaced
          ? `Found the new copy of ${title}. Downloading it now.`
          : `Downloading ${title} again.`,
      )
    }
  } catch {
    showToast("Couldn't reach the server. Try again in a moment.")
  }
}
