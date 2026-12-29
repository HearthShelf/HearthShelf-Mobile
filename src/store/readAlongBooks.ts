/**
 * Which books' pages can follow the audio (the gold book on covers, and the page in
 * the player). Asked of the server at most every few minutes while something on
 * screen wants to know; the last answer per server is kept for offline.
 */
import { useEffect, useSyncExternalStore } from 'react'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { getReadAlongBooks } from '@/api/readAlong'
import { getSession } from '@/api/session'
import { isOfflineMode } from '@/player/syncState'

const FRESH_MS = 5 * 60 * 1000
const keyFor = (serverUrl: string) => `hs.readAlongBooks.${serverUrl}`

let server: string | null = null
let books: ReadonlySet<string> = new Set()
let askedAt = 0
const listeners = new Set<() => void>()

const getBooks = () => books
function subscribe(fn: () => void) {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

function show(ids: string[]) {
  if (ids.length === books.size && ids.every((id) => books.has(id))) return
  books = new Set(ids)
  listeners.forEach((l) => l())
}

async function refresh() {
  const url = getSession()?.serverUrl
  if (!url) return
  if (url !== server) {
    server = url
    askedAt = 0
    show([])
    const saved = await AsyncStorage.getItem(keyFor(url)).catch(() => null)
    if (server !== url) return
    if (saved) show(JSON.parse(saved) as string[])
  }
  if (isOfflineMode() || Date.now() - askedAt < FRESH_MS) return
  askedAt = Date.now()
  try {
    const ids = await getReadAlongBooks()
    if (server !== url) return
    show(ids)
    void AsyncStorage.setItem(keyFor(url), JSON.stringify(ids)).catch(() => {})
  } catch {
    // Unreachable, or a server without this: keep what we have.
  }
}

/** Every book whose page can follow its audio, by item id. */
export function useReadAlongBooks(): ReadonlySet<string> {
  useEffect(() => {
    void refresh()
  }, [])
  return useSyncExternalStore(subscribe, getBooks, getBooks)
}

/** True when this book's page can follow its audio. */
export function useFollowsAudio(itemId: string | null | undefined): boolean {
  useEffect(() => {
    void refresh()
  }, [itemId])
  return useSyncExternalStore(subscribe, getBooks, getBooks).has(itemId ?? '')
}
