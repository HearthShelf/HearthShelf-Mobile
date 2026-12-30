/**
 * Owns "are we connected to an AudiobookShelf server yet?" for the whole app.
 *
 * Mounted for the app's whole lifetime; the connect flow starts once auth
 * reports a signed-in user and idles at `connecting` while signed out. It mints
 * a grant, exchanges it for an ABS token, and stashes the result in the session
 * singleton (src/api/session.ts) that every /api/* helper reads. Until it reaches
 * `ready`, the root gate keeps the hearth splash on screen; on failure the splash
 * turns into an error screen (retry / manage servers / log out).
 *
 * The connect logic here was hoisted out of the Home tab so the splash - not a
 * tab already inside the app - covers the connect + first-load moment.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { isAdminAccountType } from '@hearthshelf/core'
import { AppState } from 'react-native'
import NetInfo from '@react-native-community/netinfo'
import { useAuthResolved } from '@/auth/useAuthResolved'
import { getSessionToken } from '@/auth/token'
import { hasCachedSession } from '@/auth/sessionCache'
import {
  fetchLinkedServers,
  acceptInvite,
  ApiError,
  signalSessionExpired,
  type LinkedServer,
} from './controlPlane'
import { connectServer } from './connect'
import { currentNetworkScope } from './candidates'
import { ConnectionError } from './connectionError'
import {
  setSession,
  setLastServerId,
  getLastServerId,
  takePendingInviteToken,
  setPendingInviteToken,
  hydrateSession,
  setLastServerName,
  getLastServerName,
  getSession,
} from './session'
import { tracePhase } from '@/lib/startupTrace'
import {
  clearAutoSession,
  setAutoSession,
  setAutoNotePops,
  setAutoSkipSeconds,
  setAutoVolumeBoost,
  setAutoChapterProgress,
  isAirplaneMode,
} from '@/player/autoBridge'
import { startQueueSync } from '@/player/queueSync'
import { startWidgetNowPlaying } from '@/player/widgetNowPlaying'
import { refreshSubscriptions } from '@/player/subscriptions'
import { ensurePushRegistered } from '@/player/pushRegister'
import { startClubSync } from '@/player/clubSync'
import {
  ensureDeviceId,
  getSettingsState,
  hydrateSettings,
  subscribeSettings,
} from '@/store/settings'
import {
  hydrateDownloads,
  getDownloadsState,
  subscribeDownloads,
  applyAutoDownloadsOnReconnect,
  startMetadataSweep,
  migrateOversizedDownloads,
  checkDownloads,
} from '@/player/downloads'
import { getQueueState } from '@/player/queue'
import { hydrateCatalog, backfillCatalog } from '@/player/offlineCatalog'
import {
  getItemDetail,
  getLibrarySeries,
  getMe,
  setAbsReconnectHandler,
  setAbsTransportListener,
} from './abs'
import { getMeType, isMeTypeLive, restoreMeType, subscribeMeType } from './me'
import {
  startConnectivityWatch,
  stopConnectivityWatch,
  probeReachable,
  probeServerReachable,
  pokeConnectivity,
  isCurrentlyReachable,
  diagnoseOutage,
  type Outage,
} from '@/player/connectivity'
import {
  startOfflineLibrarySync,
  drainCarOfflineWork,
  drainCarOfflineProgress,
  drainCarOfflineBookmarks,
} from '@/player/carOffline'
import {
  hydratePendingProgress,
  hydrateStreamingBuffer,
  migrateOrphanStreaming,
  flushPendingProgress,
} from '@/player/pendingProgress'
import { hydratePendingBookmarks } from '@/player/pendingBookmarks'
import { hydrateSessionCache, refreshSessionCache } from '@/player/sessionCache'
import { subscribeServerReached, setOfflineMode } from '@/player/syncState'
import { hydrateProgress } from '@/store/progress'
import { scheduleDuplicateCheck } from '@/api/duplicates'
import { hydrateDuplicates } from '@/api/duplicateIndex'
import type { SplashServer } from '@/ui/SplashScreen'
import { breadcrumb } from '@/lib/crashLog'

/**
 * Why the launch is taking a while, when we know. Drives the splash copy: sitting
 * under "Warming up your library..." for 40s while the phone is in airplane mode
 * tells the user nothing they can act on.
 */
export type ConnectIssue =
  /** Airplane mode is on - nothing to connect to, and no point retrying. */
  | 'airplane'
  /** No network interface at all (no Wi-Fi, no signal). */
  | 'no-network'
  /** On a network, but the internet/server isn't answering. */
  | 'unreachable'
  /** A handshake attempt failed; another is running. */
  | 'retrying'

export type ConnectionStatus =
  | { phase: 'connecting'; attempt?: number; maxAttempts?: number; issue?: ConnectIssue }
  | { phase: 'select-server'; servers: LinkedServer[] }
  | { phase: 'no-servers' }
  // `message` is the plain headline shown to the user; `details` is the raw
  // status/URL for the "Show details" disclosure and bug reports.
  | { phase: 'error'; message: string; details?: string }
  // Couldn't reach the server on launch, but downloaded books are on disk, so
  // we let the user into the app to play them. `retry` re-runs the connect.
  // `reason` is the plain headline for why, when we managed to classify it.
  | { phase: 'offline'; reason?: string }
  | { phase: 'ready'; serverName: string }

/**
 * Turn a thrown connect error into an error status. A ConnectionError already
 * carries a plain headline and the raw detail; anything else falls back to its
 * own message with no details row (there's nothing more to show).
 */
function errorStatus(e: unknown): ConnectionStatus {
  if (e instanceof ConnectionError) {
    return { phase: 'error', message: e.message, details: e.details || undefined }
  }
  return { phase: 'error', message: (e as Error)?.message ?? 'Something went wrong.' }
}

/**
 * One-line "why we're offline" for the banner. Only worth showing when the cause
 * is actionable (a typo, a down server, a rejected sign-in) - a plain "no
 * internet" adds nothing over the cloud-off icon, so that falls back to the
 * default copy. Kept short: the banner is a single narrow line.
 */
function offlineReason(e: unknown): string | undefined {
  if (!(e instanceof ConnectionError)) return undefined
  switch (e.kind) {
    case 'dns':
      return "Offline - can't find that server"
    case 'tls':
      return 'Offline - secure connection failed'
    case 'auth':
      return 'Offline - sign-in was rejected'
    case 'server':
      return 'Offline - the server had an error'
    default:
      return undefined
  }
}

const OUTAGE_REASON: Record<Outage, string> = {
  airplane: 'Offline - airplane mode is on',
  'no-network': 'Offline - no Wi-Fi or mobile signal',
  'no-internet': "Offline - your Wi-Fi or mobile data isn't reaching the internet",
  'hearthshelf-down': "You're online, but HearthShelf.com isn't answering",
  'server-down': "You're online and HearthShelf.com is up, but your server isn't answering",
}

/** Error-screen version for people with nothing downloaded: same diagnosis, with
 *  the original error's details row kept. */
async function explainedErrorStatus(e: unknown): Promise<ConnectionStatus> {
  const base = errorStatus(e)
  if (base.phase !== 'error' || offlineReason(e)) return base
  const reason = await explainOutage(e)
  if (!reason) return base
  const plain = reason.replace(/^Offline - /, '')
  return { ...base, message: plain.charAt(0).toUpperCase() + plain.slice(1) + '.' }
}

/**
 * Pin the failure to one link in the chain: device, internet, HearthShelf.com, or
 * the user's own server. A specific error (bad address, certificate, rejected
 * sign-in) is already the answer, so only the ambiguous "didn't answer" failures
 * are probed.
 */
async function explainOutage(e: unknown): Promise<string | undefined> {
  const specific = offlineReason(e)
  if (specific) return specific
  try {
    return OUTAGE_REASON[await diagnoseOutage(await isAirplaneMode())]
  } catch {
    return undefined
  }
}

/** How long to wait for the launch connect before treating it as stalled. The
 *  connect is a multi-hop handshake (two token reads + a control-plane
 *  grant + the server exchange), which on real cellular is comfortably slower
 *  than on the emulator's localhost - 7s tripped constantly on-device. A stall
 *  only becomes offline mode when the network is actually unreachable; when it's
 *  up (just slow), we retry instead (see connect()). */
const CONNECT_TIMEOUT_MS = 20000
/** Once, on a stall with the network still up, give the handshake a second try
 *  before giving up. */
const CONNECT_RETRIES = 1

/** Hard ceiling on how long the covered "connecting" splash may stay up before
 *  we force a resolution (offline mode, or an actionable error screen).
 *
 *  Sized to sit ABOVE a legitimate worst-case connect - CONNECT_TIMEOUT_MS (20s)
 *  x (1 + CONNECT_RETRIES) = ~40s, plus handshake overhead - so it never cuts a
 *  connect that was still genuinely progressing. It is a deadlock breaker, not a
 *  connect timeout.
 *
 *  Must stay comfortably BELOW WATCHDOG_MS in lib/startupTrace.ts (60s): this
 *  floor is what disarms that watchdog (it resolves `connecting`, which settles
 *  the trace). When the two were 44s/45s apart they raced, and the watchdog
 *  reported stalls this floor had already fixed. Raising this above ~55s
 *  reintroduces that false-alarm class. */
const CONNECTING_FLOOR_MS = 44000

/**
 * How long a launch waits on the control plane before opening the app on what
 * this device already has.
 *
 * The handshake (token mint, the server list, the server exchange) is three
 * network hops before anything renders, and a slow one - stalled at
 * connect:fetch-servers - held a returning listener on the splash for the full
 * connect timeout with nothing to do. A device that connected before keeps the
 * ABS session it was given; open on that (or, without one, on the downloads),
 * and let the handshake finish behind the app. It still upgrades the session
 * when it lands, and it never covers the app again.
 */
const LAUNCH_RELEASE_MS = 5000

/** Headline for the offline banner when the user chose offline mode themselves,
 *  or when we grounded the launch before a handshake was even worth trying. */
const OFFLINE_REASON: Record<ConnectIssue, string | undefined> = {
  airplane: 'Offline - airplane mode is on',
  'no-network': 'Offline - no connection',
  unreachable: "Offline - can't reach your server",
  retrying: undefined,
}

/** Banner line while a connection that was working has dropped. */
export const CONNECTION_LOST_REASON = 'Connection lost - trying to reconnect'

/** Requests in a row that must fail to reach the server before we check whether
 *  the connection is gone. One failure is usually a blip (a handoff, a slow
 *  hop), and the check itself costs a request. */
const LOST_FAILURE_THRESHOLD = 2

/** How long NetInfo must keep saying "no network" before the banner shows. A
 *  Wi-Fi to cellular handoff reports a short gap that is not worth a banner. */
const LOST_NETINFO_SETTLE_MS = 4000

/** How often to look for the server again while the connection is lost. Only
 *  runs while lost; the network edge, foreground, and any request that gets
 *  through recover sooner. Covers a server that comes back on a stable network,
 *  which produces no edge at all. */
const LOST_RECHECK_MS = 15000

class ConnectTimeoutError extends Error {
  constructor() {
    super('connect_timeout')
    this.name = 'ConnectTimeoutError'
  }
}

/** True if there's downloaded content worth entering offline mode for. */
function hasOfflineContent(): boolean {
  for (const e of getDownloadsState().byId.values()) {
    if (e.status === 'done') return true
  }
  return false
}

interface ConnectionValue {
  status: ConnectionStatus
  /** Server the active session is connected to, once ready. */
  serverName: string | null
  /** Whether the signed-in user's ABS account on the connected server is an admin
   *  or root account. Drives admin-only UI (e.g. the Server Admin entry on the
   *  settings menu). 'user' until the account type is known. */
  activeRole: 'admin' | 'user'
  /** True while `ready` but the connection has since dropped: the network went
   *  away, or requests stopped reaching the server. The phase stays `ready` (the
   *  session is still valid and comes back on its own); this only drives the
   *  banner and tells playback/downloads to skip the network meanwhile. */
  connectionLost: boolean
  /** The user chose offline mode, and a connect has since succeeded behind it:
   *  the server is reachable again, and Retry switches to the online app. */
  backOnline: boolean
  /** Re-run the whole connect flow from the top. While the connection is lost,
   *  checks the server again instead, without covering the app. */
  retry: () => void
  /** Stop waiting on the launch connect and go straight to downloaded books.
   *  No-op unless we're still `connecting`. */
  enterOffline: () => void
  /** Is there anything downloaded to go offline WITH? Gates the splash's
   *  "Enter offline mode" - it's not an escape hatch if it leads nowhere. */
  canGoOffline: boolean
  /** Connect to a specific linked server (from the picker). Resolves once the
   *  connect has settled, so a caller can wait before navigating - the server
   *  settings screen relies on that to avoid leaving before the session points at
   *  the server the user just picked. Never rejects: connectTo resolves the
   *  failure into an `offline`/`error` phase instead. */
  connectTo: (server: SplashServer) => Promise<void>
  /** Redeem a typed invite code, then connect. Resolves to a user-facing error
   *  message, or null on success (the connect flow takes over from there). */
  redeemInvite: (code: string) => Promise<string | null>
}

const Ctx = createContext<ConnectionValue | null>(null)

// Subscribe once to notePops changes so the car service's mirrored flag stays
// current after the user toggles the setting (the initial value is pushed at
// connect). Guarded so re-connects don't stack subscriptions.
let notePopsMirrorArmed = false
let lastMirroredNotePops: boolean | null = null
let skipMirrorArmed = false
let lastMirroredSkip: { back: number; forward: number } | null = null
let lastAutoSession: { serverUrl: string; token: string } | null = null
function ensureNotePopsMirror(): void {
  if (notePopsMirrorArmed) return
  notePopsMirrorArmed = true
  lastMirroredNotePops = getSettingsState().notePops
  subscribeSettings(() => {
    const next = getSettingsState().notePops
    if (next !== lastMirroredNotePops) {
      lastMirroredNotePops = next
      setAutoNotePops(next)
    }
  })
}

// Mirror the scrubber-scope setting (chapter vs whole book) into the CarPlay
// player so the car progress bar matches the phone. iOS-only inside the bridge;
// pushed at connect and kept in sync on change.
let chapterProgressMirrorArmed = false
let lastMirroredChapterProgress: boolean | null = null
function ensureChapterProgressMirror(): void {
  const push = () => {
    const next = getSettingsState().scrubber === 'chapter'
    if (next === lastMirroredChapterProgress) return
    lastMirroredChapterProgress = next
    setAutoChapterProgress(next)
  }
  push()
  if (chapterProgressMirrorArmed) return
  chapterProgressMirrorArmed = true
  subscribeSettings(push)
}

// Keep the native skip-second prefs in sync so the phone notification's
// rewind/forward buttons honor skipBack/skipForward. Independent of car mode -
// the notification is live during playback whether or not a car is connected.
let lastMirroredBoost: number | null = null
function ensureSkipMirror(): void {
  const push = () => {
    const { skipBack, skipForward, volumeBoost } = getSettingsState()
    // The volume boost rides the same mirror: it is a native player pref too.
    if (lastMirroredBoost !== volumeBoost) {
      lastMirroredBoost = volumeBoost
      setAutoVolumeBoost(volumeBoost)
    }
    if (lastMirroredSkip?.back === skipBack && lastMirroredSkip?.forward === skipForward) return
    lastMirroredSkip = { back: skipBack, forward: skipForward }
    setAutoSkipSeconds(skipBack, skipForward)
  }
  push()
  if (skipMirrorArmed) return
  skipMirrorArmed = true
  subscribeSettings(push)
}

/**
 * Hand the ABS session to the native car surface.
 *
 * Deliberately NOT gated on the `carMode` setting. That setting selects a
 * large-touch-target DISPLAY shell (it is what the web app switches its own UI
 * with, and it is kept here for an eventual phone equivalent) - it says nothing
 * about whether Android Auto or CarPlay should work. Gating this on it meant a
 * stored 'off' cleared serverUrl, token and the offline library out of native
 * prefs on every connect, so the head unit browsed an empty tree and refused
 * every book, with nothing on the phone to suggest why (HS-MOBILEAPP-3K/-3M).
 *
 * Android Auto and CarPlay are the OS deciding to show our media service; the
 * user opts out of those in the car or the OS, not in a display preference here.
 */
function pushAutoSession(serverUrl: string, token: string): void {
  const { skipBack, skipForward } = getSettingsState()
  lastAutoSession = { serverUrl, token }
  breadcrumb('car', 'push session')
  setAutoSession(serverUrl, token, skipBack, skipForward)
}

class NoLinkedServersError extends Error {
  constructor() {
    super('No linked servers on this account')
    this.name = 'NoLinkedServersError'
  }
}

/** No session token available yet (auth still loading, e.g. right after network
 *  returns from an offline launch). We must NOT call the control plane with a null
 *  bearer - it 401s, which fires the session-expired handler and signs the user
 *  out. Instead we abort the connect and let the caller retry once auth loads. */
class NoTokenError extends Error {
  constructor() {
    super('auth_not_loaded')
    this.name = 'NoTokenError'
  }
}

/** Snapshot library metadata for any completed downloads missing a catalog row,
 *  so they browse offline. Bridges the downloads store to the offline catalog. */
async function backfillDownloadedCatalog(): Promise<void> {
  const done = [...getDownloadsState().byId.values()].filter((e) => e.status === 'done')
  if (!done.length) return
  const durations = new Map(done.map((e) => [e.itemId, e.duration]))
  await backfillCatalog(
    done.map((e) => e.itemId),
    (id) => getItemDetail(id),
    (id) => durations.get(id) ?? 0,
    async (libraryId, seriesId) => {
      const all = await getLibrarySeries(libraryId)
      const match = all.find((s) => s.id === seriesId)
      return match ? { id: match.id, name: match.name, books: match.books ?? [] } : null
    },
  )
}

export function ConnectionProvider({ children }: { children: React.ReactNode }) {
  // isLoaded is STICKY - see useAuthResolved. Deriving it from `isPending`
  // directly makes it flip back to false on every background session refetch.
  const { session, isLoaded, isSignedIn, authUnreachable } = useAuthResolved()
  // Read inside the async connect, which outlives the render it started in.
  const authAnsweredSignedOutRef = useRef(false)
  authAnsweredSignedOutRef.current = isLoaded && !isSignedIn && !authUnreachable
  const [status, setStatus] = useState<ConnectionStatus>({ phase: 'connecting' })
  const meType = useSyncExternalStore(subscribeMeType, getMeType)
  const activeRole = isAdminAccountType(meType) ? 'admin' : 'user'
  // Does this device have a cached session (was signed in on a prior run)?
  //
  // Checked UNCONDITIONALLY - not only while `!isLoaded`. An older version
  // bailed out once auth had loaded, which deadlocked the launch: the client can
  // report loaded-but-signed-out for a moment while a returning user's session
  // re-hydrates. In that window `effectiveSignedIn` was false, so
  // this provider held at `connecting` and NEVER ran connect - while AuthGate's
  // own `rehydrating` path (which does check the cache) still rendered the gate,
  // so the splash stayed up forever. Every recovery route was also disabled: the
  // isLoaded&&isSignedIn retry never fired, and the NetInfo watcher + foreground
  // probe are gated on effectiveSignedIn so they were never even armed. Only a
  // force-close escaped. Observed on an ONLINE Pixel 7 (Sentry HS-MOBILEAPP-3,
  // trace 8dd3e166: auth-load 856ms and cached-session-check 42ms both COMPLETED,
  // and no connect:* span ever started).
  const [cachedSession, setCachedSession] = useState(false)
  useEffect(() => {
    void hasCachedSession().then(setCachedSession)
  }, [])
  // A returning user mid-rehydration: the service hasn't confirmed the session
  // yet, but a stored one proves it existed. Mirrors AuthGate's `rehydrating` so the two
  // gates agree - when AuthGate decides to render the ConnectionGate, this
  // provider must be willing to actually connect behind it.
  const rehydrating = !isSignedIn && cachedSession
  const effectiveSignedIn = isSignedIn || rehydrating

  // Reading the stored session is stable across renders; the bounded read and
  // the null-never-throw contract live in auth/token.ts.
  const tokenFn = useCallback(getSessionToken, [])

  // The user has explicitly said "I know I'm offline, let me in" and we haven't
  // been asked to go back online since. Latched by enterOffline, cleared by
  // Retry (and by a fresh sign-in), and read by connectTo's success path so a
  // connect that lands AFTER that choice can't silently overrule it.
  //
  // Deliberately NOT set by dropToOffline: that's us guessing from a failed
  // probe, not the user deciding, so it should still auto-recover to `ready`.
  const userChoseOffline = useRef(false)

  // The server we last connected to, kept so a silent token refresh (triggered by
  // a 401 from absRequest) can re-run the same candidate sweep without going back
  // through server selection. Holds the FULL record when we have one, so the LAN
  // candidate survives a refresh.
  const connectedServer = useRef<LinkedServer | SplashServer | null>(null)

  // The launch opened the app on the saved ABS session before the handshake
  // finished (see LAUNCH_RELEASE_MS). While set, a handshake that fails or comes
  // back with no servers must not cover the app with an error or the invite-code
  // screen: the listener is already using the library the saved session reaches.
  const releasedOnSavedSession = useRef(false)

  // A connect SUCCEEDED while the user was holding the offline screen. The banner
  // stays (their choice), but the server is genuinely reachable, so the non-React
  // modules must not be told we're offline. Kept as state, not a ref, because the
  // effect that mirrors offline mode has to re-run when it flips.
  const [connectedOffline, setConnectedOffline] = useState(false)

  // The connection dropped after `ready` (see ConnectionValue.connectionLost).
  // The ref mirrors the state for the non-React callbacks (transport listener,
  // NetInfo) that must read it without re-subscribing.
  const [connectionLost, setConnectionLostState] = useState(false)
  const lostRef = useRef(false)
  const setConnectionLost = useCallback((v: boolean) => {
    if (lostRef.current === v) return
    lostRef.current = v
    breadcrumb('connect', v ? 'connection lost while ready' : 'connection back')
    setConnectionLostState(v)
  }, [])
  // Requests in a row that failed to reach the server while ready.
  const transportFailures = useRef(0)
  // One lost/recovery check at a time.
  const checkingLost = useRef(false)
  // Re-run the candidate sweep for the connected server and swap in a fresh
  // session. Shared by the 401 refresh and connection-lost recovery: a LAN
  // session goes dead when the phone moves to cellular, and only a new sweep
  // finds the public address. Set by the effect that registers the ABS handler.
  const resweepRef = useRef<() => Promise<boolean>>(async () => false)

  const connectTo = useCallback(
    async (server: LinkedServer | SplashServer, opts?: { quiet?: boolean }) => {
      // A retry from offline mode stays on the banner (quiet) rather than flipping
      // to the covered connecting-splash: a failed retry must not yank the user out
      // of their downloaded books and back to a loading screen. Guarded on the
      // CURRENT phase too, so a connect still running after the user tapped "Enter
      // offline mode" (or after we dropped them there) can't re-cover the app.
      if (!opts?.quiet) {
        // Never re-cover an app that already opened on the saved session.
        const keepOpen = releasedOnSavedSession.current
        setStatus((cur) =>
          cur.phase === 'offline' || (keepOpen && cur.phase === 'ready')
            ? cur
            : { phase: 'connecting' },
        )
      }
      try {
        // Pass the FULL linked-server record when we have one, so connectServer can
        // see the LAN and hs.direct candidates. A SplashServer (picker path) only
        // carries id/name/url, which degrades to the single-address behaviour.
        const target: LinkedServer | string =
          'role' in server ? (server as LinkedServer) : server.url
        const {
          serverUrl,
          token,
          via,
          expiresAt: grantExpiresAt,
        } = await tracePhase('connect:server-exchange', () =>
          connectServer(tokenFn, server.id, target),
        )
        // Tag a LAN-scoped session with the network it was made on. A private
        // origin rehydrated on a DIFFERENT network can only fail, or reach an
        // unrelated device that inherited the address.
        const scope = via === 'local' ? await currentNetworkScope() : undefined
        await tracePhase('connect:set-session', () =>
          setSession({
            serverUrl,
            token,
            via,
            ...(scope ? { networkScope: scope } : {}),
            ...(grantExpiresAt ? { expiresAt: grantExpiresAt } : {}),
          }),
        )
        connectedServer.current = server
        await setLastServerId(server.id)
        void setLastServerName(server.name)
        await restoreMeType(server.id)
        if (!isMeTypeLive()) void getMe().catch(() => {})
        // Ensure the per-install deviceId AND the persisted settings are loaded
        // before sync starts: the deviceId so device-scoped settings round-trip
        // on the first pull, the stored per-key timestamps so that pull merges
        // against what this device actually knows rather than an empty store.
        await tracePhase('connect:ensure-device-id', () =>
          Promise.all([ensureDeviceId(), hydrateSettings()]),
        )
        pushAutoSession(serverUrl, token)
        // Push skip-second settings to native (phone notification honors these),
        // independent of car mode, and keep them in sync as the user changes them.
        ensureSkipMirror()
        // Mirror notePops into the car service (it can't read the settings store)
        // and keep it in sync as the user toggles it.
        setAutoNotePops(getSettingsState().notePops)
        ensureNotePopsMirror()
        ensureChapterProgressMirror()
        startQueueSync()
        startClubSync()
        // Release subscriptions + push: pull the follow list and register this
        // device for release notifications (both best-effort / self-guarding).
        void refreshSubscriptions()
        void ensurePushRegistered()
        // Now that a session exists, push any progress banked while offline.
        void flushPendingProgress()
        // Backfill offline browse metadata for any downloads missing it (books
        // downloaded before the catalog existed). Online-only; best-effort.
        void backfillDownloadedCatalog()
        // Cache the server's recent listening sessions for downloaded books so
        // Recent Listens still has history once the server goes away. It has to
        // happen on connect - waiting for the user to open the sheet while online
        // misses the common case (open the app, lose the network, look for your
        // listens). One request, best-effort.
        void refreshSessionCache()
        // Re-apply auto-download prefs now that a server is reachable. Prefetch
        // needs an ABS session to enumerate tracks, so it can only ever run
        // online - and the only other triggers are user actions (start a book,
        // change a pref). Without this, someone who set "keep the next 3
        // downloaded", drove out of signal and came back has no prefetch until
        // they happen to start something, which is precisely backwards: the
        // point was to be ready BEFORE the next trip. Best-effort like its
        // neighbors; autoDownload() already skips anything done/in-flight and
        // honors the storage cap, so re-running on every connect is free.
        applyAutoDownloadsOnReconnect(() => getQueueState().items)
        // Refresh the cached metadata of downloaded books. Chapters, title and
        // series are snapshotted at download time, so a correction made on the
        // server was previously invisible on this device forever. Self-throttled
        // and delayed well past launch; metadata only, no audio.
        startMetadataSweep()
        // Spot books the server recorded twice, move the listener's place and any
        // download onto the copy we keep. Delayed and throttled; best-effort.
        scheduleDuplicateCheck()
        // Replace any download that is one file too big for the player to open
        // with the server's parts of it. Delayed and serial; skipped on cellular
        // and when the server has no parts to offer.
        migrateOversizedDownloads()
        // Replace downloads that were cut short.
        void checkDownloads()
        // Everything above still runs when the user chose offline mode - they ARE
        // online now, so their listening should sync and their queue should
        // refresh. Only the SCREEN respects the choice: flipping to `ready` here
        // would yank someone who explicitly asked for their downloaded books into
        // the online app mid-listen, which is the "don't silently overwrite what
        // the user chose" rule. Retry is on the banner the whole time and clears
        // the latch, so going back online stays one obvious tap away.
        if (userChoseOffline.current) {
          // Hold the screen, but record that the server IS reachable so offline
          // mode is not mirrored out to playback/bookmarks/detail (see the
          // setOfflineMode effect).
          setConnectedOffline(true)
          return
        }
        setConnectedOffline(false)
        releasedOnSavedSession.current = false
        setStatus({ phase: 'ready', serverName: server.name })
      } catch (e) {
        // The server is not reachable after all (or stopped being): drop any
        // "connected behind the offline banner" claim so playback goes back to the
        // local path instead of trying a dead server on every action.
        setConnectedOffline(false)
        if (releasedOnSavedSession.current && statusRef.current.phase === 'ready') {
          // Already open on the saved session; keep it rather than covering the
          // app. Requests that genuinely cannot reach the server fail on their
          // own screens, and the reconnect watchers retry the handshake.
          breadcrumb('connect', 'handshake failed after opening on the saved session; staying open')
          return
        }
        // A failed connect to a specific server drops to offline mode whenever
        // there's downloaded content - whether it was a quiet (offline-origin)
        // retry or the user picking a server that turns out unreachable (e.g.
        // their home server is down but the phone is still on Wi-Fi). A dead-end
        // error screen would needlessly hide the downloaded books they can still
        // play. Only with nothing downloaded is a hard error the right outcome.
        if (hasOfflineContent()) setStatus({ phase: 'offline', reason: await explainOutage(e) })
        else setStatus(await explainedErrorStatus(e))
      }
    },
    [tokenFn],
  )

  const runConnect = useCallback(
    async (opts?: { quiet?: boolean }) => {
      // Guard the control plane against a null bearer: offline, or in the window
      // right after network returns while auth is still re-hydrating, the read
      // yields null. Calling /servers with no token 401s -> session-expired ->
      // sign-out. Bail here so the retry loop waits for auth instead.
      if (!(await tracePhase('connect:token-mint', () => tokenFn()))) throw new NoTokenError()

      // Redeem a pending invite (from an /invite?token= universal link that
      // arrived while signed out) before listing, so the newly linked server is
      // present and we can jump straight into it. Best-effort: a bad/expired
      // token just falls through to the normal precedence below.
      let invitedServerId: string | null = null
      const pendingToken = await takePendingInviteToken()
      if (pendingToken) {
        try {
          const { serverId } = await acceptInvite(tokenFn, pendingToken)
          invitedServerId = serverId
        } catch (e) {
          invitedServerId = null
          // Only an HTTP answer means the token itself is bad. Anything else is the
          // network failing (an invite link opened on ship Wi-Fi), so keep the
          // token for the next connect instead of losing the invite.
          if (!(e instanceof ApiError)) await setPendingInviteToken(pendingToken).catch(() => {})
        }
      }

      const servers = await tracePhase('connect:fetch-servers', () => fetchLinkedServers(tokenFn))
      if (servers.length === 0) throw new NoLinkedServersError()

      // An accepted invite wins precedence: connect straight to that server.
      if (invitedServerId) {
        const invited = servers.find((s) => s.id === invitedServerId)
        if (invited) {
          await setLastServerId(invited.id)
          await connectTo(invited, opts)
          return
        }
      }

      if (servers.length === 1) {
        await connectTo(servers[0], opts)
        return
      }
      // Precedence: this device's last-used server, then the account default
      // (set on another device), then show the picker.
      const lastId = await getLastServerId()
      const remembered = lastId ? servers.find((s) => s.id === lastId) : undefined
      const preferred = remembered ?? servers.find((s) => s.isDefault)
      if (preferred) await connectTo(preferred, opts)
      else if (!(releasedOnSavedSession.current && statusRef.current.phase === 'ready')) {
        setStatus({ phase: 'select-server', servers })
      }
    },
    [connectTo, tokenFn],
  )

  // Latest status phase, readable inside the connect closure (which can't see
  // React state directly). Lets a retry that starts from `offline` stay quiet -
  // it keeps the offline banner up instead of flipping to the covered splash.
  const statusRef = useRef(status)
  statusRef.current = status

  /**
   * Leave the covered splash for offline mode, without stopping whatever connect
   * is still running - it may yet succeed and flip us to `ready`.
   *
   * Only acts while we're still `connecting`, so it can never clobber a phase that
   * already landed. With nothing downloaded there's nowhere to drop TO, so the
   * splash stays up and only the explanation changes.
   */
  const dropToOffline = useCallback((issue: ConnectIssue, reason?: string) => {
    setStatus((cur) => {
      if (cur.phase !== 'connecting') return cur
      if (!hasOfflineContent()) return { ...cur, issue }
      return { phase: 'offline', reason: reason ?? OFFLINE_REASON[issue] }
    })
  }, [])

  /**
   * Is the device grounded - airplane mode, or no network interface at all?
   *
   * Checked BEFORE the handshake, because there is nothing to retry against: the
   * launch used to spend its full 20s connect timeout (and a retry, and the 44s
   * floor) discovering what the OS could have told us instantly. Both checks are
   * local, so this costs nothing.
   *
   * The network check comes first: the airplane-mode setting only says the
   * cellular radio is off. Wi-Fi can be switched back on under it (planes,
   * cruise ships), and grounding on the setting alone refused every connect -
   * and every reconnect - on a phone that had working internet.
   */
  const groundedReason = useCallback(async (): Promise<ConnectIssue | null> => {
    if (await isCurrentlyReachable()) return null
    return (await isAirplaneMode()) ? 'airplane' : 'no-network'
  }, [])

  /**
   * The launch handshake is still running after LAUNCH_RELEASE_MS: open the app
   * on what this device already has instead of holding the splash.
   *
   * A saved ABS session (cleared on sign-out, so it is this account's) reaches
   * the same library the handshake is about to reach - open `ready` on it.
   * Without one, open on the downloads (`offline`, which the handshake still
   * upgrades when it lands). Nothing to open on: keep waiting.
   */
  const releaseOnSavedData = useCallback(async () => {
    if (statusRef.current.phase !== 'connecting') return
    const scope = await currentNetworkScope().catch(() => undefined)
    const saved = await hydrateSession(scope ?? undefined).catch(() => null)
    const name = saved ? await getLastServerName() : null
    const savedServerId = saved ? await getLastServerId() : null
    if (savedServerId) await restoreMeType(savedServerId)
    if (statusRef.current.phase !== 'connecting') return
    if (saved) {
      breadcrumb(
        'connect',
        `still connecting after ${LAUNCH_RELEASE_MS / 1000}s; opening on the saved session`,
      )
      releasedOnSavedSession.current = true
      setStatus({ phase: 'ready', serverName: name ?? '' })
      return
    }
    if (hasOfflineContent()) {
      breadcrumb(
        'connect',
        `still connecting after ${LAUNCH_RELEASE_MS / 1000}s; opening on the downloads`,
      )
      dropToOffline('retrying', 'Still connecting to your server')
    }
  }, [dropToOffline])

  const connectingRef = useRef(false)
  const connect = useCallback(async () => {
    // One attempt at a time: Retry, the NetInfo watcher, and the foreground probe
    // can all fire together after signal returns. A second concurrent connect
    // would race the first and could overwrite `ready` with `offline`.
    if (connectingRef.current) return
    connectingRef.current = true
    // Retrying from offline mode: don't uncover the splash. Stay on the offline
    // banner and only leave it if the reconnect actually succeeds.
    const quiet = statusRef.current.phase === 'offline'
    // Never re-cover the app once we've left `connecting` (the user tapped "Enter
    // offline mode", or a probe dropped us there while the handshake ran on).
    const showConnecting = (
      patch: Omit<Extract<ConnectionStatus, { phase: 'connecting' }>, 'phase'>,
    ) => {
      if (quiet) return
      setStatus((cur) => (cur.phase === 'connecting' ? { phase: 'connecting', ...patch } : cur))
    }
    if (!quiet) setStatus({ phase: 'connecting' })
    // Open on what the device already has if the handshake is slow (see
    // LAUNCH_RELEASE_MS). Only from a covered launch: a quiet retry is already
    // behind the app.
    const releaseTimer = quiet
      ? undefined
      : setTimeout(() => void releaseOnSavedData(), LAUNCH_RELEASE_MS)
    try {
      // Grounded (airplane mode / no network): resolve the SCREEN now rather than
      // making the user watch a retry window that can't succeed. A failed
      // pre-check is not a failed connect, so it falls through to a normal try.
      const grounded = await groundedReason().catch(() => null)
      if (grounded && !quiet) {
        if (hasOfflineContent()) {
          setStatus({ phase: 'offline', reason: OFFLINE_REASON[grounded] })
        } else {
          setStatus({
            phase: 'error',
            message:
              grounded === 'airplane'
                ? 'Airplane mode is on, so there’s no way to reach your library.'
                : 'No internet connection.',
          })
        }
      }
      // Airplane mode is the one case worth NOT attempting: the user asked the OS
      // for no radios, so a handshake is guaranteed noise. The NetInfo watcher
      // fires the moment they turn it off, and Retry is on screen meanwhile.
      if (grounded === 'airplane') return
      // "No network" we still try behind the resolved screen - NetInfo can be
      // wrong (or stale on a cold start), and a connect that lands quietly
      // upgrades the user to `ready` instead of stranding them offline until the
      // next network edge. Every status write below is guarded on still being
      // `connecting`, so this attempt can't re-cover the app.

      // Try the handshake, retrying a stall as long as the network is actually up -
      // a slow first connect on cellular shouldn't strand a connected user in
      // offline mode. Only a genuinely unreachable network (or exhausted retries)
      // falls back to offline.
      for (let attempt = 0; ; attempt++) {
        try {
          showConnecting({ attempt: attempt + 1, maxAttempts: CONNECT_RETRIES + 1 })
          // Actively confirm the internet is reachable WHILE the handshake runs.
          // This is what makes a dead WAN resolve in ~3.5s instead of ~44s: the
          // handshake keeps going (and still wins if it lands), but the user stops
          // staring at a covered splash for a connect that isn't coming.
          void probeReachable().then(async (ok) => {
            if (!ok) dropToOffline('unreachable', await explainOutage(undefined))
          })
          // Race the connect against a timeout: a dead network can leave the ABS
          // fetch hanging well past when we should stop waiting.
          let timer: ReturnType<typeof setTimeout> | undefined
          const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new ConnectTimeoutError()), CONNECT_TIMEOUT_MS)
          })
          try {
            await Promise.race([runConnect({ quiet }), timeout])
          } finally {
            if (timer) clearTimeout(timer)
          }
          return
        } catch (e) {
          if (e instanceof NoLinkedServersError) {
            // An account that was just using a server through the saved session
            // has not lost it in the last few seconds; an empty list now is the
            // control plane answering early, not the account having no server.
            // Do not swap the open app for the invite-code screen over it.
            if (releasedOnSavedSession.current && statusRef.current.phase === 'ready') {
              breadcrumb(
                'connect',
                'server list came back empty after opening on the saved session; staying open',
              )
              return
            }
            setStatus({ phase: 'no-servers' })
            return
          }
          // No session token yet (still re-hydrating a returning user's
          // session). This is NOT a network problem, so don't burn a retry or
          // fall through to offline/error - just hold at `connecting`. The
          // isLoaded&&isSignedIn effect re-runs connect the moment auth settles,
          // and the foreground probe covers the case where it never does.
          if (e instanceof NoTokenError) {
            // The auth service answered and nothing is stored: the session was
            // revoked or ran out while the app was running. That is a real
            // sign-out, so route to sign-in rather than parking in offline mode
            // with no way back.
            if (authAnsweredSignedOutRef.current && !(await hasCachedSession())) {
              signalSessionExpired()
              return
            }
            showConnecting({})
            // The token is read from disk, so no token means no unexpired session
            // cookie, not a slow network. Online, the auth check settles that and
            // routes to sign-in. Offline it never can, and holding the splash
            // until the 44s floor kept a listener whose session lapsed at sea
            // from books already on the phone.
            dropToOffline('retrying', "Offline - sign in again once you're back online")
            return
          }
          // If the internet is actually reachable, this was slowness, not
          // offline - retry (up to the cap) before giving up. probeReachable
          // hits the control plane with a short timeout, so a phone on a Wi-Fi
          // router with a dead WAN (looks "connected" to NetInfo) fails the
          // probe and drops to offline immediately instead of grinding through
          // the full retry window. It's conservative on a server-side hiccup
          // (still counts as reachable), and the retry cap bounds any looping.
          const reachable = await probeReachable()
          if (reachable && attempt < CONNECT_RETRIES) {
            // Say so on the splash: "still working" reads very differently from
            // "we hit a problem and are trying again", and the second one is what
            // tells a user with a dead router that offline mode is their move.
            showConnecting({
              attempt: attempt + 2,
              maxAttempts: CONNECT_RETRIES + 1,
              issue: 'retrying',
            })
            continue
          }
          // Truly unreachable (or out of retries): play downloads offline rather
          // than stranding the user on an error.
          if (releasedOnSavedSession.current && statusRef.current.phase === 'ready') {
            breadcrumb(
              'connect',
              'handshake gave up after opening on the saved session; staying open',
            )
            return
          }
          if (hasOfflineContent()) setStatus({ phase: 'offline', reason: await explainOutage(e) })
          else setStatus(await explainedErrorStatus(e))
          return
        }
      }
    } finally {
      if (releaseTimer) clearTimeout(releaseTimer)
      connectingRef.current = false
    }
  }, [runConnect, groundedReason, dropToOffline, releaseOnSavedData])

  // Load downloaded books once at mount, before any connect attempt - offline
  // launch depends on the manifest being in memory to detect downloaded content
  // and to resolve local playback. Runs regardless of auth/connection state.
  useEffect(() => {
    void hydrateDownloads()
    void hydrateCatalog()
    // Which entries are the same book twice, so offline lists and downloads agree.
    void hydrateDuplicates()
    // Last-known server listening history for downloaded books, so Recent Listens
    // has something to show on an offline start.
    void hydrateSessionCache()
    // Load last-known media progress from disk so downloaded books show their
    // real position/finished state on an offline cold start (the server refresh
    // that used to be the only source can't run with no network).
    void hydrateProgress()
    // Ordered, unlike the rest: the pending ledger must be loaded before the
    // streaming buffer migrates into it, and the migration must finish before
    // playback can open a session whose writes would race it.
    void (async () => {
      await hydratePendingProgress()
      await hydrateStreamingBuffer()
      // A surviving streaming buffer means the app died mid-stream last run;
      // fold that listening into the ledger so the normal flush ships it.
      await migrateOrphanStreaming()
      // Same reason, for the car: a listen the Android Auto service banked with no
      // network becomes a pending session here, so it replays to ABS like any
      // other offline listen instead of being lost. Must follow the hydrate - it
      // merges with whatever the phone already had pending for that book.
      await drainCarOfflineProgress()
    })()
    // Bookmarks written offline (or interrupted mid-push) live here until they
    // reach ABS; load them before any list renders so they're visible. The car's
    // queued ones fold in after, because this hydrate REPLACES the store.
    void (async () => {
      await hydratePendingBookmarks()
      await drainCarOfflineBookmarks()
    })()
    // Mirror the downloaded books into the car surface, and keep them mirrored:
    // the Android Auto service is headless and network-backed, so without this
    // snapshot an offline car has no book list and no controls at all. Not gated
    // on connecting - the whole point is the launch that never reaches a server.
    startOfflineLibrarySync()
    // Keep the home-screen widget's record in step with the player. Same reason
    // this is not gated on a session: the widget must be able to show the right
    // book after a reboot, offline, or while signed out.
    startWidgetNowPlaying()
  }, [])

  // Does this device have downloads to fall back on? Read reactively (the
  // downloads store hydrates from disk after mount) because it decides whether the
  // splash offers "Enter offline mode" at all - offering it with nothing
  // downloaded would just dump the user into an empty library.
  const [canGoOffline, setCanGoOffline] = useState(false)
  useEffect(() => {
    const sync = () => setCanGoOffline(hasOfflineContent())
    sync()
    return subscribeDownloads(sync)
  }, [])

  /**
   * The user telling us what we can't detect: "I know I'm offline, let me in."
   *
   * Doesn't cancel the connect in flight - it may still be useful, and letting it
   * finish is what keeps their listening syncing. But it no longer gets to move
   * them to `ready`: this is a deliberate choice, and a late connect landing
   * seconds later would otherwise undo it (see the latch at connectTo). This is
   * about not making someone who already knows their server is down watch a
   * spinner run out its retries, and then not overruling them when it does.
   */
  const enterOffline = useCallback(() => {
    // Latch outside the updater: a setStatus updater must stay pure (React may run
    // it more than once), and this is a side effect. Setting it unconditionally is
    // safe - it only has meaning while the phase is `offline`, and every explicit
    // "go online" path clears it.
    userChoseOffline.current = true
    // A fresh choice starts from "the server is not known to be reachable"; only a
    // connect that actually lands sets this back.
    setConnectedOffline(false)
    setStatus((cur) => (cur.phase === 'connecting' ? { phase: 'offline' } : cur))
  }, [])

  // The provider is mounted for the whole app lifetime, signed in or not (screens
  // render once before the auth redirect lands, and stay mounted briefly during
  // sign-out). While signed out, hold at `connecting` instead of running a connect
  // that would fail on a null token; consumers treat anything short of `ready` as
  // loading, and the redirect to /sign-in takes over.
  useEffect(() => {
    if (!effectiveSignedIn) {
      // A fresh sign-out/sign-in is a clean slate; a previous session's offline
      // choice must not follow the next user into their launch.
      userChoseOffline.current = false
      releasedOnSavedSession.current = false
      setConnectedOffline(false)
      setStatus({ phase: 'connecting' })
      return
    }
    void connect()
  }, [connect, effectiveSignedIn])

  // Keep the latest connect in a ref so the connectivity watcher (subscribed
  // once) and the AppState listener always call the current closure, not a stale
  // one - startConnectivityWatch is idempotent and won't re-bind a new callback.
  const connectRef = useRef(connect)
  connectRef.current = connect

  // --- Connection lost after `ready` ------------------------------------------
  //
  // Every other recovery path is aimed at getting OUT of offline/error. Once
  // `ready`, nothing noticed the network or the server going away mid-session:
  // no banner, offline mode stayed off, and every screen and play tap waited out
  // its own timeout. These set `connectionLost` instead of leaving `ready`: many
  // screens read `offline` as "launched without a server", and a valid session
  // that comes back on its own should not be torn down for a dip.

  /** Is the connected server answering? Tries the session's address, then (when
   *  the device has a network) a fresh sweep of the server's addresses. */
  const serverAnswers = useCallback(async (): Promise<boolean> => {
    const url = getSession()?.serverUrl
    if (url && (await probeServerReachable(url))) return true
    if (!(await isCurrentlyReachable())) return false
    return resweepRef.current().catch(() => false)
  }, [])

  /** Several requests failed to reach the server: confirm before showing the banner. */
  const confirmLost = useCallback(async () => {
    if (checkingLost.current || lostRef.current) return
    if (statusRef.current.phase !== 'ready') return
    checkingLost.current = true
    try {
      const url = getSession()?.serverUrl
      const ok = url ? await probeServerReachable(url) : await probeReachable()
      if (ok) transportFailures.current = 0
      else if (statusRef.current.phase === 'ready') setConnectionLost(true)
    } finally {
      checkingLost.current = false
    }
  }, [setConnectionLost])

  /** While lost: look for the server again, and clear the banner if it answers. */
  const recoverLost = useCallback(async () => {
    if (checkingLost.current || !lostRef.current) return
    checkingLost.current = true
    try {
      if (await serverAnswers()) {
        transportFailures.current = 0
        setConnectionLost(false)
        void flushPendingProgress()
        void checkDownloads()
      }
    } finally {
      checkingLost.current = false
    }
  }, [serverAnswers, setConnectionLost])
  const recoverLostRef = useRef(recoverLost)
  recoverLostRef.current = recoverLost

  // Leaving `ready` (sign-out, server switch, falling to offline/error) ends any
  // lost state: those phases have their own screens.
  useEffect(() => {
    if (status.phase === 'ready') return
    transportFailures.current = 0
    setConnectionLost(false)
  }, [status.phase, setConnectionLost])

  // Count requests that never got an answer. Any answer (even an error status)
  // proves the server is there and clears the lost state.
  useEffect(() => {
    setAbsTransportListener((reached) => {
      if (reached) {
        transportFailures.current = 0
        setConnectionLost(false)
        return
      }
      if (statusRef.current.phase !== 'ready' || lostRef.current) return
      transportFailures.current += 1
      if (transportFailures.current >= LOST_FAILURE_THRESHOLD) void confirmLost()
    })
    return () => setAbsTransportListener(null)
  }, [confirmLost, setConnectionLost])

  // NetInfo while ready: no network for a few seconds means lost. "Connected but
  // no internet" alone is not enough - a server on the home Wi-Fi works without
  // internet - so that case asks the server. Back on a network while lost:
  // look again now. A second NetInfo listener, separate from the reconnect
  // watcher in player/connectivity, which only reports online edges.
  useEffect(() => {
    if (status.phase !== 'ready') return
    let settle: ReturnType<typeof setTimeout> | null = null
    const unsub = NetInfo.addEventListener((s) => {
      if (settle) {
        clearTimeout(settle)
        settle = null
      }
      if (!s.isConnected || s.isInternetReachable === false) {
        settle = setTimeout(() => {
          settle = null
          void NetInfo.fetch()
            .then((now) => {
              if (statusRef.current.phase !== 'ready') return
              if (!now.isConnected) setConnectionLost(true)
              else if (now.isInternetReachable === false) void confirmLost()
            })
            .catch(() => {})
        }, LOST_NETINFO_SETTLE_MS)
      } else if (lostRef.current) {
        void recoverLostRef.current()
      }
    })
    return () => {
      unsub()
      if (settle) clearTimeout(settle)
    }
  }, [status.phase, confirmLost, setConnectionLost])

  // While lost, look again now and then: a server that restarts on a stable
  // network produces no edge to react to.
  useEffect(() => {
    if (!connectionLost) return
    const t = setInterval(() => void recoverLostRef.current(), LOST_RECHECK_MS)
    return () => clearInterval(t)
  }, [connectionLost])

  // Reconnect whenever we're not `ready` and the network looks available. The
  // shared trigger is used by both the NetInfo watcher and the foreground probe.
  const reconnectIfNeeded = useCallback(() => {
    // Ready but lost: the session is still good, so look for the server again
    // rather than re-running the handshake (which would cover the app).
    if (statusRef.current.phase === 'ready' && lostRef.current) {
      void recoverLostRef.current()
      return
    }
    setStatus((cur) => {
      if (cur.phase !== 'ready') void connectRef.current()
      return cur
    })
  }, [])

  // Re-attempt the connect the moment auth finishes loading a real session while
  // we're not ready. Critical after an offline launch: the NetInfo online-edge can
  // fire (and bail with NoTokenError) before auth has re-hydrated, so the token was
  // still null. When the client's own retry finally loads it, `isSignedIn` flips true -
  // that's our cue to run the handshake again, now that a token can be minted.
  // Without this, the app stays in offline mode until the next network edge (which
  // may never come if the connection is stable), and only a force-close recovers.
  useEffect(() => {
    if (isLoaded && isSignedIn) reconnectIfNeeded()
  }, [isLoaded, isSignedIn, reconnectIfNeeded])

  // Backstop: `connecting` must never be terminal. If we're still on the covered
  // splash after this long, stop waiting and resolve to SOMETHING the user can
  // act on - offline mode when downloads exist, otherwise an error screen with
  // Retry / Manage servers / Log out.
  //
  // This exists because the launch could previously deadlock with no timer at
  // all: a returning user whose session was mid-rehydration left the
  // provider parked at `connecting` with every retry path disarmed, so the
  // splash stayed up until a force-close (Sentry HS-MOBILEAPP-3). The specific
  // deadlock is fixed above, but a hung launch is bad enough - and the failure
  // modes varied enough - to deserve an unconditional floor rather than trusting
  // that no future path can ever stall.
  useEffect(() => {
    if (status.phase !== 'connecting') return
    const t = setTimeout(() => {
      // Re-read through the setter so we never clobber a phase that landed while
      // the timer was pending.
      setStatus((cur) => {
        if (cur.phase !== 'connecting') return cur
        return hasOfflineContent()
          ? { phase: 'offline' }
          : {
              phase: 'error',
              message: 'Server took too long to respond.',
              details: `no answer within ${Math.round(CONNECTING_FLOOR_MS / 1000)}s`,
            }
      })
    }, CONNECTING_FLOOR_MS)
    return () => clearTimeout(t)
  }, [status.phase])

  // Mirror offline mode out to the non-React modules (playback, ABS client) that
  // decide whether to try the server or go straight to local files. Done as one
  // effect on the resolved phase rather than at each setStatus site, so it can't
  // drift out of sync as phases are added.
  //
  // This tracks whether the SERVER IS REACHABLE, which is not the same thing as
  // which screen the user is on. When someone chooses "Enter offline mode" and the
  // connect then lands, we hold the offline SCREEN (see the userChoseOffline latch
  // at connectTo) but a real session now exists - and telling playback we're
  // offline in that state would be a lie with teeth: it would bank listening as
  // pending sessions, bank bookmarks, and refuse to load book detail from a server
  // sitting right there. So a landed connect clears offline mode even while the
  // banner stays up.
  //
  // A connection lost while `ready` mirrors offline mode too: the server stopped
  // answering, so playback should open downloads straight from disk and bank
  // listening locally instead of waiting out a timeout on every tap. Safe because
  // it is cleared by any request that reaches the server, by server-reached and by
  // the recovery checks, and the pending flush that ships banked listening does
  // not read offline mode, so it still runs.
  const sessionLanded = status.phase === 'ready' || connectedOffline
  const lostWhileReady = status.phase === 'ready' && connectionLost
  useEffect(() => {
    setOfflineMode((status.phase === 'offline' && !sessionLanded) || lostWhileReady)
  }, [status.phase, sessionLanded, lostWhileReady])

  // Watch connectivity for the whole signed-in lifetime: when the network
  // returns (incl. a Wi-Fi<->cellular handoff) while we're not `ready`, retry the
  // connect and flush pending progress. Event-driven (no polling).
  useEffect(() => {
    if (!effectiveSignedIn) return
    startConnectivityWatch(reconnectIfNeeded)
    return () => stopConnectivityWatch()
  }, [reconnectIfNeeded, effectiveSignedIn])

  // A sync that reached the server is direct proof the server is up, so recover
  // from a stale offline/error phase immediately. The other recovery paths are all
  // edge-triggered (network edge, foreground, auth flip) and a merely SLOW
  // connection produces no edge: a connect that lost the startup race to
  // CONNECTING_FLOOR_MS would otherwise leave the app showing a red sync icon and
  // an offline banner while playback was syncing to that same server just fine.
  useEffect(() => {
    if (!effectiveSignedIn) return
    return subscribeServerReached(() => {
      transportFailures.current = 0
      setConnectionLost(false)
      reconnectIfNeeded()
    })
  }, [reconnectIfNeeded, effectiveSignedIn, setConnectionLost])

  // Let absRequest silently re-establish the session when ABS rejects our token.
  //
  // An ABS token can stop being accepted (expiry, admin revocation, the server
  // re-minting it) and until now nothing handled that: the only status branch in
  // the app was a 404 in playback, so a stale token degraded into opaque failures
  // until an unrelated reconnect happened to fix it. This re-runs the same
  // candidate sweep - including the identity check on a LAN address - and swaps in
  // a fresh token, without disturbing the UI phase.
  useEffect(() => {
    if (!effectiveSignedIn) {
      setAbsReconnectHandler(null)
      return
    }
    const resweep = async (): Promise<boolean> => {
      const server = connectedServer.current
      if (!server) return false
      try {
        const target: LinkedServer | string =
          'role' in server ? (server as LinkedServer) : server.url
        const { serverUrl, token, via, expiresAt } = await connectServer(tokenFn, server.id, target)
        const scope = via === 'local' ? await currentNetworkScope() : undefined
        await setSession({
          serverUrl,
          token,
          via,
          ...(scope ? { networkScope: scope } : {}),
          ...(expiresAt ? { expiresAt } : {}),
        })
        pushAutoSession(serverUrl, token)
        return true
      } catch {
        // Could not refresh (offline, grant refused, no reachable address). The
        // caller surfaces the original 401, and the normal recovery paths -
        // network edge, foreground, server-reached - will retry.
        return false
      }
    }
    resweepRef.current = resweep
    setAbsReconnectHandler(resweep)
    return () => {
      resweepRef.current = async () => false
      setAbsReconnectHandler(null)
    }
  }, [effectiveSignedIn, tokenFn])

  // Also re-probe on foreground: NetInfo can miss a network change that happened
  // while backgrounded (or a handoff that never dipped offline), which otherwise
  // strands the app in offline mode until a manual relaunch. Returning to the app
  // always re-attempts the connect if we're not already `ready`.
  useEffect(() => {
    if (!effectiveSignedIn) return
    const sub = AppState.addEventListener('change', (s) => {
      if (s !== 'active') return
      if (lostRef.current) void recoverLostRef.current()
      void pokeConnectivity(reconnectIfNeeded)
      // The car may have played downloads offline while we were backgrounded;
      // collect that listening now so the reconnect above can ship it.
      void drainCarOfflineWork()
    })
    return () => sub.remove()
  }, [reconnectIfNeeded, effectiveSignedIn])

  const serverName = status.phase === 'ready' ? status.serverName : null

  /**
   * The server picker's connect: the same explicit "get me onto this server"
   * intent as Retry, so it releases the offline-mode latch. The internal caller
   * (runConnect) uses connectTo directly and deliberately does NOT clear it - an
   * automatic reconnect is not the user changing their mind.
   *
   * Returns connectTo's promise rather than firing and forgetting: the server
   * settings screen awaits this so it only navigates once the session actually
   * points at the newly chosen server.
   */
  const connectToExplicit = useCallback(
    (server: SplashServer): Promise<void> => {
      userChoseOffline.current = false
      setConnectedOffline(false)
      return connectTo(server)
    },
    [connectTo],
  )

  /**
   * Redeem a code the user typed on the no-servers screen. Unlike the deep-link
   * path in runConnect (which swallows failures and falls through), this is a
   * deliberate user action, so every failure needs its own plain-language
   * message - "expired", "already used", and "typo" are different problems with
   * different fixes, and one generic toast for all three leaves them stuck.
   */
  const redeemInvite = useCallback(
    async (code: string): Promise<string | null> => {
      try {
        await acceptInvite(tokenFn, code)
      } catch (err) {
        if (err instanceof ApiError) {
          if (err.status === 404) return "That code didn't work. Check it and try again."
          if (err.status === 429) return 'Too many tries. Wait a bit and try again.'
          if (err.status === 401) return 'Please sign in again to use this code.'
        }
        return 'Something went wrong. Check your connection and try again.'
      }
      // Typing an invite code is an explicit "get me onto this server", so it
      // releases the offline-mode latch the same way Retry does.
      userChoseOffline.current = false
      setConnectedOffline(false)
      void connect()
      return null
    },
    [connect, tokenFn],
  )

  return (
    <Ctx.Provider
      value={{
        status,
        serverName,
        activeRole,
        // Retry IS the user asking to go back online, so it releases the
        // offline-mode latch enterOffline set - otherwise the fix for "a late
        // connect overrules my choice" would also break the one control on the
        // offline banner. Only this explicit path clears it: the NetInfo watcher
        // and foreground probe call connect() too, and a network edge is not the
        // user changing their mind.
        connectionLost: lostWhileReady,
        backOnline: status.phase === 'offline' && connectedOffline,
        retry: () => {
          // Lost while ready: check the server again behind the app. The full
          // connect from `ready` would cover the app with the splash.
          if (statusRef.current.phase === 'ready' && lostRef.current) {
            void recoverLostRef.current()
            return
          }
          userChoseOffline.current = false
          setConnectedOffline(false)
          void connect()
        },
        enterOffline,
        canGoOffline,
        connectTo: connectToExplicit,
        redeemInvite,
      }}
    >
      {children}
    </Ctx.Provider>
  )
}

export function useConnection(): ConnectionValue {
  const v = useContext(Ctx)
  if (!v) throw new Error('useConnection must be used within a ConnectionProvider')
  return v
}
