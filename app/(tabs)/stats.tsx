import { YearReview } from '@/yearReview/YearReview'
/**
 * Stats tab. A full listening-stats screen backed by the HearthShelf server,
 * ported from the web app (HearthShelf-DesignSystem/planning/stats-and-
 * achievements.md is the source of truth). Every number is server-computed via
 * /hs/stats, /hs/stats/history and /hs/social/compare so mobile, web, and any
 * other client show identical figures - this screen never reimplements streak,
 * average, or day-of-week math (the core helpers exist only for the ABS-native
 * fallback path when /hs/stats is unavailable).
 *
 * Sections, top to bottom: hero total, stat tiles, reading-goal card, highlight
 * badges, one toggled bar chart (Last 7 / Total / Average), a listening heatmap,
 * a by-month card, a compare card, and the leaderboard. Each section renders
 * only when its data exists, so a slim server or a fresh user sees fewer
 * sections rather than a wall of zeros or empty frames.
 */
import {
  forwardRef,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type StyleProp,
  type ViewStyle,
} from 'react-native'
import Animated, { FadeIn } from 'react-native-reanimated'
import Svg, { Circle } from 'react-native-svg'
import {
  formatDuration,
  dayKey,
  coverHue,
  dayOfWeekAverages,
  avgPerActiveDay,
  avgSession,
  type HSListeningStats,
  type HSStatsHistory,
  type HSStatsHighlights,
  type HSStatsMonth,
  type HSCompareResponse,
  type HSLeaderboardEntry,
  type LeaderboardWindow,
} from '@hearthshelf/core'
import { useFocusEffect, useRouter } from 'expo-router'
import { getHSStats, getStatsHistory, avatarUrl, coverUrl } from '@/api/abs'
import { getLeaderboard, getCompare } from '@/api/social'
import { getIsPlaying, getTrackId, subscribe as subscribePlayer } from '@/player/store'
import { getSettingsState, setSetting, subscribeSettings } from '@/store/settings'
import { useSyncExternalStore } from 'react'
import {
  AppText,
  Avatar,
  Centered,
  Cover,
  Loading,
  PrimaryButton,
  Screen,
  Sheet,
  type SheetRef,
  Touchable,
} from '@/ui/primitives'
import { BottomSheetTextInput, BottomSheetScrollView } from '@gorhom/bottom-sheet'
import { Seg } from '@/ui/settingsControls'
import { radius, spacing, fonts, type Palette } from '@/ui/theme'
import { useTheme } from '@/ui/ThemeProvider'
import { Icon, icons } from '@/ui/icons'
import { DUR } from '@/ui/motion'
import { EmberBurst } from '@/ui/EmberBurst'
import { haptics } from '@/ui/haptics'
import { onTabReselect } from '@/ui/tabReselect'
import { useContentInset } from '@/ui/useContentInset'
import { useBackHandler } from '@/ui/useBackHandler'
import { adaptiveContentMaxWidth } from '@/ui/responsive'
import { Skeleton, SkeletonRow, EmptyState, ErrorState } from '@/ui/states'
import { OfflineSplash } from '@/ui/OfflineSplash'
import { RecapShareButton } from '@/stats/RecapShareCard'
import { breadcrumb } from '@/lib/crashLog'
import { useIsOffline } from '@/api/useIsOffline'

const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const DAY_SHORT = ['S', 'M', 'T', 'W', 'T', 'F', 'S']
const MONTH_LABELS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
]

type DowMode = 'last7' | 'total' | 'average'
const DOW_OPTIONS: { value: DowMode; label: string }[] = [
  { value: 'last7', label: 'Last 7' },
  { value: 'total', label: 'Total' },
  { value: 'average', label: 'Average' },
]

// --- label helpers (mirror the web app's formatters) -----------------------

/** Bar value from hours: whole/decimal hours >= 1h, minutes below that so a 0.4h
 *  average reads "24m" not "0.4h". "" for empty bars (no floating "0"). */
function barValueLabel(hours: number): string {
  if (hours <= 0) return ''
  if (hours >= 1) return `${Math.round(hours * 10) / 10}h`
  return `${Math.round(hours * 60)}m`
}

/** Compact "3h 20m" / "45m" from seconds, for stat tiles. */
function hmLabel(seconds: number): string {
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`
  return `${m}m`
}

/** Hours for badge sub-stats: one decimal under 10h, whole hours above. */
function hoursOnly(seconds: number): string {
  const h = seconds / 3600
  return h < 10 ? `${Math.round(h * 10) / 10}h` : `${Math.round(h)}h`
}

function bookCountLabel(n: number): string {
  return `${n} ${n === 1 ? 'book' : 'books'}`
}

// --- view model ------------------------------------------------------------
// One shape both the /hs/stats path and the ABS-native fallback produce, so the
// screen renders identically regardless of source. Fields the fallback can't
// reach (finished counts, session count, highlights) stay null.

interface StatsVM {
  totalTimeSec: number
  todaySec: number
  weekSec: number
  activeDays: number
  byDay: Record<string, number>
  byDayOfWeek: Record<string, number>
  byWeekdayAvg: Record<string, number>
  mostListened: HSListeningStats['mostListened']
  bookCount: number
  dayStreak: number
  booksFinished: number | null
  booksThisYear: number | null
  sessionCount: number | null
  highlights: HSStatsHighlights | null
}

function vmFromHs(s: HSListeningStats): StatsVM {
  return {
    totalTimeSec: s.totalTimeSec,
    todaySec: s.todaySec,
    weekSec: s.weekSec,
    activeDays: s.activeDays,
    byDay: s.byDay,
    byDayOfWeek: s.byDayOfWeek,
    byWeekdayAvg: s.byWeekdayAvg ?? dayOfWeekAverages(s.byDay),
    mostListened: s.mostListened,
    bookCount: s.mostListened.length,
    dayStreak: s.dayStreak,
    booksFinished: s.booksFinished,
    booksThisYear: s.booksThisYear,
    sessionCount: s.sessionCount,
    highlights: s.highlights ?? null,
  }
}

type Status =
  | { phase: 'loading' }
  | { phase: 'error'; message: string }
  | { phase: 'ready'; stats: StatsVM; history: HSStatsHistory; historyFailed: boolean }

export default function StatsTab() {
  const router = useRouter()
  const { colors, shadow } = useTheme()
  const styles = useMemo(() => makeStyles(colors, shadow), [colors, shadow])
  const [status, setStatus] = useState<Status>({ phase: 'loading' })
  const offline = useIsOffline()
  // Mirrors status.phase for the focus effect, which is memoized on silentReload
  // only and would otherwise read a stale phase.
  const statusPhaseRef = useRef(status.phase)
  statusPhaseRef.current = status.phase
  const [dowMode, setDowMode] = useState<DowMode>('last7')
  const [refreshing, setRefreshing] = useState(false)
  // Bumped on pull-to-refresh so the self-fetching sections (compare roster,
  // compare card, leaderboard) re-fetch too, not just the core stats.
  const [refreshKey, setRefreshKey] = useState(0)
  // Measured y-offset of each jump target, so the chip row can scroll to it.
  const sectionY = useRef<Record<string, number>>({})
  const contentInset = useContentInset()
  const { width } = useWindowDimensions()
  const contentMaxWidth = adaptiveContentMaxWidth(width)

  const settings = useSyncExternalStore(subscribeSettings, getSettingsState)
  const yearlyBookGoal = settings.yearlyBookGoal

  // Playback state drives the silent re-poll below, so the stats keep advancing
  // while a book plays instead of freezing at first draw.
  // Stable selectors, not the whole snapshot: this screen renders ~21 chart
  // loops, and subscribing to the full state re-ran all of them once a second
  // during playback for two values that only change when the book does.
  const nowPlayingId = useSyncExternalStore(subscribePlayer, getTrackId)
  const isPlaying = useSyncExternalStore(subscribePlayer, getIsPlaying)
  const lastPlaybackItemRef = useRef<string | null>(null)
  const lastPlaybackPlayingRef = useRef<boolean>(false)
  const playbackRepollRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const scrollRef = useRef<ScrollView>(null)
  // Re-tapping the Stats tab while already on it scrolls back to the top.
  useEffect(
    () => onTabReselect('stats', () => scrollRef.current?.scrollTo({ y: 0, animated: true })),
    [],
  )

  // Non-home tab: hardware back returns to Home rather than exiting the app.
  useBackHandler(
    useCallback(() => {
      router.replace('/(tabs)')
      return true
    }, [router]),
  )

  // Fetch history, distinguishing a real fetch FAILURE (offer Retry) from the
  // server simply not offering history (available:false, no error).
  const fetchHistory = useCallback(async (): Promise<{
    history: HSStatsHistory
    failed: boolean
  }> => {
    try {
      return { history: await getStatsHistory('year'), failed: false }
    } catch {
      return { history: { available: false, days: [], months: [] }, failed: true }
    }
  }, [])

  const load = useCallback(async () => {
    setStatus({ phase: 'loading' })
    try {
      // Stats + durable history in parallel; a history failure never blocks the
      // core stats - it shows an inline retry card instead.
      const [statsRes, hist] = await Promise.all([getHSStats(), fetchHistory()])
      setStatus({
        phase: 'ready',
        stats: vmFromHs(statsRes),
        history: hist.history,
        historyFailed: hist.failed,
      })
    } catch (e) {
      breadcrumb('stats', `load failed: ${e instanceof Error ? e.message : String(e)}`)
      setStatus({
        phase: 'error',
        message: 'Your server did not answer. Check your connection and try again.',
      })
    }
  }, [fetchHistory])

  // Stats live only on the server, so offline there is nothing to fetch: waiting
  // on a request that cannot land just held the skeleton up. Coming back online
  // flips `offline` and this runs the load the splash was standing in for.
  useEffect(() => {
    if (offline) return
    void load()
  }, [load, offline])

  const refresh = useCallback(async () => {
    setRefreshing(true)
    // Kick the self-fetching sections first so their requests run in parallel
    // with the core stats fetch below.
    setRefreshKey((k) => k + 1)
    try {
      const [statsRes, hist] = await Promise.all([getHSStats(), fetchHistory()])
      setStatus({
        phase: 'ready',
        stats: vmFromHs(statsRes),
        history: hist.history,
        historyFailed: hist.failed,
      })
    } catch {
      // Keep the current data on a failed pull-to-refresh; the initial load owns
      // the error state.
    } finally {
      setRefreshing(false)
    }
  }, [fetchHistory])

  // Silently re-pull the core stats without a loading skeleton or the pull-to-
  // refresh spinner. Used on tab focus and after playback changes so the numbers
  // keep pace with the Home tab (which re-polls the same getHSStats on playback),
  // instead of freezing at whatever they were when the tab first drew.
  const silentReload = useCallback(async () => {
    try {
      const statsRes = await getHSStats()
      setStatus((s) => (s.phase === 'ready' ? { ...s, stats: vmFromHs(statsRes) } : s))
    } catch {
      // Leave the current numbers on screen; a background poll never surfaces an
      // error or clears good data.
    }
  }, [])

  // Coming back to this tab (e.g. from Home mid-listen) silently re-pulls, so the
  // first thing you see is the current number, not a stale snapshot. The initial
  // mount already loads via the effect above, so skip the focus pull until we
  // have data on screen.
  useFocusEffect(
    useCallback(() => {
      if (statusPhaseRef.current === 'ready') void silentReload()
    }, [silentReload]),
  )

  // While a book plays, re-poll on the same triggers Home uses (item change or
  // pause) so the two tabs never disagree. A short debounce lets the server
  // record the just-played time before we read it back.
  useEffect(() => {
    if (!nowPlayingId) {
      lastPlaybackItemRef.current = null
      lastPlaybackPlayingRef.current = isPlaying
      return
    }

    const lastItem = lastPlaybackItemRef.current
    const lastPlaying = lastPlaybackPlayingRef.current
    const itemChanged = lastItem !== nowPlayingId
    const paused = lastPlaying === true && !isPlaying

    lastPlaybackItemRef.current = nowPlayingId
    lastPlaybackPlayingRef.current = isPlaying

    if (!itemChanged && !paused) return

    if (playbackRepollRef.current) clearTimeout(playbackRepollRef.current)
    playbackRepollRef.current = setTimeout(
      () => {
        playbackRepollRef.current = null
        void silentReload()
      },
      paused ? 900 : 500,
    )
  }, [nowPlayingId, isPlaying, silentReload])

  useEffect(
    () => () => {
      if (playbackRepollRef.current) clearTimeout(playbackRepollRef.current)
    },
    [],
  )

  // Retry only the history half, keeping the core stats on screen.
  const retryHistory = useCallback(async () => {
    const hist = await fetchHistory()
    setStatus((s) =>
      s.phase === 'ready' ? { ...s, history: hist.history, historyFailed: hist.failed } : s,
    )
  }, [fetchHistory])

  const registerSection = useCallback(
    (key: string) => (e: LayoutChangeEvent) => {
      sectionY.current[key] = e.nativeEvent.layout.y
    },
    [],
  )
  const jumpTo = useCallback((key: string) => {
    const y = sectionY.current[key]
    if (y != null) {
      haptics.select()
      scrollRef.current?.scrollTo({ y: Math.max(0, y - spacing.md), animated: true })
    }
  }, [])

  if (offline && status.phase !== 'ready') {
    return (
      <OfflineSplash
        body="Your stats live on your server. Your downloaded books still play."
        onBack={() => router.replace('/(tabs)')}
        backLabel="Go home"
      />
    )
  }

  if (status.phase === 'loading') {
    return (
      <Screen>
        <StatsSkeleton styles={styles} contentMaxWidth={contentMaxWidth} />
      </Screen>
    )
  }

  if (status.phase === 'error') {
    return (
      <Screen>
        <Centered>
          <ErrorState message={status.message} onRetry={load} />
        </Centered>
      </Screen>
    )
  }

  const { stats, history } = status
  const hasAnyListening = stats.totalTimeSec > 0

  return (
    <Screen>
      <Animated.ScrollView
        ref={scrollRef}
        entering={FadeIn.duration(DUR.base)}
        contentContainerStyle={{
          alignSelf: 'center',
          maxWidth: contentMaxWidth,
          padding: spacing.lg,
          paddingBottom: contentInset,
          width: '100%',
          gap: spacing.md,
        }}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={colors.accent} />
        }
      >
        <View style={{ flexDirection: 'row', alignItems: 'flex-end', gap: spacing.md }}>
          <View style={{ flex: 1 }}>
            <AppText variant="eyebrow" color={colors.textMuted}>
              Insights
            </AppText>
            <AppText variant="hero">Your stats</AppText>
          </View>
          {hasAnyListening && <RecapShareButton />}
        </View>

        <YearReview />
        {hasAnyListening && <JumpChips onJump={jumpTo} styles={styles} colors={colors} />}

        {hasAnyListening ? (
          <>
            <View onLayout={registerSection('overview')}>
              <HeroTotal stats={stats} styles={styles} colors={colors} />
            </View>
            <StatTiles stats={stats} styles={styles} colors={colors} />
          </>
        ) : (
          <EmptyState
            icon={icons.barChart}
            title="Nothing yet"
            body="Start a book and your streak, hours, and highlights will show up here."
            cta="Browse library"
            onCta={() => router.replace('/(tabs)/library')}
          />
        )}

        <View onLayout={registerSection('goal')}>
          <GoalCard
            goal={yearlyBookGoal}
            booksThisYear={stats.booksThisYear}
            onSetGoal={(n) => setSetting('yearlyBookGoal', n)}
            styles={styles}
            colors={colors}
          />
        </View>

        {hasAnyListening && (
          <>
            <HighlightsSection
              highlights={stats.highlights}
              mostListened={stats.mostListened}
              styles={styles}
              colors={colors}
              onOpen={(id) => router.push(`/item/${id}?from=stats`)}
            />

            <View onLayout={registerSection('charts')}>
              <BarChart
                stats={stats}
                mode={dowMode}
                onMode={setDowMode}
                styles={styles}
                colors={colors}
              />
            </View>

            {status.historyFailed ? (
              <View style={[styles.card, styles.historyFail]}>
                <Icon name={icons.cloudOff} size={22} color={colors.textMuted} />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <AppText variant="label">Couldn't load history</AppText>
                  <AppText variant="caption" color={colors.textMuted}>
                    Your heatmap and monthly averages need it.
                  </AppText>
                </View>
                <Touchable style={styles.historyRetry} onPress={retryHistory}>
                  <Icon name={icons.retry} size={16} color={colors.accent} />
                  <AppText variant="caption" color={colors.accent}>
                    Retry
                  </AppText>
                </Touchable>
              </View>
            ) : (
              <>
                <Heatmap stats={stats} history={history} styles={styles} colors={colors} />

                {history.available && (history.months?.length ?? 0) > 0 && (
                  <MonthCard months={history.months ?? []} styles={styles} colors={colors} />
                )}
              </>
            )}

            <View onLayout={registerSection('compare')}>
              <CompareCard refreshKey={refreshKey} styles={styles} colors={colors} />
            </View>
          </>
        )}

        <View onLayout={registerSection('leaderboard')}>
          <Leaderboard refreshKey={refreshKey} styles={styles} colors={colors} />
        </View>
      </Animated.ScrollView>
    </Screen>
  )
}

type Styles = ReturnType<typeof makeStyles>

// A horizontal row of section-jump chips that scroll the page to each block, so
// a long stats page is navigable without a marathon scroll.
const JUMP_TARGETS: { key: string; label: string }[] = [
  { key: 'overview', label: 'Overview' },
  { key: 'goal', label: 'Goal' },
  { key: 'charts', label: 'Charts' },
  { key: 'compare', label: 'Compare' },
  { key: 'leaderboard', label: 'Leaderboard' },
]

function JumpChips({
  onJump,
  styles,
  colors,
}: {
  onJump: (key: string) => void
  styles: Styles
  colors: Palette
}) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={{ gap: spacing.sm }}
    >
      {JUMP_TARGETS.map((t) => (
        <Touchable key={t.key} style={styles.jumpChip} onPress={() => onJump(t.key)}>
          <AppText variant="caption" color={colors.textMuted}>
            {t.label}
          </AppText>
        </Touchable>
      ))}
    </ScrollView>
  )
}

// Loading skeleton that mirrors the real stats layout (title, tiles, goal,
// chart) so content fills the same slots with no reflow.
function StatsSkeleton({ styles, contentMaxWidth }: { styles: Styles; contentMaxWidth: number }) {
  return (
    <View
      style={{
        alignSelf: 'center',
        maxWidth: contentMaxWidth,
        width: '100%',
        padding: spacing.lg,
        gap: spacing.lg,
      }}
    >
      <SkeletonRow width={'50%'} height={26} />
      <Skeleton width={'100%'} height={96} radius={radius.card} />
      <View style={styles.tileGrid}>
        {[0, 1, 2, 3].map((i) => (
          <Skeleton
            key={i}
            width={'46%'}
            height={92}
            radius={radius.card}
            style={{ flexGrow: 1 }}
          />
        ))}
      </View>
      <Skeleton width={'100%'} height={120} radius={radius.card} />
      <Skeleton width={'100%'} height={160} radius={radius.card} />
    </View>
  )
}

// Heads a section with a small icon + title, matching the web section-head.
function SectionHead({
  icon,
  title,
  colors,
  accent,
}: {
  icon: keyof typeof icons
  title: string
  colors: Palette
  accent?: boolean
}) {
  return (
    <View style={rowGap8}>
      <Icon name={icons[icon]} size={18} color={accent ? colors.accent : colors.textMuted} />
      <AppText variant="label">{title}</AppText>
    </View>
  )
}

const rowGap8 = { flexDirection: 'row' as const, alignItems: 'center' as const, gap: 8 }

// --- 1. Hero ---------------------------------------------------------------

type ListeningPeriod = 'total' | 'year' | 'month' | 'week' | 'day'

const LISTENING_PERIODS: { key: ListeningPeriod; label: string }[] = [
  { key: 'total', label: 'Total listening time' },
  { key: 'year', label: "This year's listening time" },
  { key: 'month', label: "This month's listening time" },
  { key: 'week', label: 'Last 7 days' },
  { key: 'day', label: "Today's listening time" },
]

function listeningSecondsForPeriod(stats: StatsVM, period: ListeningPeriod, now: Date): number {
  if (period === 'total') return stats.totalTimeSec
  if (period === 'week') return stats.weekSec
  if (period === 'day') return stats.todaySec

  const todayKey = dayKey(now)
  const prefix = period === 'year' ? todayKey.slice(0, 4) : todayKey.slice(0, 7)
  return Object.entries(stats.byDay).reduce(
    (total, [date, seconds]) => (date.startsWith(prefix) ? total + seconds : total),
    0,
  )
}

function listeningPeriodDetail(stats: StatsVM, period: ListeningPeriod, now: Date): string {
  if (period === 'total') return `across ${bookCountLabel(stats.bookCount)}`
  if (period === 'year') return String(now.getFullYear())
  if (period === 'month')
    return now.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
  if (period === 'week') return 'Today and the previous 6 days'
  return now.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })
}

function HeroTotal({ stats, styles, colors }: { stats: StatsVM; styles: Styles; colors: Palette }) {
  const [period, setPeriod] = useState<ListeningPeriod>('total')
  const periodIndex = LISTENING_PERIODS.findIndex((option) => option.key === period)
  const current = LISTENING_PERIODS[periodIndex]
  const next = LISTENING_PERIODS[(periodIndex + 1) % LISTENING_PERIODS.length]
  const now = new Date()
  const seconds = listeningSecondsForPeriod(stats, period, now)
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const detail = listeningPeriodDetail(stats, period, now)

  const cyclePeriod = () => {
    haptics.select()
    setPeriod(next.key)
  }

  return (
    <Touchable
      style={[styles.card, styles.hero]}
      onPress={cyclePeriod}
      accessibilityRole="button"
      accessibilityLabel={current.label}
      accessibilityValue={{ text: `${h} hours ${m} minutes. ${detail}` }}
      accessibilityHint={`Shows ${next.label.toLowerCase()}`}
    >
      <View style={styles.heroHead}>
        <AppText variant="caption" color={colors.textMuted}>
          {current.label}
        </AppText>
        <AppText variant="meta" color={colors.textMuted}>
          Tap to cycle
        </AppText>
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'baseline' }}>
        <AppText style={styles.heroNum}>{h}</AppText>
        <AppText style={styles.heroUnit}>h </AppText>
        <AppText style={styles.heroNum}>{m}</AppText>
        <AppText style={styles.heroUnit}>m</AppText>
      </View>
      <AppText variant="meta" color={colors.textMuted}>
        {detail}
      </AppText>
    </Touchable>
  )
}

// --- 2. Stat tiles ---------------------------------------------------------

/** Opens the finished-books list, on one year when given. */
function finishedBooksPath(year?: number) {
  return `/history?segment=books${year ? `&year=${year}` : ''}` as const
}

function StatTiles({ stats, styles, colors }: { stats: StatsVM; styles: Styles; colors: Palette }) {
  const router = useRouter()
  const todayMin = Math.round(stats.todaySec / 60)
  const avgDaySec = avgPerActiveDay(stats.totalTimeSec, stats.activeDays)
  const avgSessSec = stats.sessionCount ? avgSession(stats.totalTimeSec, stats.sessionCount) : 0

  const tiles: {
    icon: keyof typeof icons
    value: string
    label: string
    accent?: boolean
    onPress?: () => void
  }[] = []
  tiles.push({ icon: 'book', value: String(stats.bookCount), label: 'Books listened' })
  if (stats.booksFinished != null)
    tiles.push({
      icon: 'checkCircle',
      value: String(stats.booksFinished),
      label: 'Books finished',
      onPress: () => router.push(finishedBooksPath()),
    })
  if (stats.booksThisYear != null)
    tiles.push({
      icon: 'calendar',
      value: String(stats.booksThisYear),
      label: 'Finished this year',
      onPress: () => router.push(finishedBooksPath(new Date().getFullYear())),
    })
  tiles.push({ icon: 'today', value: String(stats.activeDays), label: 'Active days' })
  if (stats.dayStreak > 0)
    tiles.push({ icon: 'flame', value: String(stats.dayStreak), label: 'Day streak', accent: true })
  tiles.push({ icon: 'hourglass', value: hmLabel(avgDaySec), label: 'Avg / active day' })
  if (stats.sessionCount != null && stats.sessionCount > 0)
    tiles.push({ icon: 'play', value: hmLabel(avgSessSec), label: 'Avg session' })
  tiles.push({
    icon: 'today',
    value: `${todayMin}m`,
    label: 'Today',
    accent: todayMin > 0,
  })

  // An odd tile count leaves the last one alone on its row; span it full-width
  // with a horizontal layout so the grid never ends on a lonely half-tile.
  const orphanIndex = tiles.length % 2 === 1 ? tiles.length - 1 : -1

  return (
    <View style={styles.tileGrid}>
      {tiles.map((t, i) => {
        const orphan = i === orphanIndex
        return (
          <Tile
            key={`${t.label}-${i}`}
            style={[styles.card, orphan ? styles.tileWide : styles.tile]}
            label={`${t.label}: ${t.value}`}
            onPress={t.onPress}
          >
            <View style={[styles.tileIcon, t.accent && styles.tileIconAccent]}>
              <Icon name={icons[t.icon]} size={18} color={t.accent ? colors.accent : colors.text} />
            </View>
            {orphan ? (
              <View style={{ flex: 1 }}>
                <AppText variant="caption" color={colors.textMuted}>
                  {t.label}
                </AppText>
                <AppText style={styles.tileNum}>{t.value}</AppText>
              </View>
            ) : (
              <>
                <AppText style={styles.tileNum}>{t.value}</AppText>
                <AppText variant="caption" color={t.onPress ? colors.accent : colors.textMuted}>
                  {t.onPress ? `${t.label} ›` : t.label}
                </AppText>
              </>
            )}
          </Tile>
        )
      })}
    </View>
  )
}

function Tile({
  style,
  label,
  onPress,
  children,
}: {
  style: StyleProp<ViewStyle>
  label: string
  onPress?: () => void
  children: ReactNode
}) {
  if (!onPress) return <View style={style}>{children}</View>
  return (
    <Touchable
      style={style}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint="Shows the list of books"
    >
      {children}
    </Touchable>
  )
}

// --- 3. Reading goal -------------------------------------------------------

/** Fraction of the current calendar year elapsed (0..1), for the pace hint. */
function yearElapsedFraction(): number {
  const now = new Date()
  const start = new Date(now.getFullYear(), 0, 1).getTime()
  const end = new Date(now.getFullYear() + 1, 0, 1).getTime()
  return (now.getTime() - start) / (end - start)
}

function ProgressRing({
  frac,
  label,
  sub,
  colors,
}: {
  frac: number
  label: string
  sub: string
  colors: Palette
}) {
  const size = 116
  const stroke = 10
  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r
  const clamped = Math.max(0, Math.min(1, frac))
  return (
    <View style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}>
      <Svg width={size} height={size}>
        <Circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          stroke={colors.fillStrong}
          strokeWidth={stroke}
          fill="none"
        />
        <Circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          stroke={colors.accent}
          strokeWidth={stroke}
          fill="none"
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - clamped)}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      </Svg>
      <View style={{ position: 'absolute', alignItems: 'center' }}>
        <AppText style={{ fontFamily: fonts.mono, fontSize: 22, fontWeight: '700' }}>
          {label}
        </AppText>
        <AppText variant="caption" color={colors.textMuted}>
          {sub}
        </AppText>
      </View>
    </View>
  )
}

function GoalCard({
  goal,
  booksThisYear,
  onSetGoal,
  styles,
  colors,
}: {
  goal: number
  booksThisYear: number | null
  onSetGoal: (n: number) => void
  styles: Styles
  colors: Palette
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(String(goal || ''))
  // Celebrate the moment the goal is reached with a one-shot ember burst.
  const [goalBurst, setGoalBurst] = useState(0)
  const reached = goal > 0 && (booksThisYear ?? 0) >= goal
  const wasReached = useRef(reached)
  useEffect(() => {
    if (reached && !wasReached.current) {
      setGoalBurst((b) => b + 1)
      haptics.success()
    }
    wasReached.current = reached
  }, [reached])

  const startEdit = () => {
    setDraft(goal ? String(goal) : '')
    setEditing(true)
  }
  const commit = () => {
    const n = Math.max(0, Math.min(1000, Math.round(Number(draft) || 0)))
    onSetGoal(n)
    setEditing(false)
  }

  const editor = (
    <View style={{ gap: spacing.sm }}>
      <AppText variant="caption" color={colors.textMuted}>
        Books to finish this year
      </AppText>
      <View style={{ flexDirection: 'row', gap: spacing.sm, alignItems: 'center' }}>
        <TextInput
          style={styles.goalInput}
          keyboardType="number-pad"
          value={draft}
          onChangeText={setDraft}
          autoFocus
          placeholder="0"
          placeholderTextColor={colors.textFaint}
          onSubmitEditing={commit}
        />
        <PrimaryButton label="Save" onPress={commit} />
        {goal > 0 && (
          <SecondaryTextButton label="Cancel" onPress={() => setEditing(false)} colors={colors} />
        )}
      </View>
    </View>
  )

  // No goal yet: invite the user to set one.
  if (goal <= 0) {
    return (
      <View style={{ gap: spacing.sm }}>
        <SectionHead icon="flag" title="Reading goal" colors={colors} />
        <View style={[styles.card, { gap: spacing.md }]}>
          {editing ? (
            editor
          ) : (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.md }}>
              <View style={styles.tileIcon}>
                <Icon name={icons.flag} size={18} color={colors.text} />
              </View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <AppText variant="label">Set a reading goal</AppText>
                <AppText variant="caption" color={colors.textMuted}>
                  Pick how many books you want to finish this year and track your progress.
                </AppText>
              </View>
              <PrimaryButton label="Set" onPress={startEdit} />
            </View>
          )}
        </View>
      </View>
    )
  }

  const done = booksThisYear ?? 0
  const frac = goal > 0 ? done / goal : 0
  const pct = Math.round(frac * 100)
  const remaining = Math.max(0, goal - done)
  const expected = goal * yearElapsedFraction()
  const ahead = done - expected
  let paceText: string
  let paceColor: string
  if (done >= goal) {
    paceText = 'Goal reached - nice work!'
    paceColor = colors.success
  } else if (ahead >= 0.5) {
    paceText = `${Math.round(ahead)} ahead of schedule`
    paceColor = colors.success
  } else if (ahead <= -0.5) {
    paceText = `${Math.round(-ahead)} behind schedule`
    paceColor = colors.brandHearth
  } else {
    paceText = 'Right on pace'
    paceColor = colors.success
  }

  return (
    <View style={{ gap: spacing.sm }}>
      <SectionHead icon="flag" title="Reading goal" colors={colors} />
      <View style={styles.card}>
        {editing ? (
          editor
        ) : (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.lg }}>
            <View style={{ overflow: 'visible' }}>
              <ProgressRing
                frac={frac}
                label={booksThisYear == null ? '--' : `${pct}%`}
                sub={`of ${goal}`}
                colors={colors}
              />
              <EmberBurst burst={goalBurst} colors={[colors.accent, colors.brandHearth]} />
            </View>
            <View style={{ flex: 1, minWidth: 0, gap: spacing.xs }}>
              {booksThisYear == null ? (
                <>
                  <AppText variant="label">Goal: {goal} books</AppText>
                  <AppText variant="caption" color={colors.textMuted}>
                    Progress needs the library database - it isn't available on this server.
                  </AppText>
                </>
              ) : (
                <>
                  <AppText variant="label">
                    {done} of {goal} books this year
                  </AppText>
                  <AppText variant="meta" color={paceColor}>
                    {paceText}
                  </AppText>
                  {remaining > 0 && (
                    <AppText variant="caption" color={colors.textMuted}>
                      {remaining} to go
                    </AppText>
                  )}
                </>
              )}
              <Touchable onPress={startEdit} style={styles.goalEditBtn}>
                <Icon name={icons.edit} size={14} color={colors.textMuted} />
                <AppText variant="caption" color={colors.textMuted}>
                  Edit goal
                </AppText>
              </Touchable>
            </View>
          </View>
        )}
      </View>
    </View>
  )
}

function SecondaryTextButton({
  label,
  onPress,
  colors,
}: {
  label: string
  onPress: () => void
  colors: Palette
}) {
  return (
    <Touchable
      onPress={onPress}
      style={{ paddingHorizontal: spacing.md, paddingVertical: spacing.sm }}
    >
      <AppText variant="label" color={colors.textMuted}>
        {label}
      </AppText>
    </Touchable>
  )
}

// --- 4. Highlights ---------------------------------------------------------

interface HighlightCard {
  key: string
  cap: string
  headline: string
  stat: string
  book?: { itemId: string; title: string } | null
  icon: keyof typeof icons
}

function HighlightsSection({
  highlights,
  mostListened,
  styles,
  colors,
  onOpen,
}: {
  highlights: HSStatsHighlights | null
  mostListened: HSListeningStats['mostListened']
  styles: Styles
  colors: Palette
  onOpen: (id: string) => void
}) {
  const cards: HighlightCard[] = []
  if (highlights) {
    const h = highlights
    const bookOf = (b: { title: string; libraryItemId: string | null }) =>
      b.libraryItemId ? { itemId: b.libraryItemId, title: b.title || 'Untitled' } : null
    if (h.longestBook)
      cards.push({
        key: 'longest',
        cap: 'Longest book finished',
        headline: h.longestBook.title || 'Untitled',
        stat: hoursOnly(h.longestBook.durationSec),
        book: bookOf(h.longestBook),
        icon: 'straighten',
      })
    if (h.shortestBook)
      cards.push({
        key: 'shortest',
        cap: 'Shortest book finished',
        headline: h.shortestBook.title || 'Untitled',
        stat: hoursOnly(h.shortestBook.durationSec),
        book: bookOf(h.shortestBook),
        icon: 'compress',
      })
    if (h.topAuthor)
      cards.push({
        key: 'author',
        cap: 'Most-read author',
        headline: h.topAuthor.name,
        stat: bookCountLabel(h.topAuthor.count),
        icon: 'edit',
      })
    if (h.topNarrator)
      cards.push({
        key: 'narrator',
        cap: 'Most-read narrator',
        headline: h.topNarrator.name,
        stat: bookCountLabel(h.topNarrator.count),
        icon: 'voice',
      })
    if (h.mostReRead)
      cards.push({
        key: 'reread',
        cap: 'Most re-read',
        headline: h.mostReRead.title || 'Untitled',
        stat: `${h.mostReRead.completions}x finished`,
        book: h.mostReRead.libraryItemId
          ? { itemId: h.mostReRead.libraryItemId, title: h.mostReRead.title || 'Untitled' }
          : null,
        icon: 'replay',
      })
  }

  // Fallback: the old "Most listened to" list when the server gives no highlights.
  if (cards.length === 0) {
    const top = mostListened.slice(0, 8)
    if (top.length === 0) return null
    const max = top[0].timeSec || 1
    return (
      <View style={{ gap: spacing.sm }}>
        <SectionHead icon="trending" title="Most listened to" colors={colors} />
        <View style={[styles.card, { gap: spacing.md }]}>
          {top.map((b, i) => (
            <Touchable
              key={b.id}
              style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.md }}
              onPress={() => onOpen(b.id)}
            >
              <AppText
                variant="mono"
                color={colors.textMuted}
                style={{ width: 18, textAlign: 'center' }}
              >
                {i + 1}
              </AppText>
              <Cover
                uri={coverUrl(b.id)}
                itemId={b.id}
                size={40}
                radius={radius.tile}
                fallback={{
                  hue: coverHue(b.id),
                  initial: (b.title || '?').charAt(0).toUpperCase(),
                }}
              />
              <View style={{ flex: 1, minWidth: 0 }}>
                <AppText variant="label" numberOfLines={1}>
                  {b.title}
                </AppText>
                <View style={styles.mlTrack}>
                  <View style={[styles.mlFill, { width: `${(b.timeSec / max) * 100}%` }]} />
                </View>
              </View>
              <AppText variant="mono" color={colors.textMuted}>
                {hoursOnly(b.timeSec)}
              </AppText>
            </Touchable>
          ))}
        </View>
      </View>
    )
  }

  return (
    <View style={{ gap: spacing.sm }}>
      <SectionHead icon="premium" title="Highlights" colors={colors} />
      <View style={{ gap: spacing.md }}>
        {cards.map((c) => (
          <BadgeRow key={c.key} card={c} styles={styles} colors={colors} onOpen={onOpen} />
        ))}
      </View>
    </View>
  )
}

function BadgeRow({
  card,
  styles,
  colors,
  onOpen,
}: {
  card: HighlightCard
  styles: Styles
  colors: Palette
  onOpen: (id: string) => void
}) {
  const body = (
    <View style={[styles.card, styles.badgeCard]}>
      {card.book ? (
        <Cover
          uri={coverUrl(card.book.itemId)}
          itemId={card.book.itemId}
          size={52}
          radius={radius.tile}
          fallback={{
            hue: coverHue(card.book.itemId),
            initial: (card.book.title || '?').charAt(0).toUpperCase(),
          }}
        />
      ) : (
        <View style={styles.badgeIcon}>
          <Icon name={icons[card.icon]} size={22} color={colors.text} />
        </View>
      )}
      <View style={{ flex: 1, minWidth: 0 }}>
        <View style={styles.badgeTop}>
          <AppText variant="caption" color={colors.textMuted} style={{ flex: 1 }}>
            {card.cap}
          </AppText>
          <AppText variant="mono" color={colors.accent}>
            {card.stat}
          </AppText>
        </View>
        {/* Name flows on as many lines as it needs - no truncation. */}
        <AppText variant="label" style={{ marginTop: 2 }}>
          {card.headline}
        </AppText>
      </View>
    </View>
  )
  if (card.book) {
    const id = card.book.itemId
    return <Touchable onPress={() => onOpen(id)}>{body}</Touchable>
  }
  return body
}

// --- 5. Bar chart ----------------------------------------------------------

function BarChart({
  stats,
  mode,
  onMode,
  styles,
  colors,
}: {
  stats: StatsVM
  mode: DowMode
  onMode: (m: DowMode) => void
  styles: Styles
  colors: Palette
}) {
  const bars = useMemo(() => {
    if (mode === 'last7') {
      const out: { d: string; v: number }[] = []
      const now = new Date()
      for (let i = 6; i >= 0; i--) {
        const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i)
        out.push({
          d: DAY_SHORT[day.getDay()],
          v: Math.round(((stats.byDay[dayKey(day)] ?? 0) / 3600) * 10) / 10,
        })
      }
      return out
    }
    const src = mode === 'average' ? stats.byWeekdayAvg : stats.byDayOfWeek
    return DAY_LABELS.map((label, i) => ({
      d: DAY_SHORT[i],
      v: Math.round(((src[String(i)] ?? 0) / 3600) * 10) / 10,
    }))
  }, [stats, mode])
  const max = Math.max(0.1, ...bars.map((d) => d.v))
  const hot = bars.length ? bars.reduce((m, d, i) => (d.v > bars[m].v ? i : m), 0) : 0
  const empty = !bars.some((d) => d.v > 0)

  const subtitle =
    mode === 'last7'
      ? 'Hours listened each of the last 7 days'
      : mode === 'total'
        ? 'Total hours listened on each weekday'
        : 'Average hours per weekday'

  return (
    <View style={styles.card}>
      <View style={styles.chartHead}>
        <SectionHead
          icon="barChart"
          title={mode === 'last7' ? 'Last 7 days' : 'By day of week'}
          colors={colors}
        />
        <Seg value={mode} onChange={onMode} options={DOW_OPTIONS} />
      </View>
      <AppText variant="caption" color={colors.textMuted} style={{ marginTop: spacing.xs }}>
        {subtitle}
      </AppText>
      {empty ? (
        <View style={{ paddingVertical: spacing.xl, alignItems: 'center' }}>
          <AppText variant="meta" color={colors.textMuted}>
            No listening yet.
          </AppText>
        </View>
      ) : (
        <View style={styles.barRow}>
          {bars.map((d, i) => (
            <View key={i} style={styles.barCol}>
              <AppText
                variant="caption"
                color={i === hot ? colors.accent : colors.textMuted}
                style={{ fontFamily: fonts.mono, fontSize: 9 }}
              >
                {barValueLabel(d.v)}
              </AppText>
              <View style={styles.barTrack}>
                <View
                  style={[
                    styles.barFill,
                    {
                      height: `${Math.max(3, (d.v / max) * 100)}%`,
                      backgroundColor: i === hot ? colors.accent : colors.accentTile,
                    },
                  ]}
                />
              </View>
              <AppText variant="caption" color={colors.textMuted} style={{ fontSize: 10 }}>
                {d.d}
              </AppText>
            </View>
          ))}
        </View>
      )}
    </View>
  )
}

// --- 6. Heatmap ------------------------------------------------------------

// One day in the heatmap model: its date, listening seconds, and (when durable
// history is available) recorded sessions / books finished for the week detail.
interface HeatDay {
  key: string
  date: Date
  secs: number
  sessions: number
  books: number
  ratio: number
  month: number
}

const CELL = 11
const CELL_GAP = 3
const COL_W = CELL + CELL_GAP

function Heatmap({
  stats,
  history,
  styles,
  colors,
}: {
  stats: StatsVM
  history: HSStatsHistory
  styles: Styles
  colors: Palette
}) {
  const [selectedWeek, setSelectedWeek] = useState<number | null>(null)
  const [view, setView] = useState<'heatmap' | 'list'>('heatmap')
  // List view drills down: null = the month list, a month index = that month's days.
  const [openMonth, setOpenMonth] = useState<number | null>(null)
  const gridScrollRef = useRef<ScrollView>(null)
  // Scroll the heatmap to the latest weeks (right edge) once, not on every
  // re-layout, so tapping a week doesn't snap the view back to the end.
  const didScrollEnd = useRef(false)

  // Full-year from durable history when available; else the trailing 26 weeks
  // from byDay. Both render as week columns (Sun..Sat top to bottom).
  const model = useMemo(() => {
    const now = new Date()
    const useYear = history.available && history.days.length > 0
    const byDate = new Map<string, { secs: number; sessions: number; books: number }>()
    let start: Date
    if (useYear) {
      for (const d of history.days)
        byDate.set(d.date, {
          secs: d.secondsListened,
          sessions: d.sessions,
          books: d.booksFinished,
        })
      start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 7 * 52)
    } else {
      for (const [k, v] of Object.entries(stats.byDay))
        byDate.set(k, { secs: v, sessions: 0, books: 0 })
      start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 7 * 26)
    }
    // Back up to the Sunday on/before start so each column is a whole week.
    start.setDate(start.getDate() - start.getDay())
    const cells: HeatDay[] = []
    let max = 1
    const cur = new Date(start)
    while (cur <= now) {
      const key = dayKey(cur)
      const rec = byDate.get(key)
      const mins = Math.round((rec?.secs ?? 0) / 60)
      max = Math.max(max, mins)
      cells.push({
        key,
        date: new Date(cur),
        secs: rec?.secs ?? 0,
        sessions: rec?.sessions ?? 0,
        books: rec?.books ?? 0,
        ratio: 0,
        month: cur.getMonth(),
      })
      cur.setDate(cur.getDate() + 1)
    }
    for (const c of cells) c.ratio = Math.round(c.secs / 60) / max
    const weeks = Math.ceil(cells.length / 7)
    // Month labels at the first column landing in a new month.
    const monthCols: { col: number; label: string }[] = []
    let lastMonth = -1
    for (let col = 0; col < weeks; col++) {
      const first = cells[col * 7]
      if (first && first.month !== lastMonth) {
        monthCols.push({ col, label: MONTH_LABELS[first.month] })
        lastMonth = first.month
      }
    }
    return {
      cells,
      weeks,
      monthCols,
      hasDetail: useYear,
      title: useYear ? 'This year' : 'Last 6 months',
    }
  }, [stats, history])

  const cellColor = (ratio: number) =>
    ratio > 0 ? mixAccent(colors, Math.round(18 + ratio * 82)) : colors.fill

  const weekDays = (col: number): HeatDay[] =>
    model.cells.slice(col * 7, col * 7 + 7).filter((d) => d.date <= new Date())

  const selectedDays = selectedWeek != null ? weekDays(selectedWeek) : []

  return (
    <View style={styles.card}>
      <View style={styles.heatHeader}>
        <SectionHead icon="monthView" title={model.title} colors={colors} />
        <Seg
          value={view}
          onChange={(v) => {
            setView(v as 'heatmap' | 'list')
            setOpenMonth(null)
            // Re-scroll the heatmap to the newest weeks next time it mounts.
            didScrollEnd.current = false
          }}
          options={[
            { value: 'heatmap', label: 'Heatmap' },
            { value: 'list', label: 'List' },
          ]}
        />
      </View>

      {view === 'heatmap' ? (
        <View style={{ flexDirection: 'row', marginTop: spacing.md }}>
          {/* Weekday rail down the left (S M T W T F S). */}
          <View style={{ marginRight: 6, gap: CELL_GAP, paddingTop: 16 }}>
            {DAY_SHORT.map((d, i) => (
              <View key={i} style={{ height: CELL, justifyContent: 'center' }}>
                <AppText variant="caption" color={colors.textFaint} style={{ fontSize: 9 }}>
                  {d}
                </AppText>
              </View>
            ))}
          </View>
          <ScrollView
            ref={gridScrollRef}
            horizontal
            showsHorizontalScrollIndicator={false}
            // Open scrolled to the newest weeks (right edge), not the oldest -
            // once, so selecting a week doesn't snap the view back.
            onContentSizeChange={() => {
              if (didScrollEnd.current) return
              didScrollEnd.current = true
              gridScrollRef.current?.scrollToEnd({ animated: false })
            }}
          >
            <View>
              {/* Month axis across the top. */}
              <View style={{ height: 16, flexDirection: 'row' }}>
                {model.monthCols.map((m) => (
                  <AppText
                    key={m.col}
                    variant="caption"
                    color={colors.textMuted}
                    style={{ position: 'absolute', left: m.col * COL_W, fontSize: 10 }}
                  >
                    {m.label}
                  </AppText>
                ))}
              </View>
              <View style={{ flexDirection: 'row', gap: CELL_GAP }}>
                {Array.from({ length: model.weeks }).map((_, col) => {
                  const on = selectedWeek === col
                  return (
                    <Touchable
                      key={col}
                      onPress={() => {
                        haptics.select()
                        setSelectedWeek(on ? null : col)
                      }}
                      // The whole ~48px column is the tap target, not a 12px cell.
                      style={[styles.heatCol, on && styles.heatColOn]}
                    >
                      {Array.from({ length: 7 }).map((_, row) => {
                        const c = model.cells[col * 7 + row]
                        if (!c) return <View key={row} style={styles.heatCell} />
                        return (
                          <View
                            key={row}
                            style={[styles.heatCell, { backgroundColor: cellColor(c.ratio) }]}
                          />
                        )
                      })}
                    </Touchable>
                  )
                })}
              </View>
            </View>
          </ScrollView>
        </View>
      ) : (
        <MonthList
          cells={model.cells}
          hasDetail={model.hasDetail}
          openMonth={openMonth}
          onOpenMonth={setOpenMonth}
          styles={styles}
          colors={colors}
        />
      )}

      {/* Selected-week detail card, below the heatmap (never a bubble under the
          finger). Shown in heatmap view once a week is tapped. */}
      {view === 'heatmap' && selectedWeek != null && selectedDays.length > 0 && (
        <WeekDetail
          days={selectedDays}
          hasDetail={model.hasDetail}
          styles={styles}
          colors={colors}
        />
      )}
    </View>
  )
}

/** Roll a week's days up into the summary shown in the detail card. */
function weekSummary(days: HeatDay[]) {
  const totalSecs = days.reduce((s, d) => s + d.secs, 0)
  const activeDays = days.filter((d) => d.secs > 0).length
  const sessions = days.reduce((s, d) => s + d.sessions, 0)
  const books = days.reduce((s, d) => s + d.books, 0)
  const busiest = days.reduce<HeatDay | null>((b, d) => (!b || d.secs > b.secs ? d : b), null)
  return { totalSecs, activeDays, sessions, books, busiest }
}

const WEEKDAY_LONG = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

function WeekDetail({
  days,
  hasDetail,
  styles,
  colors,
}: {
  days: HeatDay[]
  hasDetail: boolean
  styles: Styles
  colors: Palette
}) {
  const s = weekSummary(days)
  const first = days[0]?.date
  const last = days[days.length - 1]?.date
  const range =
    first && last
      ? `${MONTH_LABELS[first.getMonth()]} ${first.getDate()} - ${MONTH_LABELS[last.getMonth()]} ${last.getDate()}`
      : ''
  const stat = (value: string, label: string) => (
    <View style={{ flex: 1 }}>
      <AppText style={styles.weekStatNum}>{value}</AppText>
      <AppText variant="caption" color={colors.textMuted}>
        {label}
      </AppText>
    </View>
  )
  return (
    <View style={styles.weekDetail}>
      <AppText variant="label">{range}</AppText>
      <View style={{ flexDirection: 'row', marginTop: spacing.sm }}>
        {stat(hmLabel(s.totalSecs), 'Total')}
        {stat(`${s.activeDays}`, 'Active days')}
        {hasDetail ? stat(`${s.books}`, 'Books done') : stat(`${s.sessions || '-'}`, 'Sessions')}
        {stat(
          s.busiest && s.busiest.secs > 0 ? WEEKDAY_LONG[s.busiest.date.getDay()] : '-',
          'Busiest',
        )}
      </View>
    </View>
  )
}

interface HeatMonth {
  key: number // year*12 + month, unique + sortable
  label: string // "March 2026"
  days: HeatDay[]
  totalSecs: number
  activeDays: number
  books: number
}

/** The list view's screen-reader-friendly drill-down: a list of months, newest
 *  first; tapping one opens its dated day rows. The non-visual equivalent of the
 *  heatmap. */
function MonthList({
  cells,
  hasDetail,
  openMonth,
  onOpenMonth,
  styles,
  colors,
}: {
  cells: HeatDay[]
  hasDetail: boolean
  openMonth: number | null
  onOpenMonth: (key: number | null) => void
  styles: Styles
  colors: Palette
}) {
  const now = new Date()
  // Group real (past/today) days by calendar month, newest month first.
  const months = useMemo<HeatMonth[]>(() => {
    const byKey = new Map<number, HeatMonth>()
    for (const d of cells) {
      if (d.date > now) continue
      const key = d.date.getFullYear() * 12 + d.date.getMonth()
      let m = byKey.get(key)
      if (!m) {
        m = {
          key,
          label: `${MONTH_LABELS[d.date.getMonth()]} ${d.date.getFullYear()}`,
          days: [],
          totalSecs: 0,
          activeDays: 0,
          books: 0,
        }
        byKey.set(key, m)
      }
      m.days.push(d)
      m.totalSecs += d.secs
      if (d.secs > 0) m.activeDays += 1
      m.books += d.books
    }
    return [...byKey.values()].sort((a, b) => b.key - a.key)
  }, [cells, now])

  const open = openMonth != null ? months.find((m) => m.key === openMonth) : null

  // Drilled into a month: a back row + that month's dated day rows.
  if (open) {
    return (
      <View style={{ marginTop: spacing.md }}>
        <Touchable style={styles.monthBack} onPress={() => onOpenMonth(null)}>
          <Icon name={icons.chevronLeft} size={20} color={colors.accent} />
          <AppText variant="label" color={colors.accent}>
            {open.label}
          </AppText>
        </Touchable>
        {open.days.map((d) => {
          const mins = Math.round(d.secs / 60)
          const label = `${WEEKDAY_LONG[d.date.getDay()]} ${String(d.date.getDate()).padStart(2, '0')}`
          const detail =
            mins > 0
              ? hasDetail && d.books > 0
                ? `${hmLabel(d.secs)} · ${d.books} book${d.books === 1 ? '' : 's'}`
                : hmLabel(d.secs)
              : 'No listening'
          return (
            <View key={d.key} style={styles.weekRow}>
              <AppText variant="meta" style={{ width: 64 }}>
                {label}
              </AppText>
              <View style={[styles.weekRowBar, { flex: 1 }]}>
                <View
                  style={[
                    styles.weekRowFill,
                    { width: `${Math.min(100, d.ratio * 100)}%`, opacity: mins > 0 ? 1 : 0 },
                  ]}
                />
              </View>
              <AppText variant="caption" color={mins > 0 ? colors.text : colors.textFaint}>
                {detail}
              </AppText>
            </View>
          )
        })}
      </View>
    )
  }

  // Month list: one tappable row per month with its totals.
  return (
    <View style={{ marginTop: spacing.md }}>
      {months.map((m) => {
        const sub =
          m.activeDays > 0
            ? `${hmLabel(m.totalSecs)} · ${m.activeDays} active day${m.activeDays === 1 ? '' : 's'}${
                hasDetail && m.books > 0 ? ` · ${m.books} book${m.books === 1 ? '' : 's'}` : ''
              }`
            : 'No listening'
        return (
          <Touchable key={m.key} style={styles.monthRow} onPress={() => onOpenMonth(m.key)}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <AppText variant="label">{m.label}</AppText>
              <AppText
                variant="caption"
                color={m.activeDays > 0 ? colors.textMuted : colors.textFaint}
              >
                {sub}
              </AppText>
            </View>
            <Icon name={icons.chevronRight} size={20} color={colors.textMuted} />
          </Touchable>
        )
      })}
    </View>
  )
}

// --- 7. By month -----------------------------------------------------------

function MonthCard({
  months,
  styles,
  colors,
}: {
  months: HSStatsMonth[]
  styles: Styles
  colors: Palette
}) {
  const totalHours = months.reduce((s, m) => s + m.seconds / 3600, 0)
  const totalBooks = months.reduce((s, m) => s + m.books, 0)
  const avgHours = totalHours / months.length
  const avgBooks = totalBooks / months.length
  const recent = months.slice(-12).map((m) => ({
    label: MONTH_LABELS[Math.max(0, Math.min(11, Number(m.month.slice(5, 7)) - 1))],
    hours: Math.round((m.seconds / 3600) * 10) / 10,
  }))
  const max = Math.max(0.1, ...recent.map((r) => r.hours))

  return (
    <View style={styles.card}>
      <SectionHead icon="calendar" title="By month" colors={colors} />
      <AppText variant="caption" color={colors.textMuted} style={{ marginTop: spacing.xs }}>
        Averages across {months.length} {months.length === 1 ? 'month' : 'months'} of history
      </AppText>
      <View style={{ flexDirection: 'row', gap: spacing.lg, marginTop: spacing.md }}>
        <View style={{ flex: 1 }}>
          <AppText style={styles.monthAvgNum}>{avgHours.toFixed(1)}h</AppText>
          <AppText variant="caption" color={colors.textMuted}>
            Avg hours / month
          </AppText>
        </View>
        <View style={{ flex: 1 }}>
          <AppText style={styles.monthAvgNum}>{avgBooks.toFixed(1)}</AppText>
          <AppText variant="caption" color={colors.textMuted}>
            Avg books / month
          </AppText>
        </View>
      </View>
      {recent.length > 1 && (
        <View style={[styles.barRow, { marginTop: spacing.md }]}>
          {recent.map((r, i) => (
            <View key={i} style={styles.barCol}>
              <AppText
                variant="caption"
                color={colors.textMuted}
                style={{ fontFamily: fonts.mono, fontSize: 9 }}
              >
                {r.hours >= 1 ? `${r.hours}h` : ''}
              </AppText>
              <View style={styles.barTrack}>
                <View
                  style={[
                    styles.barFill,
                    {
                      height: `${Math.max(3, (r.hours / max) * 100)}%`,
                      backgroundColor: colors.accentTile,
                    },
                  ]}
                />
              </View>
              <AppText variant="caption" color={colors.textMuted} style={{ fontSize: 9 }}>
                {r.label}
              </AppText>
            </View>
          ))}
        </View>
      )}
    </View>
  )
}

// --- 8. Compare ------------------------------------------------------------

type CompareStatus =
  { phase: 'loading' } | { phase: 'hidden' } | { phase: 'ready'; compare: HSCompareResponse }

function CompareCard({
  refreshKey,
  styles,
  colors,
}: {
  refreshKey: number
  styles: Styles
  colors: Palette
}) {
  const [userId, setUserId] = useState<string>('')
  const [roster, setRoster] = useState<HSLeaderboardEntry[]>([])
  const [status, setStatus] = useState<CompareStatus>({ phase: 'loading' })
  const pickerRef = useRef<SheetRef>(null)

  // Roster for the user picker: draw from the leaderboard (already privacy-
  // filtered server-side). Re-fetched on pull-to-refresh via refreshKey.
  useEffect(() => {
    let cancelled = false
    void (async () => {
      const lb = await getLeaderboard('all')
      if (!cancelled && lb.available) setRoster(lb.entries.filter((e) => !e.isMe))
    })()
    return () => {
      cancelled = true
    }
  }, [refreshKey])

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const res = await getCompare(userId ? { userId } : {})
      if (cancelled) return
      setStatus(res.available ? { phase: 'ready', compare: res } : { phase: 'hidden' })
    })()
    return () => {
      cancelled = true
    }
  }, [userId, refreshKey])

  if (status.phase === 'hidden') return null
  if (status.phase === 'loading') return null

  const { compare } = status
  const targetLabel =
    compare.scope === 'user' ? compare.username || 'That listener' : 'Server average'

  // Every shared stat, side by side. Include a row only when BOTH sides carry
  // the value (older servers omit newer fields; the aggregate has no activeDays).
  const roundInt = (n: number) => String(Math.round(n))
  const hoursFmt = (n: number) => `${n.toFixed(1)}h`
  const specs: {
    label: string
    me: number | null | undefined
    target: number | null | undefined
    fmt: (n: number) => string
  }[] = [
    {
      label: 'Books finished',
      me: compare.me.booksFinished,
      target: compare.target.booksFinished,
      fmt: roundInt,
    },
    {
      label: 'Hours listened',
      me: compare.me.secondsListened / 3600,
      target: compare.target.secondsListened / 3600,
      fmt: hoursFmt,
    },
    {
      label: 'Books this year',
      me: compare.me.booksThisYear,
      target: compare.target.booksThisYear,
      fmt: roundInt,
    },
    {
      label: 'Active days',
      me: compare.me.activeDays,
      target: compare.target.activeDays,
      fmt: roundInt,
    },
    {
      label: 'Avg / active day',
      me: compare.me.avgPerActiveDaySec != null ? compare.me.avgPerActiveDaySec / 3600 : undefined,
      target:
        compare.target.avgPerActiveDaySec != null
          ? compare.target.avgPerActiveDaySec / 3600
          : undefined,
      fmt: hoursFmt,
    },
  ]
  const rows = specs.filter(
    (s): s is { label: string; me: number; target: number; fmt: (n: number) => string } =>
      typeof s.me === 'number' && typeof s.target === 'number',
  )

  const selectedName = userId ? roster.find((u) => u.userId === userId)?.username : null

  return (
    <View style={{ gap: spacing.sm }}>
      <SectionHead icon="compare" title="Compare" colors={colors} />
      {/* Server-average / user toggle. The picker is a horizontal chip row of the
          privacy-filtered roster; on a busy server (>8) a search icon opens a
          searchable picker sheet so the chips don't run off the edge. */}
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ gap: spacing.sm }}
          style={{ flex: 1 }}
        >
          <CompareChip
            label="Server average"
            on={!userId}
            onPress={() => setUserId('')}
            colors={colors}
          />
          {selectedName && (
            <CompareChip label={selectedName} on onPress={() => undefined} colors={colors} />
          )}
          {roster
            .slice(0, 8)
            .map((u) =>
              u.userId === userId ? null : (
                <CompareChip
                  key={u.userId}
                  label={u.username}
                  on={false}
                  onPress={() => setUserId(u.userId)}
                  colors={colors}
                />
              ),
            )}
        </ScrollView>
        {roster.length > 8 && (
          <Touchable style={styles.compareSearchBtn} onPress={() => pickerRef.current?.present()}>
            <Icon name={icons.search} size={18} color={colors.text} />
          </Touchable>
        )}
      </View>

      <ComparePickerSheet
        ref={pickerRef}
        roster={roster}
        selectedId={userId}
        onPick={(uid) => {
          setUserId(uid)
          pickerRef.current?.dismiss()
        }}
        styles={styles}
        colors={colors}
      />
      <View style={[styles.card, { gap: spacing.md }]}>
        <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
          <AppText variant="caption" color={colors.accent}>
            You
          </AppText>
          <AppText variant="caption" color={colors.textMuted}>
            {targetLabel}
          </AppText>
        </View>
        {rows.map((r) => {
          const max = Math.max(r.me, r.target, 0.001)
          return (
            <View key={r.label} style={{ gap: spacing.xs }}>
              <AppText variant="caption" color={colors.textMuted}>
                {r.label}
              </AppText>
              <View style={styles.cmpBars}>
                <View style={styles.cmpTrack}>
                  <View
                    style={[
                      styles.cmpFill,
                      { width: `${(r.me / max) * 100}%`, backgroundColor: colors.accent },
                    ]}
                  />
                  <AppText variant="caption" style={styles.cmpVal}>
                    {r.fmt(r.me)}
                  </AppText>
                </View>
                <View style={styles.cmpTrack}>
                  <View
                    style={[
                      styles.cmpFill,
                      { width: `${(r.target / max) * 100}%`, backgroundColor: colors.fillStrong },
                    ]}
                  />
                  <AppText variant="caption" color={colors.textMuted} style={styles.cmpVal}>
                    {r.fmt(r.target)}
                  </AppText>
                </View>
              </View>
            </View>
          )
        })}
      </View>
    </View>
  )
}

function CompareChip({
  label,
  on,
  onPress,
  colors,
}: {
  label: string
  on: boolean
  onPress: () => void
  colors: Palette
}) {
  return (
    <Touchable
      onPress={onPress}
      style={{
        paddingHorizontal: spacing.md,
        paddingVertical: spacing.sm,
        borderRadius: radius.pill,
        backgroundColor: on ? colors.accent : colors.fill,
      }}
    >
      <AppText variant="caption" color={on ? colors.onAccent : colors.textMuted}>
        {label}
      </AppText>
    </Touchable>
  )
}

// A searchable picker for the compare roster, opened from the search icon when
// the chip row would overflow. Server-average sits at the top; the rest filter
// by the typed query.
const ComparePickerSheet = forwardRef<
  SheetRef,
  {
    roster: HSLeaderboardEntry[]
    selectedId: string
    onPick: (userId: string) => void
    styles: Styles
    colors: Palette
  }
>(function ComparePickerSheet({ roster, selectedId, onPick, styles, colors }, ref) {
  const [query, setQuery] = useState('')
  const filtered = query
    ? roster.filter((u) => u.username.toLowerCase().includes(query.toLowerCase()))
    : roster
  return (
    <Sheet ref={ref} title="Compare with" snapPoints={['70%']}>
      <BottomSheetTextInput
        placeholder="Search people"
        placeholderTextColor={colors.textFaint}
        value={query}
        onChangeText={setQuery}
        style={styles.compareSearchInput}
      />
      <BottomSheetScrollView contentContainerStyle={{ paddingBottom: spacing.xxl }}>
        <Touchable style={styles.comparePickRow} onPress={() => onPick('')}>
          <Icon name={icons.compare} size={20} color={colors.textMuted} />
          <AppText variant="body" style={{ flex: 1 }}>
            Server average
          </AppText>
          {!selectedId && <Icon name={icons.check} size={20} color={colors.accent} />}
        </Touchable>
        {filtered.map((u) => (
          <Touchable key={u.userId} style={styles.comparePickRow} onPress={() => onPick(u.userId)}>
            <Avatar
              uri={avatarUrl(u.userId)}
              size={28}
              name={u.username}
              hue={coverHue(u.userId)}
            />
            <AppText variant="body" numberOfLines={1} style={{ flex: 1 }}>
              {u.username}
            </AppText>
            {selectedId === u.userId && <Icon name={icons.check} size={20} color={colors.accent} />}
          </Touchable>
        ))}
      </BottomSheetScrollView>
    </Sheet>
  )
})

// --- 9. Leaderboard --------------------------------------------------------

const WINDOW_OPTIONS: { value: LeaderboardWindow; label: string }[] = [
  { value: 'week', label: 'Week' },
  { value: 'month', label: 'Month' },
  { value: 'all', label: 'All time' },
]

type LeaderboardStatus =
  | { phase: 'loading' }
  | { phase: 'error' }
  | { phase: 'hidden' }
  | { phase: 'ready'; entries: HSLeaderboardEntry[]; windowsAvailable: boolean }

function Leaderboard({
  refreshKey,
  styles,
  colors,
}: {
  refreshKey: number
  styles: Styles
  colors: Palette
}) {
  const router = useRouter()
  const [window, setWindow] = useState<LeaderboardWindow>('month')
  const [status, setStatus] = useState<LeaderboardStatus>({ phase: 'loading' })

  useEffect(() => {
    let cancelled = false
    // Keep showing the current list while re-fetching (window switch or
    // pull-to-refresh); only show the spinner when there's nothing yet.
    setStatus((prev) => (prev.phase === 'ready' ? prev : { phase: 'loading' }))
    void (async () => {
      try {
        const res = await getLeaderboard(window)
        if (cancelled) return
        if (!res.available) {
          setStatus({ phase: 'hidden' })
          return
        }
        setStatus({
          phase: 'ready',
          entries: res.entries,
          windowsAvailable: res.windowsAvailable ?? false,
        })
      } catch {
        // Keep the current list on a failed re-fetch; only a fetch with no
        // prior data hides the section.
        if (!cancelled) setStatus((prev) => (prev.phase === 'ready' ? prev : { phase: 'error' }))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [window, refreshKey])

  if (status.phase === 'hidden' || status.phase === 'error') return null

  return (
    <View style={{ gap: spacing.sm }}>
      <View style={styles.chartHead}>
        <SectionHead icon="people" title="Leaderboard" colors={colors} />
        {status.phase === 'ready' && status.windowsAvailable ? (
          <Seg value={window} onChange={setWindow} options={WINDOW_OPTIONS} />
        ) : null}
      </View>
      {status.phase === 'loading' ? (
        <View style={[styles.card, { alignItems: 'center', paddingVertical: spacing.xl }]}>
          <Loading label="Loading leaderboard..." />
        </View>
      ) : status.entries.length === 0 ? (
        <View style={styles.card}>
          <AppText variant="meta" color={colors.textMuted} style={{ textAlign: 'center' }}>
            No one on the leaderboard yet.
          </AppText>
        </View>
      ) : (
        <View style={{ gap: spacing.sm }}>
          {status.entries.slice(0, 20).map((entry) => (
            <Pressable
              key={entry.userId}
              style={({ pressed }) => [
                styles.lbRow,
                entry.isMe && styles.lbRowMe,
                pressed && { opacity: 0.6 },
              ]}
              onPress={() => router.push(`/user/${entry.userId}?from=stats`)}
            >
              <AppText
                variant="mono"
                color={entry.isMe ? colors.accent : colors.textMuted}
                style={{ width: 22, textAlign: 'center' }}
              >
                {entry.rank}
              </AppText>
              <Avatar
                uri={avatarUrl(entry.userId)}
                size={36}
                name={entry.username}
                hue={coverHue(entry.userId)}
              />
              <View style={{ flex: 1, minWidth: 0 }}>
                <AppText variant="label" numberOfLines={1}>
                  {entry.username}
                  {entry.isMe ? ' (you)' : ''}
                </AppText>
                <AppText variant="caption" color={colors.textMuted} numberOfLines={1}>
                  {entry.booksFinished} finished
                </AppText>
              </View>
              <AppText variant="mono" color={colors.textMuted}>
                {formatDuration(entry.secondsListened)}
              </AppText>
              <Icon name={icons.chevronRight} size={18} color={colors.textFaint} />
            </Pressable>
          ))}
        </View>
      )}
    </View>
  )
}

// Blend the accent over the neutral surface at `pct`% for a heatmap cell. RN has
// no color-mix(), so we alpha-composite the ember over the card fill manually.
function mixAccent(colors: Palette, pct: number): string {
  const a = hexToRgb(colors.accent)
  const b = hexToRgb(colors.highest ?? colors.fillStrong)
  if (!a || !b) return colors.accent
  const t = pct / 100
  const mix = (x: number, y: number) => Math.round(x * t + y * (1 - t))
  return `rgb(${mix(a.r, b.r)}, ${mix(a.g, b.g)}, ${mix(a.b, b.b)})`
}

function hexToRgb(hex: string): { r: number; g: number; b: number } | null {
  const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex.trim())
  if (!m) return null
  return { r: parseInt(m[1], 16), g: parseInt(m[2], 16), b: parseInt(m[3], 16) }
}

const makeStyles = (colors: Palette, shadow: ReturnType<typeof useTheme>['shadow']) =>
  StyleSheet.create({
    card: {
      backgroundColor: colors.card,
      borderRadius: radius.card,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.hairline,
      padding: spacing.lg,
      ...shadow.card,
    },
    hero: { alignItems: 'flex-start', gap: 2 },
    heroHead: {
      width: '100%',
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.sm,
    },
    heroNum: { fontFamily: fonts.mono, fontSize: 40, fontWeight: '700', color: colors.text },
    heroUnit: { fontFamily: fonts.sans, fontSize: 20, fontWeight: '600', color: colors.textMuted },

    jumpChip: {
      paddingHorizontal: spacing.md,
      paddingVertical: 6,
      borderRadius: radius.pill,
      backgroundColor: colors.fill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.hairline,
    },
    tileGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
    tile: {
      // Two per row: (100% - gap) / 2. flexBasis handles the wrap. Content is
      // compact and top-aligned; the tile hugs it (no dead space).
      flexGrow: 1,
      flexBasis: '46%',
      alignItems: 'flex-start',
      gap: 2,
      paddingVertical: spacing.md,
      paddingHorizontal: spacing.md,
    },
    // The odd last tile: full width, icon beside the value/label pair.
    tileWide: {
      width: '100%',
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      paddingVertical: spacing.md,
      paddingHorizontal: spacing.md,
    },
    tileIcon: {
      width: 30,
      height: 30,
      borderRadius: radius.tile,
      backgroundColor: colors.fill,
      alignItems: 'center',
      justifyContent: 'center',
      marginBottom: spacing.xs,
    },
    tileIconAccent: { backgroundColor: colors.accentWash },
    tileNum: {
      fontFamily: fonts.mono,
      fontSize: 22,
      fontWeight: '700',
      color: colors.text,
    },

    goalInput: {
      flex: 1,
      backgroundColor: colors.fill,
      borderRadius: radius.row,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.hairline,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      color: colors.text,
      fontFamily: fonts.mono,
      fontSize: 16,
    },
    goalEditBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      marginTop: spacing.xs,
    },

    mlTrack: {
      height: 4,
      borderRadius: 2,
      backgroundColor: colors.fill,
      marginTop: spacing.xs,
      overflow: 'hidden',
    },
    mlFill: { height: '100%', borderRadius: 2, backgroundColor: colors.accent },

    badgeCard: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, padding: spacing.md },
    badgeIcon: {
      width: 52,
      height: 52,
      borderRadius: radius.tile,
      backgroundColor: colors.fill,
      alignItems: 'center',
      justifyContent: 'center',
    },
    badgeTop: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.sm,
    },

    chartHead: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.sm,
    },
    barRow: {
      flexDirection: 'row',
      alignItems: 'flex-end',
      gap: spacing.xs,
      height: 120,
      marginTop: spacing.md,
    },
    barCol: { flex: 1, alignItems: 'center', gap: 2, height: '100%', justifyContent: 'flex-end' },
    barTrack: { width: '100%', flex: 1, justifyContent: 'flex-end' },
    barFill: { width: '100%', borderRadius: 6, minHeight: 3 },

    heatHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.md,
    },
    heatCell: { width: 11, height: 11, borderRadius: 2, backgroundColor: colors.fill },
    // The tappable week column: 7 stacked cells with padding so the hit target
    // is ~48px wide, and a wash + ring when selected.
    heatCol: {
      gap: 3,
      paddingHorizontal: 3,
      paddingVertical: 3,
      marginHorizontal: -3,
      borderRadius: 4,
    },
    heatColOn: { backgroundColor: colors.accentWash },
    weekDetail: {
      marginTop: spacing.md,
      padding: spacing.md,
      borderRadius: radius.card,
      backgroundColor: colors.fill,
    },
    weekStatNum: { fontFamily: fonts.mono, fontSize: 18, fontWeight: '700', color: colors.text },
    weekRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingVertical: spacing.xs,
    },
    weekRowBar: {
      height: 6,
      borderRadius: radius.pill,
      backgroundColor: colors.fill,
      overflow: 'hidden',
    },
    weekRowFill: { height: '100%', backgroundColor: colors.accent, borderRadius: radius.pill },
    monthRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      paddingVertical: spacing.md,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.hairline,
    },
    monthBack: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      paddingVertical: spacing.sm,
      marginBottom: spacing.xs,
    },

    monthAvgNum: { fontFamily: fonts.mono, fontSize: 22, fontWeight: '700', color: colors.text },

    historyFail: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
    },
    historyRetry: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.pill,
      backgroundColor: colors.accentWash,
    },
    compareSearchBtn: {
      width: 36,
      height: 36,
      borderRadius: radius.pill,
      backgroundColor: colors.fill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.hairline,
      alignItems: 'center',
      justifyContent: 'center',
    },
    compareSearchInput: {
      backgroundColor: colors.fill,
      borderRadius: radius.card,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm + 2,
      color: colors.text,
      marginBottom: spacing.sm,
    },
    comparePickRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      paddingVertical: spacing.md,
    },
    cmpBars: { gap: 4 },
    cmpTrack: {
      height: 20,
      borderRadius: radius.row,
      backgroundColor: colors.fill,
      overflow: 'hidden',
      justifyContent: 'center',
    },
    cmpFill: {
      position: 'absolute',
      left: 0,
      top: 0,
      bottom: 0,
      borderRadius: radius.row,
      minWidth: 2,
    },
    cmpVal: { paddingHorizontal: spacing.sm, alignSelf: 'flex-end' },

    lbRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      backgroundColor: colors.card,
      borderRadius: radius.card,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.hairline,
      padding: spacing.md,
    },
    lbRowMe: { borderColor: colors.accent },
  })
