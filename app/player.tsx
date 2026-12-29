/**
 * Full-screen now-playing view. The cover fills the space between the header and
 * the controls (which are pinned to the bottom); the bottom tab bar stays visible
 * so you can move around the app while listening, and swiping up on the artwork
 * drops into an immersive mode that hides the chrome. The cover's Zoom button
 * opens a full, pinch-zoomable lightbox, and holding the artwork fast-forwards.
 */
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { AppState, Image, Pressable, StyleSheet, View, useWindowDimensions } from 'react-native'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { LinearGradient } from 'expo-linear-gradient'
import { useIsFocused, useRouter } from 'expo-router'
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake'
import { Gesture, GestureDetector } from 'react-native-gesture-handler'
import { BottomSheetScrollView } from '@gorhom/bottom-sheet'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import Animated, {
  Easing,
  FadeIn,
  FadeOut,
  cancelAnimation,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSpring,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated'
import { coverHue, formatTimestamp, formatDuration, READ_ALONG_GOLD } from '@hearthshelf/core'
import type { ABSDeviceInfo, ABSLibraryItem } from '@hearthshelf/core'
import {
  getState,
  subscribe,
  togglePlay,
  jumpBy,
  requestSeek,
  currentChapter,
  beginRateBoost,
  endRateBoost,
} from '@/player/store'
import { skipChapterOrFinish } from '@/player/advance'
import { ReturnPositionPill } from '@/player/ReturnPositionPill'
import { getQueueState, subscribeQueue } from '@/player/queue'
import { getProgressState, subscribeProgress } from '@/store/progress'
import { BookActionsSheet, type BookActionsHandle } from '@/ui/BookActionsSheet'
import { getImmersive, subscribeImmersive, setImmersive } from '@/player/immersive'
import { getActiveClub, subscribeActiveClub } from '@/player/clubSync'
import {
  getSettingsState,
  subscribeSettings,
  playerCoverOpacityFraction,
  COVER_ASPECT_RATIO,
} from '@/store/settings'
import { useBookmarks } from '@/player/useBookmarks'
import { coverUrl, getItemDetail } from '@/api/abs'
import { recentSessionsFor } from '@/player/sessionCache'
import { playItemById } from '@/player/playback'
import { SyncStatusIcon } from '@/player/SyncStatusIcon'
import { NotificationBell } from '@/notifications/NotificationBell'
import { getSyncState, isOfflineMode, subscribeSyncState } from '@/player/syncState'
import {
  getPendingSessionState,
  subscribePendingSessions,
  pendingSessionsFor,
} from '@/player/pendingProgress'
import {
  getDownloadsState,
  subscribeDownloads,
  downloadItem,
  cancelDownload,
  deleteDownload,
  offlinePlayBlockedMessage,
} from '@/player/downloads'
import {
  AppText,
  Centered,
  Cover,
  IconButton,
  PrimaryButton,
  Screen,
  Sheet,
  type SheetRef,
  Touchable,
  icons,
} from '@/ui/primitives'
import { Icon } from '@/ui/icons'
import { DeviceKindIcon } from '@/ui/DeviceKindIcon'
import { CoverGlow } from '@/ui/CoverGlow'
import { CoverLightbox } from '@/ui/CoverLightbox'
import { RemovedFromServerNotice } from '@/ui/RemovedFromServerNotice'
import { useBackHandler, useSheetBackHandler } from '@/ui/useBackHandler'
import { AppTabBar, TAB_BAR_HEIGHT, VNAV_WIDTH, useGoToTab, useNavMode } from '@/ui/AppTabBar'
import { MiniPlayer } from '@/player/MiniPlayer'
import { haptics } from '@/ui/haptics'
import { ShareBookSheet, type ShareBookHandle } from '@/ui/ShareBookSheet'
import {
  DUR,
  LIFT_REJECT,
  LIFT_REJECT_SPRING,
  SpringPressable,
  useReducedMotion,
} from '@/ui/motion'
import { useToast, Toast } from '@/ui/Toast'
import { radius, spacing, withAlpha, type Palette } from '@/ui/theme'
import { useColors, useTheme, type ActiveTheme } from '@/ui/ThemeProvider'
import {
  adaptiveContentMaxWidth,
  adaptivePlayerCoverMaxWidth,
  adaptivePlayerPlaySize,
} from '@/ui/responsive'
import { Scrubber } from '@/player/Scrubber'
import { Marquee } from '@/ui/Marquee'
import { PlayerCoverCarousel } from '@/player/PlayerCoverCarousel'
import { getBookInPlayer, setBookInPlayer, subscribeBookInPlayer } from '@/player/bookInPlayer'
import { PlayerPage } from '@/reader/PlayerPage'
import { useFollowsAudio } from '@/store/readAlongBooks'
import { PlayerClubStrip } from '@/player/PlayerClubStrip'
import { PlayerCoReadersStrip, withMe } from '@/player/PlayerCoReadersStrip'
import { ReaderProgressRail } from '@/social/ReaderProgress'
import { useCoReaders } from '@/social/useCoReaders'
import { SkipFeedbackOverlay, type SkipFeedbackHandle } from '@/player/SkipFeedbackOverlay'
import { SkipButton } from '@/player/SkipButton'
import {
  ChaptersSheet,
  SpeedSheet,
  SleepSheet,
  BookmarksSheet,
  type SheetHandle,
} from '@/player/sheets'
import { AddToListSheet } from '@/player/AddToListSheet'
import { QueueSheet } from '@/player/QueueSheet'
import { buildActions, type ActionContext } from '@/player/actions'
import { PlayerNotesSheet, type PlayerNotesSheetHandle } from '@/social/PlayerNotesSheet'
import { PlayerSettingsSheet } from '@/player/PlayerSettingsSheet'
import { TimelineMarkers } from '@/social/TimelineMarkers'
import { useTimelineMarkers } from '@/social/useTimelineMarkers'
import type { PlayerActionKey } from '@/store/settings'
import { breadcrumb } from '@/lib/crashLog'

const HEARTH_BG = require('../assets/images/hearth-centered.webp')
// Bumped from `hs.playerInspectHint`: the chip used to teach tap-to-zoom, which
// is now a button. The new key re-shows it once so the hold gesture is found.
const INSPECT_HINT_KEY = 'hs.playerHoldHint'
// Minimum width of a skip hotspot. The gutter beside the artwork collapses to
// near-zero whenever the cover fills the available width, which used to leave the
// strips unhittable; below this they overlay the cover's own edge instead.
const HOTSPOT_MIN_WIDTH = 44

/** "Ch 23 · Career Moves" - unless the title already encodes its number (e.g.
 *  "Chapter 23"), in which case the title alone is enough. */
function formatChapterLabel(title: string, num: number): string {
  const t = title.trim()
  // Title already leads with a chapter number ("Chapter 23", "Ch. 23", "23.").
  if (/^(chapter|ch\.?)\s*\d+\b/i.test(t) || /^\d+[.:) ]/.test(t)) return t
  return `Ch ${num} · ${t}`
}

/**
 * The full player UI. Rendered as the pushed `/player` route (with a collapse
 * button) and inline in the Now Playing tab (`embedded`, no collapse button - the
 * tab bar is the way out).
 */
export function PlayerSurface({ embedded = false }: { embedded?: boolean }) {
  const router = useRouter()
  const { colors, shadow } = useTheme()
  const styles = useMemo(() => makeStyles(colors, shadow), [colors, shadow])
  const {
    nowPlaying,
    isPlaying,
    position,
    sleepTimer,
    rate,
    carActive,
    buffering,
    returnPosition,
    undoPosition,
  } = useSyncExternalStore(subscribe, getState)
  const queue = useSyncExternalStore(subscribeQueue, getQueueState)
  const settings = useSyncExternalStore(subscribeSettings, getSettingsState)
  const downloads = useSyncExternalStore(subscribeDownloads, getDownloadsState)
  // Playing off local storage: a rebuffer there is a momentary disk read, not a
  // network wait, so the "Buffering..." caption is just noise (the ring around
  // the play button still shows the engine caught its breath). Derived from the
  // track's own url because that IS the source of truth for where audio is
  // coming from - the downloads store can say "downloaded" while a stream url is
  // what actually got loaded (offline resolution failed, car handback, etc).
  const isLocalSource = !!nowPlaying?.url?.startsWith('file://')
  const insets = useSafeAreaInsets()
  const { width, height } = useWindowDimensions()
  // A book that can follow its audio can stand in for its cover.
  const followsAudio = useFollowsAudio(nowPlaying?.itemId)
  const bookInPlayer = useSyncExternalStore(subscribeBookInPlayer, getBookInPlayer)
  const toast = useToast()

  const chaptersRef = useRef<SheetHandle>(null)
  const speedRef = useRef<SheetHandle>(null)
  const sleepRef = useRef<SheetHandle>(null)
  const moreRef = useRef<SheetHandle>(null)
  const recentRef = useRef<SheetHandle>(null)
  const bookmarksRef = useRef<SheetHandle>(null)
  const addToListRef = useRef<SheetHandle>(null)
  const queueRef = useRef<SheetHandle>(null)
  const playerSettingsRef = useRef<SheetHandle>(null)
  const notesRef = useRef<PlayerNotesSheetHandle>(null)
  const skipFeedbackRef = useRef<SkipFeedbackHandle>(null)
  const bookActionsRef = useRef<BookActionsHandle>(null)

  const shareRef = useRef<ShareBookHandle>(null)
  // Long-press any carousel cover to open the same actions sheet the home
  // shelves use. The deck page only carries id/title/author, so resolve the
  // full library item (the sheet needs libraryId + media.duration) before
  // presenting. The detail's media type omits `duration`/`numChapters`, so
  // rebuild a plain library-item media shape the sheet expects.
  const onCoverLongPress = useCallback(
    async (page: { itemId: string; title: string; author: string; isLive: boolean }) => {
      haptics.select()
      try {
        const detail = await getItemDetail(page.itemId)
        const chapters = detail.media.chapters ?? []
        const duration = page.isLive
          ? (nowPlaying?.duration ?? 0)
          : chapters.length
            ? chapters[chapters.length - 1].end
            : 0
        // The detail metadata carries authors[]/narrators[] but NOT the
        // flattened authorName the list shape (and itemAuthor()) reads, so it
        // has to be derived here or the sheet header shows "Unknown author".
        const metadata = {
          ...detail.media.metadata,
          authorName:
            detail.media.metadata.authorName ||
            (detail.media.metadata.authors ?? []).map((a) => a.name).join(', '),
          narratorName:
            detail.media.metadata.narratorName ||
            (detail.media.metadata.narrators ?? []).join(', '),
        }
        const item: ABSLibraryItem = {
          ...detail,
          media: {
            id: detail.media.id,
            metadata,
            coverPath: detail.media.coverPath,
            tags: detail.media.tags,
            numTracks: detail.media.numTracks,
            numAudioFiles: detail.media.numAudioFiles,
            numChapters: chapters.length,
            duration,
            size: detail.media.size,
            ebookFile: detail.media.ebookFile,
          },
        }
        const isFinished = getProgressState().byId.get(page.itemId)?.isFinished === true
        // 'listening' source so a finished book offers Reset progress (and the
        // "Not right now" hide), same as the Continue Listening shelf.
        bookActionsRef.current?.present(item, isFinished, 'listening')
      } catch {
        // Offline or the item isn't reachable - silently skip (the cover still
        // works for tap-to-play).
      }
    },
    [nowPlaying?.duration],
  )

  // Fire a relative skip and flash the accumulating overlay over the cover.
  const skipBy = useCallback((dir: -1 | 1, seconds: number) => {
    skipFeedbackRef.current?.bump(dir, seconds)
    jumpBy(dir * seconds)
  }, [])

  const duration = nowPlaying?.duration ?? 0
  // One bookmark hook owns both the More badge and the tray. Keeping two hook
  // instances here gave them separate server snapshots: after a save the badge
  // could show 1 while the already-mounted tray still rendered its old empty
  // list.
  const { bookmarks, addBookmark, removeBookmark, moveBookmark } = useBookmarks(
    nowPlaying?.itemId ?? null,
  )

  // The item's libraryId isn't on the play session; fetch it lazily once for
  // Add-to-list (collections/playlists are library-scoped).
  const [libraryId, setLibraryId] = useState<string | null>(null)
  useEffect(() => {
    if (!nowPlaying) return
    let cancelled = false
    getItemDetail(nowPlaying.itemId)
      .then((d) => {
        if (!cancelled) setLibraryId(d.libraryId)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [nowPlaying?.itemId])

  // While dragging the scrubber, preview the target time in the labels without
  // committing a seek (seek fires once, on release - see Scrubber).
  const [previewRatio, setPreviewRatio] = useState<number | null>(null)
  // A non-null previewRatio removes `position` from the display maths below
  // (see shownPos), so a stranded one freezes the bar and the time labels while
  // audio plays on - the reported "chapter progress bar is not updating"
  // (HS-MOBILEAPP-37). The Scrubber clears its own drag state on the same edge
  // and calls onDrag(null), which lands here; this is the independent belt, so
  // the screen self-heals even if that callback is ever missed.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next !== 'active') setPreviewRatio(null)
    })
    return () => sub.remove()
  }, [])

  // Report a preview that is pinning the bar while playback moves on. That is the
  // one state in this screen's display maths that can hold the bar still while
  // `position` changes, and the belt above only clears it on an app switch. "The
  // bar did not move when I skipped" (HS-MOBILEAPP-3W) came with skips that
  // demonstrably landed (180s of movement in 24s) and nothing in the trail to say
  // whether this was why. Thresholds are well past any real drag: held over 10s
  // AND moved over 10s underneath it. Logged once per pin.
  const previewPin = useRef<{ at: number; pos: number; logged: boolean } | null>(null)
  useEffect(() => {
    if (previewRatio === null) {
      previewPin.current = null
      return
    }
    const pin = previewPin.current
    if (!pin) {
      previewPin.current = { at: Date.now(), pos: position, logged: false }
      return
    }
    if (pin.logged) return
    const heldMs = Date.now() - pin.at
    if (heldMs > 10_000 && Math.abs(position - pin.pos) > 10) {
      pin.logged = true
      breadcrumb(
        'player',
        `bar pinned by a drag preview for ${Math.round(heldMs / 1000)}s while position moved ${Math.round(pin.pos)}s -> ${Math.round(position)}s`,
      )
    }
  }, [previewRatio, position])

  // Carousel deck state: page count, active index, and the browsed book (drives
  // the header title + the deck transport when off the live page).
  type DeckActive = { itemId: string; title: string; author: string; isLive: boolean }
  const [deck, setDeck] = useState<{ count: number; index: number; active: DeckActive | null }>({
    count: 1,
    index: 0,
    active: null,
  })
  const deckJumpRef = useRef<(i: number) => void>(() => {})
  const deckPlayRef = useRef<() => void>(() => {})
  // Continuous fractional page position, driven every frame by the carousel's
  // scroll, so the dots track the finger in sync with the artwork.
  const deckFraction = useSharedValue(0)
  const onDeckChange = useCallback(
    (info: {
      count: number
      index: number
      active: DeckActive
      jumpTo: (i: number) => void
      playActive: () => void
    }) => {
      deckJumpRef.current = info.jumpTo
      deckPlayRef.current = info.playActive
      setDeck((d) =>
        d.count === info.count && d.index === info.index && d.active?.itemId === info.active.itemId
          ? d
          : { count: info.count, index: info.index, active: info.active },
      )
    },
    [],
  )
  const onScrollFraction = useCallback(
    (frac: number) => {
      deckFraction.value = frac
    },
    [deckFraction],
  )

  // Live per-item progress, so the browsed book's deck progress bar updates.
  const progressById = useSyncExternalStore(subscribeProgress, getProgressState).byId

  // One-time tutorial hint on the cover (device-local), so the hold-to-fast-
  // forward gesture is discoverable. Shows once, then fades out on its
  // own after a few seconds (or on first cover tap) and never comes back.
  const [showInspectHint, setShowInspectHint] = useState(false)
  useEffect(() => {
    void AsyncStorage.getItem(INSPECT_HINT_KEY).then((seen) => {
      if (!seen) setShowInspectHint(true)
    })
  }, [])
  const dismissInspectHint = useCallback(() => {
    setShowInspectHint(false)
    void AsyncStorage.setItem(INSPECT_HINT_KEY, '1')
  }, [])
  useEffect(() => {
    if (!showInspectHint) return
    const t = setTimeout(dismissInspectHint, 6000)
    return () => clearTimeout(t)
  }, [showInspectHint, dismissInspectHint])

  // Cover taps. Zooming moved off the tap and onto the corner button below, so
  // the tap is free: it plays/pauses when the user opts into "Tap artwork to
  // play", and otherwise does nothing (the cover is the biggest target on the
  // screen and shouldn't be a hair-trigger).
  const [lightbox, setLightbox] = useState(false)
  const [clubComposing, setClubComposing] = useState(false)
  const tapTogglesPlay = settings.tapArtworkTogglesPlay
  const onCoverTap = useCallback(() => {
    if (showInspectHint) dismissInspectHint()
    if (tapTogglesPlay) togglePlay()
  }, [tapTogglesPlay, showInspectHint, dismissInspectHint])

  // Press-and-hold the artwork to fast-forward: speed goes up by 1x for as long
  // as the finger is down (1.5x becomes 2.5x), then snaps back. The store owns
  // the pre-boost speed so an unmount mid-hold can't strand it (see
  // beginRateBoost), and this effect is the unmount half of that guarantee.
  const [boosting, setBoosting] = useState(false)
  const onCoverHoldStart = useCallback(() => {
    beginRateBoost(1)
    setBoosting(true)
  }, [])
  const onCoverHoldEnd = useCallback(() => {
    endRateBoost()
    setBoosting(false)
  }, [])
  useEffect(() => () => endRateBoost(), [])

  // Skip hotspots: double-tap the margin beside the artwork to jump by the
  // configured skip amount (like Audible's edge taps). On by default.
  const hotspotTap = useRef(0)
  const onHotspotTap = useCallback(
    (dir: -1 | 1) => {
      const now = Date.now()
      if (now - hotspotTap.current < 320) {
        hotspotTap.current = 0
        const amount = dir < 0 ? getSettingsState().skipBack : getSettingsState().skipForward
        skipBy(dir, amount)
      } else {
        hotspotTap.current = now
      }
    },
    [skipBy],
  )

  // Immersive mode: swipe up on the cover enlarges it and hides the chrome + nav.
  // Kept in a shared store (not local state) so the bottom-tab navigator - which
  // owns the tab bar when the player is embedded in the Now Playing tab - can hide
  // it too. Reset on unmount so leaving the player never strands the nav hidden.
  const immersive = useSyncExternalStore(subscribeImmersive, getImmersive)
  const navMode = useNavMode()
  const screenFocused = useIsFocused()
  // The club whose current book is playing (if any), for the artwork strip.
  const activeClub = useSyncExternalStore(subscribeActiveClub, getActiveClub)
  const showClubStrip =
    settings.clubsEnabled && settings.clubPlayerButton && !!activeClub && !immersive
  // Other people partway through this book, when no club of yours is reading it.
  const coReaders = useCoReaders(
    nowPlaying?.itemId ?? null,
    settings.clubsEnabled && !activeClub && screenFocused,
  )
  const showCoReadersStrip =
    settings.clubPlayerButton && !activeClub && coReaders.length > 0 && !immersive
  const enter = useCallback(() => {
    haptics.mode()
    setImmersive(true)
  }, [])
  const exit = useCallback(() => {
    haptics.select()
    setImmersive(false)
  }, [])
  useEffect(() => () => setImmersive(false), [])

  // "Keep screen on": hold the screen awake while a book plays here (or only in
  // Focus view), and only while this screen is the one in front.
  const keepAwake =
    screenFocused &&
    isPlaying &&
    (settings.keepScreenOn === 'player' || (settings.keepScreenOn === 'focus' && immersive))
  useEffect(() => {
    if (!keepAwake) return
    const tag = 'hs-player'
    activateKeepAwakeAsync(tag).catch(() => {})
    return () => {
      deactivateKeepAwake(tag).catch(() => {})
    }
  }, [keepAwake])

  // Hardware back: the open lightbox handles its own back (it takes precedence);
  // otherwise immersive mode exits first. When embedded (the Now Playing tab
  // root) a further back goes Home; the pushed /player route falls through to a
  // normal pop.
  useBackHandler(
    useCallback(() => {
      if (immersive) {
        exit()
        return true
      }
      if (embedded) {
        router.replace('/(tabs)')
        return true
      }
      return false
    }, [immersive, embedded, exit, router]),
    !lightbox,
  )

  // Close any open sheet (Queue, More, Auto rules, ...) before the above runs.
  // Registered after it so it fires first (BackHandler is last-registered-first),
  // and it swallows the press only when a sheet was actually open.
  useSheetBackHandler()

  // Downward-swipe rejection: the player refuses to be dismissed. A downward
  // pan drags the whole surface at a fraction of the finger, caps out at a few
  // pixels, and springs back on release. It never navigates, never collapses,
  // and shows no UI - the rubber band IS the feedback. Reduced motion skips
  // the displacement entirely.
  const reduceMotion = useReducedMotion()
  const rejectY = useSharedValue(0)
  // At-most-once-per-gesture latch for the cap haptic.
  const capFelt = useSharedValue(false)
  const rejectStyle = useAnimatedStyle(() => ({ transform: [{ translateY: rejectY.value }] }))

  // Vertical-only so it never steals the horizontal swipe when the cover is a
  // carousel (activeOffsetY makes it wait for clear vertical motion before
  // claiming the gesture; the FlatList keeps horizontal drags).
  // The page scrolls, so it gets vertical drags to itself.
  const showBook = followsAudio && bookInPlayer && !immersive
  const swipe = Gesture.Pan()
    .enabled(!clubComposing)
    .activeOffsetY([-14, 14])
    .failOffsetX([-16, 16])
    .onUpdate((e) => {
      // Downward drag on the cover outside focus view: rubber-band the surface.
      if (!immersive && !reduceMotion && e.translationY > 0) {
        const y = Math.min(LIFT_REJECT.capPx, e.translationY * LIFT_REJECT.followRatio)
        rejectY.value = y
        if (y >= LIFT_REJECT.capPx && !capFelt.value) {
          capFelt.value = true
          runOnJS(haptics.select)()
        }
      }
    })
    .onEnd((e) => {
      if (e.velocityY < -400) runOnJS(enter)()
      // A downward fling only exits the focus view; on the normal player the
      // rubber band above is the entire response.
      else if (e.velocityY > 400 && immersive) runOnJS(exit)()
    })
    .onFinalize(() => {
      capFelt.value = false
      if (rejectY.value !== 0) rejectY.value = withSpring(0, LIFT_REJECT_SPRING)
    })

  // Same rejection for downward pans that start anywhere else on the surface
  // (header, progress strip, margins). Activates only on clearly-vertical
  // DOWNWARD movement: upward fails (yields to the cover's immersive swipe-up),
  // horizontal fails (yields to the carousel), and instant-activation children
  // (scrubber, sheets) win before this can reach its threshold. Runs
  // simultaneously with the cover swipe so the two never cancel each other -
  // over the cover both write the same displacement.
  const reject = Gesture.Pan()
    .enabled(!reduceMotion && !clubComposing && !showBook)
    .activeOffsetY(14)
    .failOffsetY(-14)
    .failOffsetX([-16, 16])
    .simultaneousWithExternalGesture(swipe)
    .onUpdate((e) => {
      if (immersive || e.translationY <= 0) return
      const y = Math.min(LIFT_REJECT.capPx, e.translationY * LIFT_REJECT.followRatio)
      rejectY.value = y
      if (y >= LIFT_REJECT.capPx && !capFelt.value) {
        capFelt.value = true
        runOnJS(haptics.select)()
      }
    })
    .onFinalize(() => {
      capFelt.value = false
      if (rejectY.value !== 0) rejectY.value = withSpring(0, LIFT_REJECT_SPRING)
    })

  // The thin whole-book bar eases toward each new position instead of ticking,
  // so progress reads as flowing time. Computed before the no-track early return
  // (hooks must run unconditionally).
  const bookProgress = duration > 0 ? Math.min(1, Math.max(0, position / duration)) : 0
  // The seek bar can be scoped to the current chapter (Progress bar setting), and
  // then its fill is chapter-relative. Markers have to be laid out across the same
  // span or they disagree with the fill they sit on - the fill at the chapter
  // fraction, the ticks at the book fraction (HS-MOBILEAPP-2N). Computed here
  // rather than beside the other chapter maths further down because the hook below
  // must run before the no-track early return.
  //
  // Mirrors the chStart/chEnd derivation there: chapter scope needs chapters to
  // exist, and falls back to whole-book without them.
  const markerChapter = nowPlaying ? currentChapter() : null
  const markerScoped =
    settings.scrubber === 'chapter' && (nowPlaying?.chapters?.length ?? 0) > 0 && !!markerChapter
  // Timeline note markers on the seek bar. Suppressed in immersive/car mode
  // (distraction; the car UI is native anyway). Hook runs unconditionally.
  const timelineMarkers = useTimelineMarkers(
    nowPlaying?.itemId ?? null,
    duration,
    position,
    !immersive,
    markerScoped ? markerChapter.start : undefined,
    markerScoped ? markerChapter.end : undefined,
  )
  const bookBar = useSharedValue(bookProgress)
  useEffect(() => {
    bookBar.value = withTiming(bookProgress, {
      duration: 400,
      easing: Easing.out(Easing.cubic),
    })
  }, [bookProgress, bookBar])
  const bookBarStyle = useAnimatedStyle(() => ({ width: `${bookBar.value * 100}%` }))

  // These two MUST stay above the `if (!nowPlaying)` early return below.
  //
  // Declared next to their first use (further down) they were CONDITIONAL hooks:
  // the empty-player render returned early and never called them, the loaded
  // render did. Going from nothing-playing to a loaded book therefore grew the
  // hook count between renders, which throws "Rendered more hooks than during
  // the previous render" and unmounts the screen. Same bug as app/item/[id].tsx
  // and app/series/[id].tsx.
  //
  // Measured height of the cover area, and the tab-leave helper (this screen is
  // pushed above the tabs navigator and renders its own bar).
  const [coverAreaH, setCoverAreaH] = useState(0)
  const leaveToTab = useGoToTab()

  // Chapter the browsed book was left on. Chapters aren't in the progress store,
  // so fetch them lazily - only when the deck SETTLES on a started book (a short
  // debounce, so a fling doesn't fire a fetch per page), cached per item.
  //
  // Also hoisted above the early return. `browsedItemId` / `browsedRec` are
  // computed further down, so the effect guards on them being falsy and simply
  // does nothing until the deck has something to report - which is also the
  // correct behaviour for the empty-player render.
  const [browsedChapter, setBrowsedChapter] = useState<{
    id: string
    title: string
    num: number
    total: number
  } | null>(null)
  const chapterCache = useRef<Map<string, { title: string; start: number; end: number }[]>>(
    new Map(),
  )
  // Recomputed here rather than reusing the browsedItemId/browsedRec further
  // down, which are declared after the early return. Same expressions, and every
  // input (settings, deck, progressById, immersive) is already available above.
  const browsedIdForChapter =
    !immersive && settings.carouselPlayer && deck.index > 0 && deck.active && !deck.active.isLive
      ? (deck.active.itemId ?? null)
      : null
  const browsedRecForChapter = browsedIdForChapter
    ? progressById.get(browsedIdForChapter)
    : undefined
  useEffect(() => {
    if (
      !browsedIdForChapter ||
      !browsedRecForChapter ||
      browsedRecForChapter.isFinished ||
      (browsedRecForChapter.currentTime ?? 0) <= 0
    ) {
      setBrowsedChapter(null)
      return
    }
    const id = browsedIdForChapter
    const at = browsedRecForChapter.currentTime
    const pick = (chs: { title: string; start: number; end: number }[]) => {
      let i = chs.findIndex((ch) => at >= ch.start && at < ch.end)
      if (i < 0) i = chs.length - 1
      const c = chs[i]
      setBrowsedChapter(c ? { id, title: c.title, num: i + 1, total: chs.length } : null)
    }
    const cached = chapterCache.current.get(id)
    if (cached) {
      pick(cached)
      return
    }
    let cancelled = false
    const t = setTimeout(() => {
      getItemDetail(id)
        .then((d) => {
          if (cancelled) return
          const chs = d.media.chapters ?? []
          chapterCache.current.set(id, chs)
          pick(chs)
        })
        .catch(() => {})
    }, 350)
    return () => {
      cancelled = true
      clearTimeout(t)
    }
  }, [browsedIdForChapter, browsedRecForChapter])

  if (!nowPlaying) {
    // In the tab, the Now Playing screen owns the empty state (hearth + resume).
    if (embedded) return null
    return (
      <Screen edges={['top', 'bottom']}>
        <Centered>
          <AppText variant="title">Nothing playing</AppText>
          <PrimaryButton label="Back" onPress={() => router.back()} />
        </Centered>
      </Screen>
    )
  }

  const chapters = nowPlaying.chapters
  const hasChapters = chapters.length > 0
  const chapter = currentChapter()
  const hue = coverHue(nowPlaying.itemId)
  const download = downloads.byId.get(nowPlaying.itemId)

  // Honor the user's Progress bar setting: the main scrubber tracks the current
  // chapter or the whole book. Chapter scope needs chapters to exist; without
  // them it falls back to whole-book.
  const scrubChapter = settings.scrubber === 'chapter' && hasChapters
  const chStart = scrubChapter ? (chapter?.start ?? 0) : 0
  const chEnd = scrubChapter ? (chapter?.end ?? duration) : duration
  const chSpan = Math.max(1, chEnd - chStart)
  const shownPos = previewRatio !== null ? chStart + previewRatio * chSpan : position
  const chPos = Math.max(0, shownPos - chStart)
  const chRatio = scrubChapter
    ? Math.min(1, chPos / chSpan)
    : Math.min(1, Math.max(0, shownPos / Math.max(1, duration)))
  const elapsedLabel = formatTimestamp(scrubChapter ? chPos : shownPos)
  const remainLabel = formatTimestamp(
    Math.max(0, scrubChapter ? chSpan - chPos : duration - shownPos),
  )
  const chapterLabel = scrubChapter ? chapter?.title : undefined

  const seekToRatio = (r: number) => {
    if (scrubChapter) requestSeek(chStart + r * chSpan)
    else if (duration > 0) requestSeek(r * duration)
  }

  const isBookmarked = bookmarks.some((b) => Math.abs(b.time - position) < 2)
  const onBookmark = async () => {
    if (isBookmarked) {
      toast.show('Already bookmarked here')
      return
    }
    await addBookmark(position, chapter?.title ?? nowPlaying.title)
    toast.show(`Bookmark saved at ${formatTimestamp(position)}`)
  }

  // Sleep action button: label + a 0..1 depletion ratio for the winding-down ring.
  const sleepLabel =
    sleepTimer?.kind === 'duration' || sleepTimer?.kind === 'clock'
      ? formatTimestamp(sleepTimer.remainingSec)
      : sleepTimer?.kind === 'endOfChapter'
        ? 'Chapter'
        : 'Sleep'
  const sleepDepletion =
    sleepTimer?.kind === 'duration' || sleepTimer?.kind === 'clock'
      ? Math.max(0, Math.min(1, sleepTimer.remainingSec / Math.max(1, sleepTimer.totalSec)))
      : null

  // Floating nav expands the scene, but only the full-bleed background should use
  // that extra area. Real layout margin (not a translate) keeps the controls clear
  // of the floating pill, so the cover area's flex height is the true space left
  // and the centered artwork lands where it looks - a translate shrank the cover
  // (via the coverMaxH cap) while the area kept its full height, stranding the
  // cover between symmetric bands of dead space.
  // Vertical rail sits on the right edge (controls inset sideways instead), so it
  // only needs the home-indicator inset, not a full bar height.
  const floatingNavVisible = !immersive && navMode !== 'classic'
  const controlsBottomLift = !floatingNavVisible
    ? 0
    : navMode === 'floating-vertical'
      ? insets.bottom
      : TAB_BAR_HEIGHT + insets.bottom

  // Cover: fill the width (up to a cap), but never taller than the space we have.
  // Honor the cover-shape setting; height = width / aspect, so cap width so the
  // (possibly portrait) cover still fits the available height.
  const coverAspect = COVER_ASPECT_RATIO[settings.coverAspect]
  const coverMaxW = Math.min(width - spacing.xl * 2, adaptivePlayerCoverMaxWidth(width, immersive))
  // Cap the cover to the REAL measured height of the cover area (once known), so
  // it's never taller than the space left after the header/controls and can't be
  // clipped by the area's overflow. Falls back to a fraction of screen height
  // for the first frame (before onLayout fires).
  // (State declared above the `if (!nowPlaying)` early return - see there.)
  // The controls' bottom margin (floating nav) already shrinks the measured area,
  // so no further subtraction here - only the first-frame fallback estimates it.
  const coverMaxH = Math.max(
    0,
    coverAreaH > 0
      ? coverAreaH - spacing.md
      : height * (immersive ? 0.62 : 0.52) - controlsBottomLift,
  )
  const coverWidth = Math.min(coverMaxW, coverMaxH * coverAspect)
  // Artwork visibility + fade, per the Player settings. Resolving the fraction
  // through the store (rather than reading settings.playerCoverOpacity directly)
  // is what applies the hearth-background 60% default for a user who has never
  // touched the slider. Not memoized: this sits after the `if (!nowPlaying)`
  // early return, where a hook may not go, and it is only a couple of reads -
  // and `settings` already re-renders this component on any change.
  const coverVisible = settings.playerCover
  const coverOpacity = playerCoverOpacityFraction()
  const contentMaxWidth = adaptiveContentMaxWidth(width)
  const progressRailWidth = Math.max(0, Math.min(width, contentMaxWidth) - spacing.xl * 2)
  // A vertical column occupies the player's lower-right edge in both embedded
  // and pushed forms. Narrow the entire control rail from that edge so scrubber,
  // transport, and action buttons shift left together and never sit underneath it.
  const verticalNavVisible = !immersive && navMode === 'floating-vertical'
  const controlsRightInset = verticalNavVisible ? VNAV_WIDTH + spacing.md : 0
  // Width of each skip hotspot: the margin from the screen edge to the artwork.
  // The carousel page is inset by the content padding; its side gutters (where
  // the double-tap skip hotspots live) sit beside the centered cover.
  const carouselHotspotWidth = Math.max(0, (width - spacing.xl * 2 - coverWidth) / 2)
  // Play button sized so the five-button transport row keeps real gaps on
  // small-dp windows (display size "large"); the glyph and buffering ring track
  // it. Focus view keeps the full size - big in-car targets outrank density.
  const transportRowWidth =
    Math.min(width, contentMaxWidth) - spacing.xl * 2 - spacing.lg * 2 - controlsRightInset
  const playSize = immersive ? 84 : adaptivePlayerPlaySize(transportRowWidth)

  // (leaveToTab declared above the `if (!nowPlaying)` early return - see there.)
  const goToTab = (name: string) => {
    // The player already IS the now-playing surface; tapping that tab is a no-op.
    if (name === 'now') return
    leaveToTab(name)
  }

  // Resolve each configurable action to its live icon/label/handler. `present`
  // maps an action key to the sheet (or navigation) that owns it; stubs route
  // through a toast. The arrangement in settings.playerActions decides which of
  // these land on-screen vs. in the tray vs. hidden.
  const presentAction = (key: PlayerActionKey) => {
    switch (key) {
      case 'chapters':
        return chaptersRef.current?.present()
      case 'speed':
        return speedRef.current?.present()
      case 'sleep':
        return sleepRef.current?.present()
      case 'recent':
        return recentRef.current?.present()
      case 'bookmarks':
        return bookmarksRef.current?.present()
      case 'addList':
        // The sheet only mounts once the book's library is known, which needs
        // the server. Without it the tap used to do nothing at all.
        if (!libraryId || !addToListRef.current) {
          toast.show(
            isOfflineMode()
              ? "You're offline - lists need a connection to your server"
              : "Can't reach your server right now. Try again in a moment.",
          )
          return
        }
        return addToListRef.current.present()
      case 'notes':
        return notesRef.current?.present()
      case 'details':
        router.push(`/item/${nowPlaying.itemId}?from=now`)
        return
    }
  }
  const actionCtx: ActionContext = {
    present: presentAction,
    comingSoon: (label) => toast.show(`${label} coming soon`),
    hasChapters,
    speedLabel: `${rate.toFixed(2).replace(/\.?0+$/, '')}×`,
    sleepLabel,
    sleepActive: sleepTimer !== null,
    sleepDepletion,
    downloaded: download?.status === 'done',
    downloading: download?.status === 'downloading' || download?.status === 'queued',
    onFocusView: enter,
    onDownload: () => {
      if (download?.status === 'done') {
        void deleteDownload(nowPlaying.itemId)
        toast.show('Download removed')
      } else if (download?.status === 'downloading' || download?.status === 'queued') {
        void cancelDownload(nowPlaying.itemId)
        toast.show('Download cancelled')
      } else if (isOfflineMode()) {
        toast.show("You're offline - connect to your server to download this book")
      } else {
        void downloadItem(nowPlaying.itemId, nowPlaying.title, nowPlaying.author)
        toast.show('Downloading for offline')
      }
    },
  }
  const actionMap = buildActions(actionCtx)
  const onScreenKeys = settings.playerActions
    .filter((a) => a.placement === 'onscreen')
    .map((a) => a.key)
  const trayKeys = settings.playerActions.filter((a) => a.placement === 'tray').map((a) => a.key)
  // Show More whenever anything isn't on-screen: the tray needs it to reach its
  // actions, and even with an empty tray it's the player-side door to the button
  // editor (via "Edit buttons"), so a fully-hidden set can still be recovered.
  const showMore = onScreenKeys.length < settings.playerActions.length
  const iconOnly = settings.playerActionsIconOnly

  // Browsing an up-next book (off the live page): the transport swaps to the
  // deck set (that book's read-only progress + a big Play that switches to it);
  // the mini player keeps the playing book controllable.
  // Guard on carouselPlayer too: unmounting the deck leaves this state on its
  // last page, which would otherwise strand the deck transport with no deck.
  const browsing =
    !immersive &&
    !showBook &&
    settings.carouselPlayer &&
    deck.index > 0 &&
    deck.active != null &&
    !deck.active.isLive
  const browsedItemId = browsing ? (deck.active?.itemId ?? null) : null
  const browsedRec = browsedItemId ? progressById.get(browsedItemId) : undefined
  const browsedProgress = browsedRec?.progress ?? 0
  const browsedFinished = browsedRec?.isFinished === true
  // Time left = whole book minus the saved position (both from the progress
  // store, no fetch). Only meaningful once started.
  const browsedLeftSec =
    browsedRec && browsedRec.duration > 0
      ? Math.max(0, browsedRec.duration - browsedRec.currentTime)
      : null

  return (
    // The rejection pan wraps the whole surface (both the pushed /player route
    // and the embedded Now tab render through here) and the translate applies
    // to this root so the entire page nods, not just the cover.
    <GestureDetector gesture={reject}>
      <Animated.View style={[{ flex: 1 }, rejectStyle]} collapsable={false}>
        <Screen
          edges={immersive ? ['top', 'bottom'] : ['top']}
          tabBar={
            <>
              {!immersive && !embedded ? (
                <Animated.View
                  entering={FadeIn.duration(DUR.base)}
                  exiting={FadeOut.duration(DUR.fast)}
                  pointerEvents="box-none"
                  style={floatingNavVisible ? StyleSheet.absoluteFill : undefined}
                >
                  <AppTabBar activeName="now" onPressTab={goToTab} />
                </Animated.View>
              ) : null}
              {browsing ? (
                <MiniPlayer
                  // Offset from THIS surface's bottom edge to the top of the nav.
                  // Embedded + classic: the tabs navigator already lays the bar out
                  // below the scene, so the scene's bottom IS the bar's top - no
                  // clearance needed (adding insets.bottom here left a gap on
                  // gesture-nav devices). Every floating mode, and the pushed
                  // route's classic bar, reach the physical bottom, so they clear
                  // the safe area (+ the bar band when one occupies it).
                  bottomOffset={
                    embedded && navMode === 'classic'
                      ? 0
                      : verticalNavVisible
                        ? insets.bottom
                        : insets.bottom + TAB_BAR_HEIGHT
                  }
                  rightInset={verticalNavVisible ? VNAV_WIDTH + spacing.md : 0}
                  floating={settings.floatingNav}
                />
              ) : null}
            </>
          }
        >
          {/* Player background, per the playerBg setting. Blurred cover gets a light
          scrim fading it into the scaffold near the controls; gradient mode is the
          breathing cover-hue glow on the bare scaffold; hearth art shows on its
          own with no scrim so the picture stays fully visible. */}
          <View style={StyleSheet.absoluteFill} pointerEvents="none">
            {settings.playerBg === 'blurred' && nowPlaying.artworkUrl ? (
              <>
                <Image
                  source={{ uri: nowPlaying.artworkUrl }}
                  style={StyleSheet.absoluteFill}
                  blurRadius={40}
                />
                <LinearGradient
                  colors={[
                    withAlpha(colors.scaffold, 0.18),
                    withAlpha(colors.scaffold, 0.5),
                    colors.scaffold,
                  ]}
                  locations={[0, 0.62, 1]}
                  style={StyleSheet.absoluteFill}
                />
              </>
            ) : null}
            {settings.playerBg === 'hearth' ? (
              <>
                <Image source={HEARTH_BG} style={styles.hearthBg} resizeMode="cover" />
                {/* The hearth art is a dark photograph, but every control above it
                is painted with theme tokens - and in light mode those are
                near-black (#1b1916), so the transport buttons and labels
                disappeared into the picture (HS-MOBILEAPP-33).

                Same remedy the blurred branch already uses: fade the art into
                the scaffold so the foreground sits on its own theme's base
                near the controls. Lighter at the top, where the artwork should
                still read, and opaque at the very bottom where the transport
                lives. On a dark theme the scaffold is dark too, so this is
                close to a no-op and the picture keeps its presence. */}
                <LinearGradient
                  colors={[
                    withAlpha(colors.scaffold, 0.12),
                    withAlpha(colors.scaffold, 0.55),
                    colors.scaffold,
                  ]}
                  locations={[0, 0.62, 1]}
                  style={StyleSheet.absoluteFill}
                />
              </>
            ) : null}
            {settings.playerBg === 'gradient' ? <CoverGlow hue={hue} height={430} breathe /> : null}
          </View>

          {/* Focus view: a visible X to leave (swipe-down still works). */}
          {immersive && (
            <Animated.View
              entering={FadeIn.duration(DUR.base)}
              exiting={FadeOut.duration(DUR.fast)}
              style={styles.focusExit}
            >
              <IconButton
                name={icons.close}
                size={24}
                color={colors.textMuted}
                accessibilityLabel="Exit focus view"
                onPress={exit}
              />
            </Animated.View>
          )}

          {!immersive && (
            <Animated.View
              entering={FadeIn.duration(DUR.base)}
              exiting={FadeOut.duration(DUR.fast)}
            >
              {/* Header, three zones: [queue count] · [title/author or back-to-live]
              · [focus + sync]. The center carries the now-playing identity
              (marquees if long) and becomes the return-home action when browsed
              into the deck, so the cover keeps its full size below. */}
              <View style={styles.header}>
                {/* Left: queue chip (icon + count) opening the Queue sheet. */}
                <Touchable style={styles.queueChip} onPress={() => queueRef.current?.present()}>
                  <Icon name={icons.queue} size={16} color={colors.accent} />
                  <AppText variant="caption" style={{ fontWeight: '700' }}>
                    {queue.items.length}
                  </AppText>
                </Touchable>

                {/* Center: the book you're viewing - the playing book at index 0,
                else the browsed up-next book (marquees when long). */}
                <View style={styles.headerCenter}>
                  <Marquee>
                    <View style={styles.headerTitleRow}>
                      <AppText variant="label" numberOfLines={1} style={styles.headerTitleText}>
                        {deck.active?.title ?? nowPlaying.title}
                      </AppText>
                      <AppText variant="caption" color={colors.textMuted} numberOfLines={1}>
                        {deck.active?.author ?? nowPlaying.author}
                      </AppText>
                    </View>
                  </Marquee>
                </View>

                {/* Right: unread-notification bell (hidden when all read) +
                Focus-view entry + passive sync status glyph. */}
                <View style={styles.headerRight}>
                  <NotificationBell compact />
                  <IconButton
                    name={icons.focusView}
                    size={22}
                    color={colors.textMuted}
                    accessibilityLabel="Enter focus view"
                    onPress={enter}
                  />
                  <SyncStatusIcon />
                </View>
              </View>

              {carActive && (
                <View style={styles.carChip}>
                  <Icon name={icons.carMode} size={15} color={colors.accent} />
                  <AppText variant="caption" color={colors.textMuted}>
                    Playing in your car
                  </AppText>
                </View>
              )}

              {/* Whole-book progress bar + numeric strip for the PLAYING book. Made
              invisible (not removed) while browsing, so its space is reserved
              and nothing below shifts; the mini player carries the playing book
              while you browse. */}
              <View style={browsing ? styles.hiddenReserved : undefined} pointerEvents="none">
                {settings.clubsEnabled && activeClub ? (
                  <ReaderProgressRail
                    accessibilityLabel="Book Club reading progress"
                    readers={activeClub.members}
                    position={position}
                    duration={duration}
                    notes={activeClub.notes}
                    locked={activeClub.locked}
                    tone="page"
                    style={{ width: progressRailWidth, alignSelf: 'center' }}
                  />
                ) : coReaders.length > 0 ? (
                  <ReaderProgressRail
                    readers={withMe(coReaders, position, duration)}
                    position={position}
                    duration={duration}
                    tone="page"
                    style={{ width: progressRailWidth, alignSelf: 'center' }}
                  />
                ) : (
                  <View style={[styles.bookBarTrack, { width: progressRailWidth }]}>
                    <Animated.View style={[styles.bookBarFill, bookBarStyle]} />
                  </View>
                )}
                <View
                  style={[
                    styles.wholeBookStrip,
                    { maxWidth: contentMaxWidth, width: '100%', alignSelf: 'center' },
                  ]}
                >
                  <AppText variant="mono" color={colors.textMuted}>
                    {formatTimestamp(position)}
                  </AppText>
                  <AppText variant="mono" style={{ fontWeight: '700' }}>
                    {Math.round(bookProgress * 100)}%
                  </AppText>
                  <AppText variant="mono" color={colors.textMuted}>
                    -{formatTimestamp(Math.max(0, duration - position))}
                  </AppText>
                </View>
              </View>
            </Animated.View>
          )}

          {/* Carousel deck-position dots, above the cover per the layout. In normal
          flow here so they can't be clipped by the cover area's overflow. */}
          {!immersive && settings.carouselPlayer && deck.count > 1 && (
            <DeckDots
              count={deck.count}
              index={deck.index}
              fraction={deckFraction}
              onJump={(i) => deckJumpRef.current(i)}
            />
          )}

          {/* Cover fills the space between header and the pinned controls. The
          cover-tap overlays (zoom/bookmark/club strip) and the skip hotspots are shared
          between the plain cover and the carousel. */}
          {(() => {
            const coverOverlays = (
              <>
                {!immersive && (
                  <IconButton
                    name={isBookmarked ? icons.bookmarkFilled : icons.bookmark}
                    size={19}
                    color="#fff"
                    accessibilityLabel={isBookmarked ? 'Remove bookmark' : 'Add bookmark'}
                    onPress={onBookmark}
                    style={styles.bookmarkBtn}
                  />
                )}
                {!immersive && undoPosition !== null ? (
                  <ReturnPositionPill key="undo" kind="undo" position={undoPosition} />
                ) : (
                  !immersive &&
                  returnPosition !== null && (
                    <ReturnPositionPill key="furthest" position={returnPosition} />
                  )
                )}
                {/* Zoom lives in the cover's top-left corner now that a tap no
                    longer opens the lightbox. It goes away with the artwork -
                    there is nothing left to magnify. */}
                {!immersive && coverVisible && (
                  <IconButton
                    name={icons.search}
                    size={19}
                    color="#fff"
                    onPress={() => {
                      if (showInspectHint) dismissInspectHint()
                      setLightbox(true)
                    }}
                    style={styles.zoomBtn}
                    accessibilityLabel="Zoom the cover"
                  />
                )}
                {!immersive && followsAudio && (
                  <IconButton
                    name={icons.readAlong}
                    size={19}
                    color={READ_ALONG_GOLD}
                    onPress={() => {
                      haptics.select()
                      setBookInPlayer(true)
                    }}
                    style={coverVisible ? styles.bookBtn : styles.zoomBtn}
                    accessibilityLabel="Read along in place of the cover"
                  />
                )}
                {/* While the artwork is held, say what the speed jumped to - the
                    gesture is invisible otherwise. */}
                {boosting && (
                  <Animated.View
                    entering={FadeIn.duration(DUR.fast)}
                    exiting={FadeOut.duration(DUR.fast)}
                    style={styles.boostBadge}
                    pointerEvents="none"
                  >
                    <View style={styles.boostChip}>
                      <Icon name={icons.speed} size={13} color="#fff" />
                      <AppText variant="caption" color="#fff" style={{ fontWeight: '700' }}>
                        {`${rate.toFixed(2).replace(/\.?0+$/, '')}×`}
                      </AppText>
                    </View>
                  </Animated.View>
                )}
                {!immersive && !showClubStrip && showInspectHint && (
                  <Animated.View
                    entering={FadeIn.duration(DUR.base)}
                    exiting={FadeOut.duration(DUR.fast)}
                    style={styles.inspectHint}
                    pointerEvents="none"
                  >
                    <View style={styles.inspectHintChip}>
                      <Icon name={icons.speed} size={13} color="rgba(255,255,255,0.85)" />
                      <AppText variant="caption" color="rgba(255,255,255,0.85)">
                        hold cover to fast-forward
                      </AppText>
                    </View>
                  </Animated.View>
                )}
                {showClubStrip && activeClub && nowPlaying && (
                  <View style={styles.clubStrip}>
                    <PlayerClubStrip
                      club={activeClub}
                      itemId={nowPlaying.itemId}
                      position={position}
                      duration={duration}
                      onOpenClub={() =>
                        router.push(`/club/${encodeURIComponent(activeClub.id)}?from=now`)
                      }
                      onToast={toast.show}
                      onComposingChange={setClubComposing}
                    />
                  </View>
                )}
                {showCoReadersStrip && nowPlaying && (
                  <View style={styles.clubStrip}>
                    <PlayerCoReadersStrip
                      readers={coReaders}
                      itemId={nowPlaying.itemId}
                      bookTitle={nowPlaying.title}
                      position={position}
                      duration={duration}
                      onToast={toast.show}
                    />
                  </View>
                )}
              </>
            )
            const carouselOn = !immersive && settings.carouselPlayer
            // Double-tap the margin beside the artwork to skip. Shown in BOTH the
            // carousel and plain-cover layouts; in the carousel only on the live
            // page, so paging and skipping never fight. The gutter beside a
            // width-filling cover can be nearly zero, so the strips claim a usable
            // minimum and overlay the cover's edge when the margin is thin.
            const hotspotWidth = Math.max(HOTSPOT_MIN_WIDTH, carouselHotspotWidth)
            const hotspots =
              settings.skipHotspots && !clubComposing && (!carouselOn || deck.index === 0) ? (
                <>
                  <Pressable
                    onPress={() => onHotspotTap(-1)}
                    style={[styles.hotspotLeft, { width: hotspotWidth }]}
                    accessibilityLabel={`Skip back ${settings.skipBack} seconds`}
                  />
                  <Pressable
                    onPress={() => onHotspotTap(1)}
                    style={[styles.hotspotRight, { width: hotspotWidth }]}
                    accessibilityLabel={`Skip forward ${settings.skipForward} seconds`}
                  />
                </>
              ) : null
            if (showBook) {
              return (
                <View style={[styles.coverArea, styles.bookArea]}>
                  <PlayerPage
                    itemId={nowPlaying.itemId}
                    onShowCover={() => setBookInPlayer(false)}
                  />
                </View>
              )
            }
            return (
              <GestureDetector gesture={swipe}>
                <View
                  style={[styles.coverArea, clubComposing && styles.coverAreaComposing]}
                  onLayout={(e) => {
                    const h = e.nativeEvent.layout.height
                    setCoverAreaH((prev) => (Math.abs(prev - h) > 1 ? h : prev))
                  }}
                >
                  {carouselOn ? (
                    <PlayerCoverCarousel
                      liveItemId={nowPlaying.itemId}
                      liveTitle={nowPlaying.title}
                      liveAuthor={nowPlaying.author}
                      liveDuration={nowPlaying.duration}
                      liveArtworkUrl={nowPlaying.artworkUrl}
                      queue={queue.items}
                      coverWidth={coverWidth}
                      coverAspect={coverAspect}
                      coverVisible={coverVisible}
                      coverOpacity={coverOpacity}
                      pageWidth={width}
                      clubOverlaysEnabled={settings.clubsEnabled && settings.clubPlayerButton}
                      overlay={coverOverlays}
                      overlayActive={clubComposing}
                      skipFeedback={<SkipFeedbackOverlay ref={skipFeedbackRef} />}
                      hotspots={hotspots}
                      onLivePress={onCoverTap}
                      onLongPressPage={onCoverLongPress}
                      onLiveHoldStart={onCoverHoldStart}
                      onLiveHoldEnd={onCoverHoldEnd}
                      onDeckChange={onDeckChange}
                      onScrollFraction={onScrollFraction}
                    />
                  ) : (
                    // Plain cover: one card, no carousel (focus view, or the
                    // carousel turned off). The hotspots are SIBLINGS of the
                    // cover press target and drawn after it, so margin taps reach
                    // them instead of being swallowed by the cover.
                    <>
                      <View style={styles.coverTap}>
                        <Pressable
                          disabled={clubComposing}
                          onPress={onCoverTap}
                          onLongPress={onCoverHoldStart}
                          onPressOut={onCoverHoldEnd}
                          delayLongPress={300}
                          style={styles.coverPressTarget}
                        >
                          {/* The artwork can be hidden or faded (Player settings).
                          Hidden still renders the sized, empty press target, so
                          tap-to-play, the hold-to-boost gesture and the layout
                          around it all behave exactly as they do with a cover. */}
                          {coverVisible ? (
                            <Cover
                              uri={nowPlaying.artworkUrl}
                              itemId={nowPlaying.itemId}
                              width={coverWidth}
                              aspectRatio={coverAspect}
                              radius={radius.card}
                              fallback={{
                                hue,
                                initial: nowPlaying.title.charAt(0).toUpperCase(),
                                title: nowPlaying.title,
                              }}
                              style={[styles.cover, { opacity: coverOpacity }]}
                            />
                          ) : (
                            <View style={{ width: coverWidth, aspectRatio: coverAspect }} />
                          )}
                          <SkipFeedbackOverlay ref={skipFeedbackRef} />
                        </Pressable>
                        {coverOverlays}
                      </View>
                      {hotspots}
                    </>
                  )}
                </View>
              </GestureDetector>
            )
          })()}

          {/* Controls pinned to the bottom. Browsing an up-next book swaps in the
          deck transport (that book's progress + a big Play + a keep-controlling
          strip for the playing book); a distinct control set, not the live one
          reconfigured, so layouts stay clean across displays. */}
          <View
            style={[
              styles.controls,
              {
                maxWidth: contentMaxWidth,
                width: '100%',
                alignSelf: 'center',
                marginBottom: controlsBottomLift,
              },
              controlsRightInset > 0 && { paddingRight: spacing.xl + controlsRightInset },
            ]}
          >
            {browsing && deck.active ? (
              <DeckControls
                progress={browsedProgress}
                finished={browsedFinished}
                leftSec={browsedLeftSec}
                chapterLabel={
                  browsedChapter?.id === deck.active.itemId
                    ? formatChapterLabel(browsedChapter.title, browsedChapter.num)
                    : null
                }
                playSize={playSize}
                onPlay={() => deckPlayRef.current()}
              />
            ) : (
              <>
                {/* Focus view has no header, so it keeps a compact title line here;
            normally the title lives in the header's center zone. */}
                {immersive && (
                  <Marquee style={styles.titleLine}>
                    <View style={styles.titleRow}>
                      <AppText variant="title" numberOfLines={1} style={styles.titleText}>
                        {nowPlaying.title}
                      </AppText>
                      <AppText variant="label" color={colors.textMuted} numberOfLines={1}>
                        {nowPlaying.author}
                      </AppText>
                    </View>
                  </Marquee>
                )}

                <RemovedFromServerNotice itemId={nowPlaying.itemId} />

                <View style={styles.scrub}>
                  {!immersive && (
                    <TimelineMarkers
                      markers={timelineMarkers}
                      onOpenNote={(timeSec) => notesRef.current?.presentAt(timeSec)}
                      onAheadTeaser={(timeSec) =>
                        toast.show(`A note awaits at ${formatTimestamp(timeSec)}`)
                      }
                    />
                  )}
                  <Scrubber
                    ratio={chRatio}
                    playing={isPlaying}
                    elapsed={elapsedLabel}
                    remain={remainLabel}
                    chapter={chapterLabel}
                    onDrag={setPreviewRatio}
                    onSeek={seekToRatio}
                  />
                </View>

                {/* In immersive (Car Mode) the chapter-skip buttons drop to a second row
            beneath the play button, leaving the top row an evenly spaced
            rewind / play / forward trio for easy in-car reach. */}
                <View
                  style={[
                    styles.transport,
                    // Narrow rows trade the side padding for inter-button gaps
                    // (space-between spends padding at the edges, gaps between).
                    playSize < 84 && { paddingHorizontal: spacing.sm },
                    immersive && styles.transportImmersive,
                  ]}
                >
                  {/* Chapter-prev is gated on chapters existing; the rewind skip button
              always renders (a chapterless book still needs to skip back). */}
                  {!immersive ? (
                    <>
                      {hasChapters ? (
                        <TransportBtn
                          icon={icons.skipPrev}
                          ghost
                          compact={playSize < 84}
                          onPress={() => skipChapterOrFinish(-1)}
                        />
                      ) : null}
                      <SkipButton
                        dir={-1}
                        seconds={settings.skipBack}
                        color={colors.text}
                        onPress={() => skipBy(-1, settings.skipBack)}
                      />
                    </>
                  ) : null}
                  <View style={styles.playWrap}>
                    {buffering && <BufferingRing size={playSize + 12} />}
                    {/* Absolute so the caption appearing/disappearing never reflows
                the transport row - repeated skip taps must not move the buttons. */}
                    {buffering && !isLocalSource && (
                      <Animated.View
                        entering={FadeIn.duration(DUR.base)}
                        pointerEvents="none"
                        style={[styles.bufferCaption, { top: playSize + 6 }]}
                      >
                        <AppText variant="caption" color={colors.textMuted}>
                          Buffering...
                        </AppText>
                      </Animated.View>
                    )}
                    <SpringPressable
                      onPress={togglePlay}
                      style={[
                        styles.play,
                        { width: playSize, height: playSize, borderRadius: playSize / 2 },
                      ]}
                      scaleTo={0.9}
                    >
                      {/* Keyed remount so the pause/play glyph fades in rather than snapping. */}
                      <Animated.View
                        key={isPlaying ? 'pause' : 'play'}
                        entering={FadeIn.duration(DUR.fast)}
                      >
                        <Icon
                          name={isPlaying ? icons.pause : icons.play}
                          size={Math.round(playSize * (44 / 84))}
                          color={colors.onAccent}
                        />
                      </Animated.View>
                    </SpringPressable>
                  </View>
                  {!immersive ? (
                    <>
                      <SkipButton
                        dir={1}
                        seconds={settings.skipForward}
                        color={colors.text}
                        onPress={() => skipBy(1, settings.skipForward)}
                      />
                      {hasChapters ? (
                        <TransportBtn
                          icon={icons.skipNext}
                          ghost
                          compact={playSize < 84}
                          onPress={() => skipChapterOrFinish(1)}
                        />
                      ) : null}
                    </>
                  ) : null}
                </View>

                {immersive && hasChapters && (
                  <Animated.View entering={FadeIn.duration(DUR.base)} style={styles.chapterSkipRow}>
                    <TransportBtn icon={icons.skipPrev} onPress={() => skipChapterOrFinish(-1)} />
                    <SkipButton
                      dir={-1}
                      seconds={settings.skipBack}
                      color={colors.text}
                      onPress={() => skipBy(-1, settings.skipBack)}
                    />
                    <SkipButton
                      dir={1}
                      seconds={settings.skipForward}
                      color={colors.text}
                      onPress={() => skipBy(1, settings.skipForward)}
                    />
                    <TransportBtn icon={icons.skipNext} onPress={() => skipChapterOrFinish(1)} />
                  </Animated.View>
                )}

                {!immersive && (
                  <Animated.View
                    entering={FadeIn.duration(DUR.base)}
                    exiting={FadeOut.duration(DUR.fast)}
                    style={styles.actionRow}
                  >
                    {onScreenKeys.map((key) => {
                      const a = actionMap[key]
                      return (
                        <ActionBtn
                          key={key}
                          icon={a.icon}
                          label={a.label}
                          iconOnly={iconOnly}
                          disabled={a.disabled}
                          active={a.active}
                          depletion={a.depletion}
                          onPress={a.onPress}
                        />
                      )
                    })}
                    {showMore && (
                      <ActionBtn
                        icon={icons.more}
                        label="More"
                        iconOnly={iconOnly}
                        onPress={() => moreRef.current?.present()}
                      />
                    )}
                  </Animated.View>
                )}
              </>
            )}
          </View>

          <CoverLightbox
            visible={lightbox}
            uri={nowPlaying.artworkUrl}
            title={nowPlaying.title}
            author={nowPlaying.author}
            hue={hue}
            onClose={() => setLightbox(false)}
          />

          <Toast message={toast.message} />

          <ChaptersSheet ref={chaptersRef} />
          <SpeedSheet ref={speedRef} />
          <SleepSheet
            ref={sleepRef}
            onEditBehavior={() => {
              sleepRef.current?.dismiss()
              router.push('/settings/sleep')
            }}
          />
          <QueueSheet
            ref={queueRef}
            onJump={async (itemId) => {
              const saved = getProgressState().byId.get(itemId)
              try {
                await playItemById(itemId)
              } catch {
                toast.show(
                  isOfflineMode()
                    ? offlinePlayBlockedMessage(itemId)
                    : "Couldn't start that book. Try again in a moment.",
                )
                return
              }
              if (!saved?.isFinished && (saved?.currentTime ?? 0) > 0)
                requestSeek(saved!.currentTime)
              router.replace('/player')
            }}
          />
          <MoreSheet
            ref={moreRef}
            actions={trayKeys.map((k) => {
              const a = actionMap[k]
              // Surface a live-state badge on the tiles worth glancing at.
              const badge =
                k === 'bookmarks'
                  ? bookmarks.length
                  : k === 'notes'
                    ? timelineMarkers.length
                    : undefined
              return { ...a, badge }
            })}
            onSettings={() => {
              moreRef.current?.dismiss()
              playerSettingsRef.current?.present()
            }}
            onEdit={() => {
              moreRef.current?.dismiss()
              router.push('/settings/player-buttons')
            }}
          />
          <PlayerSettingsSheet ref={playerSettingsRef} />
          <RecentSheet
            ref={recentRef}
            itemId={nowPlaying.itemId}
            chapters={chapters}
            onSeek={requestSeek}
          />
          <BookmarksSheet
            ref={bookmarksRef}
            bookmarks={bookmarks}
            onSeek={requestSeek}
            onRemove={removeBookmark}
            onMove={moveBookmark}
          />
          <PlayerNotesSheet ref={notesRef} onToast={(msg) => toast.show(msg)} />
          <BookActionsSheet
            ref={bookActionsRef}
            onToast={(msg) => toast.show(msg)}
            onShare={(book) => shareRef.current?.present(book)}
          />
          <ShareBookSheet ref={shareRef} onError={(msg) => toast.show(msg)} />
          {libraryId && (
            <AddToListSheet
              ref={addToListRef}
              libraryId={libraryId}
              libraryItemId={nowPlaying.itemId}
              onAdded={(msg) => toast.show(msg)}
            />
          )}
        </Screen>
      </Animated.View>
    </GestureDetector>
  )
}

/** The pushed `/player` route: the full surface with a collapse button. */
export default function PlayerScreen() {
  return <PlayerSurface />
}

/**
 * Deck-position dots as a scrolling track under a fixed center pointer: all dots
 * ride a track that slides so the active dot always sits under the accent
 * pointer at the viewport's center. Paging feels like turning a wheel past a
 * fixed marker (not a static set reshuffling), and the whole track stays one
 * line regardless of deck size. Tap anywhere on a dot to jump to it.
 */
const DOT_PITCH = 16 // per-dot spacing (dot + gap)
const DOT_VIEWPORT = 9 * DOT_PITCH // visible width (~9 dots)
function DeckDots({
  count,
  index,
  fraction,
  onJump,
}: {
  count: number
  index: number
  /** Live fractional page position (0..count-1), driving the track in sync
   *  with the finger; falls back toward `index` when idle. */
  fraction: SharedValue<number>
  onJump: (i: number) => void
}) {
  const { colors, shadow } = useTheme()
  const styles = useMemo(() => makeStyles(colors, shadow), [colors, shadow])
  // Translate the track so the LIVE fractional position sits under the center
  // pointer - so the dots slide continuously with the artwork, not on settle.
  const trackStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: DOT_VIEWPORT / 2 - (fraction.value + 0.5) * DOT_PITCH }],
  }))
  return (
    <View style={styles.deckDotsViewport}>
      {/* Fixed accent pointer at the center; the track scrolls under it. */}
      <View style={styles.deckPointer} pointerEvents="none" />
      <Animated.View style={[styles.deckTrack, trackStyle]}>
        {Array.from({ length: count }).map((_, i) => {
          const dist = Math.abs(i - index)
          // Fade dots as they get farther from the pointer so the ends trail off.
          const opacity = dist === 0 ? 0.15 : Math.max(0.18, 0.55 - dist * 0.09)
          return (
            <Pressable
              key={i}
              onPress={() => onJump(i)}
              hitSlop={{ top: 10, bottom: 10, left: 2, right: 2 }}
              style={styles.deckDotSlot}
            >
              <View
                style={[styles.deckDot, { backgroundColor: withAlpha(colors.text, opacity) }]}
              />
            </Pressable>
          )
        })}
      </Animated.View>
    </View>
  )
}

/**
 * Deck transport: shown while browsing an up-next book. The browsed book's
 * read-only whole-book progress + a big Play that switches to it. The playing
 * book stays controllable via the real mini player docked below (rendered by
 * the player while browsing).
 */
function DeckControls({
  progress,
  finished,
  leftSec,
  chapterLabel,
  playSize,
  onPlay,
}: {
  progress: number
  finished: boolean
  /** Seconds left in the book (null if not started / unknown). */
  leftSec: number | null
  /** Chapter left off on, e.g. "Ch 23 · Career Moves" (null until fetched). */
  chapterLabel: string | null
  /** Diameter of the big Play, matching the live transport's. */
  playSize: number
  onPlay: () => void
}) {
  const { colors, shadow } = useTheme()
  const styles = useMemo(() => makeStyles(colors, shadow), [colors, shadow])
  const pct = Math.round(Math.max(0, Math.min(1, progress)) * 100)
  const started = pct > 0 && !finished
  // Status line under the bar: for an in-progress book, the chapter left off on
  // and time remaining; otherwise a simple Finished / Not started.
  const statusRight = finished
    ? 'Finished'
    : started && leftSec != null
      ? `${formatDuration(leftSec)} left`
      : 'Not started'
  return (
    <Animated.View entering={FadeIn.duration(DUR.fast)}>
      {/* Title/author live in the header center; here we just show the browsed
          book's progress + Play. */}
      <View style={[styles.deckProgRow, { marginTop: 0 }]}>
        <View style={styles.deckProgTrack}>
          <View style={[styles.deckProgFill, { width: `${pct}%` }]} />
        </View>
        <AppText variant="caption" color={colors.textMuted}>
          {statusRight}
        </AppText>
      </View>
      {started && chapterLabel ? (
        <AppText
          variant="caption"
          color={colors.textMuted}
          numberOfLines={1}
          style={styles.deckChapter}
        >
          Left off in {chapterLabel}
        </AppText>
      ) : null}

      {/* Big Play switches to this book. */}
      <View style={styles.deckPlayRow}>
        <SpringPressable
          onPress={onPlay}
          style={[styles.play, { width: playSize, height: playSize, borderRadius: playSize / 2 }]}
          scaleTo={0.9}
        >
          <Icon
            name={finished ? icons.replay : icons.play}
            size={Math.round(playSize * (40 / 84))}
            color={colors.onAccent}
          />
        </SpringPressable>
      </View>
      <AppText variant="caption" color={colors.textMuted} style={styles.deckPlayHint}>
        {finished ? 'Listen again' : started ? 'Resume this book' : 'Start this book'}
      </AppText>
    </Animated.View>
  )
}

/** A thin accent ring that spins around the play button while buffering. */
function BufferingRing({ size }: { size: number }) {
  const { colors } = useTheme()
  const spin = useSharedValue(0)
  const reduceMotion = useReducedMotion()
  useEffect(() => {
    // The ring still shows that buffering is happening; only the perpetual
    // rotation stops under Reduce Motion.
    if (reduceMotion) {
      spin.value = 0
      return
    }
    spin.value = withRepeat(withTiming(1, { duration: 900, easing: Easing.linear }), -1, false)
    return () => cancelAnimation(spin)
  }, [reduceMotion, spin])
  const style = useAnimatedStyle(() => ({ transform: [{ rotate: `${spin.value * 360}deg` }] }))
  return (
    <Animated.View
      pointerEvents="none"
      style={[
        {
          position: 'absolute',
          width: size,
          height: size,
          borderRadius: size / 2,
          borderWidth: 2.5,
          borderColor: withAlpha(colors.accent, 0.25),
          borderTopColor: colors.accent,
        },
        style,
      ]}
    />
  )
}

/** A borderless, tappable transport button (rewind / skip / forward). Chapter
 *  prev/next pass `ghost` to render muted, separating them from the always-on
 *  skip buttons. */
function TransportBtn({
  icon,
  onPress,
  ghost,
  compact,
}: {
  icon: (typeof icons)[keyof typeof icons]
  onPress: () => void
  ghost?: boolean
  /** Narrow transport rows: shrink the box (hitSlop keeps the touch target). */
  compact?: boolean
}) {
  const { colors, shadow } = useTheme()
  const styles = useMemo(() => makeStyles(colors, shadow), [colors, shadow])
  return (
    <SpringPressable
      onPress={onPress}
      hitSlop={compact ? 14 : 10}
      style={[styles.transportBtn, compact && { width: 44, height: 44 }]}
      scaleTo={0.85}
    >
      <Icon name={icon} size={ghost ? 30 : 34} color={ghost ? colors.textMuted : colors.text} />
    </SpringPressable>
  )
}

function ActionBtn({
  icon,
  label,
  onPress,
  disabled,
  active,
  depletion,
  iconOnly,
}: {
  icon: (typeof icons)[keyof typeof icons]
  label: string
  onPress: () => void
  disabled?: boolean
  active?: boolean
  /** 0..1 remaining fraction for the sleep timer's winding-down bar. */
  depletion?: number | null
  /** Drop the label to fit more buttons per row (the "Icon only" setting). */
  iconOnly?: boolean
}) {
  const { colors, shadow } = useTheme()
  const styles = useMemo(() => makeStyles(colors, shadow), [colors, shadow])
  // A running duration/clock sleep timer turns the whole button into a
  // countdown bar: an accent-tinted fill drains left-to-right behind the
  // content, and in icon-only mode the label (a time like "12:34") stands in
  // for the icon so the compact button still shows the countdown.
  const showCountdown = active && depletion != null
  return (
    <SpringPressable
      style={[
        styles.actionBtn,
        iconOnly && styles.actionBtnIconOnly,
        active && styles.actionBtnActive,
        disabled && { opacity: 0.35 },
      ]}
      scaleTo={0.94}
      onPress={disabled ? undefined : onPress}
      disabled={disabled}
    >
      {showCountdown && (
        <View
          pointerEvents="none"
          style={[styles.actionBtnFill, { width: `${(depletion ?? 0) * 100}%` }]}
        />
      )}
      {showCountdown && iconOnly ? (
        <AppText color={colors.accent} numberOfLines={1} style={styles.actionBtnCountdown}>
          {label}
        </AppText>
      ) : (
        <Icon name={icon} size={21} color={active ? colors.accent : colors.text} />
      )}
      {!iconOnly && (
        <AppText
          variant="caption"
          color={active ? colors.accent : colors.textMuted}
          numberOfLines={1}
        >
          {label}
        </AppText>
      )}
    </SpringPressable>
  )
}

// ---- More sheet ----

const MoreSheet = forwardRef<
  SheetHandle,
  {
    /** The tray-placed action descriptors, already resolved by the player. */
    actions: {
      key: PlayerActionKey
      icon: (typeof icons)[keyof typeof icons]
      label: string
      disabled?: boolean
      active?: boolean
      /** A live-state badge count (e.g. saved bookmarks / notes threads). */
      badge?: number
      onPress: () => void
    }[]
    onSettings: () => void
    onEdit: () => void
  }
>(function MoreSheet({ actions, onSettings, onEdit }, ref) {
  const colors = useColors()
  const moreStyles = useMemo(() => makeMoreStyles(colors), [colors])
  const sheetRef = useRef<SheetRef>(null)
  useImperativeHandle(ref, () => ({
    present: () => sheetRef.current?.present(),
    dismiss: () => sheetRef.current?.dismiss(),
  }))

  return (
    <Sheet ref={sheetRef} title="More">
      {/* A 3-across grid of one-tap launch tiles for the tray actions (reads by
          icon, packs into the thumb arc, mirrors the on-screen action row). */}
      <View style={moreStyles.grid}>
        {actions.map((a) => (
          <SpringPressable
            key={a.key}
            style={[
              moreStyles.tile,
              a.disabled && { opacity: 0.35 },
              a.active && moreStyles.tileActive,
            ]}
            scaleTo={0.94}
            onPress={
              a.disabled
                ? undefined
                : () => {
                    sheetRef.current?.dismiss()
                    a.onPress()
                  }
            }
            disabled={a.disabled}
          >
            {a.badge != null && a.badge > 0 ? (
              <View style={moreStyles.badge}>
                <AppText variant="caption" color={colors.onAccent} style={moreStyles.badgeText}>
                  {a.badge}
                </AppText>
              </View>
            ) : null}
            <Icon name={a.icon} size={24} color={a.active ? colors.accent : colors.text} />
            <AppText
              variant="caption"
              numberOfLines={1}
              color={a.active ? colors.accent : colors.textMuted}
            >
              {a.label}
            </AppText>
          </SpringPressable>
        ))}
      </View>

      {/* Pinned rows: card-style buttons that drill into a sub-surface, set off
          from the launch grid by a divider. */}
      <View style={moreStyles.divider} />
      <Touchable style={moreStyles.pinnedRow} onPress={onSettings}>
        <View style={[moreStyles.pinnedIcon, { backgroundColor: colors.accentWash }]}>
          <Icon name={icons.tune} size={20} color={colors.accent} />
        </View>
        <View style={{ flex: 1 }}>
          <AppText variant="label">Player settings</AppText>
          <AppText variant="caption" color={colors.textMuted}>
            Speed, skips, sleep, and more
          </AppText>
        </View>
        <Icon name={icons.chevronRight} size={20} color={colors.textMuted} />
      </Touchable>
      <Touchable style={moreStyles.pinnedRow} onPress={onEdit}>
        <View style={moreStyles.pinnedIcon}>
          <Icon name={icons.dragHandle} size={20} color={colors.textMuted} />
        </View>
        <View style={{ flex: 1 }}>
          <AppText variant="label">Edit these buttons</AppText>
          <AppText variant="caption" color={colors.textMuted}>
            Choose what shows on the player
          </AppText>
        </View>
        <Icon name={icons.chevronRight} size={20} color={colors.textMuted} />
      </Touchable>
    </Sheet>
  )
})

const makeMoreStyles = (colors: Palette) =>
  StyleSheet.create({
    grid: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing.sm,
    },
    tile: {
      // Three per row: (100% - 2 gaps) / 3. Compact fixed height (not a full
      // square) so the grid doesn't tower and leave dead vertical space.
      width: '31.5%',
      height: 78,
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.xs,
      borderRadius: radius.card,
      backgroundColor: colors.fill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
    },
    tileActive: { backgroundColor: colors.accentWash, borderColor: colors.accent },
    badge: {
      position: 'absolute',
      top: 8,
      right: 8,
      minWidth: 18,
      height: 18,
      paddingHorizontal: 5,
      borderRadius: 9,
      backgroundColor: colors.accent,
      alignItems: 'center',
      justifyContent: 'center',
    },
    badgeText: { fontSize: 10, fontWeight: '700', lineHeight: 15 },
    pinnedRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      paddingVertical: spacing.sm,
      paddingHorizontal: spacing.md,
      marginBottom: spacing.sm,
      borderRadius: radius.card,
      backgroundColor: colors.fill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
    },
    pinnedIcon: {
      width: 38,
      height: 38,
      borderRadius: radius.row,
      backgroundColor: colors.elevated,
      alignItems: 'center',
      justifyContent: 'center',
    },
    divider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.hairline,
      marginTop: spacing.lg,
      marginBottom: spacing.md,
    },
  })

// ---- Recent sessions sheet ----

interface RecentSession {
  id: string
  startTime: number
  currentTime: number
  timeListening: number
  startedAt: number
  deviceInfo?: ABSDeviceInfo
}

/** A unified Recent Listens row: the live "Now" session, a local unsynced
 *  session, or a confirmed server session. `synced` drives the green/orange
 *  accent so the list doubles as a sync dashboard. */
interface RecentRow {
  key: string
  kind: 'live' | 'pending' | 'server'
  synced: boolean
  offline: boolean
  startedAt: number
  startTime: number
  currentTime: number
  timeListening: number
  deviceInfo?: ABSDeviceInfo
}

const RecentSheet = forwardRef<
  SheetHandle,
  {
    itemId: string
    chapters: { title: string; start: number; end: number }[]
    onSeek: (sec: number) => void
  }
>(function RecentSheet({ itemId, chapters, onSeek }, ref) {
  const colors = useColors()
  const recentStyles = useMemo(() => makeRecentStyles(colors), [colors])
  const sheetRef = useRef<SheetRef>(null)
  const overflowRef = useRef<SheetRef>(null)
  // The row whose "…" overflow is open (start/end jump targets).
  const [overflow, setOverflow] = useState<{ start: number; end: number } | null>(null)
  const [sessions, setSessions] = useState<RecentSession[] | null>(null)
  const [open, setOpen] = useState(false)

  // Live sync state (drives the pinned "Now" row + which rows read as unsynced).
  const sync = useSyncExternalStore(subscribeSyncState, getSyncState)
  // Subscribed for re-renders; the rows themselves come from pendingSessionsFor.
  const pending = useSyncExternalStore(subscribePendingSessions, getPendingSessionState)
  // Tick once a second while the sheet is open so the live row counts up.
  const [, force] = useState(0)
  useEffect(() => {
    if (!open) return
    const t = setInterval(() => force((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [open])

  // Server-first, falling back to the cached history for a downloaded book, so
  // the sheet isn't blank the moment the server is unreachable.
  const load = useCallback(() => {
    recentSessionsFor(itemId)
      .then(setSessions)
      .catch(() => setSessions([]))
  }, [itemId])

  // Re-fetch every time the sheet opens - sessions grow while you listen (and a
  // new one starts after the sleep timer stops), so a stale mount-time fetch
  // would miss them until the whole player was torn down and rebuilt.
  useImperativeHandle(ref, () => ({
    present: () => {
      setSessions(null)
      setOpen(true)
      load()
      sheetRef.current?.present()
    },
    dismiss: () => sheetRef.current?.dismiss(),
  }))

  useEffect(() => {
    load()
  }, [load])

  // Match the main player's time display: in chapter mode the Recent Listens
  // timecodes read chapter-relative (e.g. 3:12 into Chapter 8), not book-overall.
  const settings = useSyncExternalStore(subscribeSettings, getSettingsState)
  const chapterMode = settings.scrubber === 'chapter' && chapters.length > 0

  const chapterAt = (sec: number) => chapters.find((ch) => sec >= ch.start && sec < ch.end) ?? null

  // Position to show for a book-overall second: chapter-relative in chapter mode
  // (offset from that second's chapter start), otherwise the raw book position.
  const shownPos = (sec: number) => {
    if (!chapterMode) return sec
    const c = chapterAt(sec)
    return c ? sec - c.start : sec
  }

  // Unified, sync-aware row list: the live "Now" session (in progress), any local
  // sessions not yet on the server (orange = unsynced), then the server's
  // confirmed sessions (green = synced), newest first.
  const rows: RecentRow[] = useMemo(() => {
    const out: RecentRow[] = []
    const live = sync.live
    if (live && live.itemId === itemId) {
      out.push({
        key: 'live',
        kind: 'live',
        synced: sync.status === 'synced',
        offline: sync.status === 'failed',
        startedAt: live.startedAt,
        startTime: live.startTime,
        currentTime: live.currentTime,
        timeListening: live.timeListening,
      })
    }
    // EVERY banked listen of this book, newest first - not just the latest. A
    // multi-day outage is a series of real sessions, and collapsing them to one
    // row hid (and used to actually discard) all but the most recent.
    for (const local of pendingSessionsFor(itemId)) {
      // The live row is the same listen still in progress; don't show it twice.
      if (live && live.itemId === itemId && local.startedAt === live.startedAt) continue
      out.push({
        key: `pending:${local.id}`,
        kind: 'pending',
        synced: false,
        offline: true,
        startedAt: local.startedAt,
        startTime: Math.max(0, local.currentTime - local.timeListening),
        currentTime: local.currentTime,
        timeListening: local.timeListening,
      })
    }
    for (const s of sessions ?? []) {
      out.push({
        key: s.id,
        kind: 'server',
        synced: true,
        offline: false,
        startedAt: s.startedAt,
        startTime: s.startTime,
        currentTime: s.currentTime,
        timeListening: s.timeListening,
        deviceInfo: s.deviceInfo,
      })
    }
    return out
  }, [sync, pending, sessions, itemId])

  return (
    <>
      <Sheet ref={sheetRef} kicker="Recent Listens" snapPoints={['60%']}>
        {!sessions && rows.length === 0 ? (
          <AppText variant="meta" color={colors.textMuted}>
            Loading...
          </AppText>
        ) : rows.length === 0 ? (
          <AppText
            variant="meta"
            color={colors.textMuted}
            style={{ textAlign: 'center', paddingVertical: spacing.xl }}
          >
            You haven't listened to this book yet.
          </AppText>
        ) : (
          <BottomSheetScrollView showsVerticalScrollIndicator={false}>
            {rows.map((r) => {
              const startCh = chapterAt(r.startTime)?.title ?? null
              const endCh = chapterAt(r.currentTime)?.title ?? null
              // Green once confirmed on the server; ember while unsynced/in-progress.
              const accent = r.synced ? colors.success : colors.accent
              const live = r.kind === 'live'
              const started = new Date(r.startedAt)
              return (
                <Touchable
                  key={r.key}
                  style={[recentStyles.row, live && recentStyles.liveRow]}
                  // Tapping the row opens a small popover to choose Start over vs
                  // Resume (session end) - no more three crammed tap targets. The
                  // live "Now" row isn't a jump target.
                  onPress={
                    live
                      ? undefined
                      : () => {
                          setOverflow({ start: r.startTime, end: r.currentTime })
                          overflowRef.current?.present()
                        }
                  }
                >
                  <View style={{ flex: 1, gap: 3 }}>
                    <View style={recentStyles.durationRow}>
                      {/* Confirmed server rows show which device recorded them
                        (Apple/Android/Car/Web); the accent tint doubles as sync
                        status. Live/pending rows stay on a cloud glyph so the
                        row reads as an in-flight sync rather than a device. */}
                      {r.kind === 'server' ? (
                        <DeviceKindIcon deviceInfo={r.deviceInfo} size={15} color={accent} />
                      ) : (
                        <Icon
                          name={
                            r.offline
                              ? icons.cloudOff
                              : r.synced
                                ? icons.cloudDone
                                : icons.cloudQueue
                          }
                          size={15}
                          color={accent}
                        />
                      )}
                      <AppText variant="label" color={accent}>
                        {formatTimestamp(r.timeListening)} listened
                      </AppText>
                      <AppText variant="caption" color={colors.textMuted}>
                        {live
                          ? `Now · started ${started.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
                          : r.kind === 'pending'
                            ? 'Not synced yet'
                            : started.toLocaleDateString()}
                      </AppText>
                    </View>
                    {/* The resume point: tapping the row jumps here (session end).
                      The overflow covers start/end for the rare cases. */}
                    <View style={recentStyles.timecodeRow}>
                      <AppText variant="mono" color={accent}>
                        {'→ '}
                        {formatTimestamp(shownPos(r.currentTime))}
                      </AppText>
                    </View>
                    {(startCh || endCh) && (
                      <AppText variant="caption" color={colors.textMuted} numberOfLines={1}>
                        {startCh && endCh && startCh !== endCh
                          ? `${startCh} → ${endCh}`
                          : (endCh ?? startCh)}
                      </AppText>
                    )}
                  </View>
                  {/* The whole row opens the Start-over / Resume popover. */}
                  {!live && <Icon name={icons.chevronRight} size={20} color={colors.textMuted} />}
                </Touchable>
              )
            })}
          </BottomSheetScrollView>
        )}
      </Sheet>

      {/* Compact popover: pick where to pick this session up. Start over restarts
        from the session's beginning; Resume drops you at where it ended. */}
      <Sheet ref={overflowRef} kicker="This session" stackBehavior="push">
        <View style={recentStyles.popover}>
          <Touchable
            style={recentStyles.popoverBtn}
            onPress={() => {
              if (overflow) onSeek(overflow.start)
              overflowRef.current?.dismiss()
              sheetRef.current?.dismiss()
            }}
          >
            <Icon name={icons.replay} size={24} color={colors.text} />
            <View style={{ flex: 1 }}>
              <AppText variant="label">Start over</AppText>
              <AppText variant="caption" color={colors.textMuted}>
                From {overflow ? formatTimestamp(shownPos(overflow.start)) : ''}
              </AppText>
            </View>
          </Touchable>
          <Touchable
            style={[recentStyles.popoverBtn, recentStyles.popoverBtnPrimary]}
            onPress={() => {
              if (overflow) onSeek(overflow.end)
              overflowRef.current?.dismiss()
              sheetRef.current?.dismiss()
            }}
          >
            <Icon name={icons.play} size={24} color={colors.onAccent} />
            <View style={{ flex: 1 }}>
              <AppText variant="label" color={colors.onAccent}>
                Resume
              </AppText>
              <AppText variant="caption" color={colors.onAccent} style={{ opacity: 0.85 }}>
                At {overflow ? formatTimestamp(shownPos(overflow.end)) : ''}
              </AppText>
            </View>
          </Touchable>
        </View>
      </Sheet>
    </>
  )
})

const makeRecentStyles = (colors: Palette) =>
  StyleSheet.create({
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      paddingVertical: spacing.md,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.hairline,
    },
    liveRow: {
      backgroundColor: colors.accentWash,
      borderRadius: radius.card,
      paddingHorizontal: spacing.md,
      borderBottomWidth: 0,
      marginBottom: spacing.xs,
    },
    durationRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
    timecodeRow: { flexDirection: 'row', alignItems: 'center' },
    // Compact popover: two stacked choice buttons, not a full row list.
    popover: { gap: spacing.sm, paddingBottom: spacing.md },
    popoverBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      paddingVertical: spacing.md,
      paddingHorizontal: spacing.lg,
      borderRadius: radius.card,
      backgroundColor: colors.fill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.hairline,
    },
    popoverBtnPrimary: { backgroundColor: colors.accent, borderColor: colors.accent },
  })

const makeStyles = (colors: Palette, shadow: ActiveTheme['shadow']) =>
  StyleSheet.create({
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
    },
    // Center zone flexes to fill between the queue chip and the right controls;
    // its Marquee clips + scrolls a long title/author within this width.
    headerCenter: { flex: 1, minWidth: 0, alignItems: 'center' },
    headerTitleRow: { flexDirection: 'row', alignItems: 'baseline', gap: 6 },
    headerTitleText: { fontWeight: '700' },
    headerRight: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    // Floating back-to-now-playing button, anchored just above the controls.
    focusExit: {
      alignItems: 'flex-end',
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.sm,
    },
    // Fixed-width viewport; the dot track scrolls under a centered pointer.
    deckDotsViewport: {
      width: DOT_VIEWPORT,
      height: 16,
      alignSelf: 'center',
      marginVertical: spacing.sm,
      overflow: 'hidden',
      justifyContent: 'center',
    },
    // The accent pointer: a fixed pill at the viewport center (the "arrow" the
    // dots scroll past).
    deckPointer: {
      position: 'absolute',
      alignSelf: 'center',
      width: 16,
      height: 8,
      borderRadius: 4,
      backgroundColor: colors.accent,
      zIndex: 1,
    },
    deckTrack: {
      position: 'absolute',
      left: 0,
      flexDirection: 'row',
      alignItems: 'center',
    },
    // Each dot occupies one pitch so the track's math (index * pitch) lines up.
    deckDotSlot: { width: DOT_PITCH, height: 16, alignItems: 'center', justifyContent: 'center' },
    deckDot: { width: 7, height: 7, borderRadius: 3.5 },
    carChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      alignSelf: 'center',
      marginBottom: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: 5,
      borderRadius: radius.pill,
      backgroundColor: colors.accentWash,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.accent,
    },
    bookBarTrack: {
      height: 2,
      alignSelf: 'center',
      borderRadius: 1,
      backgroundColor: colors.fillStrong,
      overflow: 'hidden',
    },
    bookBarFill: { height: 2, borderRadius: 1, backgroundColor: colors.accent },
    wholeBookStrip: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: spacing.xl,
      marginTop: 6,
    },
    // Keep an element's layout footprint but make it invisible + inert, so
    // toggling it doesn't reflow the rest (used for the whole-book strip while
    // browsing the deck).
    hiddenReserved: { opacity: 0 },
    coverArea: {
      flex: 1,
      // minHeight:0 lets this flex child actually shrink below its content size
      // (RN flex children default to minHeight:auto and refuse to shrink), and
      // overflow:hidden clips a cover that's still taller than the space left
      // after the controls - so the artwork can never bleed down over the title.
      // coverMaxH bounds the cover to a fraction of screen height, but on a short
      // screen the real flex space is less than that fraction; this keeps the
      // overlap from happening regardless of device.
      minHeight: 0,
      overflow: 'hidden',
      alignItems: 'center',
      justifyContent: 'center',
      // No horizontal padding: the carousel spans the full screen width so the
      // neighbor covers peek to the true edges. The centered cover is capped at
      // coverWidth, and Focus view's single cover is likewise well within the
      // screen, so neither needs page padding here.
    },
    // The keyboard-aware inline club composer may need to rise beyond the
    // measured artwork slot at large display/text scales. Let it float over the
    // player chrome while composing; the artwork itself remains size-capped.
    coverAreaComposing: { overflow: 'visible', zIndex: 30, elevation: 30 },
    // Full-strength art. A scaffold-fading gradient sits over it so the
    // theme-token controls stay legible - see the hearth branch above.
    hearthBg: {
      position: 'absolute',
      top: 0,
      bottom: 0,
      left: 0,
      right: 0,
      width: '100%',
      height: '100%',
    },
    coverTap: { position: 'relative' },
    coverPressTarget: { borderRadius: radius.card, overflow: 'hidden' },
    // Skip hotspots fill the margins beside the artwork (edge to cover). Top/
    // bottom are inset so they don't overlap the header or the controls.
    hotspotLeft: { position: 'absolute', left: 0, top: 0, bottom: 0 },
    hotspotRight: { position: 'absolute', right: 0, top: 0, bottom: 0 },
    cover: { backgroundColor: colors.high },
    bookmarkBtn: {
      position: 'absolute',
      top: 10,
      right: 10,
      width: 36,
      height: 36,
      borderRadius: 18,
      backgroundColor: 'rgba(20,17,15,0.5)',
      alignItems: 'center',
      justifyContent: 'center',
    },
    clubStrip: {
      position: 'absolute',
      left: 10,
      right: 10,
      bottom: 10,
      zIndex: 20,
    },
    zoomBtn: {
      position: 'absolute',
      top: 10,
      left: 10,
      width: 36,
      height: 36,
      borderRadius: 18,
      backgroundColor: 'rgba(20,17,15,0.5)',
      alignItems: 'center',
      justifyContent: 'center',
    },
    bookBtn: {
      position: 'absolute',
      top: 54,
      left: 10,
      width: 36,
      height: 36,
      borderRadius: 18,
      backgroundColor: 'rgba(20,17,15,0.5)',
      alignItems: 'center',
      justifyContent: 'center',
    },
    bookArea: { paddingHorizontal: spacing.lg, paddingVertical: spacing.sm },
    // Speed readout while the artwork is held down (hold-to-fast-forward).
    boostBadge: {
      position: 'absolute',
      top: 10,
      left: 0,
      right: 0,
      flexDirection: 'row',
      justifyContent: 'center',
    },
    boostChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      paddingHorizontal: spacing.md,
      paddingVertical: 5,
      borderRadius: radius.pill,
      backgroundColor: withAlpha(colors.accent, 0.92),
    },
    // One-time gesture hint chip, bottom-center of the cover. The
    // absolute wrapper spans the cover width so the chip centers within it.
    inspectHint: {
      position: 'absolute',
      bottom: 10,
      left: 0,
      right: 0,
      flexDirection: 'row',
      justifyContent: 'center',
    },
    inspectHintChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      paddingHorizontal: spacing.md,
      paddingVertical: 5,
      borderRadius: radius.pill,
      backgroundColor: 'rgba(20,17,15,0.7)',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: 'rgba(255,255,255,0.14)',
    },
    controls: {
      paddingHorizontal: spacing.xl,
      paddingBottom: spacing.lg,
    },
    // ---- Deck (browsed up-next book) transport ----
    deckProgRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      marginTop: spacing.md,
    },
    deckProgTrack: {
      flex: 1,
      height: 6,
      borderRadius: 3,
      backgroundColor: colors.fillStrong,
      overflow: 'hidden',
    },
    deckProgFill: { height: '100%', borderRadius: 3, backgroundColor: colors.accent },
    deckChapter: { textAlign: 'center', marginTop: spacing.sm },
    deckPlayRow: { alignItems: 'center', marginTop: spacing.lg },
    // Leave room below the Play hint for the docked mini player.
    deckPlayHint: { textAlign: 'center', marginTop: spacing.sm, marginBottom: 72 },
    // One-line title/author (marquees when long); the marquee wrapper owns the
    // width so the row can overflow and scroll.
    titleLine: { marginTop: spacing.xs },
    titleRow: { flexDirection: 'row', alignItems: 'baseline', gap: spacing.sm },
    titleText: {
      textShadowColor: 'rgba(0,0,0,0.85)',
      textShadowOffset: { width: 0, height: 1 },
      textShadowRadius: 4,
    },
    queueChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      paddingHorizontal: spacing.md - 2,
      paddingVertical: 7,
      borderRadius: radius.pill,
      backgroundColor: colors.fill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
    },
    scrub: { width: '100%', marginTop: spacing.md },
    transport: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      alignSelf: 'stretch',
      paddingHorizontal: spacing.lg,
      marginTop: spacing.md,
    },
    transportImmersive: {
      justifyContent: 'center',
      gap: spacing.xl,
    },
    chapterSkipRow: {
      flexDirection: 'row',
      justifyContent: 'center',
      gap: spacing.xl * 2,
      marginTop: spacing.md,
    },
    transportBtn: {
      width: 60,
      height: 60,
      alignItems: 'center',
      justifyContent: 'center',
    },
    playWrap: { alignItems: 'center', justifyContent: 'center' },
    bufferCaption: { position: 'absolute', alignItems: 'center' },
    // Diameter comes inline from adaptivePlayerPlaySize (height-responsive).
    play: {
      backgroundColor: colors.accent,
      alignItems: 'center',
      justifyContent: 'center',
      // Accent-tinted drop shadow for real height. iOS honors the color + blur;
      // Android renders a soft shadow from elevation (its color is tinted on API28+
      // by shadowColor, plain dark below - either way it reads as a lift).
      ...shadow.accentLift,
    },
    pressed: { opacity: 0.6 },
    actionRow: {
      flexDirection: 'row',
      alignSelf: 'stretch',
      gap: spacing.sm,
      marginTop: spacing.lg,
      // Sit above the play button's accent glow so the shadow doesn't bleed onto
      // these buttons (Android draws by elevation; iOS by zIndex).
      elevation: 16,
      zIndex: 2,
    },
    actionBtn: {
      flex: 1,
      minHeight: 52,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 3,
      paddingVertical: spacing.sm,
      borderRadius: 14,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.hairline,
      backgroundColor: colors.fill,
      // Clip the sleep-timer countdown fill to the rounded button shape.
      overflow: 'hidden',
    },
    actionBtnIconOnly: { paddingVertical: spacing.md },
    actionBtnActive: { backgroundColor: colors.accentWash, borderColor: colors.accent },
    // The whole-button sleep countdown fill: an accent wash draining left-to-right.
    actionBtnFill: {
      position: 'absolute',
      left: 0,
      top: 0,
      bottom: 0,
      backgroundColor: withAlpha(colors.accent, 0.15),
    },
    actionBtnCountdown: { fontSize: 13, fontWeight: '700', fontVariant: ['tabular-nums'] },
  })
