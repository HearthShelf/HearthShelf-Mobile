/**
 * The persistent audio engine bridge. Instead of rendering a react-native-video
 * <Video>, this drives a native Media3 ExoPlayer (HearthShelfPlayerService) that
 * owns the phone MediaSession - so WE control the lock-screen / Android Auto
 * chapter-relative progress and the custom circular skip icons, which rn-video
 * could not do.
 *
 * The JS store stays the single source of truth: this component pushes store
 * changes down to the native player (load/play/pause/seek/rate/volume) and feeds
 * native progress/state events back into the store (reportPosition + syncProgress,
 * setPlaying) - the exact same store calls the old <Video> onProgress made, so no
 * player-UI screen changes.
 */
import { useCallback, useEffect, useRef, type MutableRefObject } from 'react'
import {
  AppState,
  NativeEventEmitter,
  NativeModules,
  PermissionsAndroid,
  Platform,
} from 'react-native'
import {
  getState,
  subscribe,
  reportPosition,
  clearSeek,
  setPlaying,
  setBuffering,
  jumpBy,
  togglePlay,
  setCarActive,
  leaveCar,
  mirrorCarTrack,
  setRate,
  currentChapter,
  setDeadTransportReporter,
  setRemoteResumeChecker,
  msSincePaused,
  reloadPosition,
  requestSeek,
  adoptEnginePlaying,
} from './store'
import { syncStateCarOwned } from './syncState'
import { breadcrumb } from '@/lib/crashLog'
import {
  reportCarHandbackFailure,
  reportDeadTransport,
  reportPlaybackLost,
} from './carHandbackReport'
import { coverUrl } from '@/api/abs'
import { getSession } from '@/api/session'
import { isOfflineMode } from './syncState'
import { addBookmarkPending } from './pendingBookmarks'
import {
  localCoverFor,
  localSourceFor,
  flagDamagedDownload,
  isOversizedDownload,
  isDownloadIncomplete,
  offlinePlayBlockedMessage,
} from './downloads'
import { markPartsFailed, prepareAheadOf } from './parts'
import {
  handOffToCar,
  playItemById,
  syncProgress,
  ensureSessionForPlayback,
  resumePointFromOtherDevices,
} from './playback'
import { getMemoryStats, loadAutoCarBook, syncAutoCarState } from './autoBridge'
import { advanceQueueOnEnd, skipChapterOrFinish } from './advance'
import { useShakeToExtend } from './shakeToExtend'
import { useSleepBeep } from './sleepBeep'
import { Toast, useToast, showToast } from '@/ui/Toast'

// Native module (added in HearthShelfAutoModule / HearthShelfPlayerService).
// Typed loosely - it's a thin old-arch bridge.
interface HSPlayer {
  load(
    url: string,
    startSec: number,
    title: string,
    author: string,
    artworkUri: string,
    chaptersJson: string,
    autoPlay: boolean,
  ): void
  /** Android: load a book of one or more files, [{ url, startOffset, duration }]
   *  as JSON, on one book timeline. Absent on iOS, which plays one url. */
  loadTracks?(
    tracksJson: string,
    startSec: number,
    title: string,
    author: string,
    artworkUri: string,
    chaptersJson: string,
    autoPlay: boolean,
  ): void
  play(): void
  pause(): void
  seekTo(sec: number): void
  setRate(rate: number): void
  setVolume(volume: number): void
  stop(): void
  /** Stops the phone player specifically - stop() follows car ownership. */
  stopPhonePlayer(): void
}
const Native = NativeModules.HearthShelfAuto as HSPlayer | undefined

/** How long to wait after a reclaim recovery before judging whether audio
 *  actually resumed. A reclaimed service has to be recreated and the track
 *  re-buffered from scratch, so this is deliberately generous - a false "did not
 *  recover" would be worse than a late report. */
const RECLAIM_CONFIRM_MS = 6000

/** Native error codes that mean the file itself is cut short or garbled, so
 *  reloading it fails the same way every time. */
const BAD_FILE_ERROR = /READ_POSITION_OUT_OF_RANGE|PARSING_(CONTAINER|MANIFEST)/

/**
 * The downloaded copy that is loaded cannot be read: replace it, and keep the
 * listener going by streaming. Returns false when a download is not what is
 * loaded. Offline there is nothing to stream, so it stops and says why.
 */
function abandonBadDownload(detail: string): boolean {
  const s = getState()
  const np = s.nowPlaying
  if (!np || s.carActive || !np.url.startsWith('file://')) return false
  breadcrumb('player', `download of ${np.itemId.slice(0, 8)} cannot be read (${detail})`)
  flagDamagedDownload(np.itemId)
  if (isOfflineMode() || !getSession()) {
    setPlaying(false)
    showToast(offlinePlayBlockedMessage(np.itemId))
    return true
  }
  showToast('That download is damaged. Streaming while it downloads again.')
  void playItemById(np.itemId, s.isPlaying, { resumeAt: s.position }).catch(() => {
    setPlaying(false)
    showToast('Playback stopped. Tap play to start again.')
  })
  return true
}

/** How long a reclaim recovery is allowed to keep retrying before we stop
 *  re-arming it. See the RECLAIM_MAX_ATTEMPTS comment. */
const RECLAIM_WINDOW_MS = 30_000

/** How many reclaim recoveries may run inside RECLAIM_WINDOW_MS.
 *
 *  A reclaim recovery re-runs sync(), and sync() can call Native.play() again -
 *  so if the play lands somewhere that has no player to act on, native answers
 *  with another onPlaybackLost and the two bounce off each other with nothing
 *  in between to slow them down. That is not hypothetical: a field report
 *  (HS-MOBILEAPP-1N) carried `native lost the track; reloading from store
 *  (x4562)` in its breadcrumb tail, logged over seconds, with the audio dead
 *  the whole time and the phone spinning in a hot loop.
 *
 *  A genuine reclaim is a rare, isolated event - the OS reclaimed the service
 *  once and we put it back. Several within seconds means the recovery itself is
 *  not landing, and repeating it a thousand more times will not change that. So
 *  the recovery is allowed a few honest retries and then stands down, leaving
 *  the failure to be reported once rather than burning the battery. */
const RECLAIM_MAX_ATTEMPTS = 3

/** How long a book that exhausted its retries is left alone before the recovery
 *  will chase it again.
 *
 *  RECLAIM_WINDOW_MS bounds ONE bounce, and nothing remembered that a bounce had
 *  already been lost. So standing down lasted exactly as long as the window: it
 *  lapsed, the counter reset to 0, and the identical four attempts ran again.
 *  Observed on a downloaded book whose position never moved off 2443s
 *  (HS-MOBILEAPP-2): gave up at 02:04:20, again at 02:05:08, 02:05:29 and
 *  02:05:59 - four full bounces in under two minutes, each ending in the same
 *  "Playback stopped" toast, with the audio dead throughout.
 *
 *  Deliberately longer than the window it supersedes. A reclaim that failed four
 *  times in a row is not going to succeed on the fifth a few seconds later; what
 *  changes the outcome is the user acting, and an explicit play tap clears this
 *  immediately. */
const RECLAIM_GIVE_UP_COOLDOWN_MS = 5 * 60_000

/** How far the position must move before we count it as real playback rather
 *  than the tail of a tick that was already in flight. */
const RECLAIM_PROGRESS_EPSILON_SEC = 2

/** How long a book the car refused to load is left alone before we offer it
 *  again.
 *
 *  A failed handoff clears `carBook` so a later tap can retry - but `sync` re-
 *  hands the book whenever `carBook` does not match the loaded item, and it runs
 *  on EVERY store write. The car mirrors a progress tick about once a second, so
 *  clearing the marker immediately re-armed the next attempt: hand, fail, clear,
 *  hand, on a ~10ms cycle for as long as the car stayed connected
 *  (HS-MOBILEAPP-3H / -3J, where the same book failed to load dozens of times in
 *  a row and the driver got a toast each round).
 *
 *  Whatever makes the car refuse a book - no token, no network, the download
 *  gone from the offline snapshot - does not resolve inside a second, so the
 *  retry cannot be what fixes it. Same reasoning, and same shape, as
 *  RECLAIM_GIVE_UP_COOLDOWN_MS: stand down, and let an explicit play tap clear
 *  it at once. */
const CAR_LOAD_FAIL_COOLDOWN_MS = 60_000

/** How late the reclaim probe may run and still be trusted to judge recovery.
 *
 *  Android suspends JS timers for a backgrounded app, so an armed probe can
 *  fire long after its delay - see the note where the verdict is computed. */
const RECLAIM_PROBE_MAX_LATE_MS = 60_000

/** How long the store may claim to be playing with no onProgress before the
 *  watchdog calls it a stall.
 *
 *  Progress ticks arrive about once a second while audio runs, so this is many
 *  missed ticks rather than a narrow race. It is deliberately generous: a false
 *  positive reloads the track under a listener who was fine, which is worse than
 *  noticing a real stall a few seconds later. */
const STALL_AFTER_MS = 20_000

/** How often the watchdog checks. Coarse on purpose - this runs for the whole
 *  time a book is playing, and the thing it watches for is measured in tens of
 *  seconds. */
const STALL_CHECK_MS = 5000

/** Stall threshold for the CAR player, which is deliberately slacker than the
 *  phone's.
 *
 *  The car does not mirror a buffering state to JS (only progress and play/pause),
 *  so unlike the phone branch there is no rebuffer signal to exclude first - a
 *  long cellular rebuffer is indistinguishable from a stall from here. The
 *  recovery is also heavier (re-preparing the car player audibly interrupts
 *  playback), so it must not fire on a rebuffer a driver would have simply waited
 *  out. */
const CAR_STALL_AFTER_MS = 60_000

/** How long a deliberate pause is believed before the "paused but still
 *  ticking" branch may treat it as a stall. Native ticks stop within a second or
 *  two of a real pause, so anything still ticking past this is a genuine
 *  disagreement rather than the tail of the pause itself. */
const PAUSE_GRACE_MS = 10_000

/** How long after a pause the pause's own final tick may still arrive.
 *
 *  Native emits one last progress tick on the pause edge (so the exact stop
 *  position lands), and it reaches JS a moment after the store flipped to paused.
 *  A tick inside this tail belongs to the pause itself; only a tick arriving
 *  later than this says the engine is still decoding behind a paused store. */
const PAUSE_TICK_TAIL_MS = 3000

/**
 * Hand the store's current book to the car player.
 *
 * The car connects with an EMPTY player and only JS knows which book the listener
 * is on and where they are in it, so every route that discovers the car has
 * nothing to play funnels here: the takeover edge, a play/load that native
 * bounced back as onCarNeedsBook, and a book switched on the phone mid-drive.
 *
 * `held` is what we believe the car holds, so a book already there isn't pushed
 * again. It is set from onCarLoaded (the car's own answer) and optimistically
 * here, since the load is asynchronous and several of these routes can fire
 * within a few hundred ms of each other.
 */
function handBookToCar(
  held: MutableRefObject<string | null>,
  // Required, not optional. As an optional it was passed by the two tick-driven
  // callers and omitted by the two play-driven ones, so `refused?.current` read
  // undefined there and the stand-down below was skipped on exactly the paths a
  // refused book comes back through. Making it required is what stops a fifth
  // caller quietly opting out again.
  refused: MutableRefObject<{ itemId: string; at: number } | null>,
  // Which route is handing over. Four callers reach here and only one of them
  // is a play tap, so a trail reading just "hand X to the car" could not say
  // whether a restarted book was asked for or re-handed behind a pause
  // (HS-MOBILEAPP-3V had exactly that ambiguity).
  why: 'takeover' | 'needs-book' | 'car-quiet' | 'play',
): void {
  const s = getState()
  const np = s.nowPlaying
  if (!np?.itemId || held.current === np.itemId) return
  // The car already refused this exact book moments ago. sync() calls us on
  // every store write and the car ticks about once a second, so without this
  // the failure re-arms itself forever (see CAR_LOAD_FAIL_COOLDOWN_MS).
  const no = refused.current
  if (no && no.itemId === np.itemId && Date.now() - no.at < CAR_LOAD_FAIL_COOLDOWN_MS) return
  held.current = np.itemId
  // Load in the listener's own state. The native load used to start the book
  // no matter what, so any re-hand arriving after a pause undid the pause.
  const play = s.isPlaying
  breadcrumb(
    'car',
    `hand ${np.itemId} to the car @${Math.round(s.position)}s (${why}, ${play ? 'playing' : 'paused'})`,
  )
  loadAutoCarBook(np.itemId, s.position, play)
}

/**
 * What the native player was last loaded with.
 *
 * Module scope, not a ref: it describes the player service, which outlives this
 * component. Android destroys and recreates the activity while the service plays
 * on (opening the app after it was closed, or the OS reclaiming the activity),
 * and the JS runtime survives that, so PlayerHost unmounts and remounts against
 * a store and a player that never stopped. As refs they came back null, so the
 * first sync after every remount reloaded the book, and (back when the reload
 * position depended on a remembered book) it reloaded at nowPlaying.startPosition - wherever the book was
 * first opened this run, however long ago. Every open of the app threw the
 * listener back to that spot and re-read the whole file (HS-MOBILEAPP-47).
 *
 * A player that really did go away while unmounted is still caught: a play
 * against it reports lost and recoverLostPlayback reloads at the live position.
 *
 * `loadedKey` tracks what we last pushed, so store ticks don't re-issue
 * identical commands. Where a (re)load starts is the store's live position (see
 * reloadPosition), which is the new track's own start on a book switch.
 */
const loadedKey: { current: string | null } = { current: null }

export function PlayerHost() {
  const lastPlaying = useRef<boolean | null>(null)
  const lastRate = useRef<number | null>(null)
  const lastVolume = useRef<number | null>(null)
  // Timestamp (ms) until which onState events are treated as seek transients and
  // ignored, so a skip doesn't bounce the play/pause intent.
  const seekingUntil = useRef(0)
  // The store->native reconciler, published so native event handlers (which live
  // in an earlier effect) can re-run it without waiting for a store change.
  const syncNative = useRef<(() => void) | null>(null)
  // Pending "did the reclaim recovery actually produce audio" check.
  const reclaimProbe = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Timestamp (ms) until which onState isPlaying=false is treated as the dying
  // player's stop echo and ignored (see the onPlaybackLost handler).
  const reclaimIgnorePauseUntil = useRef(0)
  // Reclaim recovery attempts inside the current window, and when that window
  // opened. Together these stop a reclaim/play bounce from spinning forever
  // (see RECLAIM_MAX_ATTEMPTS).
  const reclaimAttempts = useRef(0)
  const reclaimWindowStart = useRef(0)
  /** The book we stood down on, and when. Keyed by item so switching books is
   *  never punished for a previous book's failure. */
  const reclaimGaveUpOn = useRef<{ itemId: string; at: number } | null>(null)
  /** The book whose download was already tried as the last resort after the
   *  stream kept failing (see recoverLostPlayback). */
  const triedLocalFor = useRef<string | null>(null)
  /** The root exception native gave with the last loss, if any. */
  const lastNativeCause = useRef<string | null>(null)
  /** The book the "getting this part ready" toast was last shown for, so a
   *  long wait with many retries says so once. */
  const partWaitToastFor = useRef<string | null>(null)
  // When onProgress last arrived. 0 means "nothing yet this run"; the watchdog
  // seeds it on the play edge so a book that never produces a single tick still
  // trips the stall check.
  const lastProgressAt = useRef(0)
  // The tick the paused-but-ticking branch last recovered on. A recovery must be
  // earned by a NEW tick; see the watchdog.
  const pausedStallTickAt = useRef(0)
  // The book we believe the CAR player holds (see handBookToCar). null means the
  // car has nothing loaded, which is how it always connects.
  const carBook = useRef<string | null>(null)
  /** The book the car last refused, and when. Keyed by item so switching books
   *  is never punished for a previous book's failure (see
   *  CAR_LOAD_FAIL_COOLDOWN_MS). */
  const carRefused = useRef<{ itemId: string; at: number } | null>(null)

  // Shake-to-extend the sleep timer. Mounted here (the one persistent host) so
  // it can fire a confirmation toast in component context.
  const toast = useToast()
  useShakeToExtend(
    (mins) => toast.show(`+${mins} min added`),
    (reason) =>
      toast.show(
        reason === 'disabled'
          ? 'Too many shakes - sleep timer ended'
          : 'Shake to extend paused - too many shakes in a row',
      ),
  )

  // Warning beeps before the sleep timer ends. Pushes prefs to the native service
  // on Android; plays the cue from JS via expo-audio on iOS.
  useSleepBeep()

  // Android 13+ needs runtime POST_NOTIFICATIONS or the media notification never
  // shows. Ask once on mount (no-op below API 33 / on iOS).
  useEffect(() => {
    if (Platform.OS !== 'android' || Platform.Version < 33) return
    void PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS).catch(
      () => {},
    )
  }, [])

  // Let the store report transport taps it can't act on (see setDeadTransportReporter).
  useEffect(() => {
    setDeadTransportReporter(reportDeadTransport)
  }, [])

  // Let the store ask, on resume, whether another device moved this book on while
  // we sat paused (see setRemoteResumeChecker / resumePointFromOtherDevices).
  useEffect(() => {
    setRemoteResumeChecker(resumePointFromOtherDevices)
  }, [])

  // The recovery run when the native player is no longer producing audio.
  //
  // `cause` says how we found out:
  //   'native' - the service told us (a transport command hit a reclaimed
  //              service, or ExoPlayer raised a recoverable source error).
  //   'stall'  - nobody told us. The progress watchdog below noticed that the
  //              store says playing while onProgress has gone silent.
  //
  // One implementation shared by the native listener (registered once, on mount)
  // and the watchdog effect - which means ONE attempt cap. Two independent
  // recovery paths racing the same player is exactly the bounce that
  // RECLAIM_MAX_ATTEMPTS exists to stop.
  //
  // Stable identity (empty deps): it reads live state via getState() and refs
  // rather than closing over render values, so the mount-once listener effect
  // can capture it safely.
  const recoverLostPlayback = useCallback(function recoverLostPlaybackAttempt(
    cause: 'native' | 'stall',
    // What native said went wrong, when it was native that told us. The service
    // classifies this already - a released service, an emptied player, a source
    // error with its ExoPlayer code - and every one of them used to arrive here
    // and get written to the breadcrumb as the same six words, "native lost the
    // track". That made HS-MOBILEAPP-2 unreadable: the one field that says
    // whether the file, the network, or the service is at fault was computed,
    // handed to JS, and dropped before anything logged it.
    detail?: string,
  ): void {
    const now = Date.now()
    // Every breadcrumb below names the cause the same way, with native's own
    // classification appended when it gave one.
    const what =
      cause === 'stall'
        ? 'playback stalled'
        : `native lost the track${detail ? ` (${detail})` : ''}`
    // Already gave up on THIS book recently: do not start the bounce over.
    // Without this the stand-down lasted only as long as RECLAIM_WINDOW_MS,
    // because the counter reset the moment the window lapsed.
    const gaveUp = reclaimGaveUpOn.current
    if (
      gaveUp &&
      gaveUp.itemId === getState().nowPlaying?.itemId &&
      now - gaveUp.at < RECLAIM_GIVE_UP_COOLDOWN_MS
    ) {
      breadcrumb(
        'player',
        `${what} again ${Math.round((now - gaveUp.at) / 1000)}s after giving up; leaving it alone`,
      )
      return
    }
    // Open a fresh window if the last reclaim is old enough that this one is
    // a genuinely new incident rather than the same bounce continuing.
    if (now - reclaimWindowStart.current > RECLAIM_WINDOW_MS) {
      reclaimWindowStart.current = now
      reclaimAttempts.current = 0
    }
    reclaimAttempts.current += 1
    // Out of stream retries, with the book on this phone: try the download
    // before giving up. A copy too big to open comfortably is skipped while a
    // stream exists, so a downloaded book could fail four times on the stream
    // ("localSource:false ... 4x; giving up on reload") with the file right
    // there. Once per book per run; if the file cannot open either, the
    // too-large / local-file handling explains why.
    const capNp = getState().nowPlaying
    if (
      reclaimAttempts.current > RECLAIM_MAX_ATTEMPTS &&
      capNp &&
      !getState().carActive &&
      triedLocalFor.current !== capNp.itemId &&
      !capNp.url.startsWith('file://') &&
      localSourceFor(capNp.itemId)
    ) {
      triedLocalFor.current = capNp.itemId
      breadcrumb('player', `${what}; the stream keeps failing, trying the download on this phone`)
      const s = getState()
      void playItemById(capNp.itemId, s.isPlaying, {
        resumeAt: s.position,
        preferLocal: true,
      }).catch(() => {})
      return
    }
    if (reclaimAttempts.current > RECLAIM_MAX_ATTEMPTS && cause === 'native') {
      if (abandonBadDownload(detail ?? 'keeps failing')) {
        reclaimAttempts.current = 0
        lastPlaying.current = false
        return
      }
    }
    if (reclaimAttempts.current > RECLAIM_MAX_ATTEMPTS) {
      // Stand down rather than re-arm into the same bounce. Drop the playing
      // intent so the UI stops claiming it is playing over silence, and so
      // sync() has no play edge left to re-issue - that intent is what native
      // keeps answering with onPlaybackLost.
      breadcrumb('player', `${what} ${reclaimAttempts.current}x; giving up on reload`)
      lastPlaying.current = false
      setPlaying(false)
      // Remember it, so the next lost-track edge does not restart the same
      // bounce the moment the window lapses.
      //
      // Only when there IS an item. This used to fall back to '', which the
      // guard above compares against `nowPlaying?.itemId` - and '' === undefined
      // is false, so a marker written while nowPlaying was null could never
      // match and the five-minute stand-down silently never engaged. That is not
      // a corner case here: the losses being defended against arrive right after
      // a foreground transition logged as `item=none`, which is exactly when
      // nowPlaying is null (HS-MOBILEAPP-2 gave up four times in under two
      // minutes with this supposedly in force). With no item there is nothing to
      // key on, so write nothing and let the attempt cap be the floor.
      const gaveUpItemId = getState().nowPlaying?.itemId
      if (gaveUpItemId) reclaimGaveUpOn.current = { itemId: gaveUpItemId, at: now }
      showToast('Playback stopped. Tap play to start again.')
      return
    }
    const s = getState()
    // While the car owns playback there is no phone player to rebuild: the
    // sync() below stands the phone down and forwards transport to the car
    // instead, so "reload from store" cannot reach the thing that was lost.
    // Re-arming here just re-issues play() at a player that answers with
    // another onPlaybackLost - the bounce this guard exists to stop. The
    // car has its own empty-player recovery (onCarNeedsBook).
    if (s.carActive) {
      breadcrumb('player', `${what} while the car owns playback; ignoring`)
      return
    }
    // A download of this book finished while it was streaming. Reloading the
    // same stream (which is what failed) ignores it - the listener in
    // HS-MOBILEAPP-44 kept failing on the stream with the finished copy on disk.
    // Re-resolve instead, which picks the download.
    const np = s.nowPlaying
    const local = np ? localSourceFor(np.itemId) : null
    if (
      np &&
      local &&
      !isOversizedDownload(local) &&
      !np.url.startsWith('file://') &&
      (np.tracks ?? []).every((t) => !t.url.startsWith('file://'))
    ) {
      breadcrumb('player', `${what}; a download is ready, switching to it`)
      void playItemById(np.itemId, s.isPlaying, { resumeAt: s.position }).catch(() => {})
      return
    }
    breadcrumb(
      'player',
      `${cause === 'stall' ? 'playback stalled (no progress while playing)' : what}; reloading from store`,
    )
    loadedKey.current = null
    lastPlaying.current = null
    // While the reload buffers, ignore paused states from the old player's
    // teardown so they can't cancel the re-armed play intent (see onState).
    // Same span as the probe: a genuine failure still reports after it.
    reclaimIgnorePauseUntil.current = now + RECLAIM_CONFIRM_MS
    // Re-run the store->native effect now rather than waiting for the next
    // store change; without a nudge, a stable store would leave it unloaded.
    syncNative.current?.()

    // Report the outcome, not just the event.
    //
    // The reclaim is expected; what we cannot see from in here is whether the
    // reload actually produced audio. A memory-pressure reclaim is not
    // reproducible in Metro, so the field is the only place this fix gets
    // tested - and a user staring at a still-dead play button generates no
    // event of any kind unless we make one.
    //
    // Confirmation is "did a real playing state arrive after the reload":
    // onState fires from the engine, so receiving isPlaying=true means audio
    // genuinely started, not merely that we re-issued the command. The window
    // is generous because a reclaimed service must be recreated and the track
    // re-buffered from scratch.
    //
    // Both outcomes are breadcrumbed; only a FAILED recovery raises a Sentry
    // event (see reportPlaybackLost).
    if (reclaimProbe.current) clearTimeout(reclaimProbe.current)
    const wantedPlaying = s.isPlaying
    const probeArmedAt = now
    const positionAtLoss = s.position
    reclaimProbe.current = setTimeout(() => {
      reclaimProbe.current = null
      const after = getState()
      // Android FREEZES JS timers while the app is backgrounded, so this
      // callback does not reliably run RECLAIM_CONFIRM_MS after it was armed -
      // it runs whenever the runtime is next scheduled, which can be half an
      // hour later. By then the store describes some unrelated later moment
      // (the listener finished and paused, or moved on), and judging the
      // recovery on it reports a failure that never happened. A real field
      // event did exactly that: playingAfter=false, yet the position had
      // advanced 1798s between loss and report - thirty minutes of audio that
      // demonstrably played, inside a "6 second" window (HS-MOBILEAPP-2).
      //
      // Position movement is the ground truth here, and it is the ONE signal
      // that cannot lie: only onProgress advances it, and onProgress only fires
      // when the engine is actually decoding. So treat any real advance as
      // proof the reload took, whatever the current isPlaying says.
      const advanced = after.position - positionAtLoss > RECLAIM_PROGRESS_EPSILON_SEC
      const lateBy = Date.now() - probeArmedAt
      if (lateBy > RECLAIM_PROBE_MAX_LATE_MS && !advanced) {
        // Ran far too late AND has no movement to judge on - the store has
        // moved on and there is nothing trustworthy left to measure. Say so
        // rather than guessing; a wrong "did not recover" trains us to ignore
        // the very signal this probe exists to provide.
        breadcrumb(
          'player',
          `reclaim probe ran ${Math.round(lateBy / 1000)}s late with no movement; verdict withheld`,
        )
        return
      }
      // Only judge it a failure when the user actually wanted audio. If they
      // hit play and we are still not playing, the reload did not take.
      const recovered = !wantedPlaying || after.isPlaying || advanced
      if (!recovered && reclaimAttempts.current < RECLAIM_MAX_ATTEMPTS) {
        breadcrumb(
          'player',
          `reclaim reload did not take; retrying (${reclaimAttempts.current + 1}/${RECLAIM_MAX_ATTEMPTS})`,
        )
        recoverLostPlaybackAttempt(cause)
        return
      }
      if (!recovered) {
        lastPlaying.current = false
        setPlaying(false)
        showToast('Playback stopped. Tap play to start again.')
      }
      reportPlaybackLost(recovered, {
        cause,
        // Native's classification of the failure, when it had one. Without it
        // every non-local-file loss reported as the bare word "native", which
        // is the same for a reclaimed service and a dead connection.
        detail: detail ?? null,
        itemId: s.nowPlaying?.itemId ?? null,
        wantedPlaying,
        playingAfter: after.isPlaying,
        positionAtLoss: Math.round(positionAtLoss),
        positionAfter: Math.round(after.position),
        // How long the probe actually took to run. Anything far above
        // RECLAIM_CONFIRM_MS means the runtime was suspended in between, which
        // changes how much the other fields are worth trusting.
        probeLateBySec: Math.round(lateBy / 1000),
        // A file:// source rules out an expired stream token as the cause of
        // a failed reload, which is the first thing to suspect otherwise.
        localSource: !!s.nowPlaying?.url?.startsWith('file://'),
        attempts: reclaimAttempts.current,
        // The exception under native's error code, e.g. "OutOfMemoryError: ...",
        // since one code covers failures that want opposite remedies.
        nativeCause: lastNativeCause.current,
      })
    }, RECLAIM_CONFIRM_MS)
  }, [])

  // ---- native -> store: progress / state / ended ----
  useEffect(() => {
    if (!Native) return
    const emitter = new NativeEventEmitter(NativeModules.HearthShelfAuto)
    const subs = [
      emitter.addListener('onProgress', (e: { position: number }) => {
        // Liveness stamp for the stall watchdog: this listener is the ONLY thing
        // that advances the store's position, so its silence is exactly what a
        // stalled engine looks like from JS.
        lastProgressAt.current = Date.now()
        reportPosition(e.position)
        // While the car owns playback it does its own ABS progress sync (with its
        // own session). Running JS sync too would double-post to two sessions, so
        // only drive the on-screen position here.
        //
        // Sync the position the STORE settled on, not the raw tick: reportPosition
        // drops ticks that still describe the pre-seek spot while a seek is in
        // flight, and pushing the raw value here would send that stale position to
        // ABS (and accrue listened-time for a stretch that was skipped past)
        // exactly when the store had just refused it.
        if (!getState().carActive) {
          syncProgress(getState().position)
          // Playing from server parts: ask for the next part ahead of time.
          const np = getState().nowPlaying
          if (np?.tracks) prepareAheadOf(np.itemId, np.tracks, getState().position)
        }
      }),
      // The player is waiting for the server to finish preparing the part of
      // the book it needs (a huge book served in parts, the part not cut yet).
      // A wait, not a failure: keep the play intent, show buffering, and keep
      // the stall watchdog off it (it skips while buffering).
      emitter.addListener('onPartWait', (e: { waiting: boolean; retryAfterSec?: number }) => {
        setBuffering(e.waiting)
        if (!e.waiting) return
        lastProgressAt.current = Date.now()
        const itemId = getState().nowPlaying?.itemId ?? ''
        breadcrumb(
          'player',
          `waiting ${Math.round(e.retryAfterSec ?? 0)}s for the server to prepare part of ${itemId.slice(0, 8)}`,
        )
        if (partWaitToastFor.current !== itemId) {
          partWaitToastFor.current = itemId
          showToast('Getting this part of the book ready. It will start shortly.')
        }
      }),
      emitter.addListener('onState', (e: { isPlaying: boolean }) => {
        // Ignore the brief play/pause ExoPlayer emits while it re-buffers a
        // JS-initiated seek (the native seekToSec preserves playWhenReady, so the
        // engine keeps playing; this just stops the transient from flipping our
        // intent and echoing a pause back). Genuine external transport (lock
        // screen) still comes through once the seek window closes.
        if (Date.now() < seekingUntil.current) return
        // A reclaim reload is in flight: the reclaimed player's teardown surfaces
        // as an ordinary isPlaying=false, and adopting it would overwrite the
        // play intent the reload was issued with - the store flips to paused, the
        // probe below then judges the recovery failed, and the user is left
        // tapping play a second time ("reload did not take", HS-MOBILEAPP-2/4).
        // Hold false states until the window closes; a true state is the real
        // recovery confirmation and ends the window itself.
        if (!e.isPlaying && Date.now() < reclaimIgnorePauseUntil.current) return
        if (e.isPlaying) reclaimIgnorePauseUntil.current = 0
        // Keep our "last pushed" marker in step so the store update below doesn't
        // make sync() re-issue the very command native just reported.
        lastPlaying.current = e.isPlaying
        setPlaying(e.isPlaying)
        // On pause/stop (incl. the sleep timer stopping playback), flush a final
        // sync so the server has the real stop point and Recent listens is fresh.
        // The car does its own final sync on pause, so skip it while car-active.
        if (!e.isPlaying && !getState().carActive) void syncProgress(getState().position, true)
      }),
      // Real engine rebuffer state (ExoPlayer STATE_BUFFERING / AVPlayer
      // waitingToPlayAtSpecifiedRate) - drives the ring around the play button.
      emitter.addListener('onBuffering', (e: { buffering: boolean }) => {
        setBuffering(e.buffering)
      }),
      // Native transport (lock screen / car) routes back through the store so it
      // stays the source of truth.
      emitter.addListener('onTogglePlay', () => togglePlay()),
      emitter.addListener('onJump', (e: { delta: number }) => jumpBy(e.delta)),
      // A seek the engine already made on its own: the lock-screen / notification
      // scrubber or the widget. Record it as the listener's move, so the store
      // holds ticks against it, the new spot is synced, and the regression guard
      // in reportPosition does not mistake a deliberate scrub backwards for the
      // engine losing its place. The engine is already there, so the seek this
      // re-issues lands immediately.
      emitter.addListener('onSeeked', (raw) => {
        const position = (raw as { position?: unknown } | null)?.position
        if (getState().carActive || typeof position !== 'number') return
        breadcrumb('player', `scrubbed outside the app to ${Math.round(position)}s`)
        requestSeek(position)
      }),
      // Book ended: advance to the head of the (server-owned) up-next queue.
      emitter.addListener('onEnded', () => {
        void advanceQueueOnEnd().catch(() => {})
      }),
      // We asked the native service to play, but it no longer holds the track -
      // the OS reclaimed it under memory pressure while the app sat backgrounded.
      //
      // Nothing throws in that situation: the module's play() lands on a null
      // instance (or an ExoPlayer with no media items) and returns silently. JS
      // meanwhile still believes the book is loaded, because loadedKey is keyed on
      // itemId:url and neither changed - so sync() never reloads and every
      // subsequent tap is swallowed too. That is the "paused, then clicked play,
      // doesn't play or load to play" report (HS-MOBILEAPP-Y).
      //
      // Recovery is to forget what we think is loaded and let sync() rebuild the
      // track from the store, at the position the store already holds. Clearing
      // lastPlaying too means the isPlaying we still have set will be re-pushed as
      // a fresh play edge once the reload completes, so the user's tap is honored
      // rather than needing a second one.
      emitter.addListener(
        'onPlaybackLost',
        (e: { reason?: string; errorCodeName?: string; cause?: string }) => {
          lastNativeCause.current = e?.cause ?? null
          // Opening the file ran the app out of memory. Reloading hits the same
          // wall every time, so stop here and say why rather than retrying four
          // times into "Playback stopped" (HS-MOBILEAPP-44: a 70-hour .m4b whose
          // sample table alone needed more than the heap).
          // The server could not provide a part of the book (it failed to cut
          // one, or says the book no longer needs parts). Reloading the same
          // parts would fail the same way, so forget them for this book and
          // re-resolve, which plays the book's own file instead. A file that
          // is itself too big to open then lands in the too-large branch below.
          if (e?.reason === 'parts-failed') {
            const s = getState()
            const itemId = s.nowPlaying?.itemId
            if (!itemId) return
            breadcrumb(
              'player',
              `server parts failed for ${itemId.slice(0, 8)} (${e.cause ?? 'no detail'}); playing the original file`,
            )
            markPartsFailed(itemId)
            void playItemById(itemId, s.isPlaying, { resumeAt: s.position }).catch(() => {})
            return
          }
          if (e?.reason === 'too-large') {
            const itemId = getState().nowPlaying?.itemId ?? null
            lastPlaying.current = false
            setPlaying(false)
            if (itemId) reclaimGaveUpOn.current = { itemId, at: Date.now() }
            showToast('This book is too large for this phone to open.')
            reportPlaybackLost(false, {
              cause: 'too-large',
              detail: e.errorCodeName ?? null,
              nativeCause: e.cause ?? null,
              itemId,
              wantedPlaying: true,
              playingAfter: false,
              localSource: !!getState().nowPlaying?.url?.startsWith('file://'),
              attempts: 0,
            })
            return
          }
          // A local file that is gone or unreadable cannot be fixed by reloading
          // the same file - the reload reproduces it instantly, which is exactly
          // what the field report showed: four failures in 295ms on a fresh
          // launch, position frozen, and a "Playback stopped" toast that never
          // mentioned the download (HS-MOBILEAPP-2 / -38 / -39).
          //
          // Re-resolve so playItemById falls back to streaming and the listener
          // gets audio instead of a dead button.
          //
          // The download is LEFT ALONE. This used to delete it first, on the
          // reasoning that an unreadable file is worthless - but deleteDownload
          // removes the whole book's folder, and ERROR_CODE_IO_FILE_NOT_FOUND is
          // exactly what a stale saved path produces after the OS moves the app's
          // data container. The files are then perfectly good and we would destroy
          // every one of them over a path that needed rebasing. localSourceFor
          // stopped deleting on a miss for this same reason; this path was the
          // sibling that kept doing it.
          //
          // Streaming already gets the listener their audio, and a download that
          // really is broken costs a re-download the user can ask for. That is the
          // cheaper mistake of the two.
          if (e?.reason === 'local-file') {
            const s = getState()
            const itemId = s.nowPlaying?.itemId
            if (!itemId) return
            breadcrumb(
              'player',
              `local file unusable for ${itemId.slice(0, 8)} (${e.errorCodeName ?? 'no code'}); streaming instead`,
            )
            showToast("Couldn't read that download. Streaming instead.")
            void (async () => {
              try {
                await playItemById(itemId, s.isPlaying, { resumeAt: s.position })
              } catch {
                // Falling back is best-effort; the stand-down below is the floor.
              }
            })()
            return
          }
          if (BAD_FILE_ERROR.test(e?.errorCodeName ?? '')) {
            const wasPlaying = lastPlaying.current
            lastPlaying.current = false
            if (abandonBadDownload(e?.errorCodeName ?? '')) return
            lastPlaying.current = wasPlaying
          }
          // Pass native's own classification through. Everything that is not a
          // local file lands here - a released service, an emptied player, a
          // source error - and they want the same reload but read very
          // differently in a report.
          recoverLostPlayback('native', e?.errorCodeName ?? e?.reason)
        },
      ),
      // Native playback failed (expired stream token, network stall, unplayable
      // format). Drop the optimistic playing state so the UI stops showing
      // "playing" over silence, and surface the reason. Sync the lastPlaying
      // marker so the store->native effect doesn't immediately re-issue play().
      emitter.addListener('onError', (e: { message: string }) => {
        lastPlaying.current = false
        setPlaying(false)
        showToast(e.message || 'Playback failed')
      }),
      // Android Auto took over (or handed back) playback. While active the phone
      // player stands down and transport routes to the car (native side); the
      // store still mirrors car position/state so the phone UI stays in sync.
      emitter.addListener('onCarActive', (e: { active: boolean }) => {
        if (!e.active) {
          // ---- The car handed playback back (USB unplug / Auto closed). ----
          //
          // This edge used to be flag-only, which stranded playback: the car
          // mirrors its book with url:'' and isPlaying:true, so after the car
          // vanished the phone player stayed stood down (sync() bails on the
          // empty url) while the UI still showed PLAYING. Transport taps only
          // flipped the store boolean, so pause/play did nothing and the only
          // recovery was plugging back in.
          //
          // leaveCar() drops the stale playing intent and tells us whether the
          // loaded track is a car mirror that needs a real url/session. If it
          // is, re-resolve through playItemById - the one place that owns
          // session, resume position and offline/downloaded resolution - at the
          // live mirrored position, loaded PAUSED. Paused is deliberate: the
          // audio already stopped when the car went away, so resuming on its own
          // would start a book playing at someone who just unplugged and walked
          // off. The play button now maps to a real loaded player.
          const resume = leaveCar()
          // Whatever the car held went away with it; the next takeover starts from
          // an empty player and has to be handed a book again.
          carBook.current = null
          // Those progress ticks were the CAR's. Handback loads the book paused
          // (below) and clears carActive, so the "store says paused but ticks
          // arrived Xs ago" stall branch would fire moments later against the
          // car's leftover timestamp - with carActive already false, its own
          // guard cannot stop it - and "recover" straight back into playing.
          // That is the pause resurrecting itself a second after the listener
          // stopped, on the first pause after every handback (HS-MOBILEAPP-3S:
          // `paused 308s ago` with `ticks arrived 1s ago`, twice, both ending in
          // wantedPlaying:false -> playingAfter:true).
          //
          // Zeroing it means the phone's watchdog starts counting from the first
          // tick the PHONE player actually produces.
          lastProgressAt.current = 0
          breadcrumb(
            'car',
            `handback${resume ? ` re-resolve ${resume.itemId} @${Math.round(resume.position)}s` : ' (phone track already loaded)'}`,
          )
          // The mirrored track's position is the only record of where the car
          // got to; hand it to the LOAD so the track resolves there rather than
          // at the server's last synced spot.
          //
          // This used to seek after the load instead, which lost twice over: the
          // track still loaded at the stale saved position (the phone's
          // media-progress row froze at the handoff, so it was behind by the
          // whole drive), and the seek then raced that fresh load. When the seek
          // lost the race it left a pendingSeek that swallowed every position
          // tick until it timed out - a listener re-loaded two hours behind with
          // a scrubber that would not move (HS-MOBILEAPP-A).
          if (resume && Platform.OS === 'android') {
            void playItemById(resume.itemId, false, { resumeAt: resume.position })
              .then(() => {
                // Take ownership of syncing again, now, rather than at the next
                // play tap.
                //
                // playItemById(autoPlay=false) deliberately opens NO ABS session -
                // that is deferred to first play, so merely opening the player
                // never records a phantom listen. Correct for the Now Playing
                // tab, wrong here: the car just stopped syncing, so until the
                // listener presses play nothing owns the position at all. The
                // phone showed "not synced" for hours and even Sync now was a
                // no-op (forceSyncNow bails with no active session), while the
                // car's last session held the only server-side record.
                //
                // Opening here is not a phantom listen: the listener HAS been
                // listening - the car was playing this book seconds ago - and the
                // session carries the position the car handed back.
                void ensureSessionForPlayback().catch(() => {})
              })
              .catch((err) => {
                breadcrumb('car', `handback re-resolve failed: ${err?.message ?? 'unknown'}`)
                reportCarHandbackFailure(resume.itemId, err)
                showToast('Tap play to resume on your phone')
              })
          } else if (Platform.OS === 'android') {
            // Nothing to re-resolve (the phone track was already loaded), but the
            // car still just stopped syncing - so the phone must pick it up.
            void ensureSessionForPlayback().catch(() => {})
          }
          return
        }
        // Entering car ownership is not a transport command. Without this, a
        // runtime that started into an already-playing car (syncCarState answers
        // onCarActive BEFORE republishing the loaded book) still had
        // lastPlaying=null and a store hydrated as paused, so the flag flip below
        // made sync() forward Native.pause() to the car: opening the app on the
        // phone stopped the drive's audio (HS-MOBILEAPP-4Y). Align the marker to
        // the store first; the car's real state arrives through onCarLoaded.
        lastPlaying.current = getState().isPlaying
        // Set the flag FIRST so the phone player stands down (stops issuing
        // load/play below) before we touch the car.
        setCarActive(e.active)
        // The JS sync path stands down with it, so its last verdict would freeze
        // on screen for the whole drive. Say the car owns syncing instead (see
        // syncStateCarOwned).
        syncStateCarOwned()
        if (Platform.OS !== 'android') return

        // The car connects with an EMPTY player - without a book loaded, Android
        // Auto auto-plays the browse tree's first item (the up-next queue head)
        // instead of resuming what the phone was playing. So on takeover:
        //   1. Flush + close the phone's ABS session, so its stale currentTime
        //      can't later overwrite the car, and its listened-time lands.
        //   2. Hand the car the current book + the phone's LIVE position, so it
        //      resumes exactly where the phone was (not the server's last sync).
        // handOffToCar() awaits a network close; carActive is already true, so the
        // now-gated progress ticks won't re-open a session or move `position`
        // across the await - the book and spot handed over after it are the same
        // ones we would have captured before.
        //
        // Nothing loaded at this instant is NOT the end of it: on a launch into an
        // already-connected car there is no book yet, and the old edge-only handoff
        // simply gave up, leaving the car empty for the rest of the drive (every
        // later tap then hit an empty player - HS-MOBILEAPP-19). handBookToCar is
        // re-run from onCarNeedsBook and from the sync below, so the book still
        // reaches the car whenever the listener picks one.
        void handOffToCar()
          .catch(() => {})
          .finally(() => handBookToCar(carBook, carRefused, 'takeover'))
      }),
      // Native bounced a transport command back: the car owns playback but its
      // player is empty, so there was nothing for that command to act on. Answer
      // with the book the store holds (see handBookToCar / emitCarNeedsBook).
      // Native answered syncCarState with "no car is attached".
      //
      // Only meaningful when JS currently believes otherwise. carActive can get
      // stuck true: swapping from USB Android Auto to Bluetooth earbuds can route
      // audio away without gearhead's controller disconnecting, so onDisconnected
      // never fires. The phone player then stays stood down forever - pause taps
      // forward to a car that isn't there (the UI flips to paused while audio
      // keeps running), the "playing in car" banner sticks, and the reclaim
      // recovery suppresses itself with "native lost the track while the car owns
      // playback" (HS-MOBILEAPP-W/X).
      //
      // Deliberately NOT routed through the onCarActive(false) handback: that
      // means "the car handed back", and pauses + re-resolves the track. Here the
      // audio never stopped and nothing about the book changed - only our belief
      // was wrong. So just clear the flag and let sync() resume driving the phone
      // player, which is where the audio already is.
      // What the car service saw when it built a browse node. This is the only
      // window into why Android Auto shows "no items": that decision is made
      // entirely inside the native service, and its Logcat line never reaches a
      // feedback report.
      emitter.addListener(
        'onCarBrowse',
        (e: {
          parentId: string
          count: number
          hasServer: boolean
          hasToken: boolean
          offline: boolean
          downloads: number
        }) => {
          breadcrumb(
            'car',
            `browse ${e.parentId} -> ${e.count} items (server=${e.hasServer} token=${e.hasToken} offline=${e.offline} downloads=${e.downloads})`,
          )
        },
      ),
      // The car player's own account of what happened to it: controllers coming
      // and going, hardware buttons, and why playback started or stopped. See
      // HearthShelfAutoModule.emitCarTrace.
      emitter.addListener('onCarTrace', (e: { message: string }) => {
        breadcrumb('car', e.message)
      }),
      emitter.addListener('onCarAbsent', () => {
        if (!getState().carActive) return
        breadcrumb('car', 'no car attached but carActive was set; clearing stale car ownership')
        carBook.current = null
        // Clear the flag through leaveCar(), NOT setCarActive(false).
        //
        // A car-mirrored track carries url:'' - only the car could play it. This
        // handler used to drop the flag directly, which left that URL-less track
        // loaded with no car to play it and no phone source to fall back to: the
        // store's own guard then refused every transport tap, so the play button
        // was permanently dead and reported one dead_transport per press (38 of
        // them in 86 seconds in HS-MOBILEAPP-1N, carActive false the whole time).
        //
        // leaveCar() is the one place that spots a mirror needing a real url and
        // says so, and it is already what the disconnect edge uses.
        const resume = leaveCar()
        loadedKey.current = null
        lastPlaying.current = null
        if (resume && Platform.OS === 'android') {
          // Re-resolve at the mirrored position, loaded PAUSED - the same call
          // the handback makes. Paused because we do not know whether audio is
          // still running: this path exists precisely because the car went away
          // without telling us, so starting playback here could be unexpected.
          breadcrumb('car', `stale car ownership: re-resolve ${resume.itemId}`)
          void playItemById(resume.itemId, false, { resumeAt: resume.position })
            .then(() => ensureSessionForPlayback().catch(() => {}))
            .catch((err) => {
              breadcrumb('car', `stale-car re-resolve failed: ${err?.message ?? 'unknown'}`)
              reportCarHandbackFailure(resume.itemId, err)
              showToast('Tap play to resume on your phone')
            })
          return
        }
        // Nothing to re-resolve (a real phone track was already loaded) - just
        // let sync() rebuild from the store at the live position.
        syncNative.current?.()
      }),
      emitter.addListener('onCarNeedsBook', () => {
        breadcrumb('car', 'car player is empty; handing it the loaded book')
        // This event is native telling us the car's player is EMPTY, so whatever
        // we believed it was holding is wrong. Clearing first matters: handoff
        // sets `carBook` optimistically, and a load that never completed (a
        // second push arriving mid-load is dropped by the service's own guard,
        // with no failure event) would otherwise leave the belief stuck on a
        // book the car doesn't have - and handBookToCar would then no-op
        // forever, leaving a permanently dead play button that only tapping the
        // book on the car screen could clear.
        carBook.current = null
        handBookToCar(carBook, carRefused, 'needs-book')
      }),
      // The handover didn't take (couldn't resolve the book - no session, no
      // network, not downloaded). Forget that we handed it over so the next tap
      // tries again, and say so rather than leaving a dead play button.
      emitter.addListener('onCarLoadFailed', () => {
        const failed = carBook.current ?? getState().nowPlaying?.itemId ?? null
        breadcrumb('car', `car could not load ${failed ?? 'the book'}`)
        carBook.current = null
        // Stand down on THIS book for a while. Clearing carBook alone re-arms
        // the next attempt on the very next store tick, which is how one failed
        // handoff turned into an endless hand/fail loop and a toast per round.
        const repeat =
          carRefused.current?.itemId === failed &&
          Date.now() - carRefused.current.at < CAR_LOAD_FAIL_COOLDOWN_MS
        if (failed) carRefused.current = { itemId: failed, at: Date.now() }
        // One toast per stand-down, not one per attempt.
        if (!repeat) showToast("Couldn't start that book in the car")
      }),
      // The car loaded a book: mirror it into the store so the phone UI shows the
      // same cover/title/chapters and its scrubber tracks the car.
      emitter.addListener(
        'onCarLoaded',
        (e: {
          itemId: string
          title: string
          author: string
          artworkUri: string
          duration: number
          position: number
          chapters: string
          /** The car player's own play intent for this load (absent on builds
           *  that predate it). */
          playWhenReady?: boolean
        }) => {
          let chapters: { title: string; start: number; end: number }[] = []
          try {
            chapters = JSON.parse(e.chapters || '[]')
          } catch {
            chapters = []
          }
          // The car's own answer to "what are you holding", so the pushes below
          // stop once it has the book.
          const isRepublish = carBook.current === e.itemId
          // What the store should say about transport after this mirror.
          //
          // The car tells us its own intent for the load (`playWhenReady`). Older
          // builds did not, and a first load was then ASSUMED to be playing -
          // which is wrong whenever `carBook` had been cleared (disconnect,
          // stale-absent, needs-book, load-failed) and the car re-announced a book
          // the listener had paused: "car announced X as a FIRST load while the
          // store is paused; forcing play", followed by the car starting again.
          const playing =
            typeof e.playWhenReady === 'boolean'
              ? e.playWhenReady
              : isRepublish
                ? getState().isPlaying
                : true
          if (!isRepublish && !getState().isPlaying && getState().carActive) {
            breadcrumb(
              'car',
              `car announced ${e.itemId.slice(0, 8)} @${Math.round(e.position)}s as a first load while the store is paused; car says ${playing ? 'playing' : 'paused'}`,
            )
          }
          carBook.current = e.itemId
          // A mirror reports what the car is doing; it must never become a
          // command. sync() forwards play/pause whenever the store's isPlaying
          // differs from what it last sent, so without this the mirror's own
          // isPlaying was sent straight back to the car as Native.play() - a
          // paused car told to play by its own announcement, and the rapid
          // playWhenReady flips seen in the trail. Align the marker first; the
          // car's real state then arrives through onState, which also aligns it.
          lastPlaying.current = playing
          mirrorCarTrack(
            {
              itemId: e.itemId,
              sessionId: '',
              title: e.title,
              author: e.author,
              // Prefer the downloaded cover: the server URL renders nothing when
              // the car loaded this book with no network.
              artworkUrl: localCoverFor(e.itemId) ?? coverUrl(e.itemId),
              url: '',
              duration: e.duration,
              startPosition: e.position,
              chapters,
            },
            playing,
          )
        },
      ),
      // ---- CarPlay (iOS): the car and phone share ONE native AVPlayer, so
      // instead of a separate car player + mirror (Android's model), a CarPlay
      // browse tap routes UP to JS here. playItemById() is the single place that
      // owns the ABS session, resume position, offline/downloaded resolution, and
      // the store - so a book started from the car behaves exactly like one
      // started from the phone (right resume, no progress reset, offline files,
      // local cover art), and the store holds the correct now-playing book.
      emitter.addListener('onCarPlayRequest', (e: { itemId: string }) => {
        void playItemById(e.itemId).catch((err) => {
          showToast(
            err?.message === 'not_downloaded'
              ? isDownloadIncomplete(e.itemId)
                ? offlinePlayBlockedMessage(e.itemId)
                : 'This book is not downloaded'
              : 'Could not play this book',
          )
        })
      }),
      // CarPlay now-playing buttons (speed / chapter / bookmark) route through the
      // same store commands the phone player uses, so behavior is identical.
      emitter.addListener('onCarRateCycle', () => {
        const presets = [1, 1.25, 1.5, 1.75, 2, 0.75]
        const cur = getState().rate
        const next = presets.find((p) => p > cur + 0.001) ?? presets[0]
        setRate(next)
      }),
      emitter.addListener('onCarChapter', (e: { direction: number }) => {
        skipChapterOrFinish(e.direction >= 0 ? 1 : -1)
      }),
      emitter.addListener('onCarBookmark', () => {
        const s = getState()
        if (!s.nowPlaying) return
        const ch = currentChapter()
        const title = ch?.title || 'Bookmark'
        // Write-ahead through the pending store: bookmarking in the car is the
        // likeliest place to be out of signal, and this never throws - an
        // unconfirmed bookmark is banked and flushed on reconnect, not lost.
        void addBookmarkPending(s.nowPlaying.itemId, s.position, title).then((confirmed) =>
          showToast(confirmed ? 'Bookmark saved' : 'Bookmark saved (will sync)'),
        )
      }),
    ]

    // Ask native who owns playback right now.
    //
    // Every listener above is edge-driven, and this runtime may have started
    // AFTER the edges fired: the car service outlives the JS runtime, so an app
    // launched (or relaunched after a kill) into a connected car would otherwise
    // never learn the car is there, and would drive the phone player behind its
    // back - audio the car knew nothing about, with the phone UI showing an empty
    // player over it (HS-MOBILEAPP-18). Answered through onCarActive/onCarLoaded,
    // so it lands in the same handling as a live connect; a no-op when no car is
    // attached. Registered listeners first, or the reply has nowhere to land.
    syncAutoCarState()

    // One probe at mount loses a race the user can actually hit: the car service
    // runs in its own process, and on a cold launch into an already-connected
    // car it may not have bound (so `carPlayer` is still null) by the time this
    // host mounts. The connect edge that would have told us fired while there
    // was no JS runtime to receive it, so nothing else ever corrects it - the
    // phone drives its own player behind the car's back for the whole session.
    // Re-ask whenever the app comes forward, which is exactly when the user is
    // about to press play. Silent when no car is attached, so this is free.
    const appState = AppState.addEventListener('change', (next) => {
      if (next === 'active') syncAutoCarState()
      // Breadcrumb heap + thread count on every foreground/background edge.
      //
      // An OOM stack cannot say what filled the heap - HS-MOBILEAPP-1C died in a
      // React Fabric mount with no app frames at all, and HS-MOBILEAPP-1K was
      // only diagnosable because its thread was coincidentally named
      // `pool-12252-thread-1`. A trail of these turns the next one into a
      // reading: a climbing thread count across backgrounding is the fingerprint
      // of the service-recreation leak (fixed in 3e10bb3), while heap climbing on
      // its own points somewhere else entirely.
      //
      // These edges are the right sampling points - a leak driven by service
      // recreation shows up precisely when the app leaves and returns - and cost
      // nothing in between. The crumb ring collapses identical repeats, so a
      // stable app barely marks it.
      void getMemoryStats()
        .then((m) => {
          if (!m) return
          breadcrumb(
            'mem',
            `${next} heap ${Math.round(m.usedMb)}/${Math.round(m.limitMb)}MB threads ${m.threads}`,
          )
        })
        .catch(() => {})
    })

    return () => {
      subs.forEach((s) => s.remove())
      appState.remove()
      // Drop a pending reclaim check: firing it after teardown would read a store
      // that no host is driving and report a false "did not recover".
      if (reclaimProbe.current) {
        clearTimeout(reclaimProbe.current)
        reclaimProbe.current = null
      }
    }
  }, [])

  // ---- stall watchdog ----
  //
  // Every path into onPlaybackLost needs something to announce itself: a
  // transport command landing on a reclaimed service, or ExoPlayer raising a
  // recoverable error. A player that simply goes QUIET - still nominally
  // playing, no error, no progress - trips none of them. Nothing detected it,
  // nothing recovered, and nothing reported, so it only ever reached us as user
  // feedback (HS-MOBILEAPP-M: 1017 seconds backgrounded with playing=true while
  // the position advanced 11 seconds).
  //
  // This closes that gap from the JS side, with no native change: onProgress is
  // the sole driver of the store's position, so "the store says playing and
  // onProgress has gone silent" IS the stall, observed rather than announced.
  // Recovery routes through the same shared handler - and therefore the same
  // attempt cap - as a native-reported loss.
  useEffect(() => {
    const id = setInterval(() => {
      const s = getState()
      if (!s.nowPlaying) return
      if (!s.isPlaying) {
        // The store says paused. Usually true, and there is nothing to watch -
        // but this gate is also the one blind spot in the whole watchdog, because
        // the thing it is built to notice can itself turn the flag off.
        //
        // A reclaim or a suppressed state event can leave the store paused while
        // the native service keeps playing. Every check below is then skipped, so
        // the stall is never observed: the position stops advancing, the bar sits
        // still, and nothing reports it. A listener saw exactly that - four
        // background/foreground cycles over nine minutes, all reading
        // `@24s (was 24s) moved +0s playing=false`, ending in a backstop push
        // that credited 0s of listening (HS-MOBILEAPP-3D).
        //
        // Ticks are the tiebreaker. onProgress only fires while the engine is
        // decoding, so a RECENT tick alongside isPlaying=false means the two
        // disagree and the flag is the one that is wrong. Treat that as a stall
        // rather than returning, since audio the user can hear is running with
        // nothing watching it.
        const last = lastProgressAt.current
        if (!last || Date.now() - last > STALL_AFTER_MS) return

        // A DELIBERATE pause looks identical to the false pause this branch is
        // built for: isPlaying=false with a tick moments ago. In the car that is
        // not even a race - the head unit mirrors a tick every second, so a
        // normal pause lands inside the window immediately, and recovering would
        // restart audio the user just stopped.
        //
        // Ticks stop within a second or two of a real pause, so anything still
        // ticking well AFTER the pause is the disagreement worth acting on. A
        // pause younger than that is taken at face value.
        const sincePause = msSincePaused()
        if (sincePause !== null && sincePause < PAUSE_GRACE_MS) {
          breadcrumb(
            'player',
            `paused ${Math.round(sincePause / 1000)}s ago with ticks ${Math.round((Date.now() - last) / 1000)}s ago; honoring the pause`,
          )
          return
        }

        // Never route the car through here. recoverLostPlayback reloads the
        // PHONE player, which would play the book a second time over the car -
        // the same hazard the car-stall branch below is written to avoid. The
        // car has its own watchdog (CAR_STALL_AFTER_MS) and its own recovery.
        if (s.carActive) {
          breadcrumb(
            'player',
            `car paused ${sincePause === null ? '?' : Math.round(sincePause / 1000)}s ago but ticks arrived ${Math.round((Date.now() - last) / 1000)}s ago; leaving it to the car`,
          )
          return
        }

        // The grace above only ages the PAUSE; it never asked when the tick came.
        // Native sends one final tick on the pause edge, so once the grace ran
        // out that tick alone (still under STALL_AFTER_MS old) read as "ticking
        // after the pause" on every ordinary pause - 10 to 20 seconds after it
        // (HS-MOBILEAPP-41: `ticks arrived 11s ago (paused 11s ago)`). Only a tick
        // that arrived clearly AFTER the pause is evidence the engine kept going.
        if (sincePause !== null && last - (Date.now() - sincePause) <= PAUSE_TICK_TAIL_MS) return
        // And one tick buys one recovery. This branch used to stamp
        // lastProgressAt with the current time before recovering, which is a
        // tick nobody produced: five seconds later it looked like fresh evidence,
        // so a single disagreement reloaded the book every check until the
        // attempt cap gave up with "Playback stopped" (HS-MOBILEAPP-3X,
        // HS-MOBILEAPP-41). A real engine running behind a paused store keeps
        // sending ticks, so it still gets caught again.
        if (last <= pausedStallTickAt.current) return

        breadcrumb(
          'player',
          `store says paused but ticks arrived ${Math.round((Date.now() - last) / 1000)}s ago (paused ${sincePause === null ? '?' : Math.round(sincePause / 1000)}s ago); the engine is still playing`,
        )
        pausedStallTickAt.current = last
        // The engine is demonstrably playing (it only ticks while decoding), so
        // the store's pause is the stale side - typically a play from the lock
        // screen or a headset whose state event was swallowed by the seek window.
        // Adopt it. This used to RELOAD the book instead, which interrupted audio
        // that was fine, reloaded it paused (the store's intent), and on the next
        // play edge could trip the same branch again: the reload loops in the
        // reports. Believing the engine costs nothing and the UI stops lying.
        breadcrumb('player', 'engine is playing behind a paused store; adopting playing')
        lastPlaying.current = true
        adoptEnginePlaying()
        void ensureSessionForPlayback().catch(() => {})
        return
      }
      // The car runs its own player, but it mirrors a progress tick to JS every
      // second while audio runs (HearthShelfAutoService's tick loop), so its
      // silence is just as observable - and it had no watchdog of its own. The
      // car only self-recovers from onPlayerError; a SILENT stall (no error, the
      // player simply stops advancing) left the head unit quiet for the rest of
      // the drive with no way forward - "it just stops playing"
      // (HS-MOBILEAPP-2R).
      //
      // Recovery must not route through recoverLostPlayback: that reloads the
      // PHONE player, which would play the book a second time over the car. Ask
      // the car to take the book again instead - the same channel onPlayerError
      // and an empty car player already use, which re-prepares the car player at
      // the live position.
      if (s.carActive) {
        const last = lastProgressAt.current
        if (!last) {
          lastProgressAt.current = Date.now()
          return
        }
        if (Date.now() - last < CAR_STALL_AFTER_MS) return
        // A long DELIBERATE pause in the car looks exactly like a silent stall:
        // the head unit stops mirroring ticks either way. Re-handing the book
        // then restarts audio the user stopped on purpose. Only the store's
        // isPlaying separates the two, so trust it - and say so in the trail,
        // because if a pause still resumes itself after this, the flag was
        // already wrong before the watchdog ran and the bug is upstream.
        const sinceCarPause = msSincePaused()
        breadcrumb(
          'car',
          `car quiet ${Math.round((Date.now() - last) / 1000)}s @${Math.round(s.position)}s (paused ${sinceCarPause === null ? '?' : Math.round(sinceCarPause / 1000)}s ago); re-handing the book`,
        )
        lastProgressAt.current = Date.now()
        // Clear the held marker so handBookToCar re-issues for the same book
        // (it no-ops when the car is already believed to hold it).
        carBook.current = null
        handBookToCar(carBook, carRefused, 'car-quiet')
        return
      }
      // A genuine rebuffer already explains the silence, and the engine reports
      // it. Waiting it out is right; reloading mid-rebuffer would be the false
      // positive that costs a listener their audio.
      if (s.buffering) return
      const last = lastProgressAt.current
      if (!last) {
        // Playing but not a single tick yet: start the clock here rather than
        // firing immediately, so a slow first buffer is not read as a stall.
        lastProgressAt.current = Date.now()
        return
      }
      if (Date.now() - last < STALL_AFTER_MS) return
      // Reset before recovering: the reload re-arms playback and its first tick
      // restamps this, but if recovery stands down (attempt cap) we must not
      // re-fire on the same stale stamp every tick.
      lastProgressAt.current = Date.now()
      recoverLostPlayback('stall')
    }, STALL_CHECK_MS)
    return () => clearInterval(id)
  }, [recoverLostPlayback])

  // ---- store -> native: load / play / pause / seek / rate / volume ----
  useEffect(() => {
    const sync = () => {
      if (!Native) return
      const s = getState()
      const np = s.nowPlaying

      // Car owns playback: the native module routes play/pause/seek/rate to the
      // car player, so we must NOT also load/drive the phone service (that would
      // double up the audio). The store is being mirrored from the car; just
      // stand down. When the car hands back (carActive false), the block below
      // (re)loads the phone player from the current store on the next tick.
      if (s.carActive) {
        if (loadedKey.current !== null) {
          // Specifically the phone player: a plain stop() follows car ownership
          // and would pause the car we are handing over TO.
          Native.stopPhonePlayer()
          loadedKey.current = null
        }
        // A book the car isn't holding can't be played by forwarding transport at
        // it - the commands land on an empty player and nothing happens. Hand it
        // over instead, which loads AND starts it (handBookToCar passes the
        // store's isPlaying, true here). Gated on isPlaying so merely opening Now Playing while
        // driving can't swap the book out from under the car; only an actual
        // intent to play does.
        if (s.isPlaying && np?.itemId && carBook.current !== np.itemId) {
          lastPlaying.current = true
          handBookToCar(carBook, carRefused, 'play')
          return
        }
        // Still forward transport intent - the module dispatches it to the car.
        if (s.seekTo !== null) {
          Native.seekTo(s.seekTo)
          clearSeek()
        }
        if (s.isPlaying !== lastPlaying.current) {
          lastPlaying.current = s.isPlaying
          if (s.isPlaying) Native.play()
          else Native.pause()
        }
        if (s.rate !== lastRate.current) {
          lastRate.current = s.rate
          Native.setRate(s.rate)
        }
        return
      }

      if (!np) {
        if (loadedKey.current !== null) {
          Native.stop()
          loadedKey.current = null
        }
        return
      }

      // A car-mirrored track (no stream URL / session) can linger in the store
      // after the car hands back. Don't try to load an empty URL into the phone
      // player - leave it stood down until the user taps play (which re-opens a
      // real session via playItemById).
      if (!np.url) return

      // (Re)load when the track changes.
      //
      // Keyed on the book and its AUDIO SOURCE, deliberately NOT on the session
      // id. A session id can change while the same audio keeps playing - a 404
      // reopen, or the session being opened at first play rather than at load -
      // and keying on it made each of those look like a new track, re-issuing
      // Native.load(url, startPosition) and yanking live audio back to the
      // position the track was loaded at. The url covers the cases that do
      // require a reload (a different book, or the same book switching between
      // stream and local file).
      //
      // The first url plus the file count stands for the whole list: a book
      // switching between its own files, server parts and a download changes
      // the first url, and the count catches a list that grew or shrank.
      const tracks =
        np.tracks && np.tracks.length > 0
          ? np.tracks
          : [{ url: np.url, startOffset: 0, duration: np.duration }]
      const key = `${np.itemId}:${tracks.length}:${np.url}`
      if (key !== loadedKey.current) {
        loadedKey.current = key
        // The stall watchdog's clock belongs to the track that ticked last. Left
        // running, a book started long after the previous one's last tick read
        // as stalled seconds into its first buffer and was reloaded again and
        // again before it could start (HS-MOBILEAPP-4X). Start from the new
        // track's first tick instead (the watchdog arms on the first check).
        lastProgressAt.current = 0
        lastPlaying.current = null
        lastRate.current = null
        lastVolume.current = null
        // Reload at the LIVE position, not the one the track was loaded at.
        //
        // np.startPosition is where this track was first resolved to; s.position is
        // where the listener actually is (progress ticks keep it current). For a
        // genuinely new track the two are equal (loadTrack writes both at once), so
        // this is a no-op there. They diverge only when we are REloading a book
        // that has been playing - the reclaim recovery, a car handback, a stale car
        // flag clearing - and there startPosition throws away everything listened
        // since the book was opened.
        //
        // This used to also require a remembered "last loaded book" to match, but
        // every car stand-down cleared it, so the very next reload of the same book fell back
        // to startPosition: "native lost the track; reloading from store" and the
        // position snapped to the session's start, which the next forced push then
        // sent to the server (see reloadPosition).
        const resumeAt = reloadPosition()
        if (Math.abs(resumeAt - np.startPosition) > 1) {
          breadcrumb(
            'player',
            `reloading ${np.itemId.slice(0, 8)} at the live ${Math.round(resumeAt)}s (opened at ${Math.round(np.startPosition)}s)`,
          )
        }
        if (Native.loadTracks) {
          // Every file, not just the first: the player keeps them on one book
          // timeline, so positions, seeks and the end of the book all work in
          // book time across file boundaries.
          Native.loadTracks(
            JSON.stringify(tracks),
            resumeAt,
            np.title,
            np.author,
            np.artworkUrl ?? '',
            JSON.stringify(np.chapters ?? []),
            s.isPlaying,
          )
        } else {
          Native.load(
            np.url,
            resumeAt,
            np.title,
            np.author,
            np.artworkUrl ?? '',
            JSON.stringify(np.chapters ?? []),
            s.isPlaying,
          )
        }
      }

      if (s.seekTo !== null) {
        Native.seekTo(s.seekTo)
        clearSeek()
        // Open a window where the onState handler treats native play/pause as a
        // seek transient and corrects it back to our intent (see above).
        seekingUntil.current = Date.now() + 1500
      }
      if (s.isPlaying !== lastPlaying.current) {
        lastPlaying.current = s.isPlaying
        if (s.isPlaying) {
          // A play edge is the user (or a transport surface) asking again, which
          // is the one thing that can change the outcome after we stood down. It
          // clears the give-up cooldown so the recovery is armed for this attempt
          // rather than ignoring a real request.
          reclaimGaveUpOn.current = null
          // Same reasoning for the car: an explicit play request is the one
          // thing that can change the outcome, so it re-arms the handoff
          // instead of being swallowed by the stand-down.
          carRefused.current = null
          Native.play()
          // A book loaded paused (the Now Playing tab) has no ABS session yet -
          // opening one at load made the server record a listen for a book
          // nobody played. This is the moment it becomes a real listen, so open
          // it now. Fire-and-forget: it never blocks or moves the audio, and a
          // failure just means this stretch reports late, not that playback stops.
          void ensureSessionForPlayback().catch(() => {})
        } else Native.pause()
      }
      if (s.rate !== lastRate.current) {
        lastRate.current = s.rate
        Native.setRate(s.rate)
      }
      if (s.volume !== lastVolume.current) {
        lastVolume.current = s.volume
        Native.setVolume(s.volume)
      }
    }

    syncNative.current = sync
    sync()
    const unsubscribe = subscribe(sync)
    return () => {
      syncNative.current = null
      unsubscribe()
    }
  }, [])

  // The audio lives entirely in the native service; the only thing rendered is
  // the shake-to-extend confirmation toast (over every screen).
  return <Toast message={toast.message} />
}

// Re-exported so the notification/remote control handlers (registered by the
// host) can drive the same store the car uses.
export { togglePlay, jumpBy }
