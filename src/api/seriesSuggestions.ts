/**
 * Series-follow suggestions on the connected server (/hs/series-suggestions):
 * series the reader has finished 3+ books of and does not follow. Following one
 * is a normal follow (player/subscriptions.ts). Reads degrade to an empty list
 * so an older server, or one without the ABS database mounted, shows nothing.
 */
import { getSession } from './session'
import { fetchWithTimeout } from './fetchWithTimeout'
import type { HSSeriesSuggestion, HSSeriesSuggestionsResponse } from '@hearthshelf/core'

export async function getSeriesSuggestions(): Promise<HSSeriesSuggestion[]> {
  const s = getSession()
  if (!s) return []
  try {
    const res = await fetchWithTimeout(`${s.serverUrl}/hs/series-suggestions`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${s.token}` },
    })
    if (!res.ok) return []
    const data = (await res.json()) as HSSeriesSuggestionsResponse
    return data.suggestions ?? []
  } catch {
    return []
  }
}

/** "No thanks": never suggest this series again. Resolves false on failure. */
export async function dismissSeriesSuggestion(absSeriesId: string): Promise<boolean> {
  const s = getSession()
  if (!s) return false
  try {
    const res = await fetchWithTimeout(`${s.serverUrl}/hs/series-suggestions/dismiss`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${s.token}`,
      },
      body: JSON.stringify({ absSeriesId }),
    })
    return res.ok
  } catch {
    return false
  }
}
