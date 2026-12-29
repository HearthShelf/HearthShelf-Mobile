/**
 * Whether the player shows the page in place of the cover, for books that can follow
 * the audio. Kept on this phone and left as it was for the next such book.
 */
import AsyncStorage from '@react-native-async-storage/async-storage'

const KEY = 'hs.bookInPlayer'
let on = false
const listeners = new Set<() => void>()

void AsyncStorage.getItem(KEY)
  .then((v) => {
    if (v !== '1' || on) return
    on = true
    listeners.forEach((l) => l())
  })
  .catch(() => {})

export const getBookInPlayer = () => on

export function subscribeBookInPlayer(fn: () => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

export function setBookInPlayer(next: boolean): void {
  if (on === next) return
  on = next
  listeners.forEach((l) => l())
  void AsyncStorage.setItem(KEY, next ? '1' : '0').catch(() => {})
}
