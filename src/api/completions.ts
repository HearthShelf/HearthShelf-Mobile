/**
 * Finished-books history against the connected HearthShelf server.
 *
 * Lives under /hs/completions on the same origin as ABS, with the same bearer
 * token as the rest of mobile (see absRmab.ts for the same shape).
 *
 * The `available` flag is load-bearing and must not be collapsed into an empty
 * list: false means this server cannot provide completion data at all (the ABS
 * database is not mounted), which is a different thing to tell a listener than
 * "you have not finished anything yet". Any transport failure degrades the same
 * way rather than throwing, so the Books view can always render one of those two
 * honest states.
 */
import {
  completionsQuery,
  finishFixBody,
  type CompletionsQuery,
  type FinishFixId,
  type HSCompletion,
  type HSCompletionsResponse,
} from '@hearthshelf/core'
import { getSession } from './session'
import { fetchWithTimeout } from './fetchWithTimeout'

const UNAVAILABLE: HSCompletionsResponse = { available: false, total: 0, rows: [] }

export async function getCompletionsPage(query: CompletionsQuery): Promise<HSCompletionsResponse> {
  const s = getSession()
  if (!s) return UNAVAILABLE
  try {
    const res = await fetchWithTimeout(`${s.serverUrl}/hs/completions${completionsQuery(query)}`, {
      headers: { Authorization: `Bearer ${s.token}`, Accept: 'application/json' },
    })
    if (!res.ok) return UNAVAILABLE
    const data = (await res.json()) as Partial<HSCompletionsResponse>
    return {
      ...data,
      available: data.available === true,
      total: Number(data.total) || 0,
      rows: Array.isArray(data.rows) ? data.rows : [],
    }
  } catch {
    // A failed request is not "this server can't do it": answering UNAVAILABLE
    // here told an offline listener their server lacked finished-book history.
    throw new Error('completions_unreachable')
  }
}

/** Finishes left out of the numbers, for totals worked out on the phone (the
 *  share card, Year in Review). Empty when the server cannot say. */
export async function getUncounted(): Promise<HSCompletion[]> {
  try {
    const res = await getCompletionsPage({ view: 'uncounted', limit: 100 })
    return res.counts ? res.rows : []
  } catch {
    return []
  }
}

/** Correct one finished book. Returns false on any failure rather than
 *  throwing: the caller is a list row, and a failed correction should show a
 *  toast, not tear down the screen. */
export async function fixCompletion(
  row: HSCompletion,
  fix: FinishFixId,
  finishedAt?: number,
): Promise<boolean> {
  const s = getSession()
  if (!s) return false
  try {
    const res = await fetchWithTimeout(`${s.serverUrl}/hs/completions`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${s.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(finishFixBody(row, fix, finishedAt)),
    })
    return res.ok
  } catch {
    return false
  }
}
