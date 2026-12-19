/**
 * Other people on the server partway through the playing book. Fetched when the
 * book changes, again on foreground, and every minute while the player is in
 * front. A minute is plenty: positions only move as people listen, and this
 * strip is a nudge to read together, not a live race.
 */
import { useEffect, useState } from 'react'
import { AppState } from 'react-native'
import type { HSCoReader } from '@hearthshelf/core'
import { getCoReaders } from '@/api/social'

const REFRESH_MS = 60_000
const NONE: HSCoReader[] = []

export function useCoReaders(itemId: string | null, enabled: boolean): HSCoReader[] {
  const [state, setState] = useState<{ itemId: string; readers: HSCoReader[] }>({
    itemId: '',
    readers: NONE,
  })

  useEffect(() => {
    if (!enabled || !itemId) return
    let cancelled = false
    const load = async () => {
      const res = await getCoReaders(itemId)
      if (!cancelled) setState({ itemId, readers: res.available ? res.readers : NONE })
    }
    void load()
    const timer = setInterval(() => void load(), REFRESH_MS)
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') void load()
    })
    return () => {
      cancelled = true
      clearInterval(timer)
      sub.remove()
    }
  }, [enabled, itemId])

  return enabled && itemId && state.itemId === itemId ? state.readers : NONE
}
