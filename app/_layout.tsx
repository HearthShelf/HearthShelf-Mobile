import * as Sentry from '@sentry/react-native'
import { Stack, useRouter, useSegments } from 'expo-router'
import { StatusBar } from 'expo-status-bar'
import { useCallback, useEffect, useRef, useState } from 'react'
import { AppState, Platform, StyleSheet, View } from 'react-native'
import { GestureHandlerRootView } from 'react-native-gesture-handler'
import { BottomSheetModalProvider } from '@gorhom/bottom-sheet'
import { SafeAreaProvider } from 'react-native-safe-area-context'
import * as SplashScreen from 'expo-splash-screen'
import { authClient } from '@/auth/client'
import { signOutOfGoogleNatively } from '@/auth/native'
import { useAuthResolved } from '@/auth/useAuthResolved'
import { getSessionToken } from '@/auth/token'
// Aliased: AuthGate has local state also called hasCachedSession.
import { hasCachedSession as readCachedSession, clearCachedSession } from '@/auth/sessionCache'
import { SENTRY_DSN, FULL_VERSION, BUILD_NUMBER } from '@/lib/config'
import { PlayerHost } from '@/player/PlayerHost'
import { MiniPlayerDock } from '@/player/MiniPlayerDock'
import { PopToast } from '@/social/PopToast'
import { ToastHost } from '@/ui/Toast'
import { MoreMenuHost } from '@/ui/MoreMenu'
import { GoalCelebrationHost } from '@/ui/GoalCelebration'
import { PasskeyOfferHost } from '@/auth/PasskeyOfferHost'
import { FinishDateHost } from '@/ui/FinishDatePrompt'
import { checkGoalCelebration } from '@/lib/goalCelebration'
import { SplashScreen as HearthSplash, ForcedSplashHost, type SplashPhase } from '@/ui/SplashScreen'
import { OfflineBanner } from '@/ui/OfflineBanner'
import { BackupRestoreWatcher } from '@/admin/BackupRestore'
import { ConnectionProvider, useConnection, CONNECTION_LOST_REASON } from '@/api/ConnectionProvider'
import { useLiveProgress } from '@/player/liveProgress'
import { clearSession } from '@/api/session'
import { clearTrack } from '@/player/store'
import { clearAutoSession } from '@/player/autoBridge'
import { stopQueueSync } from '@/player/queueSync'
import { clearSubscriptions } from '@/player/subscriptions'
import { resetPushRegistration } from '@/player/pushRegister'
import { stopClubSync } from '@/player/clubSync'
import { unregisterBackgroundFlush } from '@/player/connectivity'
import { ensureNotificationChannels } from '@/lib/notifications'
import { mountNoteForegroundHandler } from '@/social/noteEvents'
import { mountPushHandlers } from '@/player/pushHandlers'
import { ThemeProvider, useColors, useTheme } from '@/ui/ThemeProvider'
import { ErrorBoundary } from '@/ui/ErrorBoundary'
import { useReducedMotion } from '@/ui/motion'
import { AppBlurTargetProvider } from '@/ui/BlurTarget'
import { flushPriorCrash, mountCrashLifecycle } from '@/lib/crashReporter'
import { mountHeartbeat } from '@/lib/heartbeat'
import { mountUpdateCheck } from '@/lib/updateCheck'
import { mountLifecycleTrace } from '@/player/lifecycleTrace'
import { beginStartupTrace, startPhase, finishStartupTrace } from '@/lib/startupTrace'

// Sentry. Runs first among the module-load side effects below so anything that
// throws during startup is already covered.
//
// This does NOT replace the on-disk crash reporter (lib/crashReporter.ts +
// crashLog.ts) - the two run together on purpose. Sentry gives symbolicated
// stacks and aggregation; the disk logger catches unclean exits (a native kill
// or an OOM that never reaches a JS handler) and carries our own breadcrumb
// trail. They chain rather than fight: crashLog's global handler saves the
// previous handler and calls through to it, so both see every fatal.
//
// Empty DSN (env override set to '') disables Sentry and leaves the disk
// reporter untouched.
if (SENTRY_DSN) {
  Sentry.init({
    dsn: SENTRY_DSN,
    // Tie events to the release tag that keys OTA compatibility, so a crash
    // report names the exact build. Constants.expoConfig.version can't be used
    // here: on iOS it returns the pre-release-stripped marketing string.
    release: FULL_VERSION || undefined,
    // Native build number, pairing with `release` to identify the exact binary.
    // Sentry keys release health and artifact lookup on (release, dist); without
    // it two builds of the same version tag, or an Android vs iOS build, collapse
    // into one bucket. See BUILD_NUMBER in lib/config.
    dist: BUILD_NUMBER,
    // Session replay and profiling stay off - this is an audiobook player that
    // runs for hours in the background, and both are meaningful battery/bandwidth
    // costs. Turn on deliberately if a bug needs them.
    //
    // Tracing sample rate. 0.1 = ~1 in 10 launches sends a performance trace
    // (startup phase spans, see lib/startupTrace.ts). Enough to surface the
    // intermittent startup hang across the beta cohort without a full-volume
    // cost. Raise toward 1.0 for a focused debugging window, or 0 to disable.
    tracesSampleRate: 0.1,
    // Overwrite the player/launch contexts with a LIVE sample as each event
    // leaves. The feedback screen writes those onto the global scope and nothing
    // clears them, so without this a crash inherits the snapshot from whenever
    // the listener last sent a report - which is how HS-MOBILEAPP-1A and -1C
    // came to carry an identical player block despite firing 87 minutes apart,
    // and made an unrelated error look like part of the crashing session.
    // Feedback events set their own contexts immediately before capture, so a
    // live re-sample there is the same values.
    beforeSend(event) {
      // Required lazily, not imported: this init runs first among the module-load
      // side effects so early-startup throws are covered, and a static import
      // would drag the whole player/store/downloads graph in ahead of it.
      let live: ReturnType<typeof import('@/lib/feedbackDiagnostics').livePlayerContext> = null
      try {
        live = (
          require('@/lib/feedbackDiagnostics') as typeof import('@/lib/feedbackDiagnostics')
        ).livePlayerContext()
      } catch {
        // A crash during startup can precede those modules; send it as-is.
      }
      if (live) {
        event.contexts = {
          ...event.contexts,
          player: live.player,
          launch: { ...event.contexts?.launch, ...live.launch },
        }
      }
      // Attach the breadcrumb tail when the event does not already carry one.
      // Self-reported telemetry (progress drops, playback loss) used to arrive
      // with player/launch context but NO trail, which is where the cause
      // actually is - diagnosing HS-MOBILEAPP-15 meant inferring an 11-minute
      // window from two timestamps. Feedback reports set their own richer
      // (disk-backed) recent_log just before capture, so leave theirs alone.
      if (!event.contexts?.recent_log) {
        try {
          const log = (
            require('@/lib/feedbackDiagnostics') as typeof import('@/lib/feedbackDiagnostics')
          ).liveLogContext()
          if (log) event.contexts = { ...event.contexts, recent_log: log }
        } catch {
          // Never let diagnostics stop an event being sent.
        }
      }
      return event
    },
  })
  // Open the startup transaction + arm the hang watchdog immediately after init,
  // so the whole launch (auth load, cached-session check, connect) is spanned.
  beginStartupTrace()
}

// Hold the OS splash until the hearth splash has painted (see hideOsSplash).
void SplashScreen.preventAutoHideAsync()
// Cross-fade the OS static logo out (rather than a hard cut) so it dissolves into
// our animated hearth splash, whose first frame is the same logo on the same bg.
SplashScreen.setOptions({ duration: 220, fade: true })

// Create the club-notes notification channel once at app start (Phase 7
// foundation - see docs/social.md). No permission prompt: POST_NOTIFICATIONS
// is already requested by PlayerHost on Android 13+.
void ensureNotificationChannels()

// Dismiss the native OS splash exactly once, the moment the hearth splash reports
// its first frame is on screen. Hiding any earlier (e.g. on root layout) uncovers
// a black frame while the JS bundle is still loading.
let osSplashHidden = false
function hideOsSplash() {
  if (osSplashHidden) return
  osSplashHidden = true
  void SplashScreen.hideAsync()
}

/**
 * Auth gate. Signed-out users are pushed to /sign-in; signed-in users sitting on
 * the sign-in screen are sent into the tabs. Runs as an effect off auth state so
 * there is no standalone `/` route competing with the tabs index.
 *
 * While auth is still resolving, the hearth splash covers everything. Once signed
 * in, the ConnectionProvider + ConnectionGate keep that same splash up through the
 * server connect, so there's one continuous warm boot screen (see ConnectionGate).
 */
/** How long to wait for auth to resolve before falling back to the cached
 *  session. Offline the session can never be CONFIRMED (the auth service is
 *  unreachable), so without this the app hangs on the splash forever. */
const AUTH_LOAD_TIMEOUT_MS = 4000

function AuthGate({ children }: { children: React.ReactNode }) {
  // isLoaded is STICKY: Better Auth reports isPending again on every background
  // refetch, and deriving isLoaded from it directly made this gate redirect to
  // /sign-in, re-splash, and redirect again several times a second - the blinking
  // login screen. See useAuthResolved.
  const { isLoaded, isSignedIn, session, authUnreachable } = useAuthResolved()
  // A social sign-up creates the account with NO username - the provider gives
  // a real name instead. Checked against the raw session rather than useAuth's
  // view, which deliberately falls back to that name and so can never be empty.
  const needsUsername = !!session?.user && !(session.user as { username?: string | null }).username
  const segments = useSegments()
  const router = useRouter()
  // Flush a prior-run crash report exactly once, the first time we have a
  // confirmed signed-in session (its token authenticates the upload).
  const crashFlushed = useRef(false)
  // Set when auth hasn't resolved in time AND we have a cached session, so a
  // signed-in user launching offline reaches offline mode instead of hanging.
  const [offlineFallback, setOfflineFallback] = useState(false)
  // True once we've seen a confirmed signed-in session this run. After that we
  // NEVER auto-redirect to /sign-in on an isSignedIn=false reading - see below.
  const wasSignedIn = useRef(false)
  // Whether this device has a stored session (was signed in on a prior run).
  // null = not yet checked. A long iOS suspension can KILL the JS process while
  // native audio keeps playing; on the cold relaunch `wasSignedIn` starts false
  // and auth can momentarily report isLoaded=true/isSignedIn=false before the
  // cached session re-hydrates. Without this we'd redirect that returning user to
  // /sign-in mid-playback. So on a fresh mount we hold the redirect until we've
  // confirmed there is NO cached session (genuine first launch / signed out).
  const [hasCachedSession, setHasCachedSession] = useState<boolean | null>(null)

  useEffect(() => {
    const phase = startPhase('cached-session-check')
    void readCachedSession()
      .then(setHasCachedSession)
      .finally(() => phase.end())
  }, [])

  // Span the wait for auth to resolve. This is the prime suspect for the hang: if
  // isLoaded never resolves AND there's no cached JWT, `ready` stays false with
  // no timeout, and this span never ends - which the trace + watchdog surface.
  const authPhase = useRef<ReturnType<typeof startPhase> | null>(null)
  if (!isLoaded && !authPhase.current) authPhase.current = startPhase('auth-load')
  useEffect(() => {
    if (isLoaded && authPhase.current) {
      authPhase.current.end()
      authPhase.current = null
    }
  }, [isLoaded])

  useEffect(() => {
    if (isLoaded) return
    const t = setTimeout(() => {
      void readCachedSession().then((cached: boolean) => {
        if (cached) setOfflineFallback(true)
      })
    }, AUTH_LOAD_TIMEOUT_MS)
    return () => clearTimeout(t)
  }, [isLoaded])

  // Treat a timed-out-but-cached session as signed in: we can't confirm
  // offline, but the cached client proves we were.
  const effectiveSignedIn = isSignedIn || (!isLoaded && offlineFallback)
  const ready = isLoaded || offlineFallback

  if (effectiveSignedIn) wasSignedIn.current = true
  // A returning user whose session is still re-hydrating: cached JWT present but
  // the service hasn't confirmed signed-in yet this run. Treated as "signed in" for
  // gating so their screen and connection stay mounted while auth settles.
  //
  // `!isLoaded` is REQUIRED: rehydration is by definition the window BEFORE auth
  // has answered. Once isLoaded is true and isSignedIn is false, auth HAS
  // answered - the user is signed out and the cached JWT is merely stale. Without
  // this clause a stale JWT made `rehydrating` permanently true, which gated a
  // signed-out user into ConnectionGate (splash, forever) while simultaneously
  // suppressing the redirect to /sign-in below. Repro: sign-in -> "continue with
  // email" -> hardware back popped /sign-in, landing on (tabs) signed-out, and
  // the app stuck on "Warming up the hearth" with no way out.
  //
  // `authUnreachable` keeps that window open after auth has "answered" with a
  // network error rather than a verdict: offline, the client drops its cached
  // session once that copy's expiry passes, so a phone that has not reached the
  // auth service for a week reads signed out with its cookie still stored. That
  // is not the service saying no, and sending them to /sign-in offline would
  // strand them away from their downloads with no way to sign back in.
  const rehydrating =
    (!isLoaded || authUnreachable) && hasCachedSession === true && !wasSignedIn.current
  // Sticky: once signed in this run, stay "signed in" for gating even if auth
  // momentarily flaps to false on a suspend/resume. Keeps ConnectionGate mounted
  // (no connect-splash flash) and, with the redirect guard below, keeps a
  // listening user on their screen.
  //
  // ...but NEVER on an auth route. `wasSignedIn` is sticky and never resets, so
  // after a real sign-out it stayed true and the gate rendered its "Warming up
  // the hearth" splash OVER the /sign-in screen the sign-out had just navigated
  // to - the user saw the fire instead of the login form, with no way forward.
  // The gate's own contract (below) is that it only wraps the signed-in state;
  // keying it on the route enforces that for every path into /sign-in, rather
  // than trusting each caller to also unwind the auth state.
  const onAuthRoute =
    segments[0] === 'sign-in' || segments[0] === 'sso-callback' || segments[0] === 'choose-username'
  const gatedSignedIn = !onAuthRoute && (effectiveSignedIn || wasSignedIn.current || rehydrating)

  useEffect(() => {
    if (!ready) return
    // `onAuthRoute` (declared above, and shared with the gate) also covers
    // sso-callback, which catches the OAuth redirect mid-flow (see
    // app/sso-callback.tsx) and routes itself once the session settles - so don't yank
    // it to /sign-in while the session is still being established.
    if (effectiveSignedIn && segments[0] === 'sign-in') {
      // A social sign-up arrives with no username - the provider supplies a real
      // NAME instead, and that is what every other listener would see on clubs,
      // notes and the leaderboard. Ask before letting them in. See
      // app/choose-username.tsx for why this is a gate and not a sign-in step.
      if (needsUsername) {
        // Terminal launch outcome: the app is up and waiting on the user to pick
        // a handle. The ConnectionGate is not mounted on an auth route, so nothing
        // else will disarm the startup watchdog - and a user reading the screen
        // for over a minute would otherwise be reported as a startup stall.
        finishStartupTrace('needs-username')
      }
      router.replace(needsUsername ? '/choose-username' : '/(tabs)')
      return
    }
    // Also catches a session that was already established - a returning user
    // whose account predates this step, or one that got in through a path that
    // did not pass through /sign-in this run.
    if (effectiveSignedIn && needsUsername && !onAuthRoute) {
      finishStartupTrace('needs-username')
      router.replace('/choose-username')
      return
    }
    if (effectiveSignedIn || onAuthRoute) return

    // Not signed in and not on an auth route. Only auto-redirect on a GENUINE
    // signed-out state: we've never had a confirmed session this run AND there is
    // no stored session on the device. If either is true, this is auth failing to
    // re-hydrate - after a warm suspend/resume (isSignedIn flaps while wasSignedIn
    // stays true) or a cold relaunch of a returning user (a long iOS suspension
    // can kill the JS process while native audio keeps playing; wasSignedIn starts
    // false but the cached JWT proves they were signed in). Redirecting in either
    // case threw a listening user onto the sign-in screen mid-playback. A
    // time-based debounce was wrong: the flap can outlast any timeout. Every
    // genuine sign-out (account screen, Home, the connect gate's logout) clears
    // the cache AND navigates to /sign-in itself, so the gate never needs to
    // auto-redirect a user who has (or recently had) a session.
    //
    // hasCachedSession === null means the check hasn't resolved yet - hold the
    // redirect until it does rather than risk a wrong bounce.
    //
    // A stored session alone is NOT a reason to hold once auth has actually resolved
    // and reported signed-out: `isLoaded && !isSignedIn && !wasSignedIn` is a
    // definitive answer, and the cached token is simply stale (e.g. it was left
    // behind by an abandoned sign-in). Holding on that combination stranded a
    // signed-out user on a non-auth route with no redirect AND (via the old
    // `rehydrating`) the ConnectionGate splash over it - the "back out of email
    // sign-in sticks you on Warming up the hearth forever" bug. The flap cases
    // this guard exists for all have isLoaded false or wasSignedIn true, so they
    // are still protected.
    const definitelySignedOut = isLoaded && !isSignedIn && !authUnreachable && !wasSignedIn.current
    if (!wasSignedIn.current && (hasCachedSession === false || definitelySignedOut)) {
      // Terminal launch outcome: genuinely signed out. The loader gives way to
      // the sign-in screen - a completed launch, not a hang.
      finishStartupTrace('signed-out')
      router.replace('/sign-in')
    }
  }, [
    ready,
    effectiveSignedIn,
    segments,
    router,
    hasCachedSession,
    isLoaded,
    isSignedIn,
    authUnreachable,
  ])

  // Upload a prior crash once genuinely signed in (need a real token; the
  // offline-fallback path can't authenticate an upload, so gate on isSignedIn).
  useEffect(() => {
    if (crashFlushed.current || !isLoaded || !isSignedIn) return
    crashFlushed.current = true
    void flushPriorCrash(() => getSessionToken())
  }, [isLoaded, isSignedIn])

  if (!ready) return <HearthSplash phase={{ kind: 'connecting' }} onReady={hideOsSplash} />

  // The provider mounts in both auth states: routed screens render before the
  // sign-in redirect lands (and linger through sign-out), and they call
  // useConnection. The provider itself waits for a signed-in user to connect.
  // The splash gate only wraps the signed-in state, so the /sign-in screen
  // isn't covered by a connect overlay.
  return (
    <ConnectionProvider>
      <BackupRestoreWatcher />
      {gatedSignedIn ? <ConnectionGate>{children}</ConnectionGate> : children}
    </ConnectionProvider>
  )
}

/**
 * Keeps the hearth splash layered over the app until the server connection is
 * ready. On failure it turns the splash into an error screen; "Manage servers"
 * dismisses the overlay so the settings route underneath is reachable, and any
 * later retry or arrival at `ready` re-syncs. The Stack always stays mounted so
 * routing (settings, sign-in) keeps working behind the overlay.
 */
function ConnectionGate({ children }: { children: React.ReactNode }) {
  const {
    status,
    retry,
    connectTo,
    redeemInvite,
    enterOffline,
    canGoOffline,
    connectionLost,
    backOnline,
  } = useConnection()
  // Clear the stored session too: sign-out must work with the auth service
  // unreachable, or a user on a dead network is stuck signed in.
  const signOut = useCallback(async () => {
    try {
      await authClient.signOut()
    } finally {
      // Also end the OS-level Google session, or the next sign-in silently
      // re-uses this account and never offers the picker. See
      // signOutOfGoogleNatively.
      await signOutOfGoogleNatively()
      await clearCachedSession()
    }
  }, [])
  const router = useRouter()
  // Lets the user step out to the servers screen while still not connected.
  const [peekingServers, setPeekingServers] = useState(false)

  // The moment the app is fully connected, check whether the user has just hit
  // their yearly reading goal and, if so, greet them with the celebration. Runs
  // once per connect (guard resets when we leave `ready`); the check self-gates
  // on the already-celebrated flag so a reconnect won't re-fire it.
  useLiveProgress(status.phase === 'ready')
  const goalChecked = useRef(false)
  useEffect(() => {
    if (status.phase === 'ready') {
      if (!goalChecked.current) {
        goalChecked.current = true
        void checkGoalCelebration()
      }
    } else {
      goalChecked.current = false
    }
  }, [status.phase])

  const handleLogout = useCallback(async () => {
    clearTrack()
    clearAutoSession()
    stopQueueSync()
    stopClubSync()
    clearSubscriptions()
    resetPushRegistration()
    void unregisterBackgroundFlush()
    await clearSession()
    await signOut()
    router.replace('/sign-in')
  }, [signOut, router])

  // Offline mode lets the user in (downloaded books only), so the splash lifts
  // just like `ready`; a persistent banner marks the degraded state instead.
  const covered = status.phase !== 'ready' && status.phase !== 'offline' && !peekingServers

  // Finish the startup trace the moment the launch reaches a terminal state.
  //
  // That's NOT only "the loader stopped covering the screen": `no-servers` and
  // `error` keep the splash up on purpose, but they are finished launches that
  // are now WAITING ON THE USER (type an invite code, tap Retry / Log out). They
  // used to leave the watchdog armed, so a user with no server invite - sitting
  // on the "Enter your invite code" screen exactly as intended - got reported as
  // a 45s "startup stall". That's a false alarm that buries real hangs.
  //
  // Idempotent, so a later reconnect flip won't reopen it.
  // Terminal phases: either the app is usable (ready / offline, splash lifted) or
  // the launch has stopped and is waiting on the user. Only `connecting` is a
  // launch still in progress.
  const settled = !covered || status.phase !== 'connecting'
  useEffect(() => {
    // The outcome IS the phase - `ready` and `offline` both lift the splash, the
    // rest are user-actionable stops.
    if (settled) finishStartupTrace(status.phase)
  }, [settled, status.phase])

  const phase: SplashPhase =
    status.phase === 'connecting'
      ? {
          kind: 'connecting',
          attempt: status.attempt,
          maxAttempts: status.maxAttempts,
          issue: status.issue,
        }
      : status.phase === 'no-servers'
        ? { kind: 'no-servers' }
        : status.phase === 'error'
          ? { kind: 'error', message: status.message, details: status.details }
          : status.phase === 'select-server'
            ? { kind: 'select-server', servers: status.servers }
            : { kind: 'connecting' }

  return (
    <View style={styles.gateRoot}>
      {children}
      {status.phase === 'offline' ? (
        <OfflineBanner onRetry={retry} reason={status.reason} backOnline={backOnline} />
      ) : connectionLost ? (
        <OfflineBanner onRetry={retry} reason={CONNECTION_LOST_REASON} />
      ) : null}
      {covered ? (
        <View style={StyleSheet.absoluteFill}>
          <HearthSplash
            phase={phase}
            onReady={hideOsSplash}
            actions={{
              onRetry: () => {
                setPeekingServers(false)
                retry()
              },
              onManageServers: () => {
                setPeekingServers(true)
                router.push('/settings/servers')
              },
              onLogout: handleLogout,
              onSelectServer: (s) => connectTo(s),
              onSubmitInviteCode: redeemInvite,
              // Only offered when there are downloads to land in - otherwise
              // "offline mode" is an empty library, which is not an escape.
              onEnterOffline: canGoOffline ? enterOffline : undefined,
            }}
          />
        </View>
      ) : null}
    </View>
  )
}

// The routed stack, under the ThemeProvider so its background tracks the theme.
function ThemedStack() {
  const colors = useColors()
  const reduced = useReducedMotion()
  return (
    <Stack
      screenOptions={{
        headerShown: false,
        contentStyle: { backgroundColor: colors.scaffold },
        // One motion grammar for every push: fade + upward settle, identical on
        // iOS and Android. Reduce Motion drops the displacement, fade only.
        animation: reduced ? 'fade' : 'fade_from_bottom',
      }}
    >
      {/* The player is a persistent destination, not a dismissible sheet, so it
          enters with the same standard lift as every other push (no sheet-style
          slide that would falsely promise swipe-to-dismiss).

          `fullScreenGestureEnabled` stays off everywhere: a swipe anywhere on
          the surface must not throw the listener out of the player by accident.

          The narrow LEFT-EDGE gesture is a different thing, and on iOS it stays
          on. It is the system-wide way back on that platform - iPhone has no
          hardware Back to fall back on, so disabling it left the on-screen
          control as the only exit and the reflex every iPhone user has silently
          did nothing. Android keeps it off: predictive Back already covers the
          exit there, and the edge swipe would only duplicate it. */}
      <Stack.Screen
        name="player"
        options={{
          gestureEnabled: Platform.OS === 'ios',
          fullScreenGestureEnabled: false,
        }}
      />
      {/* No swipe-back and no header: this is a gate, and the only way past it
          is to pick a handle. Backing out would land on the tabs with the
          account still publishing the person's real name, which is the exact
          thing the screen exists to prevent. */}
      <Stack.Screen
        name="choose-username"
        options={{ gestureEnabled: false, headerShown: false }}
      />
    </Stack>
  )
}

// Status-bar icons flip to dark glyphs on the light theme, light glyphs otherwise.
function ThemedStatusBar() {
  const { name } = useTheme()
  return <StatusBar style={name === 'light' ? 'dark' : 'light'} />
}

export default Sentry.wrap(function RootLayout() {
  // Handle a warm tap / reply on a club-note notification while the app is
  // foreground (the cold-start + background paths are wired in index.js).
  useEffect(() => mountNoteForegroundHandler(), [])

  // Release-notification foreground presentation + tap routing (opens the
  // upcoming-book page). Self-guards when the native module is absent.
  useEffect(() => mountPushHandlers(), [])

  // Drive the crash-log clean-shutdown sentinel off app foreground/background.
  // Auth-independent, so it lives here rather than inside AuthGate.
  useEffect(() => mountCrashLifecycle(), [])

  // Anonymous install heartbeat to the public community stats. Auth-independent
  // and self-throttled (weekly); no-ops when the user has opted out. See
  // lib/heartbeat.ts.
  useEffect(() => mountHeartbeat(), [])

  // Update prompts: Play's native in-app update sheet on Android, a control-
  // plane version check (toast / forced alert) on iOS. Checks at launch and on
  // each return to foreground; no-ops in dev builds.
  useEffect(() => mountUpdateCheck(), [])

  // Lock/unlock + playhead tracing for the progress-reset and session-
  // fragmentation reports. Read-only; writes breadcrumbs the feedback form
  // uploads. See player/lifecycleTrace.ts.
  useEffect(() => mountLifecycleTrace(), [])

  // Fonts are embedded natively at build time via the expo-font config plugin
  // (see app.config.js), so they are available synchronously at launch - no
  // async load gate needed. The hearth splash calls SplashScreen.hideAsync
  // itself once it has painted its first frame.
  return (
    // The auth client is a module singleton (src/auth/client.ts) - there is no
    // provider component to mount, so the tree starts at the gesture root.
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <ThemeProvider>
          <BottomSheetModalProvider>
            <ThemedStatusBar />
            {/* Catches render errors from any screen. Without it, a throw
                  during render unmounts the tree to a blank white screen and can
                  reach Sentry as NOTHING - React catches it, so the global
                  handler never sees it (HS-MOBILEAPP-13, which took an adb
                  logcat session to find). Inside ThemeProvider so the fallback
                  can use app primitives; outside AuthGate so a failure in the
                  auth/connection tree is caught too. */}
            <ErrorBoundary label="root">
              <AuthGate>
                <AppBlurTargetProvider>
                  <ThemedStack />
                  {/* Keep the floating mini player outside each screen's native
                      blur target, while sharing that target through this provider. */}
                  <MiniPlayerDock />
                </AppBlurTargetProvider>
                {/* The More bubble. Mounted after the dock so it covers the
                    mini player, which is a root sibling and would otherwise
                    paint over it. */}
                <MoreMenuHost />
                {/* Note-pop toasts fired by the club watcher (notePops.ts). */}
                <PopToast />
                {/* Single app-wide confirmation toast, positioned in the
                    mini-player band above all screens. */}
                <ToastHost />
                {/* Full-screen reading-goal celebration, fired on the first app
                    open after the yearly goal is reached. */}
                <GoalCelebrationHost />
                {/* "Sign in faster next time": offers to save a passkey on
                    this phone once, right after a sign-in that used something
                    else. See src/auth/passkeyOffer.ts for when. */}
                <PasskeyOfferHost />
              </AuthGate>
            </ErrorBoundary>
            {/* Persistent audio engine - mounted once, never unmounted.
                  Deliberately OUTSIDE the error boundary: a UI render error must
                  not tear down in-flight playback, and this renders no visible
                  tree of its own to fail. */}
            <PlayerHost />
            {/* "When did you finish this?" prompt raised by mark-finished
                  actions app-wide, so backdated completions land in the right
                  stats bucket. */}
            <FinishDateHost />
            {/* Debug: force-show the boot splash (from Diagnostics), tap to
                  dismiss. Renders nothing unless forced. */}
            <ForcedSplashHost />
          </BottomSheetModalProvider>
        </ThemeProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  )
})

const styles = StyleSheet.create({
  gateRoot: { flex: 1 },
})
