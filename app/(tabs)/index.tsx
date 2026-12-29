import { YearReview } from '@/yearReview/YearReview'
import { useAuth } from '@/auth/useAuth'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  BackHandler,
  FlatList,
  ImageBackground,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
} from 'react-native'
import Animated, { FadeIn, FadeInDown } from 'react-native-reanimated'
import { LinearGradient } from 'expo-linear-gradient'
import { useRouter } from 'expo-router'
import type {
  ABSLibraryItem,
  ABSShelf,
  ABSSeries,
  HomeSectionId,
  HSListeningStats,
} from '@hearthshelf/core'
import {
  coverHue,
  formatDuration,
  buildDiscoverShelves,
  rankDiscoverShelves,
  continueSeriesShelf,
  ignoredItemIds,
  GENERAL_REC_SECTIONS,
  isGeneratedRecShelf,
  queueLengthLabel,
} from '@hearthshelf/core'
import { setSessionExpiredHandler } from '@/api/controlPlane'
import { breadcrumb } from '@/lib/crashLog'
import { registerLaunch } from '@/lib/whatsNew'
import { WhatsNew } from '@/ui/WhatsNew'
import { NotificationBell } from '@/notifications/NotificationBell'
import { clearSession } from '@/api/session'
import { clearAudibleCache } from '@/api/absAudible'
import { clearSubscriptions } from '@/player/subscriptions'
import { resetPushRegistration } from '@/player/pushRegister'
import { useConnection } from '@/api/ConnectionProvider'
import {
  clearTrack,
  getState,
  subscribe,
  togglePlay,
  jumpBy,
  requestSeek,
  currentChapter,
} from '@/player/store'
import { getSettingsState, subscribeSettings, COVER_ASPECT_RATIO } from '@/store/settings'
import { clearAutoSession, setAutoDiscover } from '@/player/autoBridge'
import { stopQueueSync } from '@/player/queueSync'
import {
  coverUrl,
  getAllLibraryItems,
  getHSStats,
  getItemsInProgress,
  getLibraries,
  getLibrarySeries,
  getPersonalized,
  itemAuthor,
  itemTitle,
} from '@/api/abs'
import { seedWidgetFromHero } from '@/player/widgetNowPlaying'
import { getProgressState, subscribeProgress, refreshProgress } from '@/store/progress'
import { getLibraryEditVersion, subscribeLibraryEdits } from '@/store/libraryEdits'
import { playItemById } from '@/player/playback'
import {
  setAutoDownloadContinueListening,
  getDownloadsState,
  subscribeDownloads,
  refreshAllDownloadMetadata,
  offlinePlayBlockedMessage,
} from '@/player/downloads'
import { catalogHomeShelves } from '@/player/offlineCatalog'
import { isOfflineMode } from '@/player/syncState'
import { publishHomeShelves } from '@/store/homeShelves'
import { AppText, Cover, Screen, SectionHeader, Touchable, icons } from '@/ui/primitives'
import { EmptyState, ErrorState, Skeleton, SkeletonRow, SkeletonTile } from '@/ui/states'
import { Icon, type IconName } from '@/ui/icons'
import { DUR } from '@/ui/motion'
import { onTabReselect } from '@/ui/tabReselect'
import { SkipButton } from '@/player/SkipButton'
import {
  BookActionsSheet,
  type BookActionsHandle,
  type BookActionsSource,
} from '@/ui/BookActionsSheet'
import { BookTile } from '@/ui/BookTile'
import { EbookBadge } from '@/ui/EbookBadge'
import { getServerQueue } from '@/api/queue'
import {
  setQueueItems,
  setQueueManual,
  getQueueState,
  subscribeQueue,
  QUEUE_MODES,
} from '@/player/queue'
import { QueueSheet } from '@/player/QueueSheet'
import type { SheetHandle } from '@/player/sheets'
import {
  hydrateDismissals,
  subscribeDismissals,
  getDismissalsState,
  isItemDismissed,
  isSeriesDismissed,
} from '@/store/dismissals'
import { HomeClubShelf } from '@/social/HomeClubShelf'
import { HomeSectionsEditor } from '@/ui/HomeSectionsEditor'
import { ReleaseCountdownBanner } from '@/ui/ReleaseCountdownBanner'
import { Toast, useToast } from '@/ui/Toast'
import { useBackHandler, useSheetBackHandler } from '@/ui/useBackHandler'
import { haptics } from '@/ui/haptics'
import { ShareBookSheet, type ShareBookHandle } from '@/ui/ShareBookSheet'
import { radius, spacing, type Palette } from '@/ui/theme'
import { useContentInset } from '@/ui/useContentInset'
import { useColors, useTheme } from '@/ui/ThemeProvider'
import {
  adaptiveContentMaxWidth,
  adaptiveGridColumns,
  adaptiveGridTileWidth,
  adaptiveShelfTileWidth,
} from '@/ui/responsive'

// A Home shelf: ABS's shape plus optional dismiss context. `source` picks the
// long-press actions; `seriesByItemId` maps a Continue-Series tile (rendered as
// its next book) to the series it stands for, so "Hide this series" dismisses
// the right series id. `icon` is the shelf's declared leading icon - no
// label-string guessing. `section` is which arrangeable Home band this shelf
// belongs to; several taste-derived shelves share the 'recommended-picks'
// section and render as a group wherever the user placed it.
type HomeShelf = ABSShelf & {
  source?: BookActionsSource
  seriesByItemId?: Record<string, { id: string; name: string }>
  icon?: IconName
  section: HomeSectionId
}

// Book shelves only, in the shape the pushed /shelf/[key] screen reads.
function toPublishedShelves(shelves: HomeShelf[]) {
  return shelves.flatMap((s) =>
    s.type === 'book'
      ? [
          {
            id: s.id,
            label: s.label,
            entities: s.entities,
            source: s.source,
            seriesByItemId: s.seriesByItemId,
          },
        ]
      : [],
  )
}

export default function HomeScreen() {
  const styles = useStyles()
  const colors = useColors()
  const { signOut, user } = useAuth()
  const firstName = user?.firstName ?? null
  const { nowPlaying, isPlaying, position } = useSyncExternalStore(subscribe, getState)
  const router = useRouter()
  // The root gate overlays the splash until connected, but the tabs (this screen
  // included) mount underneath from app start - so Home must wait for the
  // connection to be `ready` before loading, or getItemsInProgress() throws
  // not_connected. `loading` then covers just the first content fetch.
  const { status, serverName, retry } = useConnection()
  const connected = status.phase === 'ready'
  const offline = status.phase === 'offline'
  const contentInset = useContentInset()
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [inProgress, setInProgress] = useState<ABSLibraryItem[]>([])
  const [shelves, setShelves] = useState<HomeShelf[]>([])
  const [stats, setStats] = useState<HSListeningStats | null>(null)
  const [libraryName, setLibraryName] = useState<string | null>(null)
  // Shared per-item progress; mark-finished anywhere updates tiles here live.
  const progressById = useSyncExternalStore(subscribeProgress, getProgressState).byId
  // Dismissals gate the hero and Continue Listening the same way they gate the
  // shelf rows below. Subscribed here so hiding a book (including via "Reset
  // progress") drops it from the hero immediately, without a relaunch.
  useSyncExternalStore(subscribeDismissals, getDismissalsState)
  // Re-apply the finished + dismissed filters against the live stores so a book
  // that reaches 100% - or that gets hidden/reset - while Home is open drops out
  // of the hero and Continue Listening immediately, without waiting for the next
  // items-in-progress fetch. Hoisted above shelvesBySection because that memo
  // needs the hero's id to suppress a duplicate row.
  const visibleInProgress = useMemo(
    () =>
      inProgress.filter(
        (it) => progressById.get(it.id)?.isFinished !== true && !isItemDismissed(it.id),
      ),
    [inProgress, progressById],
  )
  const hero = visibleInProgress[0]
  const heroId = hero?.id
  const playingId = nowPlaying?.itemId
  const playingItem = useMemo(() => {
    if (!playingId) return undefined
    const books = [inProgress, ...shelves.map((s) => (s.type === 'book' ? s.entities : []))]
    return books.flat().find((it) => it.id === playingId)
  }, [playingId, inProgress, shelves])
  // Mirror the hero into the home-screen widget while the player is empty, so
  // the widget shows the book the listener is actually mid-way through rather
  // than "Your hearth is ready". No-ops once a book is loaded - the player owns
  // the record from then on.
  useEffect(() => {
    if (!hero) return
    const saved = progressById.get(hero.id)
    seedWidgetFromHero({
      itemId: hero.id,
      title: hero.media.metadata.title ?? 'Untitled',
      author: hero.media.metadata.authorName ?? '',
      position: saved?.currentTime ?? 0,
      duration: saved?.duration ?? (hero.media as { duration?: number }).duration ?? 0,
    })
  }, [hero, progressById])
  // The user's Home arrangement drives which bands render and in what order.
  const { homeSections } = useSyncExternalStore(subscribeSettings, getSettingsState)
  // Edit mode replaces the shelves with draggable section headers (covers off).
  const [editing, setEditing] = useState(false)
  const enterEdit = useCallback(() => {
    haptics.longPress()
    setEditing(true)
  }, [])
  // "What's new" chip: armed for two cold launches after the app version
  // changes (src/lib/whatsNew.ts). Counted once on mount, not per render.
  const [showWhatsNew, setShowWhatsNew] = useState(false)
  useEffect(() => {
    let alive = true
    void registerLaunch().then((show) => {
      if (alive && show) setShowWhatsNew(true)
    })
    return () => {
      alive = false
    }
  }, [])
  // Book shelves keyed by the section they belong to, so the arrangement walk
  // can render a whole section's rows at its chosen position in one step.
  //
  // Continue Listening drops out entirely when the hero is the only book it
  // would show. The hero already IS "resume the last book you were on", so a
  // one-tile row underneath it is the same cover twice, and a full-width shelf
  // header plus a lone tile leaves a band of dead space. Two books or more and
  // the row earns its place again.
  //
  // Matched by id against the hero rather than by counting tiles: the hero comes
  // from getItemsInProgress() and this shelf from ABS's getPersonalized(), two
  // endpoints that normally agree but need not. Counting would hide a genuine
  // second book on the day they disagree; matching ids only ever hides a
  // duplicate.
  const shelvesBySection = useMemo(() => {
    const map = new Map<HomeSectionId, HomeShelf[]>()
    for (const s of shelves) {
      const isHeroDuplicate =
        s.section === 'continue-listening' &&
        s.type === 'book' &&
        heroId !== undefined &&
        s.entities.length === 1 &&
        s.entities[0]?.id === heroId
      if (isHeroDuplicate) continue
      const arr = map.get(s.section)
      if (arr) arr.push(s)
      else map.set(s.section, [s])
    }
    return map
  }, [shelves, heroId])
  const { message: toast, show: showToast } = useToast()
  const actionsRef = useRef<BookActionsHandle>(null)
  const shareRef = useRef<ShareBookHandle>(null)
  const queueSheetRef = useRef<SheetHandle>(null)
  const scrollRef = useRef<ScrollView>(null)
  // Re-tapping the Home tab while already on it scrolls back to the top.
  useEffect(
    () => onTabReselect('index', () => scrollRef.current?.scrollTo({ y: 0, animated: true })),
    [],
  )
  const lastPlaybackItemRef = useRef<string | null>(null)
  const lastPlaybackPlayingRef = useRef<boolean | null>(null)
  const playbackRefreshRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Books just marked finished here. A silent reload's items-in-progress can lag
  // ABS's own propagation and re-surface them in Continue, so filter them out
  // until a later fetch legitimately drops them. Held in a ref so loadHome's
  // identity stays stable.
  const justFinishedRef = useRef<Set<string>>(new Set())

  // Home is the back-stack root: the first hardware back arms a 2s window and
  // shows a hint; a second back within it exits the app. Prevents an accidental
  // single press from dropping the user out.
  const exitArmedRef = useRef(false)
  const exitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useBackHandler(
    useCallback(() => {
      // Back leaves edit mode first - it's a mode on Home, not a screen to exit
      // the app from.
      if (editing) {
        setEditing(false)
        return true
      }
      if (exitArmedRef.current) {
        if (exitTimerRef.current) clearTimeout(exitTimerRef.current)
        BackHandler.exitApp()
        return true
      }
      exitArmedRef.current = true
      showToast('Press back again to exit')
      exitTimerRef.current = setTimeout(() => {
        exitArmedRef.current = false
      }, 2000)
      return true
    }, [showToast, editing]),
  )
  // Close any open sheet before the exit-arm logic above (registered after it so
  // it fires first; swallows the press only when a sheet was open).
  useSheetBackHandler()
  useEffect(
    () => () => {
      if (exitTimerRef.current) clearTimeout(exitTimerRef.current)
    },
    [],
  )

  const handleSignOut = useCallback(
    async (reason?: 'expired') => {
      // An 'expired' sign-out is involuntary and takes the loaded book with it
      // (clearTrack below), so record it: to the listener this presents as
      // "it logged me out and reset my place", with no other trace that it
      // happened. See the 401 crumbs in controlPlane for the cause side.
      breadcrumb('auth', `signing out (${reason ?? 'user'}); clearing the player`)
      clearTrack()
      clearAutoSession()
      stopQueueSync()
      clearAudibleCache()
      clearSubscriptions()
      resetPushRegistration()
      await clearSession()
      await signOut()
      router.replace(reason ? `/sign-in?reason=${reason}` : '/sign-in')
    },
    [signOut, router],
  )

  const loadHome = useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setLoading(true)
    // Dismissals gate both the in-progress filter below and the Continue-*
    // shelves, so they have to land before anything is derived from them - on a
    // cold load the cache is empty and a hidden book would flash into the hero.
    // Best-effort: a failure keeps whatever cache we already have.
    await hydrateDismissals().catch(() => {})
    const progress = await getItemsInProgress()
    // Drop books we just finished locally if the server hasn't caught up yet; once
    // items-in-progress stops returning them, they're gone from this set too.
    const stillPresent = new Set(progress.map((it) => it.id))
    for (const id of justFinishedRef.current)
      if (!stillPresent.has(id)) justFinishedRef.current.delete(id)
    // Drop books that are finished (100%) - ABS keeps returning a naturally
    // finished book in items-in-progress, which otherwise pins it as the hero
    // with "Resume". The shared progress store is the source of truth for
    // finished state; the render-time derivation below re-applies this against
    // live progress so a book finishing while Home is open falls off too.
    // Dismissed books are also dropped: "Reset progress" from a Continue tile
    // hides the book but leaves it at position 0, which ABS still reports as
    // in-progress - without this the silent reload puts it straight back.
    const finished = getProgressState().byId
    const visibleProgress = progress.filter(
      (it) =>
        !justFinishedRef.current.has(it.id) &&
        finished.get(it.id)?.isFinished !== true &&
        !isItemDismissed(it.id),
    )
    setInProgress(visibleProgress)
    setAutoDownloadContinueListening(
      visibleProgress.map((it) => ({
        itemId: it.id,
        title: itemTitle(it),
        author: itemAuthor(it),
      })),
    )

    // The hero's progress bar and the shelf tiles' finished marks read the
    // shared progress store; refresh it alongside the rest of Home. Awaited here
    // so the taste engine below sees fresh finished/started state.
    await refreshProgress().catch(() => {})

    // Stats strip is best-effort - a stats failure shouldn't block the rest of
    // Home from loading. Same getHSStats() the Stats tab reads, so the two never
    // disagree.
    getHSStats()
      .then(setStats)
      .catch(() => setStats(null))

    // Home shelves = ABS's own-progress/own-library rows (Continue Listening,
    // Recently Added) KEPT, but its recommendation rows (discover, listen-again)
    // dropped and replaced with HearthShelf's OWN taste engine. ABS's discover
    // feed mixes in other household members' books; ours is built from this
    // user's library + listening history. The engine is deterministic and offline
    // so it always produces rows - content on first run, no QuestGiver needed.
    const libs = await getLibraries()
    const firstBookLib = libs.find((l) => l.mediaType === 'book') ?? libs[0]
    setLibraryName(firstBookLib?.name ?? null)
    if (firstBookLib) {
      // Taste-engine recommendation shelves from the full library (limit=0 so
      // genres/narrator survive). Best-effort: a fetch failure just skips them.
      let recShelves: HomeShelf[] = []
      let carShelves: { id: string; label: string; items: ABSLibraryItem[] }[] = []
      // Books in series the listener ignored. The taste engine sees only the
      // minified item shape (a seriesName string, no series id), so resolve the
      // set here off /series and hand it down. Best-effort: if the series call
      // fails, nothing is filtered rather than the shelves failing to build.
      let ignoredIds: ReadonlySet<string> = new Set()
      try {
        if (getDismissalsState().seriesIds.length) {
          ignoredIds = ignoredItemIds(await getLibrarySeries(firstBookLib.id), {
            ...getDismissalsState(),
            itemIds: [],
          })
        }
      } catch {
        // Leave the set empty - suggestions are unfiltered, not broken.
      }
      try {
        const items = await getAllLibraryItems(firstBookLib.id)
        const progressMap = new Map(getProgressState().byId)
        const { shelves: baseShelves } = buildDiscoverShelves(items, progressMap, ignoredIds)
        const byId = new Map(items.map((it) => [it.id, it] as const))
        const ranked = rankDiscoverShelves(baseShelves, byId, { ignoredIds })
        // Fixed-id rec shelves ('recommended', 'series-next', 'recent',
        // 'questgiver') each map to their own arrangeable section. The rest are
        // taste-derived (genre/author/narrator/cold): they share the
        // 'recommended-picks' section and are capped by homeRecShelfCount, so a
        // listener decides how much of Home the engine gets to fill.
        const recCap = getSettingsState().homeRecShelfCount
        let generated = 0
        recShelves = []
        for (const s of ranked) {
          const section = GENERAL_REC_SECTIONS[s.id]
          if (isGeneratedRecShelf(s.id)) {
            if (generated >= recCap) continue
            generated++
          }
          recShelves.push({
            id: s.id,
            label: s.label,
            type: 'book',
            entities: s.items,
            icon: icons.sparkle,
            section: section ?? 'recommended-picks',
          })
        }
        // The car browses the full ranked feed - the Home cap is a Home layout
        // choice, not a statement about what the engine found.
        carShelves = ranked.map((s) => ({ id: s.id, label: s.label, items: s.items }))
      } catch {
        recShelves = []
      }

      // ABS's own-progress rows to keep: what the listener is mid-way through
      // ("continue-listening") and the next book in a series they've started
      // ("continue-series") lead; "recently-added" trails. ABS's recommendation /
      // finished rows ("discover", "listen-again") are dropped - the taste engine
      // replaces them. All three kept shelves are type 'book' in ABS.
      // Continue-Listening comes from ABS's personalized feed (books in
      // progress). Continue-Series is built from @hearthshelf/core's shelf
      // builder off the /series endpoint instead of ABS's own continue-series
      // row - that's the ONLY way each tile carries a real series id, which the
      // "Hide this series" dismiss action needs. Both are the same sources the
      // Auto queue draws from, so the shelves expose what the rules will queue.
      const continueShelves: HomeShelf[] = []
      let addedShelf: HomeShelf | null = null
      const finished = getProgressState().byId
      try {
        const personalized = await getPersonalized(firstBookLib.id)
        for (const s of personalized) {
          if (s.type !== 'book' || s.entities.length === 0) continue
          if (s.id === 'continue-listening') {
            const entities = s.entities.filter((e) => finished.get(e.id)?.isFinished !== true)
            if (entities.length)
              continueShelves.push({
                ...s,
                source: 'listening',
                entities,
                icon: icons.recent,
                section: 'continue-listening',
              })
          } else if (s.id === 'recently-added') {
            addedShelf = { ...s, icon: icons.add, section: 'recently-added' }
          }
        }
      } catch {
        // Personalized is best-effort; the taste engine still carries Home.
      }

      // Build Continue-Series from core (series id per tile).
      try {
        const allSeries = await getLibrarySeries(firstBookLib.id)
        const d = getDismissalsState()
        const csEntries = continueSeriesShelf(allSeries, getProgressState().byId, {
          seriesIds: d.seriesIds,
          itemIds: d.itemIds,
        })
        if (csEntries.length) {
          const seriesByItemId: Record<string, { id: string; name: string }> = {}
          for (const e of csEntries)
            seriesByItemId[e.nextBook.id] = { id: e.series.id, name: e.series.name }
          continueShelves.push({
            id: 'continue-series',
            label: 'Continue Series',
            type: 'book',
            entities: csEntries.map((e) => e.nextBook),
            source: 'series',
            seriesByItemId,
            icon: icons.book,
            section: 'continue-series',
          })
        }
      } catch {
        // Series fetch best-effort; Continue-Listening + taste engine still show.
      }

      // Order: Continue rows -> taste-engine recommendations -> Recently Added.
      // Continue leads because it's what the listener is most likely to resume;
      // the hero already spotlights the single top in-progress book.
      const bookShelves: HomeShelf[] = [
        ...continueShelves,
        ...recShelves,
        ...(addedShelf ? [addedShelf] : []),
      ]
      setShelves(bookShelves)
      // Expose the shelves to the pushed /shelf/[key] See-all screen.
      publishHomeShelves(toPublishedShelves(bookShelves))

      // Publish the taste-engine recommendation shelves as the car's Discover
      // feed (the car can't run the engine itself, so it browses this snapshot).
      // Because the engine works offline/first-run, the car is populated even
      // before the user ever opens Discover or QuestGiver.
      setAutoDiscover(
        carShelves.map((s) => ({
          id: s.id,
          label: s.label,
          items: s.items.map((it) => ({
            id: it.id,
            title: it.media.metadata.title ?? 'Untitled',
            author: it.media.metadata.authorName ?? '',
          })),
        })),
      )
    }
    setLoading(false)
  }, [])

  // Offline: build Home from downloaded books (Continue + genre categories)
  // instead of the server, so the home screen stays useful with no network.
  const loadHomeOffline = useCallback(() => {
    const { inProgress: ip, shelves: raw } = catalogHomeShelves(
      (id) => getProgressState().byId.get(id)?.progress,
    )
    // Offline shelves are all genre groupings of your downloads, so they're the
    // taste-derived block - same section, same cap, same place in the order the
    // user arranged online.
    const cap = getSettingsState().homeRecShelfCount
    const sh: HomeShelf[] = raw
      .slice(0, cap)
      .map((s) => ({ ...s, icon: icons.sparkle, section: 'recommended-picks' as const }))
    setInProgress(ip)
    setShelves(sh)
    publishHomeShelves(toPublishedShelves(sh))
    setStats(null)
    setLoading(false)
  }, [])

  // Pull-to-refresh: reload Home without the full-screen spinner takeover
  // (loadHome's silent mode), showing only the pull spinner. Offline, refresh
  // just rebuilds from the downloaded catalog.
  const onRefresh = useCallback(async () => {
    setRefreshing(true)
    try {
      if (connected) {
        // Pull-to-refresh means "make this current", so it also re-reads the
        // metadata of downloaded books - whose chapters/title/series are
        // otherwise frozen at download time. Forced, so it ignores the
        // background sweep's throttle. Runs alongside the home load rather than
        // before it, so the shelves still appear at their usual speed.
        await Promise.all([loadHome({ silent: true }), refreshAllDownloadMetadata()])
      } else loadHomeOffline()
    } finally {
      setRefreshing(false)
    }
  }, [connected, loadHome, loadHomeOffline])

  // First load (and reloads after reconnects/server switches). A failure sets
  // an error flag rendered as a designed error state - it must not masquerade
  // as an empty library.
  const loadHomeSafe = useCallback(() => {
    setLoadError(false)
    loadHome().catch(() => {
      setLoadError(true)
      setLoading(false)
    })
  }, [loadHome])

  useEffect(() => {
    // Load once the session exists (reconnects re-fire this too, e.g. after
    // switching servers from the splash's "Manage servers").
    if (connected) {
      loadHomeSafe()
    } else if (status.phase !== 'connecting') {
      // Any settled non-ready phase (offline, error, no-servers, select-server)
      // must resolve the screen off the local catalog instead of leaving the
      // skeleton spinning forever. `loading` starts true and only these two
      // loaders clear it, so a phase that ran neither used to hang Home
      // indefinitely (the exact "infinite empty loader" a dead-Wi-Fi launch
      // dropped into). `connecting` still shows the skeleton - it's genuinely
      // still working. Downloaded books stay usable regardless of why the
      // server is unreachable.
      loadHomeOffline()
    }
  }, [connected, status.phase, loadHomeSafe, loadHomeOffline])

  // A book edited or removed from its page: refresh the shelves without a skeleton.
  const libraryEditVersion = useSyncExternalStore(subscribeLibraryEdits, getLibraryEditVersion)
  const seenEditVersion = useRef(libraryEditVersion)
  useEffect(() => {
    if (seenEditVersion.current === libraryEditVersion) return
    seenEditVersion.current = libraryEditVersion
    if (connected) void loadHome({ silent: true }).catch(() => {})
  }, [libraryEditVersion, connected, loadHome])

  useEffect(() => {
    if (!connected || !nowPlaying) {
      lastPlaybackItemRef.current = nowPlaying?.itemId ?? null
      lastPlaybackPlayingRef.current = isPlaying
      return
    }

    const lastItem = lastPlaybackItemRef.current
    const lastPlaying = lastPlaybackPlayingRef.current
    const itemChanged = lastItem !== nowPlaying.itemId
    const paused = lastPlaying === true && !isPlaying

    lastPlaybackItemRef.current = nowPlaying.itemId
    lastPlaybackPlayingRef.current = isPlaying

    if (!itemChanged && !paused) return

    if (playbackRefreshRef.current) clearTimeout(playbackRefreshRef.current)
    playbackRefreshRef.current = setTimeout(
      () => {
        playbackRefreshRef.current = null
        void loadHome({ silent: true }).catch(() => {})
      },
      paused ? 900 : 500,
    )
  }, [connected, nowPlaying, isPlaying, loadHome])

  useEffect(
    () => () => {
      if (playbackRefreshRef.current) clearTimeout(playbackRefreshRef.current)
    },
    [],
  )

  // Long-press mark-finished from a home tile. Update the visible sections right
  // away (a finished book leaves Continue), then reconcile with a silent reload
  // so the shelves/hero re-derive from the server.
  const handleMarkedFinished = useCallback(
    (item: ABSLibraryItem, finished: boolean) => {
      if (finished) {
        justFinishedRef.current.add(item.id)
        setInProgress((cur) => cur.filter((it) => it.id !== item.id))
      } else {
        justFinishedRef.current.delete(item.id)
      }
      void loadHome({ silent: true }).catch(() => {})
    },
    [loadHome],
  )

  const openActions = useCallback(
    (
      item: ABSLibraryItem,
      source: BookActionsSource = 'browse',
      series?: { id: string; name: string },
    ) => {
      haptics.longPress()
      actionsRef.current?.present(
        item,
        progressById.get(item.id)?.isFinished === true,
        source,
        series,
      )
    },
    [progressById],
  )

  // After an ignore/reset: confirm, re-pull the server queue (the change moves
  // what Auto computes), and reload Home so the tile drops. Undo lives in
  // Settings > Ignored (the toast just confirms).
  const handleDismissed = useCallback(
    (label: string) => {
      showToast(`${label} - restore in Settings`)
      void getServerQueue()
        .then((q) => {
          setQueueItems(q.items, false)
          setQueueManual(q.manual, false)
        })
        .catch(() => {})
      void loadHome({ silent: true })
    },
    [showToast, loadHome],
  )

  useEffect(() => {
    setSessionExpiredHandler(() => {
      void handleSignOut('expired')
    })
    return () => setSessionExpiredHandler(null)
  }, [handleSignOut])

  // The gate guarantees a live session before Home mounts; the skeleton covers
  // the first content fetch, mirroring the real layout so content lands
  // without reflow.
  if (loading && !loadError) {
    return (
      <Screen>
        <HomeSkeleton />
      </Screen>
    )
  }

  // A failed first load gets a designed error frame with retry + a downloads
  // escape hatch - failure must not look like an empty library.
  if (loadError) {
    return (
      <Screen>
        <ErrorState
          message={
            serverName
              ? `${serverName} is not answering. Your downloads still work.`
              : 'Your server is not answering. Your downloads still work.'
          }
          onRetry={() => {
            setLoading(true)
            loadHomeSafe()
          }}
          secondaryLabel="Go to downloads"
          onSecondary={() => router.push('/settings/storage')}
        />
      </Screen>
    )
  }

  // Edit mode takes over Home: covers off, section headers become draggable
  // rows. It's the same screen, so what you arrange is what you're looking at.
  if (editing) {
    return (
      <Screen>
        <HomeSectionsEditor onDone={() => setEditing(false)} />
      </Screen>
    )
  }

  const allSectionsHidden = homeSections.every((s) => !s.on)

  return (
    <Screen>
      {/* Mounts fresh when the first load finishes, so content fades in instead
          of hard-cutting from the spinner. */}
      <Animated.ScrollView
        ref={scrollRef}
        entering={FadeIn.duration(DUR.base)}
        contentContainerStyle={{ paddingBottom: contentInset }}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={colors.accent}
            colors={[colors.accent]}
          />
        }
      >
        {offline ? (
          <View style={styles.offlineChip}>
            <Icon name={icons.cloudOff} size={16} color={colors.textMuted} />
            <AppText variant="caption" color={colors.textMuted} style={{ flex: 1 }}>
              Offline - downloaded books only
            </AppText>
            <Touchable onPress={retry} style={styles.offlineRetry}>
              <AppText variant="caption" color={colors.accent}>
                Retry
              </AppText>
            </Touchable>
          </View>
        ) : null}
        <HomeHeader
          firstName={firstName}
          libraryName={libraryName}
          onEdit={enterEdit}
          whatsNew={showWhatsNew}
        />
        {nowPlaying ? (
          <PlayerHero
            nowPlaying={nowPlaying}
            item={playingItem}
            isPlaying={isPlaying}
            position={position}
            onOpen={() => router.push('/player')}
          />
        ) : hero ? (
          <ContinueHero
            item={hero}
            progress={progressById.get(hero.id)?.progress ?? 0}
            onResume={async () => {
              try {
                // playItemById resolves the resume position itself (play session,
                // else the saved media-progress spot), so no manual seek here.
                await playItemById(hero.id)
                router.push('/player')
              } catch {
                router.push(`/item/${hero.id}?from=home`)
              }
            }}
            onLongPress={() => openActions(hero)}
          />
        ) : shelves.length > 0 ? (
          // Nothing in progress, but the server has books: the real first run.
          // The hero band is this screen's anchor, and leaving it blank is what
          // made a fresh install read as broken - the greeting sat on top of a
          // dashboard of em-dashes with no primary action anywhere. The empty
          // state below can't cover this case: the taste engine "always produces
          // rows", so shelves.length is never 0 on a server that has books.
          <StartHere onBrowse={() => router.push('/(tabs)/library')} />
        ) : null}
        <YearReview home />
        {!nowPlaying && !hero && shelves.length === 0 && offline ? (
          // Offline Home is built from downloads alone, so an empty one means
          // nothing is downloaded, not an empty server. "Browse your library"
          // would lead to the same empty list.
          <EmptyState
            icon={icons.cloudOff}
            title="No downloaded books"
            body="You're offline. Books you download show up here and play without a connection."
            cta="Try again"
            onCta={retry}
            style={{ minHeight: 420 }}
          />
        ) : !nowPlaying && !hero && shelves.length === 0 ? (
          // Genuinely empty server (no books at all). Distinct from the first-run
          // case above, which has books but no listening history yet.
          <EmptyState
            title="Your hearth is ready"
            body={"Pick a book and it'll be waiting here, right where you left it."}
            cta="Browse your library"
            onCta={() => router.push('/(tabs)/library')}
            style={{ minHeight: 420 }}
          />
        ) : allSectionsHidden ? (
          // The user hid every band. Say so plainly with a way straight back to
          // arrange mode, so a bare Home reads as a choice, not a failure.
          <EmptyState
            title="Every section is hidden"
            body="Your home screen is empty because all of its sections are turned off."
            cta="Arrange your home"
            onCta={enterEdit}
            style={{ minHeight: 320 }}
          />
        ) : (
          // Render the bands in the order the user arranged, skipping hidden
          // ones. Book shelves are grouped by the section they belong to, so
          // every taste-derived row travels with the 'recommended-picks' block.
          homeSections.map((sec) => {
            if (!sec.on) return null
            switch (sec.id) {
              case 'dashboard':
                return (
                  <DashboardRow
                    key={sec.id}
                    stats={stats}
                    onOpenQueue={() => queueSheetRef.current?.present()}
                  />
                )
              case 'release-countdown':
                return <ReleaseCountdownBanner key={sec.id} />
              case 'book-club':
                return <HomeClubShelf key={sec.id} />
              default:
                return shelvesBySection
                  .get(sec.id)
                  ?.map((shelf) => (
                    <Shelf
                      key={shelf.id}
                      shelf={shelf}
                      onLongPressItem={openActions}
                      onEdit={enterEdit}
                    />
                  ))
            }
          })
        )}
      </Animated.ScrollView>

      <BookActionsSheet
        ref={actionsRef}
        onMarkedFinished={handleMarkedFinished}
        onDismissed={handleDismissed}
        onToast={showToast}
        onShare={(book) => shareRef.current?.present(book)}
      />
      <ShareBookSheet ref={shareRef} onError={showToast} />
      <QueueSheet
        ref={queueSheetRef}
        onJump={async (itemId) => {
          const saved = getProgressState().byId.get(itemId)
          try {
            await playItemById(itemId)
          } catch {
            showToast(
              isOfflineMode()
                ? offlinePlayBlockedMessage(itemId)
                : "Couldn't start that book. Try again in a moment.",
            )
            return
          }
          if (!saved?.isFinished && (saved?.currentTime ?? 0) > 0) requestSeek(saved!.currentTime)
          router.push('/player')
        }}
      />
      <Toast message={toast} />
    </Screen>
  )
}

/**
 * Skeleton loading layout mirroring the real Home structure (header, hero
 * band, dashboard row, one shelf) so content lands without reflow.
 */
function HomeSkeleton() {
  const styles = useStyles()
  const { width } = useWindowDimensions()
  const tileWidth = adaptiveShelfTileWidth(width)
  return (
    <View>
      <View style={styles.header}>
        <View style={{ flex: 1, gap: 6 }}>
          <SkeletonRow width="45%" height={13} />
          <SkeletonRow width="30%" height={10} />
        </View>
        <Skeleton width={38} height={38} radius={19} />
        <Skeleton width={38} height={38} radius={19} />
      </View>
      <View style={styles.heroWrap}>
        <Skeleton height={190} radius={20} />
      </View>
      <View style={styles.dashRow}>
        <Skeleton height={96} radius={radius.card} style={{ flex: 1.2 }} />
        <Skeleton height={96} radius={radius.card} style={{ flex: 1 }} />
      </View>
      <View style={{ paddingHorizontal: spacing.lg, marginTop: spacing.xl }}>
        <SkeletonRow width="55%" height={15} />
        <View style={{ flexDirection: 'row', gap: spacing.md, marginTop: spacing.md }}>
          <SkeletonTile width={tileWidth} />
          <SkeletonTile width={tileWidth} />
          <SkeletonTile width={tileWidth} />
        </View>
      </View>
    </View>
  )
}

/**
 * Header utility row above the hero: time-of-day greeting with the active
 * server/library context under it (tap opens the server switcher), plus Arrange
 * (pencil - reorder/hide the sections below), Downloads (accent activity dot
 * while anything is in-flight) and Search on the right edge. Deterministic per
 * render (no Math.random in the hot path).
 */
function HomeHeader({
  firstName,
  libraryName,
  onEdit,
  whatsNew,
}: {
  firstName: string | null
  libraryName: string | null
  onEdit: () => void
  whatsNew: boolean
}) {
  const colors = useColors()
  const styles = useStyles()
  const router = useRouter()
  const { serverName } = useConnection()
  const downloads = useSyncExternalStore(subscribeDownloads, getDownloadsState)
  let downloading = false
  for (const e of downloads.byId.values()) {
    if (e.status === 'downloading' || e.status === 'queued') {
      downloading = true
      break
    }
  }
  const h = new Date().getHours()
  const partOfDay =
    h < 5 ? 'night' : h < 12 ? 'morning' : h < 17 ? 'afternoon' : h < 21 ? 'evening' : 'night'
  const hello = firstName ? `Good ${partOfDay}, ${firstName}` : `Good ${partOfDay}`
  const context = [serverName, libraryName].filter(Boolean).join(' · ')
  return (
    <View style={styles.header}>
      {/* The greeting is a link to the server picker, but it reads as a plain
          heading - so a screen reader heard "Good evening, Jeremy" and nothing
          about where tapping it goes. */}
      <Touchable
        onPress={() => router.push('/settings/servers')}
        accessibilityRole="button"
        accessibilityLabel={
          context ? `${hello}. Connected to ${context}. Switch server` : `${hello}. Switch server`
        }
        style={{ flex: 1, minWidth: 0 }}
      >
        <AppText variant="label" numberOfLines={1}>
          {hello}
        </AppText>
        {context ? (
          <AppText variant="caption" color={colors.textMuted} numberOfLines={1}>
            {context}
          </AppText>
        ) : null}
      </Touchable>
      <View style={styles.headerBtns}>
        <NotificationBell style={styles.headerBtn} />
        <WhatsNew chipVisible={whatsNew} />
        <Touchable
          onPress={onEdit}
          style={styles.headerBtn}
          accessibilityLabel="Arrange your home screen"
        >
          <Icon name={icons.edit} size={19} color={colors.text} />
        </Touchable>
        {/* Only while something is actually transferring. Idle download
            management lives in Settings > Storage, so a permanent icon here
            spent a header slot on a screen you rarely need - and the header
            row had grown crowded enough that the icons stopped reading as
            distinct actions. */}
        {downloading ? (
          <Touchable
            onPress={() => router.push('/settings/storage')}
            style={styles.headerBtn}
            accessibilityLabel="Downloads in progress"
          >
            <Icon name={icons.download} size={19} color={colors.text} />
            <View style={styles.headerDot} />
          </Touchable>
        ) : null}
        <Touchable
          onPress={() => router.push('/search?from=home')}
          style={styles.headerBtn}
          accessibilityLabel="Search your library"
        >
          <Icon name={icons.search} size={19} color={colors.text} />
        </Touchable>
      </View>
    </View>
  )
}

// Text and track colors used over the heroes' scrimmed artwork. The art is
// always dark-scrimmed regardless of theme, so these are content-anchored
// constants, not theme tokens.
const HERO_TEXT = 'rgba(255,255,255,0.98)'
const HERO_TEXT_DIM = 'rgba(255,255,255,0.78)'
const HERO_EYEBROW = 'rgba(255,255,255,0.75)'
const HERO_TRACK = 'rgba(255,255,255,0.22)'

/**
 * First-run hero: shown when the server has books but nothing is in progress.
 *
 * It occupies the hero band rather than sitting below it, because that band is
 * the screen's anchor - a blank one is what made a fresh install read as broken.
 * Deliberately quiet: no artwork (there is no book to show yet) and one obvious
 * action, matching the single-action shape the real hero has.
 */
function StartHere({ onBrowse }: { onBrowse: () => void }) {
  const colors = useColors()
  const styles = useStyles()
  const { width } = useWindowDimensions()
  const contentMaxWidth = adaptiveContentMaxWidth(width)
  return (
    <View style={styles.heroWrap}>
      <View style={[styles.startHere, { maxWidth: contentMaxWidth }]}>
        <View style={styles.heroBody}>
          <AppText variant="eyebrow" color={colors.textMuted}>
            Welcome
          </AppText>
          <AppText variant="title" style={{ marginTop: 5 }}>
            Your hearth is ready
          </AppText>
          <AppText variant="meta" color={colors.textMuted} style={{ marginTop: 3 }}>
            Start a book and it&apos;ll be waiting here, right where you left it.
          </AppText>
        </View>
        <Touchable onPress={onBrowse} style={styles.heroResume}>
          <Icon name={icons.book} size={20} color={colors.onAccent} />
          <AppText variant="label" color={colors.onAccent}>
            Browse your library
          </AppText>
        </Touchable>
      </View>
    </View>
  )
}

/**
 * Compact continue-listening hero card (~190px): the book's artwork fills a
 * rounded band with a bottom-heavy scrim; title/progress/Resume sit in the
 * thumb-friendly lower half. Tap resumes, long-press opens actions.
 */
function ContinueHero({
  item,
  progress,
  onResume,
  onLongPress,
}: {
  item: ABSLibraryItem
  progress: number
  onResume: () => void
  onLongPress: () => void
}) {
  const colors = useColors()
  const styles = useStyles()
  const { width } = useWindowDimensions()
  const contentMaxWidth = adaptiveContentMaxWidth(width)
  const pct = Math.round(Math.max(0, Math.min(1, progress)) * 100)
  const started = progress > 0
  const heroArt = coverUrl(item.id)
  const duration = (item.media as { duration?: number }).duration
  const left =
    started && duration && duration > 0 ? `${formatDuration(duration * (1 - progress))} left` : null
  return (
    <View style={styles.heroWrap}>
      <Pressable
        onPress={onResume}
        onLongPress={onLongPress}
        delayLongPress={350}
        style={[styles.heroCard, styles.heroCardShort, { maxWidth: contentMaxWidth }]}
      >
        <ImageBackground
          source={heroArt ? { uri: heroArt } : undefined}
          style={StyleSheet.absoluteFill}
          imageStyle={styles.heroBgImg}
        >
          <LinearGradient
            colors={['rgba(0,0,0,0.08)', 'rgba(15,11,8,0.62)']}
            locations={[0, 0.8]}
            style={StyleSheet.absoluteFill}
          />
        </ImageBackground>

        <EbookBadge item={item} style={styles.heroEbook} />
        <View style={styles.heroInner}>
          <View style={styles.heroBody}>
            <AppText variant="eyebrow" color={HERO_EYEBROW}>
              {started ? 'Continue' : 'Up next'}
            </AppText>
            <AppText variant="title" color={HERO_TEXT} numberOfLines={2} style={{ marginTop: 5 }}>
              {itemTitle(item)}
            </AppText>
            <AppText
              variant="meta"
              color={HERO_TEXT_DIM}
              numberOfLines={2}
              style={{ marginTop: 3 }}
            >
              {[itemAuthor(item), left].filter(Boolean).join(' · ')}
            </AppText>
          </View>

          <View style={styles.heroFoot}>
            {started && (
              <View style={styles.heroTrackRow}>
                <View style={styles.heroTrack}>
                  <View style={[styles.heroTrackFill, { width: `${pct}%` }]} />
                </View>
                <AppText variant="mono" color={HERO_TEXT_DIM}>
                  {pct}%
                </AppText>
              </View>
            )}

            <Touchable onPress={onResume} style={styles.heroResume}>
              <Icon name={icons.play} size={20} color={colors.onAccent} />
              <AppText variant="label" color={colors.onAccent}>
                {started ? 'Resume' : 'Start listening'}
              </AppText>
            </Touchable>
          </View>
        </View>
      </Pressable>
    </View>
  )
}

/**
 * Compact live-player hero card (~238px playing / ~190px paused): now-playing
 * artwork fills the band; title, chapter, display-only progress, and the
 * transport sit in the lower half (scrubbing stays in the full player). Tapping
 * anywhere opens the full player.
 */
function PlayerHero({
  nowPlaying,
  item,
  isPlaying,
  position,
  onOpen,
}: {
  nowPlaying: NonNullable<ReturnType<typeof getState>['nowPlaying']>
  /** The playing book as Home's lists carry it, when one of them has it. */
  item: ABSLibraryItem | undefined
  isPlaying: boolean
  position: number
  onOpen: () => void
}) {
  const colors = useColors()
  const styles = useStyles()
  const { width } = useWindowDimensions()
  const contentMaxWidth = adaptiveContentMaxWidth(width)
  const { skipForward, skipBack } = useSyncExternalStore(subscribeSettings, getSettingsState)

  const duration = nowPlaying.duration
  const bookProgress = duration > 0 ? Math.min(1, Math.max(0, position / duration)) : 0
  const pct = Math.round(bookProgress * 100)
  const chapter = currentChapter()
  const meta = [nowPlaying.author, chapter?.title].filter(Boolean).join(' · ')

  const heroArt = coverUrl(nowPlaying.itemId)
  return (
    <View style={styles.heroWrap}>
      <Pressable
        onPress={onOpen}
        style={[
          styles.heroCard,
          isPlaying ? styles.heroCardTall : styles.heroCardShort,
          { maxWidth: contentMaxWidth },
        ]}
      >
        <ImageBackground
          source={heroArt ? { uri: heroArt } : undefined}
          style={StyleSheet.absoluteFill}
          imageStyle={styles.heroBgImg}
        >
          <LinearGradient
            colors={['rgba(0,0,0,0.08)', 'rgba(15,11,8,0.62)']}
            locations={[0, 0.8]}
            style={StyleSheet.absoluteFill}
          />
        </ImageBackground>

        <EbookBadge item={item} style={styles.heroEbook} />
        <View style={styles.heroInner}>
          <View style={styles.heroBody}>
            <AppText variant="eyebrow" color={HERO_EYEBROW}>
              {isPlaying ? 'Now playing' : 'Continue'}
            </AppText>
            <AppText variant="title" color={HERO_TEXT} numberOfLines={2} style={{ marginTop: 5 }}>
              {nowPlaying.title}
            </AppText>
            <AppText
              variant="meta"
              color={HERO_TEXT_DIM}
              numberOfLines={2}
              style={{ marginTop: 3 }}
            >
              {meta}
            </AppText>
          </View>

          <View style={styles.heroFoot}>
            <View style={styles.heroTrackRow}>
              <View style={styles.heroTrack}>
                <View style={[styles.heroTrackFill, { width: `${pct}%` }]} />
              </View>
              <AppText variant="mono" color={HERO_TEXT_DIM}>
                {pct}%
              </AppText>
            </View>

            {isPlaying ? (
              // Transport and the "Player" hint share one row: the hint used to be
              // pinned to the card's bottom-right corner, which only worked while
              // the card had a fixed height.
              <View style={styles.heroControlsRow}>
                <View style={styles.heroTransport}>
                  <SkipButton
                    dir={-1}
                    seconds={skipBack}
                    size={26}
                    color={HERO_TEXT}
                    onPress={() => jumpBy(-skipBack)}
                  />
                  <Touchable onPress={togglePlay} style={styles.heroPlayBtn}>
                    <Icon name={icons.pause} size={28} color={colors.onAccent} />
                  </Touchable>
                  <SkipButton
                    dir={1}
                    seconds={skipForward}
                    size={26}
                    color={HERO_TEXT}
                    onPress={() => jumpBy(skipForward)}
                  />
                </View>
                <View style={styles.heroOpenHint}>
                  <AppText variant="caption" color={HERO_TEXT_DIM}>
                    Player
                  </AppText>
                  <Icon name={icons.chevronRight} size={16} color={HERO_TEXT_DIM} />
                </View>
              </View>
            ) : (
              <Touchable onPress={togglePlay} style={styles.heroResume}>
                <Icon name={icons.play} size={20} color={colors.onAccent} />
                <AppText variant="label" color={colors.onAccent}>
                  Resume
                </AppText>
              </Touchable>
            )}
          </View>
        </View>
      </Pressable>
    </View>
  )
}

/**
 * Dashboard row under the hero: an "Up next" card previewing the live queue
 * (mini covers + count + mode; taps straight into the queue sheet) and the
 * streak/this-week card that jumps to Stats. Height is reserved up front so
 * nothing shifts when stats/queue data lands.
 */
function DashboardRow({
  stats,
  onOpenQueue,
}: {
  stats: HSListeningStats | null
  onOpenQueue: () => void
}) {
  const colors = useColors()
  const styles = useStyles()
  const router = useRouter()
  const queue = useSyncExternalStore(subscribeQueue, getQueueState)
  const { queueMode } = useSyncExternalStore(subscribeSettings, getSettingsState)
  const modeLabel = QUEUE_MODES.find((m) => m.v === queueMode)?.label ?? 'Off'
  const preview = queue.items.slice(0, 3)
  // Streak nudge: today has no listening yet but there's a streak to protect.
  const streakAtRisk = stats != null && stats.todaySec === 0 && stats.dayStreak > 0
  return (
    <View style={styles.dashRow}>
      <Touchable onPress={onOpenQueue} style={[styles.dashCard, { flex: 1.2 }]}>
        <View style={styles.dashHead}>
          <AppText variant="label">Up next</AppText>
          <Icon name={icons.queue} size={17} color={colors.textMuted} />
        </View>
        {preview.length > 0 ? (
          <View style={styles.dashCovers}>
            {preview.map((e, i) => (
              <View key={e.libraryItemId} style={[styles.dashCover, i > 0 && { marginLeft: -8 }]}>
                <Cover
                  uri={coverUrl(e.libraryItemId)}
                  itemId={e.libraryItemId}
                  width={26}
                  aspectRatio={2 / 3}
                  fallback={{
                    hue: coverHue(e.libraryItemId),
                    initial: e.title.charAt(0).toUpperCase(),
                  }}
                />
              </View>
            ))}
          </View>
        ) : null}
        <AppText
          variant="caption"
          color={colors.textMuted}
          numberOfLines={1}
          style={styles.dashCaption}
        >
          {queue.items.length > 0 ? queueLengthLabel(queue.items) : `Nothing queued · ${modeLabel}`}
        </AppText>
        {queue.items.length > 0 ? (
          <AppText variant="caption" color={colors.textFaint}>
            {modeLabel}
          </AppText>
        ) : null}
      </Touchable>
      <Touchable
        onPress={() => router.push('/(tabs)/stats')}
        style={[styles.dashCard, { flex: 1 }]}
      >
        <View style={styles.dashStat}>
          <Icon name={icons.flame} size={18} color={colors.brandHearth} />
          <AppText variant="mono" style={styles.dashBig}>
            {stats ? String(stats.dayStreak) : '–'}
          </AppText>
          <AppText variant="caption" color={colors.textMuted}>
            days
          </AppText>
        </View>
        {streakAtRisk ? (
          <AppText
            variant="caption"
            color={colors.textMuted}
            numberOfLines={2}
            style={styles.dashCaption}
          >
            streak on the line - listen today to keep it
          </AppText>
        ) : (
          <>
            <View style={[styles.dashStat, { marginTop: spacing.sm }]}>
              <Icon name={icons.schedule} size={15} color={colors.textMuted} />
              <AppText variant="mono" style={{ fontWeight: '700' }}>
                {stats ? formatDuration(stats.weekSec) : '–'}
              </AppText>
            </View>
            <AppText variant="caption" color={colors.textMuted} style={{ marginTop: 2 }}>
              this week
            </AppText>
          </>
        )}
      </Touchable>
    </View>
  )
}

function Shelf({
  shelf,
  onLongPressItem,
  onEdit,
}: {
  shelf: HomeShelf
  onLongPressItem: (
    item: ABSLibraryItem,
    source?: BookActionsSource,
    series?: { id: string; name: string },
  ) => void
  /** Long-pressing the section header drops Home into arrange mode. */
  onEdit: () => void
}) {
  const colors = useColors()
  const styles = useStyles()
  const router = useRouter()
  const { width } = useWindowDimensions()
  const { coverAspect } = useSyncExternalStore(subscribeSettings, getSettingsState)
  // Per-item progress drives the tiles' progress bars, finished badges, and
  // whether the quick-play chip shows.
  const progressById = useSyncExternalStore(subscribeProgress, getProgressState).byId
  // Hide dismissed series/books from this shelf live (the dismiss action re-pulls
  // Home, but this keeps the tile from lingering between the write and reload).
  useSyncExternalStore(subscribeDismissals, getDismissalsState)
  if (shelf.type !== 'book') return null
  const source = shelf.source ?? 'browse'
  const seriesByItemId = shelf.seriesByItemId
  const entities = shelf.entities.filter((it) => {
    if (isItemDismissed(it.id)) return false
    // A Continue-Series tile is hidden if its series was dismissed.
    const sr = seriesByItemId?.[it.id]
    if (sr && isSeriesDismissed(sr.id)) return false
    return true
  })
  if (entities.length === 0) return null
  // "See all" pushes a real shelf screen (same grid engine as Library); the
  // back gesture works and Home stays lit via from=home.
  const openAll = () => router.push(`/shelf/${encodeURIComponent(shelf.id)}?from=home`)
  const tileWidth = adaptiveShelfTileWidth(width)
  return (
    <View style={{ marginTop: spacing.lg }}>
      <SectionHeader
        title={shelf.label}
        icon={shelf.icon ?? icons.library}
        onPress={openAll}
        onLongPress={onEdit}
        action={
          <Touchable onPress={openAll} hitSlop={8} style={styles.seeAll}>
            <AppText variant="caption" color={colors.textMuted}>
              See all
            </AppText>
            <Icon name={icons.chevronRight} size={16} color={colors.textMuted} />
          </Touchable>
        }
      />
      <FlatList
        data={entities}
        keyExtractor={(it) => it.id}
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={{ paddingHorizontal: spacing.lg, gap: spacing.md }}
        renderItem={({ item, index }) => {
          const p = progressById.get(item.id)
          const quickPlay = async () => {
            haptics.transport()
            try {
              await playItemById(item.id)
              router.push('/player')
            } catch {
              router.push(`/item/${item.id}?from=home`)
            }
          }
          return (
            // Staggered entrance, capped so deep-scroll mounts don't lag behind
            // their own appearance. minHeight reserves the tile's full frame
            // (cover + two meta lines) so the index-0 FadeInDown (delay 0)
            // can't snapshot before layout and clip the meta - the bug that
            // dropped the first author in every row.
            <Animated.View
              entering={FadeInDown.delay(Math.min(index, 6) * 40).duration(DUR.slow)}
              style={{ minHeight: tileWidth / COVER_ASPECT_RATIO[coverAspect] + 56 }}
            >
              <BookTile
                item={item}
                width={tileWidth}
                from="home"
                progress={p?.progress}
                finished={p?.isFinished === true}
                onQuickPlay={() => void quickPlay()}
                onLongPress={() => onLongPressItem(item, source, seriesByItemId?.[item.id])}
              />
            </Animated.View>
          )
        }}
      />
    </View>
  )
}

const makeStyles = (colors: Palette, shadow: ReturnType<typeof useTheme>['shadow']) =>
  StyleSheet.create({
    // Header utility row: greeting + server context left, 44px icon targets right.
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.sm,
      paddingBottom: spacing.xs,
    },
    headerBtns: { flexDirection: 'row', gap: spacing.sm },
    headerBtn: {
      // 44x44 is the iOS minimum and near Android's 48dp; these were 38, under
      // both, sitting spacing.sm apart at the top of the screen - the hardest
      // reach for a thumb, and the place a mis-tap is most costly (Arrange
      // throws you into edit mode, the greeting leaves Home entirely).
      width: 44,
      height: 44,
      borderRadius: 22,
      backgroundColor: colors.card,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.hairline,
      alignItems: 'center',
      justifyContent: 'center',
    },
    headerDot: {
      position: 'absolute',
      top: 6,
      right: 6,
      width: 7,
      height: 7,
      borderRadius: 4,
      backgroundColor: colors.accent,
      borderWidth: 1.5,
      borderColor: colors.scaffold,
    },
    // Compact hearth hero: a rounded card band (~238px playing / ~190px paused)
    // with the artwork filling it and content in the thumb-friendly lower half.
    heroWrap: { paddingHorizontal: spacing.md, marginTop: spacing.sm },
    heroCard: {
      alignSelf: 'center',
      width: '100%',
      borderRadius: 20,
      overflow: 'hidden',
      backgroundColor: colors.card,
    },
    // minHeight, not height: at large system font sizes the text block inside
    // grows downward, and a fixed box would drive it into the controls pinned
    // at the bottom. The card grows instead; at default scale it still lands on
    // the same 190/238 the design specifies.
    // The first-run card borrows the hero's silhouette (same radius, same
    // minimum band) so the screen's anchor is present from the very first
    // launch, without pretending to be a book.
    startHere: {
      alignSelf: 'center',
      width: '100%',
      minHeight: 190,
      borderRadius: 20,
      backgroundColor: colors.card,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.hairline,
      justifyContent: 'space-between',
      paddingTop: 15,
      paddingBottom: 12,
      paddingHorizontal: 18,
      gap: spacing.sm,
    },
    heroCardTall: { minHeight: 238 },
    heroCardShort: { minHeight: 190 },
    heroBgImg: { resizeMode: 'cover' },
    // The card is a flow column: text at the top, controls at the bottom, and
    // the gap between them absorbs the growth. Nothing inside is absolutely
    // positioned any more, so nothing can collide.
    heroInner: {
      flex: 1,
      justifyContent: 'space-between',
      paddingTop: 15,
      paddingBottom: 12,
      paddingHorizontal: 18,
      gap: spacing.sm,
    },
    heroBody: {},
    heroEbook: { position: 'absolute', top: 10, right: 14 },
    // Bottom cluster: progress, then the primary control. Grouped so the whole
    // block stays pinned to the end of the column as the text above it grows.
    heroFoot: { gap: spacing.sm },
    heroControlsRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    heroTrackRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
    },
    heroTrack: {
      flex: 1,
      height: 4,
      borderRadius: 2,
      backgroundColor: HERO_TRACK,
      overflow: 'hidden',
    },
    heroTrackFill: {
      height: '100%',
      borderRadius: 2,
      backgroundColor: colors.accent,
    },
    // Compact auto-width Resume pill, sitting at the end of the flow column.
    // alignSelf keeps it hugging its label instead of stretching full width.
    heroResume: {
      alignSelf: 'flex-start',
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingVertical: 10,
      paddingHorizontal: 22,
      borderRadius: 14,
      backgroundColor: colors.accent,
      ...shadow.accentGlow,
    },
    heroTransport: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.lg,
    },
    heroPlayBtn: {
      width: 52,
      height: 52,
      borderRadius: 26,
      backgroundColor: colors.accent,
      alignItems: 'center',
      justifyContent: 'center',
      ...shadow.accentGlow,
    },
    heroOpenHint: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 2,
    },
    seeAll: { flexDirection: 'row', alignItems: 'center', gap: 1 },
    // Offline status chip with an explicit bordered Retry button.
    offlineChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      marginHorizontal: spacing.md,
      marginTop: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: 9,
      borderRadius: radius.row,
      backgroundColor: colors.fill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.hairline,
    },
    offlineRetry: {
      paddingHorizontal: spacing.md,
      paddingVertical: 4,
      borderRadius: radius.pill,
      borderWidth: 1,
      borderColor: colors.accent,
    },
    // Dashboard row: Up-next queue peek + streak/this-week tile. minHeight
    // reserves the band before stats/queue data lands (no layout shift).
    dashRow: {
      flexDirection: 'row',
      gap: spacing.sm + 2,
      marginHorizontal: spacing.md,
      marginTop: spacing.md,
    },
    dashCard: {
      minHeight: 96,
      paddingHorizontal: 14,
      paddingVertical: spacing.md,
      backgroundColor: colors.card,
      borderRadius: radius.card,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.hairline,
      ...shadow.card,
    },
    dashHead: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    dashCovers: { flexDirection: 'row', marginTop: spacing.sm + 1 },
    dashCover: {
      borderRadius: 6,
      borderWidth: 1.5,
      borderColor: colors.card,
      overflow: 'hidden',
    },
    dashCaption: { marginTop: spacing.sm },
    dashStat: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    dashBig: { fontSize: 19, fontWeight: '700' },
  })

// Hook: the memoized stylesheet for the active palette.
function useStyles() {
  const { colors, shadow } = useTheme()
  return useMemo(() => makeStyles(colors, shadow), [colors, shadow])
}
