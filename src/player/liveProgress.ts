/**
 * Live progress from the listener's other devices, over ABS's socket.
 *
 * ABS emits `user_item_progress_updated` to every socket signed in as the user
 * whenever a playback session syncs, on any device. Two things follow from it:
 *
 * - The progress store refreshes (debounced), so shelves and the book page show
 *   where the listener got to on the web or another phone without a pull to
 *   refresh.
 * - When the book loaded here is paused and another device moved it, the
 *   player moves to the newer spot now, instead of only finding out on the next
 *   play (checkRemoteResume in store.ts still covers the case where the socket
 *   was not connected). A big forward move shows the "Undo jump" pill, so the
 *   old spot is one tap away.
 *
 * Connected only while the app is in the foreground and the server is ready:
 * background playback has its own sync and the socket would only cost battery.
 */
import { useEffect } from 'react'
import { AppState } from 'react-native'
import { io, type Socket } from 'socket.io-client'
import { ABS_SOCKET_EVENTS } from '@hearthshelf/core'
import { getSession } from '@/api/session'
import { breadcrumb } from '@/lib/crashLog'
import { refreshProgress } from '@/store/progress'
import { getState, requestSeek } from './store'

interface ProgressEvent {
  sessionId?: string
  deviceDescription?: { clientName?: string; deviceName?: string }
  data?: { libraryItemId?: string; episodeId?: string | null; currentTime?: number }
}

/** A remote move smaller than this is the same spot (sync rounding, rewind). */
const MOVE_MIN_SEC = 5
const REFRESH_DEBOUNCE_MS = 1500

let socket: Socket | null = null
let refreshTimer: ReturnType<typeof setTimeout> | null = null

function socketPath(serverUrl: string): string {
  try {
    const base = new URL(serverUrl).pathname.replace(/\/+$/, '')
    return `${base}/socket.io`
  } catch {
    return '/socket.io'
  }
}

function onProgress(ev: ProgressEvent): void {
  if (refreshTimer) clearTimeout(refreshTimer)
  refreshTimer = setTimeout(() => {
    refreshTimer = null
    void refreshProgress().catch(() => {
      /* the next focus pull covers it */
    })
  }, REFRESH_DEBOUNCE_MS)

  const s = getState()
  const np = s.nowPlaying
  const data = ev.data
  if (!np || !data || data.libraryItemId !== np.itemId || data.episodeId) return
  // Our own session's syncs echo back here too.
  if (ev.sessionId && ev.sessionId === np.sessionId) return
  // A playing device is the authority; the car owns playback while active.
  if (s.isPlaying || s.carActive) return
  const target = data.currentTime
  if (typeof target !== 'number' || !Number.isFinite(target)) return
  if (Math.abs(target - s.position) < MOVE_MIN_SEC) return
  const from =
    ev.deviceDescription?.clientName || ev.deviceDescription?.deviceName || 'another device'
  breadcrumb(
    'resume',
    `live move from ${from}: ${Math.round(s.position)}s -> ${Math.round(target)}s`,
  )
  requestSeek(target)
}

function connect(): void {
  const session = getSession()
  if (!session || socket) return
  const s = io(session.serverUrl, {
    path: socketPath(session.serverUrl),
    transports: ['websocket'],
    reconnectionAttempts: 10,
    reconnectionDelayMax: 30_000,
  })
  // Fires on the first connect and every reconnect; read the token fresh each
  // time because it rotates.
  s.on('connect', () => {
    const token = getSession()?.token
    if (token) s.emit(ABS_SOCKET_EVENTS.auth, token)
  })
  s.on('auth_failed', () => {
    // Usually an expired token. Drop the socket; the next foreground rebuilds it
    // with whatever token the connection layer has refreshed to by then.
    breadcrumb('resume', 'live progress socket auth failed')
    disconnect()
  })
  s.on(ABS_SOCKET_EVENTS.userItemProgressUpdated, onProgress)
  socket = s
}

function disconnect(): void {
  if (refreshTimer) clearTimeout(refreshTimer)
  refreshTimer = null
  if (!socket) return
  socket.removeAllListeners()
  socket.disconnect()
  socket = null
}

/** Keep the live progress socket open while `ready` and the app is in front. */
export function useLiveProgress(ready: boolean): void {
  useEffect(() => {
    if (!ready) {
      disconnect()
      return
    }
    if (AppState.currentState === 'active') connect()
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') connect()
      else if (next === 'background') disconnect()
    })
    return () => {
      sub.remove()
      disconnect()
    }
  }, [ready])
}
