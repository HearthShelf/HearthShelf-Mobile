// Which library each played book belongs to, so a downloaded book started
// offline still gets its library's own starting speed. Filled from play
// sessions (ABS sends libraryId on every one) and kept on the device.

import AsyncStorage from '@react-native-async-storage/async-storage'
import { startSpeedFor } from '@hearthshelf/core'
import { getSettingsState, setSetting } from '@/store/settings'

const KEY = 'hs.itemLibrary.v1'
const MAX = 500

let map: Record<string, string> = {}
let loaded = false

void AsyncStorage.getItem(KEY)
  .then((raw) => {
    if (raw) map = { ...(JSON.parse(raw) as Record<string, string>), ...map }
  })
  .catch(() => {})
  .finally(() => {
    loaded = true
  })

export function rememberItemLibrary(itemId: string, libraryId: string | null | undefined): void {
  if (!itemId || !libraryId || map[itemId] === libraryId) return
  delete map[itemId]
  map[itemId] = libraryId
  const keys = Object.keys(map)
  if (keys.length > MAX) for (const k of keys.slice(0, keys.length - MAX)) delete map[k]
  if (loaded) void AsyncStorage.setItem(KEY, JSON.stringify(map)).catch(() => {})
}

export function libraryForItem(itemId: string | null | undefined): string | null {
  return (itemId && map[itemId]) || null
}

/** The rate a fresh book starts at. */
export function startRateFor(itemId: string, libraryId?: string | null): number {
  const s = getSettingsState()
  return startSpeedFor(s.librarySpeeds, libraryId ?? libraryForItem(itemId), s.defaultSpeed)
}

/** Make `rate` the starting speed for one library, or clear it (null). */
export function setLibrarySpeed(libraryId: string, rate: number | null): void {
  const next = { ...getSettingsState().librarySpeeds }
  if (rate == null) delete next[libraryId]
  else next[libraryId] = rate
  setSetting('librarySpeeds', next)
}
