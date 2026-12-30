/**
 * Read with audio on the phone. The shared page engine from @hearthshelf/core runs
 * inside the reader's WebView (injected as text, see
 * scripts/gen-read-along-script.mjs); this hook feeds it the timings and the
 * player's position, and carries its messages back.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ReadAlongTimings } from '@hearthshelf/core'
import { getReadAlong } from '@/api/readAlong'
import { useConnectionLost, useIsOffline } from '@/api/useIsOffline'
import { getState, getTrackId, requestSeek, subscribe } from '@/player/store'
import { playItemById } from '@/player/playback'
import { READ_ALONG_ENGINE_JS } from './readAlongScript.generated'

// `rendition` is the library's own top-level variable in the WebView page.
const START_JS = `(function () {
  if (window.__hsReadAlong || typeof rendition === 'undefined' || !rendition) return;
  ${READ_ALONG_ENGINE_JS}
  var post = function (m) { window.ReactNativeWebView.postMessage(JSON.stringify(m)); };
  window.__hsReadAlong = createReadAlongEngine(rendition, {
    color: 'transparent',
    onFollowChange: function (f) { post({ type: 'hsReadAlongFollow', following: f }); },
    onSeek: function (s) { post({ type: 'hsReadAlongSeek', positionSec: s }); }
  });
})(); true;`

const call = (js: string) => `window.__hsReadAlong && window.__hsReadAlong.${js}; true;`

interface Options {
  itemId: string | undefined
  /** The book has rendered, so the page can take scripts. */
  ready: boolean
  color: string
  injectJavascript: (script: string) => void
}

export function useReadAlong({ itemId, ready, color, injectJavascript }: Options) {
  const [timings, setTimings] = useState<ReadAlongTimings | null>(null)
  const [following, setFollowing] = useState(true)
  const lost = useConnectionLost()
  const offline = useIsOffline() || lost
  const isPlayingThis = useSyncExternalStore(subscribe, getTrackId, getTrackId) === itemId
  // useReader() hands back a new function every render; effects must not see it.
  const inject = useRef(injectJavascript)
  inject.current = injectJavascript

  useEffect(() => {
    if (!itemId) return
    let cancelled = false
    void getReadAlong(itemId).then((t) => {
      // Asked again when the connection changes; never drop timings we have.
      if (!cancelled) setTimings((cur) => cur ?? t)
    })
    return () => {
      cancelled = true
    }
  }, [itemId, offline])

  const running = ready && timings !== null
  useEffect(() => {
    if (!running) return
    inject.current(START_JS)
    inject.current(call(`setTimings(${JSON.stringify(timings)})`))
    // Straight from the store rather than through a render: position changes
    // every second, and nothing on this screen needs to redraw for it.
    let sent = ''
    const send = () => {
      const s = getState()
      const clock =
        s.nowPlaying?.itemId === itemId
          ? { positionSec: s.position, playing: s.isPlaying && !s.buffering, rate: s.rate }
          : null
      const js = JSON.stringify(clock)
      if (js === sent) return
      sent = js
      inject.current(call(`setClock(${js})`))
    }
    send()
    return subscribe(send)
  }, [running, timings, itemId])

  useEffect(() => {
    if (running) inject.current(call(`setColor(${JSON.stringify(color)})`))
  }, [running, color])

  const onMessage = useCallback(
    (event: { type?: string; following?: boolean; positionSec?: number }) => {
      if (event?.type === 'hsReadAlongFollow') setFollowing(event.following === true)
      if (event?.type === 'hsReadAlongSeek' && itemId && typeof event.positionSec === 'number') {
        if (getTrackId() === itemId) requestSeek(event.positionSec)
        else void playItemById(itemId, true, { resumeAt: event.positionSec })
      }
    },
    [itemId],
  )

  const follow = useCallback(() => {
    setFollowing(true)
    inject.current(call('setFollow(true)'))
  }, [])

  return { available: running, active: running && isPlayingThis, following, follow, onMessage }
}
