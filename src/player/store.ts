/**
 * Player state shared by the phone UI, the persistent <Video> host, and the
 * Android Auto / CarPlay car screens.
 *
 * react-native-video is a COMPONENT, not an imperative service, so the engine is
 * a mounted <Video> driven by this state (see PlayerHost.tsx). Everything else -
 * the home screen reads here and calls the commands. (The car surface is a
 * native MediaLibraryService with its own player, so it doesn't use this store.)
 *
 * Plain subscribe/snapshot store so it's usable from React (useSyncExternalStore)
 * and from non-React car callbacks alike, with no extra dependency.
 *
 * rate/sleepBehavior seed from src/store/settings.ts (the My Settings screen's
 * Default speed / Sleep timer rows) each time a fresh track loads, so a setting
 * changed there is what the next book starts with - matching the WebApp, where
 * Settings and the player popovers read the same store.
 */
import { getSettingsState } from '@/store/settings'
import { parseHHMM } from '@/lib/timeFormat'
import { haptics } from '@/ui/haptics'
import { syncStateSeeked, syncStateLeftCar } from './syncState'
import { pauseAutoPlayback } from './autoBridge'
import { startRateFor } from './librarySpeed'
// crashLog imports only expo-file-system, so this stays a leaf dependency and
// cannot cycle back into the player.
import { breadcrumb } from '@/lib/crashLog'
import { chapterIndexAt } from './chapterMarks'
import {
  notePaused,
  suppressNextRewind,
  consumeRewindOnResume,
  lastRewindAmount,
  lastPausedDuration,
  resetAutoRewind,
} from './autoRewind'

/** A chapter mark within the now-playing item (seconds, absolute in the book). */
export interface ChapterMark {
  title: string
  start: number
  end: number
}

/**
 * One audio file of the loaded book and where it sits on the book timeline
 * (seconds). A book is one or more of these back to back: a multi-file book,
 * or a huge single file the server serves as small parts.
 */
export interface PlayTrack {
  url: string
  startOffset: number
  duration: number
}

export interface NowPlaying {
  itemId: string
  /** ABS play-session id (for progress sync / close). */
  sessionId: string
  title: string
  author: string
  artworkUrl?: string
  /** The first audio file's url (token-bearing stream or file://). Doubles as
   *  "is there anything the phone can play": a car mirror carries ''. */
  url: string
  /** Every audio file of the book, in order. Absent means one file: `url`.
   *  Positions everywhere else are book time; only the native player needs to
   *  know which file a position falls in. */
  tracks?: PlayTrack[]
  duration: number
  /** Where to start playback (seconds) - ABS resume position. */
  startPosition: number
  /** Chapter marks for in-book navigation; empty for single-file books. */
  chapters: ChapterMark[]
  /** The book's library, when known (picks its starting speed). */
  libraryId?: string
}

/**
 * Sleep timer. `duration`/`clock` count down in real seconds (`remainingSec`
 * ticks off `reportPosition` while playing); `clock` also carries the absolute
 * epoch-ms deadline so the UI can show "stops at 10:30 PM" without recomputing
 * it every tick. `endOfChapter` stops at a specific chapter boundary. null = off.
 */
export type SleepTimer =
  | null
  | { kind: 'duration'; remainingSec: number; totalSec: number }
  | { kind: 'clock'; remainingSec: number; totalSec: number; atMs: number }
  | { kind: 'endOfChapter'; chapterIndex: number; at: 'start' | 'end' }

/** How a sleep timer behaves once it fires. Mirrors the WebApp's settings store
 *  (sleepRewindSec/chapterBarrier/sleepFade/sleepFadeLen) - in-memory only here,
 *  no persistence yet (small enough to default fresh each app launch). */
export interface SleepBehavior {
  /** Seconds to rewind on stop, 0 = resume exactly where it stopped. */
  rewindSec: number
  /** When rewinding, don't cross back over the current chapter's start. */
  chapterBarrier: boolean
  /** Ramp volume to 0 over the last `fadeLen` seconds before stopping. */
  fade: boolean
  fadeLen: number
}

export interface PlayerState {
  nowPlaying: NowPlaying | null
  isPlaying: boolean
  /** True while the native engine wants to play but is stalled waiting on data
   *  (a genuine rebuffer, reported by ExoPlayer/AVPlayer - not a heuristic). */
  buffering: boolean
  /** Current position in seconds (driven by <Video> onProgress). */
  position: number
  /** A seek request the <Video> host should honor once, then clear. */
  seekTo: number | null
  /** The live spot before a large backwards jump. Kept separately so progress
   *  ticks at the older position cannot erase the one-tap return target. */
  returnPosition: number | null
  /** The spot before a large forward jump, offered for a few seconds as
   *  "Undo jump" (a mis-tap on the scrubber or a chapter row). */
  undoPosition: number | null
  /** Active sleep timer, or null. */
  sleepTimer: SleepTimer
  sleepBehavior: SleepBehavior
  /** Playback speed multiplier fed to <Video rate> (1 = normal). */
  rate: number
  /** Output volume fed to <Video volume>, 0-1. Ramped down by the sleep fade. */
  volume: number
  /** True while Android Auto owns playback: the car service is the active
   *  player, the phone player stands down, and transport routes to the car.
   *  The store still reflects position/isPlaying (mirrored from the car) so the
   *  phone UI stays in sync. */
  carActive: boolean
}

let state: PlayerState = {
  nowPlaying: null,
  isPlaying: false,
  buffering: false,
  position: 0,
  seekTo: null,
  returnPosition: null,
  undoPosition: null,
  sleepTimer: null,
  sleepBehavior: { rewindSec: 30, chapterBarrier: true, fade: true, fadeLen: 20 },
  rate: 1,
  volume: 1,
  carActive: false,
}

const listeners = new Set<() => void>()

export function getState(): PlayerState {
  return state
}

export function subscribe(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

/**
 * Snapshot of "is a book loaded", for consumers that only care about presence.
 *
 * `getState()` returns a NEW object on every `set()`, and `set()` runs on every
 * ~1Hz position tick while audio plays. So every
 * `useSyncExternalStore(subscribe, getState)` consumer re-renders once a second
 * during playback, whether or not it reads `position` - and most do not. That
 * included useContentInset, which 54 screens call, so nearly the whole app was
 * re-rendering at 1Hz while a book played (HS-MOBILEAPP-13).
 *
 * useSyncExternalStore bails out when the snapshot is REFERENTIALLY equal to the
 * last one, so returning a stable primitive here collapses those ticks to zero
 * renders until the book actually changes. Must return a primitive (or a cached
 * object) - a fresh object literal would defeat the very check it relies on.
 */
export function getHasTrack(): boolean {
  return state.nowPlaying !== null
}

/** The loaded book's id, or null. Stable across position ticks (see
 *  getHasTrack), so consumers keyed on "which book" don't re-render at 1Hz. */
export function getTrackId(): string | null {
  return state.nowPlaying?.itemId ?? null
}

/**
 * The loaded track itself, for consumers that need its title/cover/chapters but
 * not the moving position.
 *
 * `set()` rebuilds the state object every tick but leaves `nowPlaying` pointing
 * at the same track object until the book actually changes, so returning that
 * reference is stable in exactly the way useSyncExternalStore needs (see
 * getHasTrack for why this matters).
 */
export function getTrack(): NowPlaying | null {
  return state.nowPlaying
}

/** Whether audio is currently playing. Stable across position ticks. */
export function getIsPlaying(): boolean {
  return state.isPlaying
}

function set(patch: Partial<PlayerState>): void {
  const leftCar = state.carActive && patch.carActive === false
  // Stamp every playing -> paused edge, not only the ones that come through
  // setPlaying: a pause tapped in the app (togglePlay) or fired by the sleep
  // timer sets the flag directly, and the stall watchdog would then measure
  // "ticks after the pause" against an older pause.
  if (state.isPlaying && patch.isPlaying === false) pausedAtMs = Date.now()
  state = { ...state, ...patch }
  // Release the sync indicator the moment car ownership ends, wherever that
  // happens. Both exits (leaveCar on the disconnect edge, and the onCarAbsent
  // reconcile that catches a stuck flag) funnel through here, so hooking the
  // FLAG rather than either call site means no future exit path can forget it
  // and strand the icon on 'car' - which would be the same class of bug as the
  // stuck carActive it was added to describe.
  if (leftCar) syncStateLeftCar()
  listeners.forEach((l) => l())
}

// ---- commands (called from phone UI and car callbacks) ----

/**
 * How close a native tick must be to the seek target before we accept that the
 * seek landed. Generous enough to cover the engine reporting a moment of audio
 * past the target, tight enough that a pre-seek tick never passes.
 */
const SEEK_SETTLE_TOLERANCE_SEC = 2
/** Ceiling on how long ticks are held, so a seek that never lands can't freeze
 *  the position readout. Matches PlayerHost's own 1.5s seek transient window,
 *  plus headroom for an unbuffered region. */
const SEEK_SETTLE_TIMEOUT_MS = 4000
/**
 * Absolute ceiling on how long ticks may be held, measured from when the seek
 * was first armed.
 *
 * SEEK_SETTLE_TIMEOUT_MS alone does not bound this. Its deadline is wall-clock
 * but it is only ever SAMPLED when a tick arrives - every branch that can retire
 * `pendingSeek` lives inside reportPosition, so ticks are the only thing that can
 * release a hold whose whole job is to drop ticks. When the native 1s tick is
 * deferred (Doze/App Standby, see MAX_TICK_GAP in playback.ts) ticks land minutes
 * apart, and the re-issue branch below re-arms `until` from Date.now() afresh
 * each time. Three ticks at that cadence is bounded in tick COUNT and unbounded
 * in the only clock the user experiences: the progress bar sat frozen for ~10
 * minutes while audio played (HS-MOBILEAPP-3D).
 *
 * So cap the total hold independently of tick arrival. Generous next to the ~2s
 * a real seek takes to settle, so it cannot fire on a healthy seek and undo the
 * anti-rollback the hold exists for (HS-MOBILEAPP-Z, HS-MOBILEAPP-2S).
 */
const SEEK_HOLD_CEILING_MS = 15000
/** The seek we are waiting for the engine to land (see reportPosition). Declared
 *  here rather than beside requestSeek because loadTrack below arms it too. */
let pendingSeek: {
  target: number
  until: number
  retries: number
  /** When this seek was FIRST armed; re-issues carry it forward so the ceiling
   *  measures the whole hold, not the latest re-arm. */
  armedAt: number
  /** Armed while nothing was playing (a paused seek, or a paused load). */
  armedWhilePaused: boolean
  /** Whether any tick has reached the hold since it was armed. */
  sawTick: boolean
  /** Where the playhead was when the seek was asked for, or null when unknown
   *  (a fresh load). Bounds the landing window so a tick still describing the
   *  pre-seek spot can never pass for a landed seek (see seekLanded). */
  from: number | null
} | null = null

/**
 * Counts every DELIBERATE move of the playhead: a seek, a skip, a chapter jump,
 * a scrub on the lock screen, a sleep-timer rewind, a fresh load. Engine-driven
 * movement (ticks, and the regression restore below) never bumps it.
 *
 * Two consumers need to tell "the listener moved it" from "the engine wandered":
 * the cross-device resume (whose answer is stale only if the LISTENER moved
 * meanwhile) and playback's push guard (a position behind the freshest one is
 * only pushable when a deliberate move put it there).
 */
let seekGeneration = 0

/** See seekGeneration. */
export function getSeekGeneration(): number {
  return seekGeneration
}

/**
 * How far behind the store's position an engine tick must land, with no seek of
 * ours in flight, before it is treated as the engine having lost its place rather
 * than as playback. Ticks only ever move forward on their own (about a second
 * apart), and every backwards move a listener makes reaches the store as a seek
 * first, so a jump this large is the engine reloading somewhere older.
 */
const ENGINE_REGRESSION_SEC = 30

/** How many times one regression is answered by putting the engine back before
 *  its position is accepted. Reset by every deliberate move. */
const REGRESSION_RESTORE_LIMIT = 2
let regressionRestores = 0

/** How much playback (seconds, at 1x) a single tick may already carry past a
 *  seek target. Native ticks once a second of wall clock, so at 2x or 3x the
 *  first tick after a landed seek sits 2-3 seconds of book time past it - which
 *  the fixed tolerance used to read as "not landed", holding every tick and
 *  re-seeking backwards after each skip (the frozen bar after repeated +30s). */
const SEEK_LANDED_TICK_SEC = 1.5

/** Has the engine landed the held seek? See SEEK_LANDED_TICK_SEC. */
function seekLanded(position: number, hold: NonNullable<typeof pendingSeek>): boolean {
  const off = position - hold.target
  if (Math.abs(off) <= SEEK_SETTLE_TOLERANCE_SEC) return true
  if (off <= 0) return false
  let ceiling = SEEK_SETTLE_TOLERANCE_SEC + Math.max(1, state.rate) * SEEK_LANDED_TICK_SEC
  // A backwards seek leaves the pre-seek ticks AHEAD of the target; stay below
  // them so one of those can never pass for a landing.
  if (hold.from !== null && hold.from > hold.target) {
    ceiling = Math.min(ceiling, hold.from - hold.target - 1)
  }
  return off <= ceiling
}

/**
 * Where a (re)load of the loaded book should start the native player.
 *
 * The store position always belongs to `nowPlaying` (loadTrack and
 * mirrorCarTrack set both in one write), so it is the live playhead - and it is
 * the only right answer for a RELOAD of the same book. This used to be gated on
 * PlayerHost remembering which book it had last loaded, and every car stand-down
 * cleared that memory: the next reload (a reclaim recovery, a handback, a stale
 * car flag clearing) then started the book at `startPosition`, wherever it was
 * first opened this run. That is the "chapter 40 to 7" snap: `native lost the
 * track; reloading from store` followed by the position reading the session's
 * start, and the stale spot then pushed to the server.
 */
export function reloadPosition(): number {
  const np = state.nowPlaying
  if (!np) return 0
  return state.position > 0 ? state.position : np.startPosition
}

/** Tick telemetry for the frozen-progress-bar reports (HS-MOBILEAPP-3D).
 *
 *  A bar that sits still while audio plays has exactly two possible causes, and
 *  the crumbs could not previously tell them apart: either no onProgress tick
 *  reached JS at all (the RN runtime was suspended, or native stopped emitting),
 *  or ticks DID arrive and reportPosition discarded them - the pendingSeek hold
 *  above returns early, so a seek that never lands silently drops every tick
 *  after it. Counting both arrivals and drops makes the next report say which. */
let tickArrivals = 0
let tickDropsPendingSeek = 0
let lastTickAtMs = 0

/** Arrivals/drops since launch plus the age of the most recent tick. Read by the
 *  lifecycle crumb; never resets, so deltas across a background window are what
 *  matter, not the absolute values. */
export function getTickStats(): { arrivals: number; dropped: number; sinceLastMs: number | null } {
  return {
    arrivals: tickArrivals,
    dropped: tickDropsPendingSeek,
    sinceLastMs: lastTickAtMs === 0 ? null : Date.now() - lastTickAtMs,
  }
}
/**
 * How many times a lapsed seek is re-issued before we accept the engine's
 * position instead.
 *
 * A seek that does not land is not always the engine refusing it - it is often
 * the engine not having heard it yet (an unbuffered region, or a service that
 * was suspended while the app sat in the background). Surrendering on the first
 * lapse hands the UI a tick from wherever the engine actually is, which is how a
 * 510s rollback reached the screen after a 6287s background gap
 * (HS-MOBILEAPP-2S). Re-issuing gives the engine another window to obey; the cap
 * keeps a genuinely rejected seek (past the end of a shorter re-resolved track,
 * say) from looping forever.
 */
const SEEK_REISSUE_LIMIT = 2

/**
 * Load a track into the player. Starts playing by default; pass
 * `autoPlay = false` to load it paused (used when the Now Playing tab lands you
 * in the player on your last book without starting audio unbidden).
 */
export function loadTrack(track: NowPlaying, autoPlay = true): void {
  const s = getSettingsState()
  // A new book resumes at its own saved spot - a pause left over from the
  // previous book must not rewind it.
  resetAutoRewind()
  // A paused load starts the cross-device staleness clock (see
  // checkRemoteResume): the position was resolved NOW, and goes stale from here
  // until the first play. An autoplay load starts audio at the just-resolved
  // spot, so there is nothing to go stale.
  loadedPausedAt = autoPlay ? null : Date.now()
  // Any seek we were waiting on belonged to the outgoing track; holding ticks
  // against its target would suppress the new book's progress.
  //
  // But do not leave the hold EMPTY: the load below sets position and asks the
  // engine to seek there, and until that lands the engine keeps emitting
  // progress from wherever it was - the outgoing track's spot, or this book's
  // pre-load spot on a reload. With no hold those ticks overwrite the resolved
  // startPosition, exactly as a mid-flight seek's ticks used to (see
  // reportPosition). Observed 2026-08-31 (HS-MOBILEAPP-2J): a preview loaded
  // @1771s and the session opened 4s later @1666s, 105s behind, because
  // ensureSessionForPlayback reads the live store position - so the rollback
  // became the session's start point.
  //
  // So re-arm the hold on THIS load's target. Same settle tolerance and timeout
  // as a user seek, and the same escape hatch if it never lands.
  pendingSeek =
    track.startPosition > 0
      ? {
          target: track.startPosition,
          until: Date.now() + SEEK_SETTLE_TIMEOUT_MS,
          retries: 0,
          armedAt: Date.now(),
          armedWhilePaused: !autoPlay,
          sawTick: false,
          from: null,
        }
      : null
  seekGeneration += 1
  regressionRestores = 0
  set({
    nowPlaying: track,
    isPlaying: autoPlay,
    position: track.startPosition,
    // Seed an explicit seek to the resume point. The native load position isn't
    // honored reliably, so without this playback starts at 0 and the first
    // progress tick syncs 0 back over the real position (resetting progress).
    seekTo: track.startPosition > 0 ? track.startPosition : null,
    returnPosition: null,
    undoPosition: null,
    rate: startRateFor(track.itemId, track.libraryId),
    sleepBehavior: {
      rewindSec: s.sleepRewindSec,
      chapterBarrier: s.chapterBarrier,
      fade: s.sleepFade,
      fadeLen: s.sleepFadeLen,
    },
  })
  // Only arm the sleep timer when actually starting playback.
  if (autoPlay) {
    expireStaleSleepTimer()
    maybeAutoArmSleep()
  }
}

/**
 * Stamp an ABS session id onto the already-loaded track.
 *
 * Used when the session is opened at first play rather than at load (see
 * playback.ensureSessionForPlayback). The book, its URL and its position are all
 * unchanged - only the id it reports under.
 *
 * Safe to publish normally: PlayerHost keys its native (re)load on the book and
 * its audio URL, not the session id, so stamping an id never re-loads the track
 * or moves the playhead.
 */
export function attachSessionId(sessionId: string): void {
  const np = state.nowPlaying
  if (!np || np.sessionId === sessionId) return
  set({ nowPlaying: { ...np, sessionId } })
}

/**
 * Replace the chapter marks of the book already loaded, without touching the
 * track or playhead.
 *
 * Used when a downloaded book's cached metadata turns out to be stale: the
 * listener is mid-chapter and the titles are wrong, so the list should correct
 * itself in place rather than wait for the next launch. Safe for the same
 * reason attachSessionId is - PlayerHost keys its native (re)load on the book
 * and audio URL, so changing chapters never reloads audio.
 */
export function updateChapters(itemId: string, chapters: ChapterMark[]): void {
  const np = state.nowPlaying
  if (!np || np.itemId !== itemId) return
  // Breadcrumbed because this is the ONE place the chapter list changes under a
  // fixed position, and it was silent. refreshOpenBookMetadata calls it
  // fire-and-forget, so the swap can land long after the load that started it -
  // including after a background/foreground round trip.
  //
  // If the new boundaries re-bucket the current position, the chapter bar jumps
  // under the listener with nothing in the trail to say why; if they no longer
  // cover it at all, currentChapterAt falls back to the LAST chapter and the
  // bar reads as pinned. Both are indistinguishable in a report from a frozen
  // scrubber (HS-MOBILEAPP-37), so record enough to tell them apart: whether the
  // chapter under the playhead actually moved, not merely that a swap happened.
  const before = currentChapterAt(state.position)
  set({ nowPlaying: { ...np, chapters } })
  const after = currentChapterAt(state.position)
  if (before?.start !== after?.start || before?.end !== after?.end) {
    breadcrumb(
      'player',
      `chapters replaced for ${itemId.slice(0, 8)} (${np.chapters.length} -> ${chapters.length}); chapter under @${Math.round(state.position)}s moved ${Math.round(before?.start ?? -1)}-${Math.round(before?.end ?? -1)}s -> ${Math.round(after?.start ?? -1)}-${Math.round(after?.end ?? -1)}s`,
    )
  }
}

/** When isPlaying last went false, epoch ms (0 = never this launch).
 *
 *  The stall watchdog's "store says paused but ticks are still arriving" branch
 *  cannot otherwise tell a DELIBERATE pause from the false pause it exists to
 *  catch (a reclaim leaving the store paused while audio runs). Both look like
 *  isPlaying=false plus a recent tick - and in the car, where the head unit
 *  mirrors a tick every second, a normal pause hits that shape instantly. */
let pausedAtMs = 0

/** How long since the store last went paused, or null if it never has. */
export function msSincePaused(): number | null {
  return pausedAtMs === 0 ? null : Date.now() - pausedAtMs
}

export function setPlaying(isPlaying: boolean): void {
  if (!state.nowPlaying) return
  // A transient audio-focus duck (call, nav prompt) reaches us as an ordinary
  // pause, which is what we want: both should rewind a little on resume.
  if (!isPlaying) {
    notePaused()
    pausedAtMs = Date.now()
  }
  set({ isPlaying })
  if (isPlaying) {
    expireStaleSleepTimer()
    applyAutoRewind()
    checkRemoteResume()
    maybeAutoArmSleep()
  }
}

/**
 * The engine is playing while the store believes it is paused: record that,
 * WITHOUT the resume side effects setPlaying(true) carries. Those belong to a
 * listener pressing play; here audio has been running for a while, and an
 * auto-rewind or a cross-device jump would move the playhead under them.
 */
export function adoptEnginePlaying(): void {
  if (!state.nowPlaying || state.isPlaying) return
  set({ isPlaying: true })
}

/**
 * Step back a few seconds on resume, scaled to how long we were paused. No-op
 * when the pause was too short to matter, the setting is off, or something else
 * already moved the position for this resume (see autoRewind.ts).
 *
 * Clamped at 0 and, like the sleep-timer rewind, kept inside the current chapter
 * so resuming can't drop you into the previous one.
 */
function applyAutoRewind(): void {
  const rewind = consumeRewindOnResume()
  if (rewind <= 0) return
  const from = state.position
  let target = Math.max(0, from - rewind)
  const ch = currentChapterAt(from)
  if (ch) target = Math.max(ch.start, target)
  if (target === from) return
  requestSeek(target)
}

/** Native rebuffer signal (see PlayerState.buffering). */
export function setBuffering(buffering: boolean): void {
  if (state.buffering !== buffering) set({ buffering })
}

/** Enter/leave car-owned playback. On enter, the phone player stands down (the
 *  PlayerHost sync stops issuing load/play to the phone service); on leave, the
 *  phone player resumes ownership of whatever's loaded.
 *
 *  NOTE: leaving the car is NOT just this flag - a car-mirrored track has no
 *  stream URL, so the phone player cannot resume it as-is. Use leaveCar() for
 *  the disconnect edge; this stays for the enter edge and for tests. */
export function setCarActive(active: boolean): void {
  if (state.carActive !== active) set({ carActive: active })
}

/**
 * The car handed playback back (USB unplugged / Auto closed).
 *
 * The car mirrors its book into the store with `url: ''` (mirrorCarTrack) - the
 * phone player can't play that, so PlayerHost's sync bails on the empty url and
 * the phone player stays stood down. If we ALSO left `isPlaying: true` (which
 * mirrorCarTrack sets, and which nothing clears when the car vanishes mid-play),
 * the UI showed a pause button over silence and every transport tap just flipped
 * a boolean that sync() never acted on - dead buttons until you reconnected.
 *
 * So on the way out we drop the optimistic playing state and report whether the
 * mirrored track needs re-resolving. The caller (PlayerHost) re-opens a real
 * session via playItemById, which is the single place that owns url/session/
 * resume resolution - we deliberately don't duplicate any of that here.
 *
 * Returns the item that needs re-resolving, or null when the loaded track is
 * already a real phone track (nothing to do - sync() resumes it normally).
 */
export function leaveCar(): { itemId: string; position: number } | null {
  const np = state.nowPlaying
  const needsResolve = !!np && !np.url
  // Always drop the mirrored "playing" intent: audio stopped when the car went
  // away, so anything else leaves the UI lying. Resuming is an explicit act.
  set({ carActive: false, isPlaying: false })
  if (!needsResolve || !np) return null
  return { itemId: np.itemId, position: state.position }
}

/**
 * Mirror the book the car just loaded into the store so the phone UI shows the
 * same cover/title/chapters and its scrubber tracks the car. Unlike loadTrack,
 * this does NOT seed a seek or open a session - the car owns playback and its
 * own ABS session; the phone player stays stood down (carActive).
 */
export function mirrorCarTrack(track: NowPlaying, isPlaying = true): void {
  // The car owns the playhead now; its mirrored positions must not be held
  // against a phone-side seek target.
  pendingSeek = null
  seekGeneration += 1
  regressionRestores = 0
  // The car is about to drive position ticks with isPlaying set, which is what
  // counts a duration timer down - so a leftover timer from a previous listening
  // session would fire minutes into the drive. Judge it before the ticks start.
  expireStaleSleepTimer()
  set({
    nowPlaying: track,
    position: track.startPosition,
    // Defaults true because a car LOADING a book is starting to play it. But this
    // is also reached by the car RE-announcing what it already holds
    // (republishLoaded, fired on every foreground via syncCarState), and there
    // the car may well be paused. Forcing true there flipped the store to playing
    // behind the listener's back, and sync() then saw isPlaying change and
    // forwarded Native.play() to the car - so pausing in the car and opening the
    // app restarted the audio (HS-MOBILEAPP-2K/2M).
    isPlaying,
    carActive: true,
    seekTo: null,
    returnPosition: null,
    undoPosition: null,
  })
}

export function togglePlay(): void {
  if (state.nowPlaying) {
    // A track with no url is a car mirror, not something the phone can play.
    // Toggling here would flip the button glyph while the host's sync() bails on
    // the empty url - the "play button doesn't reflect what's happening" bug.
    // Report it instead of silently lying: the handback should have re-resolved
    // this track, so reaching here means the re-arm did not take.
    if (!state.nowPlaying.url && !state.carActive) {
      onDeadTransport?.('togglePlay', `no url for ${state.nowPlaying.itemId}`)
      return
    }
    haptics.transport()
    const nowPlaying = !state.isPlaying
    if (!nowPlaying) notePaused()
    set({ isPlaying: nowPlaying })
    if (nowPlaying) {
      expireStaleSleepTimer()
      applyAutoRewind()
      checkRemoteResume()
      maybeAutoArmSleep()
    }
  }
}

/**
 * Ask whether another device has moved this book on while we sat paused, and
 * where to. Injected for the same reason onDeadTransport is: the check needs the
 * server and the ABS session, which live in playback.ts, and this leaf store must
 * not depend back into the player bridge.
 *
 * Called on every resume, immediately after the auto-rewind for that resume has
 * been applied, so the answer accounts for the rewind we just did.
 */
let onCheckRemoteResume:
  ((pausedForMs: number, rewoundSec: number) => Promise<number | null>) | null = null

/** When the loaded book arrived paused and has not been played since, the
 *  moment it was loaded - the position was resolved then and has been going
 *  stale ever since. null once playback starts (or for autoplay loads). */
let loadedPausedAt: number | null = null
export function setRemoteResumeChecker(
  fn: (pausedForMs: number, rewoundSec: number) => Promise<number | null>,
): void {
  onCheckRemoteResume = fn
}

/**
 * Resuming: pick up where the listener actually left off, which may be another
 * device.
 *
 * The check is asynchronous (it re-reads the server) while a resume must feel
 * instant, so audio starts here and the position is corrected a moment later if
 * the book did move. That is the right trade: the alternative is a stall on every
 * resume, to catch a case that is only occasionally live.
 *
 * The late seek is guarded against everything that can happen while the request
 * is in flight - a different book loaded, playback stopped again, the car taking
 * over, or the listener scrubbing somewhere deliberately. In each of those the
 * answer is stale and is dropped.
 */
function checkRemoteResume(): void {
  const check = onCheckRemoteResume
  if (!check) return
  const np = state.nowPlaying
  if (!np) return
  // How long this device's idea of the position has been stale. Usually that's
  // how long we sat paused - but a book loaded WITHOUT playing (the launch
  // rehydrate, landing on the Now Playing tab) never pauses this run, so the
  // pause clock reads 0 and the first play after every cold start skipped the
  // check no matter how long the app sat open (HS-MOBILEAPP-2E: 9 minutes on
  // the still-open player while the web app moved a chapter on). For that book
  // the position was resolved at LOAD, so time-since-load is the honest answer;
  // take whichever clock is longer.
  const sincePausedLoadMs = loadedPausedAt === null ? 0 : Date.now() - loadedPausedAt
  // Consumed by this play: later resumes on this book have real pauses.
  loadedPausedAt = null
  const pausedForMs = Math.max(lastPausedDuration(), sincePausedLoadMs)
  const rewoundSec = lastRewindAmount()
  // Captured after this resume's own auto-rewind, so only a move made WHILE the
  // check is in flight counts against it.
  const generationBefore = seekGeneration
  void check(pausedForMs, rewoundSec)
    .then((target) => {
      if (target === null) return
      const cur = state.nowPlaying
      if (!cur || cur.itemId !== np.itemId) return
      if (!state.isPlaying || state.carActive) return
      // The listener moved the playhead themselves while we were asking. Their
      // choice wins over the server's.
      //
      // Judged on deliberate moves, NOT on how far the position drifted. A drift
      // test also fired when the ENGINE moved it: a hold that surrendered onto an
      // engine still parked at an older spot looked exactly like the listener
      // scrubbing, so the newer position from the other device was thrown away
      // and the book played on from the older one (feedback 41: "resume elsewhere
      // 66210s over local 64637s", then the engine adopted at 59365s).
      if (seekGeneration !== generationBefore) {
        breadcrumb(
          'resume',
          `not jumping to ${Math.round(target)}s from another device; the playhead was moved meanwhile`,
        )
        return
      }
      breadcrumb('resume', `jumping to ${Math.round(target)}s from another device`)
      requestSeek(target)
    })
    .catch(() => {
      /* best-effort: resuming where we are is the correct fallback */
    })
}

/** Reporter for transport commands that can't be acted on. Injected (rather than
 *  imported) to keep this leaf store free of a dependency back into the player
 *  bridge; PlayerHost wires it on mount. */
let onDeadTransport: ((source: string, detail: string) => void) | null = null
export function setDeadTransportReporter(fn: (source: string, detail: string) => void): void {
  onDeadTransport = fn
}

/** Ordinary skip-back and auto-rewind should not create a return pill. */
const RETURN_JUMP_MIN_SEC = 60

/** Keep a seek target inside the book.
 *
 *  Without the upper bound, a skip-forward taken near the end (30s skip with 2s
 *  left) targets past the final sample. ExoPlayer answers an over-the-end seek
 *  with STATE_ENDED, which the phone service reports as onEnded - so the book is
 *  marked finished and the queue advances, from what the listener meant as a
 *  skip. Landing ON the end instead is the same audible result with no false
 *  completion. SEEK_END_EPSILON_SEC keeps the target a hair inside the media so
 *  the engine still treats it as a seek rather than the end of playback. */
const SEEK_END_EPSILON_SEC = 0.25

export function requestSeek(seconds: number): void {
  if (!state.nowPlaying) return
  const duration = state.nowPlaying.duration
  const ceiling = duration > 0 ? Math.max(0, duration - SEEK_END_EPSILON_SEC) : Infinity
  const target = Math.min(Math.max(0, seconds), ceiling)
  const returnPosition =
    state.position - target >= RETURN_JUMP_MIN_SEC
      ? Math.max(state.returnPosition ?? 0, state.position)
      : state.returnPosition !== null && target >= state.returnPosition - SEEK_SETTLE_TOLERANCE_SEC
        ? null
        : state.returnPosition
  // Seeking while paused picks the spot deliberately - resuming must start
  // exactly there, not a few seconds earlier. (applyAutoRewind calls this too,
  // but only after consuming the pending pause, so it can't suppress itself.)
  if (!state.isPlaying) suppressNextRewind()
  // Optimistically move `position` so the UI (scrubber, time labels, chapter)
  // updates instantly - even while paused, where the native progress callback
  // won't fire to confirm the seek for a while. The host still applies seekTo.
  const from = state.position
  seekGeneration += 1
  regressionRestores = 0
  const undoPosition = target - from >= RETURN_JUMP_MIN_SEC ? from : null
  set({ seekTo: target, position: target, returnPosition, undoPosition })
  if (undoTimer) clearTimeout(undoTimer)
  undoTimer = undoPosition === null ? null : setTimeout(dismissUndoJump, UNDO_JUMP_MS)
  // Hold native progress ticks until the engine reports back near this target,
  // so an in-flight seek can't be rolled back by a tick describing the old spot
  // (and a rapid second skip measures from where the first one put us).
  pendingSeek = {
    target,
    until: Date.now() + SEEK_SETTLE_TIMEOUT_MS,
    retries: 0,
    armedAt: Date.now(),
    armedWhilePaused: !state.isPlaying,
    sawTick: false,
    // A seek arriving while an earlier one is still held measures from that
    // earlier target, which is what the engine is heading for.
    from,
  }
  // A seek (esp. while paused) makes the server's position stale with no new
  // listened-time: mark sync dirty so the header icon goes orange and a tap can
  // push this spot. syncState is a leaf store (no deps back into here).
  syncStateSeeked(target)
}

/** How long "Undo jump" stays offered after a large forward jump. */
const UNDO_JUMP_MS = 8000
let undoTimer: ReturnType<typeof setTimeout> | null = null

/** Go back to where playback was before the last large forward jump. */
export function undoJump(): void {
  const target = state.undoPosition
  if (target === null) return
  breadcrumb('player', `undo jump -> ${Math.round(target)}s`)
  requestSeek(target)
  dismissUndoJump()
}

export function dismissUndoJump(): void {
  if (undoTimer) clearTimeout(undoTimer)
  undoTimer = null
  if (state.undoPosition === null) return
  set({ undoPosition: null })
}

/** Return from a large backwards seek to the live spot that preceded it. */
export function jumpToReturnPosition(): void {
  const target = state.returnPosition
  if (target === null) return
  requestSeek(target)
}

/**
 * Throw away the return target without seeking. The furthest spot was reached
 * by playback the listener wasn't there for (asleep with no sleep timer), so
 * where they are now becomes the real furthest point.
 */
export function dismissReturnPosition(): void {
  if (state.returnPosition === null) return
  set({ returnPosition: null })
}

export function jumpBy(delta: number): void {
  if (!state.nowPlaying) return
  haptics.transport()
  // Every skip surface lands here (player, mini player, Home, and the
  // notification/headset buttons via onJump), so this is the one place a report
  // can show what a skip actually did. "The bar didn't move when I skipped"
  // (HS-MOBILEAPP-3W) arrived with no skip in the trail at all, so there was no
  // way to tell a skip that landed but was not drawn from one that never ran.
  // `hold` says whether an earlier seek was still waiting to land, which is the
  // state that holds position ticks back.
  const from = state.position
  breadcrumb(
    'player',
    `skip ${delta > 0 ? '+' : ''}${delta}s: ${Math.round(from)}s -> ${Math.round(from + delta)}s (hold ${pendingSeek ? 'pending' : 'clear'})`,
  )
  requestSeek(from + delta)
}

// ---- chapter navigation ----

/** The chapter containing `position`, or null if the item has no chapters. */
export function currentChapter(): ChapterMark | null {
  const chapters = state.nowPlaying?.chapters
  if (!chapters || chapters.length === 0) return null
  // Not "the last chapter" when nothing contains the position: on a book with
  // broken marks that put a listener at the start of the book in its credits.
  return chapters[chapterIndexAt(chapters, state.position)] ?? null
}

/**
 * Seek to the start of the next/previous chapter (no-op without chapters).
 *
 * Returns 'finish' when next-chapter is used from inside the LAST chapter:
 * there is nowhere further to skip, so the book is done. The store can't
 * complete a book itself (that needs the progress store + queue advance, which
 * both import from here), so the caller routes that verdict to finishBook().
 * Clamping to the last chapter instead would seek BACKWARDS to its start - a
 * rewind of the whole final chapter, which then gets pushed to the server as a
 * real position via requestSeek's sync-dirty marking.
 */
export function skipChapter(direction: 1 | -1): 'seeked' | 'finish' | 'none' {
  const chapters = state.nowPlaying?.chapters
  if (!chapters || chapters.length === 0) return 'none'
  haptics.transport()
  // The chapter the position belongs to, never the last one by default: falling
  // back to the last chapter made previous-chapter near the start of a book with
  // broken marks jump to its end (HS-MOBILEAPP-4R).
  const cur = Math.max(0, chapterIndexAt(chapters, state.position))
  // Going back near the start of a chapter (>3s in) restarts it instead of skipping.
  if (direction === -1 && state.position - chapters[cur].start > 3) {
    requestSeek(chapters[cur].start)
    return 'seeked'
  }
  if (direction === 1 && cur >= chapters.length - 1) return 'finish'
  const next = Math.min(Math.max(cur + direction, 0), chapters.length - 1)
  requestSeek(chapters[next].start)
  return 'seeked'
}

export function seekToChapter(chapter: ChapterMark): void {
  haptics.transport()
  requestSeek(chapter.start)
}

// ---- playback rate ----

/** Set the playback speed (clamped 0.5x-3.0x). Persists across the session. */
export function setRate(rate: number): void {
  const clamped = Math.max(0.5, Math.min(3, rate))
  if (state.rate !== clamped) {
    haptics.select()
    set({ rate: clamped })
  }
}

// Speed the hold-to-fast-forward gesture returns to. Held here rather than in the
// player screen so an unmount mid-hold (rotation, navigation, a car handback that
// swaps the surface) can't strand playback at the boosted speed.
let rateBeforeBoost: number | null = null

/** Bump the speed by `by` for as long as the artwork is held. Idempotent: a
 *  second call while already boosted does nothing, so repeated gesture events
 *  can't stack the boost or lose the original speed. */
export function beginRateBoost(by = 1): void {
  if (rateBeforeBoost !== null) return
  rateBeforeBoost = state.rate
  haptics.transport()
  set({ rate: Math.max(0.5, Math.min(3, state.rate + by)) })
}

/** Restore the speed captured by `beginRateBoost`. Safe to call when no boost is
 *  active, so gesture cancel and end paths can both call it unconditionally. */
export function endRateBoost(): void {
  if (rateBeforeBoost === null) return
  const restore = rateBeforeBoost
  rateBeforeBoost = null
  if (state.rate !== restore) set({ rate: restore })
}

/** True while the hold-to-fast-forward boost is applied (for the player's badge). */
export function isRateBoosted(): boolean {
  return rateBeforeBoost !== null
}

// ---- sleep timer ----

/** True when `now` falls inside the [start, end) quiet-hours window. Handles the
 *  usual overnight case where end (e.g. 06:00) is earlier in the day than start
 *  (e.g. 22:00): the window then wraps past midnight. */
function inQuietHours(now: Date, startHHMM: string, endHHMM: string): boolean {
  const cur = now.getHours() * 60 + now.getMinutes()
  const s = parseHHMM(startHHMM)
  const e = parseHHMM(endHHMM)
  const start = s.h * 60 + s.m
  const end = e.h * 60 + e.m
  if (start === end) return false
  return start < end ? cur >= start && cur < end : cur >= start || cur < end
}

/**
 * A sleep timer belongs to ONE listening session. It only counts down while
 * audio plays, so a timer armed one evening and never finished (playback paused,
 * phone pocketed, app left backgrounded) survives in this long-lived runtime and
 * is still armed the NEXT time play starts - which can be the next day. The
 * leftover then counts down its last few minutes and fires mid-listen: rewinding
 * by rewindSec and pausing what looks like a perfectly healthy player. A field
 * report hit exactly this in the car - a timer armed the previous night fired
 * minutes into a drive 17 hours later (HS-MOBILEAPP-5).
 *
 * So a timer that has neither ticked nor been touched for this long is stale and
 * is discarded on the next play edge. maybeAutoArmSleep still runs after the
 * discard, so inside quiet hours a fresh auto timer arms for the new session.
 */
const STALE_SLEEP_TIMER_MS = 60 * 60 * 1000

/** ms epoch when the sleep timer last showed signs of life: armed, extended, or
 *  counted down a tick. Meaningless while sleepTimer is null. */
let sleepTimerTouchedAt = 0

/** Note that the live timer is current (see STALE_SLEEP_TIMER_MS). */
function touchSleepTimer(): void {
  sleepTimerTouchedAt = Date.now()
}

/** Drop a timer left over from a previous listening session (see
 *  STALE_SLEEP_TIMER_MS). Called from the play edges before auto-arm runs. */
function expireStaleSleepTimer(): void {
  if (!state.sleepTimer) return
  if (Date.now() - sleepTimerTouchedAt < STALE_SLEEP_TIMER_MS) return
  // Audio that is running right now is not a leftover from a previous session,
  // however old the stamp is. The stamp only advances on ticks that MOVE the
  // position, and a long car drive starves it: mirrorCarTrack runs this on every
  // car re-announce (republishLoaded fires on each foreground), so a timer armed
  // over an hour earlier was being discarded mid-drive - the sleep timer then
  // never fired and the car played on (HS-MOBILEAPP-2Q).
  //
  // Re-stamp instead of discarding, so the timer keeps running and the next
  // genuine idle stretch still expires it.
  if (state.isPlaying) {
    sleepTimerTouchedAt = Date.now()
    return
  }
  breadcrumb('player', 'discarding a stale sleep timer from a previous listening session')
  set({ sleepTimer: null, volume: 1 })
}

/**
 * Suppress auto-sleep re-arming after "On excessive shake: disable sleep" fires.
 * A shake storm inside quiet hours (phone jostling on a walk) both cancels the
 * running timer and sets this, so play entry points don't immediately re-arm a
 * new auto timer. Cleared by any manual sleep action or by leaving and re-entering
 * quiet hours (a fresh window - typically the next night), so it only mutes the
 * rest of the current window, not auto-sleep forever.
 */
let autoSleepSuppressed = false
/** Tracks the previous quiet-hours membership so we can detect the outside->inside
 *  edge that lifts autoSleepSuppressed. */
let wasInQuietHours = false

/**
 * When "Auto sleep timer" is on and playback starts during the configured quiet
 * hours, arm a duration timer of `autoSleepDur` minutes - unless one is already
 * running (manual or a prior auto-arm) or auto-sleep was suppressed by a shake
 * storm this window. Called from the play entry points.
 */
function maybeAutoArmSleep(): void {
  if (state.sleepTimer) return
  const s = getSettingsState()
  if (!s.autoSleep) return
  const inside = inQuietHours(new Date(), s.autoSleepStart, s.autoSleepEnd)
  // Re-entering quiet hours (outside -> inside) starts a fresh window, so lift a
  // prior shake-storm suppression.
  if (inside && !wasInQuietHours) autoSleepSuppressed = false
  wasInQuietHours = inside
  if (!inside) return
  if (autoSleepSuppressed) return
  const totalSec = s.autoSleepDur * 60
  touchSleepTimer()
  set({ sleepTimer: { kind: 'duration', remainingSec: totalSec, totalSec } })
}

export function setSleepTimer(timer: SleepTimer): void {
  if (timer) haptics.mode()
  consecutiveShakeExtends = 0
  // A manual sleep action means the user is engaged; clear any shake suppression.
  autoSleepSuppressed = false
  touchSleepTimer()
  set({ sleepTimer: retargetNearBoundary(timer) })
}

/**
 * Push an end-of-chapter target forward when its boundary is nearly on top of
 * us, so the timer can't stop playback within seconds of being armed.
 *
 * The arming UI only guarantees the boundary is in the FUTURE, which is true of
 * one two seconds away too. That case is easy to hit rather than exotic: it is
 * exactly where a sleep-rewind leaves you when you resume, so re-arming
 * end-of-chapter after a sleep would immediately sleep again at the same
 * boundary. Auto-sleep arms through here too and has no UI to reason about it.
 *
 * Judged on how much is left to HEAR, not on whether we slept here before - a
 * long sleep-rewind can leave a genuine stretch of chapter to listen to, and
 * that should still stop at this boundary rather than run on into the next
 * chapter.
 */
function retargetNearBoundary(timer: SleepTimer): SleepTimer {
  if (timer?.kind !== 'endOfChapter') return timer
  const chapters = state.nowPlaying?.chapters ?? []
  const boundaryOf = (i: number) => (timer.at === 'start' ? chapters[i]?.start : chapters[i]?.end)
  let idx = timer.chapterIndex
  while (
    idx + 1 < chapters.length &&
    boundaryOf(idx) !== undefined &&
    boundaryOf(idx)! - state.position < MIN_CHAPTER_REMAINING_SEC
  ) {
    idx += 1
  }
  return idx === timer.chapterIndex ? timer : { ...timer, chapterIndex: idx }
}

export function cancelSleepTimer(): void {
  consecutiveShakeExtends = 0
  autoSleepSuppressed = false
  if (state.sleepTimer) set({ sleepTimer: null, volume: 1 })
}

export function setSleepBehavior(patch: Partial<SleepBehavior>): void {
  set({ sleepBehavior: { ...state.sleepBehavior, ...patch } })
}

/** Ceiling on a duration/clock timer's total length (hours), regardless of how
 *  it got there (manual extends or shake-to-extend). Prevents a runaway timer -
 *  e.g. a phone shaking in a pocket on a long walk - from silencing playback for
 *  an absurd stretch (a real report: a night walk produced a 67-hour timer). */
const MAX_SLEEP_TOTAL_SEC = 3 * 60 * 60

/** How many shake-to-extend hits in a row (no manual timer change in between)
 *  are honored before shake-to-extend stops responding for this timer session.
 *  A person shaking themselves awake does it once or twice; a phone jostling in
 *  a pocket for an hour does it dozens of times - this tells the two apart. */
const MAX_CONSECUTIVE_SHAKE_EXTENDS = 6

/** An end-of-chapter target with less than this left to play is skipped in
 *  favor of the next boundary (see retargetNearBoundary). */
const MIN_CHAPTER_REMAINING_SEC = 60

/** Stop this far BEFORE an end-of-chapter boundary.
 *
 *  On the LAST chapter that boundary is the end of the book, so firing exactly
 *  on it is a race against the engine's own end-of-media signal - and losing
 *  that race means onEnded -> finishBook() marks the book finished and starts
 *  the next one instead of sleeping. Position ticks are ~1Hz, so the engine
 *  wins often. Stopping a couple of seconds early takes the race away entirely.
 *
 *  Only applied to 'end' boundaries: a 'start' boundary is mid-book and has no
 *  completion to race, and shaving it would stop before the chapter it names. */
export const CHAPTER_END_GUARD_SEC = 2.5

let consecutiveShakeExtends = 0

export type AddSleepMinutesResult = 'ok' | 'capped' | 'shake-paused' | 'shake-disabled'

/** Add minutes to a live duration/clock countdown ("+5 min" while sleeping, or a
 *  shake-to-extend hit). Grows totalSec too so the depletion ratio stays <= 1,
 *  up to MAX_SLEEP_TOTAL_SEC. When `viaShake` is set, also enforces the
 *  consecutive-shake cutoff and resets it on any non-shake call (manual +time
 *  taps go through here too, via the player UI).
 *
 *  What happens at the cutoff is the user's "On excessive shake" choice:
 *   - 'off'     never cuts off; every shake extends (3h cap is the only backstop)
 *   - 'limit'   refuse further shakes, timer keeps running ('shake-paused')
 *   - 'disable' cancel the timer AND suppress auto-sleep re-arm this quiet-hours
 *               window, so playback isn't silenced ('shake-disabled') */
export function addSleepMinutes(mins: number, viaShake = false): AddSleepMinutesResult {
  const timer = state.sleepTimer
  if (!timer || timer.kind === 'endOfChapter') return 'ok'

  if (viaShake) {
    const mode = getSettingsState().sleepShakeExcessive
    if (mode !== 'off' && consecutiveShakeExtends >= MAX_CONSECUTIVE_SHAKE_EXTENDS) {
      if (mode === 'disable') {
        // Clearly not a deliberate wake-up shake - stop the timer and don't let
        // auto-sleep immediately re-arm; the user (or the next night's window)
        // reactivates it. cancelSleepTimer would reset the flag, so set state here.
        autoSleepSuppressed = true
        consecutiveShakeExtends = 0
        set({ sleepTimer: null, volume: 1 })
        return 'shake-disabled'
      }
      return 'shake-paused'
    }
    consecutiveShakeExtends += 1
  } else {
    consecutiveShakeExtends = 0
  }

  touchSleepTimer()
  const add = mins * 60
  const uncappedRemaining = timer.remainingSec + add
  const remainingSec = Math.min(uncappedRemaining, MAX_SLEEP_TOTAL_SEC)
  const totalSec = Math.max(timer.totalSec, remainingSec)
  set({
    sleepTimer:
      timer.kind === 'clock'
        ? {
            ...timer,
            remainingSec,
            totalSec,
            atMs: timer.atMs + (remainingSec - timer.remainingSec) * 1000,
          }
        : { ...timer, remainingSec, totalSec },
  })
  return uncappedRemaining > MAX_SLEEP_TOTAL_SEC ? 'capped' : 'ok'
}

/**
 * The stop sequence when a sleep timer fires: optionally rewind (clamped to the
 * current chapter's start when chapterBarrier is on), pause, and restore full
 * volume so the next play isn't left faded down from a previous sleep.
 */
function fireStop(position: number): void {
  const { rewindSec, chapterBarrier } = state.sleepBehavior
  // Read before the set() below, so this does not depend on what that patch
  // does or does not carry.
  const carOwnsPlayback = state.carActive
  let target = position
  if (rewindSec > 0) {
    target = Math.max(0, position - rewindSec)
    if (chapterBarrier) {
      const ch = currentChapterAt(position)
      if (ch) target = Math.max(ch.start, target)
    }
  }
  // The sleep timer just rewound; don't let the resume stack a second jump on
  // top. (Start the pause clock either way so a later manual resume still knows
  // how long the book sat.)
  notePaused()
  if (target !== position) suppressNextRewind()
  set({ position: target, sleepTimer: null, isPlaying: false, volume: 1 })
  // `isPlaying: false` only stands down the phone's <Video> host. When the car
  // owns playback the audio is coming from a separate native ExoPlayer in the
  // car service, which never observes this store - so the timer fired, the app
  // went quiet, and Android Auto kept playing (HS-MOBILEAPP-2Q).
  //
  // Native pause() routes by whoever holds playback, so it is correct in both
  // cases; the phone-only path is already covered by the state change above, and
  // pausing an already-paused player is a no-op.
  if (carOwnsPlayback) pauseAutoPlayback()
  if (target !== position) requestSeek(target)
}

/** Called by the <Video> host on each progress tick. */
export function reportPosition(position: number): void {
  tickArrivals += 1
  lastTickAtMs = Date.now()
  // Drop ticks that are still describing where we WERE while a seek is in
  // flight.
  //
  // requestSeek optimistically moves `position` to the target so the UI responds
  // instantly, but the native engine keeps emitting progress from the old spot
  // until it actually lands the seek. Those ticks used to overwrite `position`
  // straight back to the pre-seek value - and because jumpBy computes its target
  // as `state.position + delta`, a second skip tap arriving in that window
  // measured from the STALE position and landed almost where the first one did.
  // That is the "skipping has a lag and seems like it loses a button push"
  // report (HS-MOBILEAPP-Z): the tap was never lost, it was applied to a
  // position that had been rolled back underneath it.
  //
  // Held only until the engine reports a position near the target (or the window
  // lapses), so a genuine post-seek tick is never discarded.
  // Set when this tick ends a hold. Its distance from the store's position is
  // then a seek, not listening, and must not count down the sleep timer.
  let endedHold = false
  if (pendingSeek !== null) {
    const firstTick = !pendingSeek.sawTick
    pendingSeek.sawTick = true
    endedHold = true
    if (seekLanded(position, pendingSeek)) {
      pendingSeek = null
    } else if (
      firstTick &&
      pendingSeek.armedWhilePaused &&
      pendingSeek.retries < SEEK_REISSUE_LIMIT &&
      Date.now() - pendingSeek.armedAt >= SEEK_HOLD_CEILING_MS
    ) {
      // A hold armed while paused only ever meets its first tick when play is
      // pressed, which can be hours later - so the ceiling below has always
      // lapsed by then, and it used to adopt wherever the engine happened to be.
      // But the engine has only been playing for the second since that tap: if
      // it is somewhere else, it never took the seek (a service rebuilt from an
      // older load, say), and the listener has not heard a moment of audio from
      // that spot. Adopting it threw a book back a whole chapter on play, and
      // because the store position moved, the cross-device resume that followed
      // was then discarded as "the listener moved it" (HS-MOBILEAPP-41: a hold
      // on 64637s released after 35877s onto an engine at 59365s).
      //
      // Ask again instead, with a fresh window. Once only: `sawTick` is now set,
      // so if the engine still refuses, the ceiling below surrenders as before.
      const target = pendingSeek.target
      breadcrumb(
        'player',
        `seek to ${Math.round(target)}s armed while paused ${Math.round((Date.now() - pendingSeek.armedAt) / 1000)}s ago never reached the engine (at ${Math.round(position)}s on play); re-issuing`,
      )
      pendingSeek = {
        target,
        until: Date.now() + SEEK_SETTLE_TIMEOUT_MS,
        retries: pendingSeek.retries + 1,
        armedAt: Date.now(),
        armedWhilePaused: false,
        sawTick: true,
        from: pendingSeek.from,
      }
      tickDropsPendingSeek += 1
      set({ seekTo: target })
      return
    } else if (Date.now() - pendingSeek.armedAt >= SEEK_HOLD_CEILING_MS) {
      // Held longer than any real seek could need. Surrender and adopt the
      // engine's position rather than keep freezing the readout - the same
      // surrender the retries-exhausted branch below performs, made reachable in
      // wall-clock rather than only in tick count.
      breadcrumb(
        'player',
        `seek to ${Math.round(pendingSeek.target)}s held ${Math.round((Date.now() - pendingSeek.armedAt) / 1000)}s without landing (engine at ${Math.round(position)}s); releasing hold`,
      )
      pendingSeek = null
    } else if (Date.now() < pendingSeek.until) {
      tickDropsPendingSeek += 1
      return
    } else if (pendingSeek.retries < SEEK_REISSUE_LIMIT) {
      // The window lapsed with the engine still elsewhere. Before believing it,
      // ask again: the common cause is the engine never having heard the seek
      // (unbuffered region, or a service suspended while backgrounded), not a
      // refusal. Re-arm the hold and re-seed seekTo so the host re-issues it.
      //
      // `position` is deliberately NOT adopted here - adopting it is exactly the
      // rollback this branch used to ship.
      const target = pendingSeek.target
      const retries = pendingSeek.retries + 1
      breadcrumb(
        'player',
        `seek to ${Math.round(target)}s has not landed (engine at ${Math.round(position)}s); re-issuing ${retries}/${SEEK_REISSUE_LIMIT}`,
      )
      // `until` is clamped to the ceiling so re-issues cannot extend the hold
      // past it; `armedAt` carries forward for the same reason.
      const armedAt = pendingSeek.armedAt
      pendingSeek = {
        target,
        until: Math.min(Date.now() + SEEK_SETTLE_TIMEOUT_MS, armedAt + SEEK_HOLD_CEILING_MS),
        retries,
        armedAt,
        armedWhilePaused: pendingSeek.armedWhilePaused,
        sawTick: true,
        from: pendingSeek.from,
      }
      set({ seekTo: target })
      return
    } else {
      // Re-issued and still refused: the engine genuinely cannot go there (the
      // track reloaded shorter under us, say). Let its truth win rather than
      // freezing the UI forever.
      //
      // Breadcrumbed because this branch is the fingerprint of the tolerance
      // being wrong rather than of a one-off engine hiccup. If skips are reported
      // as dropping taps again, a trail full of these says the hold is releasing
      // early (widen SEEK_SETTLE_TOLERANCE_SEC); a trail without them says the
      // rollback is coming from somewhere else entirely and the hold is fine.
      // Cheap: the ring collapses consecutive identical crumbs, so even a stuck
      // seek storm costs one line.
      breadcrumb(
        'player',
        `seek to ${Math.round(pendingSeek.target)}s never landed (engine at ${Math.round(position)}s)`,
      )
      pendingSeek = null
    }
  }

  const prev = state.position
  if (prev === position) return

  // The engine went backwards on its own, with no seek of ours in flight. Every
  // backwards move a listener makes (skip, scrub, chapter, lock screen, sleep
  // rewind) reaches the store as a seek first, so this is the engine having lost
  // its place - a reload at an older spot, a service rebuilt from a stale load.
  // Adopting it silently is how a book "went from chapter 40 to 7" and then had
  // that older spot pushed to the server. Put the engine back where the listener
  // was instead, a bounded number of times; if it still will not go, its
  // position is accepted (playback's push guard then refuses to send it).
  if (
    prev - position > ENGINE_REGRESSION_SEC &&
    !state.carActive &&
    !!state.nowPlaying?.url &&
    regressionRestores < REGRESSION_RESTORE_LIMIT
  ) {
    regressionRestores += 1
    breadcrumb(
      'player',
      `engine reported ${Math.round(position)}s, ${Math.round(prev - position)}s behind the playhead with no seek; putting it back to ${Math.round(prev)}s (${regressionRestores}/${REGRESSION_RESTORE_LIMIT})`,
    )
    pendingSeek = {
      target: prev,
      until: Date.now() + SEEK_SETTLE_TIMEOUT_MS,
      retries: 0,
      armedAt: Date.now(),
      armedWhilePaused: !state.isPlaying,
      sawTick: true,
      from: position,
    }
    tickDropsPendingSeek += 1
    set({ seekTo: prev })
    return
  }

  // Drive the sleep timer off the playback clock so it only counts while audio
  // is actually advancing (pausing the book pauses the timer for free).
  const timer = state.sleepTimer
  if (timer && state.isPlaying) {
    touchSleepTimer()
    if (timer.kind === 'duration' || timer.kind === 'clock') {
      // A tick that ends a seek hold measures the seek, not listening: credited,
      // a run of +30s skips burned the timer down 30 seconds at a time and
      // stopped the book early.
      const elapsed = endedHold ? 0 : Math.max(0, position - prev)
      const remaining = timer.remainingSec - elapsed
      if (remaining <= 0) {
        fireStop(position)
        return
      }
      const { fade, fadeLen } = state.sleepBehavior
      const volume =
        fade && fadeLen > 0 ? Math.max(0, Math.min(1, remaining / fadeLen)) : state.volume
      set({ position, sleepTimer: { ...timer, remainingSec: remaining }, volume })
      return
    }
    if (timer.kind === 'endOfChapter') {
      const chapters = state.nowPlaying?.chapters ?? []
      const target = chapters[timer.chapterIndex]
      if (target) {
        const stopAt = timer.at === 'start' ? target.start : target.end - CHAPTER_END_GUARD_SEC
        if (position >= stopAt) {
          fireStop(position)
          return
        }
      }
    }
  }

  set({
    position,
    returnPosition:
      state.returnPosition !== null && position >= state.returnPosition - SEEK_SETTLE_TOLERANCE_SEC
        ? null
        : state.returnPosition,
  })
}

/** Internal: chapter containing an arbitrary position (used by the sleep tick). */
function currentChapterAt(position: number): ChapterMark | null {
  const chapters = state.nowPlaying?.chapters
  if (!chapters || chapters.length === 0) return null
  return chapters.find((c) => position >= c.start && position < c.end) ?? null
}

/** Called by the host once it has applied a seek. */
export function clearSeek(): void {
  if (state.seekTo !== null) set({ seekTo: null })
}

export function clearTrack(): void {
  resetAutoRewind()
  pendingSeek = null
  seekGeneration += 1
  regressionRestores = 0
  set({
    nowPlaying: null,
    isPlaying: false,
    buffering: false,
    position: 0,
    seekTo: null,
    returnPosition: null,
    undoPosition: null,
    sleepTimer: null,
    rate: 1,
    volume: 1,
  })
}
