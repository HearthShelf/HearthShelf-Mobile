/**
 * Series detail, ported from the web app's `series/:id` page. A hue-glow hero
 * (title, author, stat strip), a segmented series-progress widget, a Continue
 * CTA that resumes the next unfinished book, series-wide mark-finished, and the
 * reading-order book list with a selection mode for bulk mark-finished.
 *
 * The web page's admin-only bulk metadata edit (BatchEditModal) is intentionally
 * left out - it's an admin surface with no mobile equivalent yet; selection here
 * drives mark-finished, the primary action people reach for on a series.
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Pressable, ScrollView, StyleSheet, useWindowDimensions, View } from 'react-native'
import { useSheetBackHandler } from '@/ui/useBackHandler'
import { useLocalSearchParams, useRouter } from 'expo-router'
import type { BottomSheetModal } from '@gorhom/bottom-sheet'
import type {
  ABSLibraryItem,
  ABSMediaProgress,
  ABSSeries,
  HSAudibleSeriesBook,
} from '@hearthshelf/core'
import {
  coverHue,
  missingSeriesBooks,
  seriesSeqFromName,
  seriesCompletion,
  countdownLabel,
  isUpcoming,
  qgSeriesTarget,
  type OwnedSeriesBook,
} from '@hearthshelf/core'
import {
  coverUrl,
  getSeriesLibraryId,
  getSeriesWithBooks,
  itemAuthor,
  itemNarrator,
  itemTitle,
} from '@/api/abs'
import { fetchAudibleSeries, peekAudibleSeries } from '@/api/absAudible'
import { getRmabEnabled } from '@/api/absRmab'
import { catalogSeriesById } from '@/player/offlineCatalog'
import { isOfflineMode } from '@/player/syncState'
import { QUEUED_MESSAGE, type WriteOutcome } from '@/player/pendingActions'
import { isDownloaded, offlinePlayBlockedMessage } from '@/player/downloads'
import { useIsOffline } from '@/api/useIsOffline'
import { useConnection } from '@/api/ConnectionProvider'
import { ErrorState } from '@/ui/states'
import { showToast } from '@/ui/Toast'
import {
  getProgressState,
  subscribeProgress,
  refreshProgress,
  promptAndMarkItemsFinished,
} from '@/store/progress'
import {
  getDismissalsState,
  subscribeDismissals,
  hydrateDismissals,
  dismiss,
  restore,
} from '@/store/dismissals'
import {
  getSubscriptionsState,
  refreshSubscriptions,
  subscribe,
  subscribeSubscriptions,
  unsubscribe,
} from '@/player/subscriptions'
import { requestSeek } from '@/player/store'
import { playItemById } from '@/player/playback'
import { upcomingBookPath } from '@/lib/upcomingBookRoute'
import { interleaveMissing, orderBooks, seqLabel, seriesSeqLabel } from '@/lib/seriesOrder'
import {
  AppText,
  Cover,
  IconButton,
  Loading,
  PrimaryButton,
  ProgressBar,
  Screen,
  Sheet,
  type SheetRef,
  Touchable,
  icons,
} from '@/ui/primitives'
import { Icon } from '@/ui/icons'
import { AppTabBar, tabFromParam, useGoToTab } from '@/ui/AppTabBar'
import { NotOwnedSheet } from '@/ui/NotOwnedSheet'
import { CoverGlow } from '@/ui/CoverGlow'
import { BookSelectionToolbar } from '@/ui/BookSelectionToolbar'
import { QuestGiverAssessment } from '@/ui/questgiver/QuestGiverAssessment'
import { useBookSelection } from '@/ui/useBookSelection'
import { radius, spacing, type Palette } from '@/ui/theme'
import { useMiniPlayerInset } from '@/ui/useContentInset'
import { adaptiveContentMaxWidth } from '@/ui/responsive'
import { useColors } from '@/ui/ThemeProvider'

export default function SeriesDetailScreen() {
  const router = useRouter()
  // Hardware back closes an open sheet first; only with none open does it pop
  // the route (dismiss() returns false, letting the default back proceed).
  useSheetBackHandler()
  const colors = useColors()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const {
    id,
    libraryId: routeLibraryId,
    from,
  } = useLocalSearchParams<{
    id: string
    libraryId?: string
    from?: string
  }>()
  const active = tabFromParam(from, 'library')
  const [series, setSeries] = useState<ABSSeries | null>(null)
  // A series suggestion knows only the series, so its links carry no library;
  // the loader looks it up, and the loaded books say which one it was.
  const libraryId = routeLibraryId || series?.books?.[0]?.libraryId || ''
  const [error, setError] = useState<'offline' | 'unreachable' | null>(null)
  // True when the page was built from the downloaded books because the server
  // could not be reached; it reloads from the server once the connection is back.
  const [fromLocal, setFromLocal] = useState(false)
  const appOffline = useIsOffline()
  const { retry: retryConnection } = useConnection()
  const [reloadKey, setReloadKey] = useState(0)
  const wasAppOffline = useRef(appOffline)
  useEffect(() => {
    if (wasAppOffline.current && !appOffline && (fromLocal || error)) setReloadKey((k) => k + 1)
    wasAppOffline.current = appOffline
  }, [appOffline, fromLocal, error])
  const serverDown = fromLocal || appOffline
  const [marking, setMarking] = useState(false)
  // The unowned books in this series (Audible roster minus what's owned), and
  // whether the request backend can fulfill them. Both best-effort; unresolved
  // or offline leaves missing empty and the screen behaves as before.
  const [missing, setMissing] = useState<HSAudibleSeriesBook[]>([])
  /** The series' Audible ASIN, once the roster resolves. A series follow is keyed
   *  by it (a NAME can match two distinct series) and the server rejects one
   *  without it, so a null here means the series cannot be followed yet. */
  const [seriesAsin, setSeriesAsin] = useState<string | null>(null)
  const [rmabEnabled, setRmabEnabled] = useState(false)
  // The unowned book whose "you don't own this" sheet is open.
  const notOwnedRef = useRef<BottomSheetModal>(null)
  const [notOwned, setNotOwned] = useState<HSAudibleSeriesBook | null>(null)
  const selection = useBookSelection()
  const miniInset = useMiniPlayerInset()
  const { width: winWidth } = useWindowDimensions()
  const contentMaxWidth = adaptiveContentMaxWidth(winWidth)
  // Shared per-item progress; mutations anywhere in the app update this page live.
  const progressById = useSyncExternalStore(subscribeProgress, getProgressState).byId
  // Pushed above the tabs navigator, so it renders its own copy of the bar
  // (see player.tsx / item/[id].tsx) rather than inheriting the tabs layout's.
  //
  // MUST stay above the `if (error)` early return below. Declared next to its
  // first use it was a CONDITIONAL hook - the error render skipped it, the
  // normal render called it - which throws "Rendered more hooks than during the
  // previous render" and unmounts the screen to blank. Same bug as
  // app/item/[id].tsx.
  const goToTab = useGoToTab()

  useEffect(() => {
    if (!id) return
    let cancelled = false
    setError(null)
    void (async () => {
      try {
        // Known offline: go straight to the local copy instead of waiting out
        // the request timeout first.
        if (isOfflineMode()) throw new Error('offline_mode')
        // Fetch THIS series only. This used to page the entire library's series
        // catalog and .find() the one wanted - megabytes of JSON per tap on a
        // large library, with every tap starting another. That is what made
        // series open only after several taps, some never open at all, and the
        // whole app drag while the fetches piled up (HS-MOBILEAPP-10/11/13).
        const inLibrary = routeLibraryId || (await getSeriesLibraryId(id))
        if (cancelled) return
        const found = await getSeriesWithBooks(inLibrary, id)
        if (cancelled) return
        if (!found) throw new Error('Series not found')
        setSeries(found)
        setFromLocal(false)
        // Progress is best-effort - a failure shouldn't block the page.
        void refreshProgress().catch(() => {})
      } catch (e) {
        if (cancelled) return
        // Offline: show this series' downloaded books from the local catalog.
        const local = catalogSeriesById(id)
        if (local && local.books.length > 0) {
          setSeries(local)
          setFromLocal(true)
        } else setError(isOfflineMode() ? 'offline' : 'unreachable')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [id, routeLibraryId, reloadKey])

  // Resolve the series' full Audible roster and the request-backend status once
  // the series (and its owned books) are known. Best-effort: any failure leaves
  // the missing list empty, so an offline or slim server just shows owned books.
  const seriesName = series?.name
  // Ignored books drop out of the missing list (and so out of the completion
  // denominator and the progress track). Read live so ignoring one from the
  // tray updates the list immediately.
  const dismissals = useSyncExternalStore(subscribeDismissals, getDismissalsState)
  const ignoredAsins = dismissals.rosterAsins
  // Ignoring the series itself is a different axis: "no interest". It stops
  // being suggested (Auto queue, Continue Series, Discover, QuestGiver) but
  // stays in the library and in search, and on this page.
  const seriesIgnored = id ? dismissals.seriesIds.includes(id) : false
  const subscriptions = useSyncExternalStore(subscribeSubscriptions, getSubscriptionsState)
  const seriesSub = seriesAsin
    ? subscriptions.subscriptions.find(
        (sub) => sub.kind === 'series' && sub.seriesAsin === seriesAsin,
      )
    : undefined
  const toggleFollowSeries = () => {
    if (!seriesAsin || !seriesName) return
    // Offline the change is saved on the phone and sent once back online.
    const report = (outcome: WriteOutcome) => {
      if (outcome === 'queued') showToast(QUEUED_MESSAGE)
    }
    const failed = () => showToast("Couldn't save that. Check your connection and try again.")
    if (seriesSub) {
      void unsubscribe(seriesSub.id).then(report, failed)
      return
    }
    void subscribe({
      kind: 'series',
      seriesAsin,
      // The route param IS the ABS series id, so the release job can match this
      // follow to the library by id rather than by name.
      ...(id ? { absSeriesId: id } : {}),
      title: seriesName,
      // BOTH title and seriesTitle, deliberately. The server requires `title`
      // on any subscription, but the release job gates the whole series branch
      // on `sub.seriesTitle` - send only the former and the follow is accepted
      // and then silently never fires.
      seriesTitle: seriesName,
    }).then(report, failed)
  }
  // This screen is reachable without passing through Home (deep link, search),
  // which is where the store is otherwise hydrated.
  useEffect(() => {
    void hydrateDismissals().catch(() => {})
    // Same reason: without this a deep link renders "Follow" for a series the
    // user already follows.
    void refreshSubscriptions().catch(() => {})
  }, [])
  useEffect(() => {
    if (!seriesName || !series) return
    let cancelled = false
    const ownedBooks: OwnedSeriesBook[] = (series.books ?? []).map((b) => ({
      title: b.media.metadata.title,
      sequence: seriesSeqFromName(b.media.metadata.seriesName),
    }))
    // Paint immediately from the in-process cache so re-opening a series doesn't
    // flash owned-only before the missing rows arrive. The fetch below refreshes.
    const cached = peekAudibleSeries(seriesName, id)
    if (cached?.seriesAsin) {
      setSeriesAsin(cached.seriesAsin)
      setMissing(missingSeriesBooks(cached.books, ownedBooks, ignoredAsins, seriesName))
    }
    // The roster and request status both live on the server; offline the page
    // just shows the books you have.
    if (isOfflineMode()) return
    void (async () => {
      const [audible, enabled] = await Promise.all([
        fetchAudibleSeries(seriesName, id),
        getRmabEnabled(),
      ])
      if (cancelled) return
      setRmabEnabled(enabled)
      // Kept, not just tested: following a series is keyed by its Audible ASIN
      // (a series NAME can match two distinct series), and the server rejects a
      // series subscription without one.
      setSeriesAsin(audible.seriesAsin ?? null)
      setMissing(
        audible.seriesAsin
          ? missingSeriesBooks(audible.books, ownedBooks, ignoredAsins, seriesName)
          : [],
      )
    })()
    return () => {
      cancelled = true
    }
  }, [id, seriesName, series, ignoredAsins])

  if (error) {
    return (
      <Screen>
        <Header onBack={() => router.back()} />
        <ErrorState
          title={error === 'offline' ? "You're offline" : "Couldn't reach your server"}
          message={
            error === 'offline'
              ? "None of this series' books are downloaded, so it can't open right now."
              : 'Check your connection and try again.'
          }
          onRetry={() => {
            if (appOffline) retryConnection()
            else setReloadKey((k) => k + 1)
          }}
        />
      </Screen>
    )
  }

  if (!series) {
    return (
      <Screen>
        <Header onBack={() => router.back()} />
        <Loading label="Loading series..." />
      </Screen>
    )
  }

  const books = orderBooks(series.books ?? [])
  const author = books[0] ? itemAuthor(books[0]) : ''
  const hue = coverHue(books[0]?.id ?? series.id)

  const openAuthor = () => {
    if (!author) return
    // Series list items are minified and carry no author id, so route by name;
    // the group screen resolves the id from the library author list.
    router.push(
      `/group/authors/${encodeURIComponent(author)}?libraryId=${encodeURIComponent(libraryId)}&name=${encodeURIComponent(author)}&byName=1&from=${active}`,
    )
  }

  // Per-book progress, finished count, totals. A finished book counts as 1.0.
  let done = 0
  let sum = 0
  let totalHours = 0
  // Weighted by each book's own length: averaging per-book fractions across the
  // series total undercounts a long omnibus next to short books.
  let listenedHours = 0
  for (const b of books) {
    const p = progressById.get(b.id)
    if (p?.isFinished) done++
    const frac = p?.isFinished ? 1 : (p?.progress ?? 0)
    sum += frac
    const hours = (b.media.duration ?? 0) / 3600
    totalHours += hours
    listenedHours += hours * frac
  }
  // Completion measures against the whole series (owned + unowned), so owning 3
  // of 4 and finishing all 3 reads 75%. Degrades to owned-only when the Audible
  // roster is unresolved (missing empty).
  //
  // A book that isn't out yet is excluded: nobody could own it, so counting it
  // would permanently cap a fully-caught-up series below 100% and mark a phantom
  // segment on the track.
  const missingReleased = missing.filter((b) => !(b.upcoming ?? isUpcoming(b, Date.now())))
  // Books in the series that aren't out yet. Kept out of the completion math
  // above, but still worth saying so the count matches what the list shows.
  const upcomingCount = missing.length - missingReleased.length
  const completion = seriesCompletion({
    ownedProgressSum: sum,
    ownedCount: books.length,
    missingCount: missingReleased.length,
  })
  const pct = completion.pct

  // Next up = first unfinished in reading order, else the first book (to replay).
  const nextUpIdx = books.findIndex((b) => !progressById.get(b.id)?.isFinished)
  const nextUp = nextUpIdx === -1 ? books[0] : books[nextUpIdx]
  const nextUpNum =
    (nextUp && seriesSeqLabel(nextUp)) || String((nextUpIdx === -1 ? 0 : nextUpIdx) + 1)

  const allSeriesFinished =
    books.length > 0 && books.every((b) => progressById.get(b.id)?.isFinished)

  // Mark the whole series finished/unfinished through the shared progress
  // store: optimistic flip, serial writes, and refresh protection so the UI
  // can't blink back to stale state.
  const markSeries = async () => {
    if (!books.length || marking) return
    const next = !allSeriesFinished
    setMarking(true)
    try {
      // Finishing asks "when did you finish?" once for the whole series;
      // unfinishing is instant. Offline it is queued and synced later.
      const outcome = await promptAndMarkItemsFinished(
        books.map((b) => ({ id: b.id, duration: b.media.duration ?? 0 })),
        next,
      )
      if (outcome === 'queued') showToast(QUEUED_MESSAGE)
    } catch {
      // Store rolled the optimistic state back.
      showToast("Couldn't update the series. Check your connection and try again.")
    } finally {
      setMarking(false)
    }
  }

  const toggleIgnoreSeries = async () => {
    if (!id) return
    try {
      const outcome = seriesIgnored
        ? await restore('series', id)
        : await dismiss('series', id, series?.name)
      if (outcome === 'queued') showToast(QUEUED_MESSAGE)
    } catch {
      // Store rolled the optimistic write back; say so rather than leave the
      // button looking like it did nothing.
      showToast("Couldn't save that. Check your connection and try again.")
    }
  }

  const play = async (bookId: string) => {
    const p = progressById.get(bookId)
    if (serverDown && !isDownloaded(bookId)) {
      showToast(offlinePlayBlockedMessage(bookId))
      return
    }
    try {
      await playItemById(bookId)
    } catch {
      showToast("Couldn't start this book. Check your connection and try again.")
      return
    }
    const start = p?.isFinished ? 0 : (p?.currentTime ?? 0)
    if (start > 0) requestSeek(start)
    router.push('/player')
  }

  // Long-press is the tray, matching how an owned book behaves: it holds the
  // per-book actions (follow, ignore, request/buy) rather than navigating.
  const openNotOwned = (b: HSAudibleSeriesBook) => {
    setNotOwned(b)
    notOwnedRef.current?.present()
  }
  // Upcoming (unreleased) book -> the follow/countdown page; already-released
  // but unowned -> the request/buy sheet.
  const onPressMissing = (b: HSAudibleSeriesBook) => {
    if ((b.upcoming ?? isUpcoming(b, Date.now())) && b.asin) {
      // Forward this screen's own active tab so the bar does not change under
      // the listener on the way into the upcoming page.
      router.push(upcomingBookPath(b, active))
      return
    }
    openNotOwned(b)
  }

  return (
    <Screen tabBar={<AppTabBar activeName={active} onPressTab={goToTab} />}>
      <View style={StyleSheet.absoluteFill}>
        <CoverGlow hue={hue} height={340} />
      </View>

      <Header
        onBack={() => router.back()}
        allFinished={allSeriesFinished}
        marking={marking}
        onMarkSeries={() => void markSeries()}
        ignored={seriesIgnored}
        onToggleIgnore={() => void toggleIgnoreSeries()}
        following={Boolean(seriesSub)}
        onToggleFollow={seriesAsin ? toggleFollowSeries : undefined}
      />
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{
          paddingBottom: miniInset,
          alignSelf: 'center',
          maxWidth: contentMaxWidth,
          width: '100%',
        }}
        showsVerticalScrollIndicator={false}
      >
        {/* Hero */}
        <View style={styles.hero}>
          <HeroCovers books={books} />
          <AppText variant="eyebrow" color={colors.textMuted} style={{ marginTop: spacing.lg }}>
            Series
          </AppText>
          <AppText variant="hero" style={styles.title}>
            {series.name}
          </AppText>
          {author ? (
            <Touchable onPress={openAuthor} hitSlop={6}>
              <AppText variant="label" color={colors.accent}>
                {author}
              </AppText>
            </Touchable>
          ) : null}

          <View style={styles.statStrip}>
            <StatCell value={String(books.length)} label={books.length === 1 ? 'book' : 'books'} />
            <View style={styles.statDivider} />
            <StatCell value={`${totalHours.toFixed(0)}h`} label="total" />
            <View style={styles.statDivider} />
            <StatCell value={`${done}/${completion.totalCount}`} label="finished" />
          </View>
        </View>

        {/* Progress widget */}
        <View style={styles.progCard}>
          <View style={styles.progTop}>
            <AppText variant="hero" color={colors.accent}>
              {Math.round(pct * 100)}%
            </AppText>
            <AppText variant="meta" color={colors.textMuted} style={{ flex: 1 }}>
              {done} of {completion.totalCount} finished · {listenedHours.toFixed(0)}h of{' '}
              {totalHours.toFixed(0)}h
              {completion.missingCount > 0 ? ` · ${completion.missingCount} not in library` : ''}
              {upcomingCount > 0 ? ` · ${upcomingCount} coming soon` : ''}
            </AppText>
          </View>
          <SegmentTrack books={books} progressById={progressById} missing={missingReleased} />
          {/* Micro-legend so the segmented track is readable at a glance. */}
          <View style={styles.legend}>
            <View style={styles.legendItem}>
              <View style={[styles.legendDot, { backgroundColor: colors.accent }]} />
              <AppText variant="caption" color={colors.textMuted}>
                finished
              </AppText>
            </View>
            <View style={styles.legendItem}>
              <View style={[styles.legendDot, styles.legendDotPartial]} />
              <AppText variant="caption" color={colors.textMuted}>
                in progress
              </AppText>
            </View>
            {missing.length > 0 ? (
              <View style={styles.legendItem}>
                <View style={[styles.legendDot, styles.legendDotMissing]} />
                <AppText variant="caption" color={colors.textMuted}>
                  not owned
                </AppText>
              </View>
            ) : null}
          </View>
        </View>

        {/* Series actions */}
        <View style={styles.actions}>
          {nextUp ? (
            <PrimaryButton
              label={`Continue · Book ${nextUpNum}`}
              icon={icons.play}
              onPress={() => play(nextUp.id)}
              style={{ flex: 1 }}
            />
          ) : null}
        </View>
        {fromLocal ? null : (
          <QuestGiverAssessment
            libraryId={libraryId}
            target={qgSeriesTarget(series.name, books)}
            progressById={progressById}
          />
        )}

        {/* List head / selection toolbar. Long-press a book to start selecting. */}
        {selection.selecting ? (
          <BookSelectionToolbar selection={selection} books={books} libraryId={libraryId} />
        ) : (
          <View style={styles.listHead}>
            <View style={styles.listHeadTitle}>
              <IconButton name={icons.listNumbered} size={20} color={colors.accent} />
              <AppText variant="title">In reading order</AppText>
            </View>
          </View>
        )}

        {/* Book list. Unowned books sit at their own place in the series, so a
            novella like #10.5 lands between 10 and 11. */}
        <View style={styles.list}>
          {interleaveMissing(books, selection.selecting ? [] : missing).map((row, i) =>
            row.kind === 'missing' ? (
              <MissingBookRow
                key={row.book.asin}
                book={row.book}
                num={seqLabel(row.book.sequence) || String(i + 1)}
                rmabEnabled={rmabEnabled}
                onPress={() => onPressMissing(row.book)}
                onLongPress={() => openNotOwned(row.book)}
              />
            ) : (
              <BookRow
                fromLocal={fromLocal}
                key={row.book.id}
                book={row.book}
                num={seriesSeqLabel(row.book) || String(i + 1)}
                progress={progressById.get(row.book.id) ?? null}
                selecting={selection.selecting}
                selected={selection.isSelected(row.book.id)}
                onPress={() =>
                  selection.selecting
                    ? selection.toggle(row.book.id)
                    : router.push(`/item/${row.book.id}?from=${active}`)
                }
                onLongPress={() => selection.begin(row.book.id)}
                onToggle={() => selection.toggle(row.book.id)}
                onPlay={() => play(row.book.id)}
              />
            ),
          )}
        </View>
      </ScrollView>
      <NotOwnedSheet
        ref={notOwnedRef}
        book={notOwned}
        rmabEnabled={rmabEnabled}
        onDismiss={() => setNotOwned(null)}
      />
    </Screen>
  )
}

/** Count-aware cover cluster: 1 solo, 2 overlapped, 3+ a fanned trio with a "+N"
 *  overflow chip. A compact take on the web hero's solo/duo/tri/square layouts. */
function HeroCovers({ books }: { books: ABSLibraryItem[] }) {
  const colors = useColors()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const shown = books.slice(0, 3)
  if (shown.length === 0) return null
  if (shown.length === 1) {
    return (
      <Cover
        uri={coverUrl(shown[0].id)}
        size={160}
        radius={radius.card}
        fallback={{
          hue: coverHue(shown[0].id),
          initial: itemTitle(shown[0]).charAt(0).toUpperCase(),
          title: itemTitle(shown[0]),
        }}
      />
    )
  }
  const overflow = books.length - shown.length
  return (
    <View style={{ height: 150, width: 150 + (shown.length - 1) * 34, justifyContent: 'center' }}>
      {shown.map((b, i) => (
        <Cover
          key={b.id}
          uri={coverUrl(b.id)}
          size={132}
          radius={radius.card}
          style={{ position: 'absolute', left: i * 34, top: 9, zIndex: shown.length - i }}
          fallback={{ hue: coverHue(b.id), initial: itemTitle(b).charAt(0).toUpperCase() }}
        />
      ))}
      {overflow > 0 ? (
        <View style={[styles.overflowChip, { left: (shown.length - 1) * 34 + 100 }]}>
          <AppText variant="caption" color={colors.text}>
            +{overflow}
          </AppText>
        </View>
      ) : null}
    </View>
  )
}

/** The segmented series-progress bar: one cell per book, filled for finished,
 *  partially filled for in-progress, empty otherwise. */
function SegmentTrack({
  books,
  progressById,
  missing,
}: {
  books: ABSLibraryItem[]
  progressById: ReadonlyMap<string, ABSMediaProgress>
  // Unowned books, hatched at their place in the series so the track matches the
  // % that measures against the full series.
  missing: HSAudibleSeriesBook[]
}) {
  const colors = useColors()
  const styles = useMemo(() => makeStyles(colors), [colors])
  return (
    <View style={styles.segTrack}>
      {interleaveMissing(books, missing).map((row) => {
        if (row.kind === 'missing') {
          return (
            <View key={row.book.asin} style={[styles.seg, styles.segMissing]}>
              <View style={styles.segMissingSlash} />
            </View>
          )
        }
        const b = row.book
        const p = progressById.get(b.id)
        const fin = p?.isFinished
        const frac = fin ? 1 : (p?.progress ?? 0)
        return (
          <View key={b.id} style={styles.seg}>
            {frac > 0 ? (
              <View style={[styles.segFill, { width: `${Math.round(frac * 100)}%` }]} />
            ) : null}
          </View>
        )
      })}
    </View>
  )
}

function BookRow({
  book,
  fromLocal,
  num,
  progress,
  selecting,
  selected,
  onPress,
  onLongPress,
  onToggle,
  onPlay,
}: {
  book: ABSLibraryItem
  /** The page was built from this device, not the server. */
  fromLocal: boolean
  // The book's series number ("4", "10.5", "1-3.5"), or its list position.
  num: string
  progress: ABSMediaProgress | null
  selecting: boolean
  selected: boolean
  onPress: () => void
  onLongPress: () => void
  onToggle: () => void
  onPlay: () => void
}) {
  const colors = useColors()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const title = itemTitle(book)
  const fin = progress?.isFinished ?? false
  const part = !fin && (progress?.progress ?? 0) > 0
  const hours = book.media.duration ? Math.round(book.media.duration / 360) / 10 : 0
  const narrator = itemNarrator(book)
  // A skeleton sibling in an offline series: metadata only, not on this device.
  const notDownloaded = book.isMissing === true
  // The same flag from the server means the book's files are gone there.
  const sub = notDownloaded
    ? [narrator, fromLocal ? 'Not downloaded' : 'Missing from your server']
        .filter(Boolean)
        .join(' · ')
    : [narrator, hours > 0 && `${hours}h`].filter(Boolean).join(' · ')

  return (
    <Touchable
      onPress={onPress}
      onLongPress={onLongPress}
      style={[styles.row, selected && styles.rowSelected, notDownloaded && styles.rowDimmed]}
    >
      {selecting ? (
        <Pressable
          onPress={onToggle}
          hitSlop={8}
          style={[styles.check, selected && styles.checkOn]}
        >
          {selected ? <IconButton name={icons.check} size={16} color={colors.onAccent} /> : null}
        </Pressable>
      ) : (
        <AppText
          variant="title"
          color={colors.textMuted}
          style={[styles.num, num.length > 2 && styles.numLong]}
        >
          {num}
        </AppText>
      )}
      <Cover
        uri={coverUrl(book.id)}
        itemId={book.id}
        size={56}
        radius={radius.tile}
        fallback={{ hue: coverHue(book.id), initial: title.charAt(0).toUpperCase() }}
      />
      <View style={{ flex: 1, minWidth: 0 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.xs }}>
          <AppText variant="label" numberOfLines={1} style={{ flexShrink: 1 }}>
            {title}
          </AppText>
          {fin ? <IconButton name={icons.checkCircle} size={15} color={colors.textMuted} /> : null}
        </View>
        {sub ? (
          <AppText
            variant="caption"
            color={colors.textMuted}
            numberOfLines={1}
            style={{ marginTop: 2 }}
          >
            {sub}
          </AppText>
        ) : null}
        {part ? (
          <ProgressBar
            progress={progress?.progress ?? 0}
            style={{ marginTop: spacing.sm, maxWidth: 240 }}
          />
        ) : null}
      </View>
      {!selecting && !notDownloaded ? (
        <Pressable onPress={onPlay} hitSlop={8} style={styles.rowPlay}>
          <IconButton name={icons.play} size={20} color={colors.text} />
        </Pressable>
      ) : null}
    </Touchable>
  )
}

/** One unowned book, as a dimmed row at its place in the series. Tapping it
 *  opens a "you don't own this book" sheet with Close / Open Audible / Request
 *  (Request only when the request backend is connected). */
function MissingBookRow({
  book,
  num,
  rmabEnabled,
  onPress,
  onLongPress,
}: {
  book: HSAudibleSeriesBook
  num: string
  rmabEnabled: boolean
  onPress: () => void
  onLongPress: () => void
}) {
  const colors = useColors()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const sub = [book.author, book.narrator].filter(Boolean).join(' · ')
  // Upcoming books show a release countdown + bell instead of Request/Buy.
  const upcoming = (book.upcoming ?? isUpcoming(book, Date.now())) && !!book.asin
  const countdown = upcoming ? countdownLabel(book, Date.now()) : null
  return (
    <Touchable onPress={onPress} onLongPress={onLongPress} style={[styles.row, styles.rowMissing]}>
      <AppText
        variant="title"
        color={colors.textFaint}
        style={[styles.num, num.length > 2 && styles.numLong]}
      >
        {num}
      </AppText>
      <Cover
        uri={book.coverArtUrl}
        size={56}
        radius={radius.tile}
        style={styles.missingCover}
        fallback={{
          hue: coverHue(book.asin),
          initial: (book.title || '?').charAt(0).toUpperCase(),
        }}
      />
      <View style={{ flex: 1, minWidth: 0 }}>
        <AppText variant="label" numberOfLines={1} color={colors.textMuted}>
          {book.title}
        </AppText>
        {sub ? (
          <AppText
            variant="caption"
            color={colors.textFaint}
            numberOfLines={1}
            style={{ marginTop: 2 }}
          >
            {sub}
          </AppText>
        ) : null}
      </View>
      <View style={styles.missingTag}>
        <IconButton
          name={upcoming ? icons.newRelease : rmabEnabled ? icons.bolt : icons.shoppingCart}
          size={15}
          color={colors.accent}
        />
        <AppText variant="caption" color={colors.accent} style={{ fontWeight: '600' }}>
          {upcoming ? (countdown ?? 'Coming soon') : rmabEnabled ? 'Request' : 'Not in library'}
        </AppText>
      </View>
    </Touchable>
  )
}

function StatCell({ value, label }: { value: string; label: string }) {
  const colors = useColors()
  return (
    <View style={{ flex: 1, alignItems: 'center' }}>
      <AppText variant="label" style={{ fontWeight: '700' }}>
        {value}
      </AppText>
      <AppText variant="caption" color={colors.textMuted} style={{ marginTop: 2 }}>
        {label}
      </AppText>
    </View>
  )
}

function Header({
  onBack,
  allFinished,
  marking,
  onMarkSeries,
  ignored,
  onToggleIgnore,
  following,
  onToggleFollow,
}: {
  onBack: () => void
  allFinished?: boolean
  marking?: boolean
  onMarkSeries?: () => void
  ignored?: boolean
  onToggleIgnore?: () => void
  /** Whether this series is followed. undefined when it cannot be followed at
   *  all (no Audible series ASIN resolved), which hides the row. */
  following?: boolean
  onToggleFollow?: () => void
}) {
  const colors = useColors()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const overflowRef = useRef<SheetRef>(null)
  return (
    <View style={styles.header}>
      <IconButton
        name={icons.back}
        onPress={onBack}
        style={styles.headerBtn}
        accessibilityLabel="Back"
      />
      {onMarkSeries ? (
        <>
          <IconButton
            accessibilityLabel="More options"
            name={icons.more}
            onPress={() => overflowRef.current?.present()}
            style={styles.headerBtn}
          />
          <Sheet ref={overflowRef} title="Series options">
            {/* Following is the affirmative action, so it leads - the other two
                rows are terminal (finished) or negative (ignore).
                Hidden entirely when the series has no Audible ASIN: a follow is
                keyed by it and the server rejects one without it, so the row
                would be dead rather than merely unhelpful.
                Deliberately says "Follow" and not "get notified": on Android,
                push is disabled in any build without google-services.json, and
                following still does real work regardless (the Home countdown,
                the Following list, the upcoming-book screen). Delivery is
                disclosed in Settings > Notifications, which already reports it. */}
            {onToggleFollow ? (
              <Touchable
                style={styles.overflowRow}
                onPress={() => {
                  overflowRef.current?.dismiss()
                  onToggleFollow()
                }}
              >
                <Icon
                  name={following ? icons.bellActive : icons.bell}
                  size={22}
                  color={following ? colors.accent : colors.text}
                />
                <View style={{ flex: 1 }}>
                  <AppText variant="body">
                    {following ? 'Following series' : 'Follow series'}
                  </AppText>
                  <AppText variant="caption" color={colors.textMuted}>
                    {following
                      ? 'New books show up in Following'
                      : 'Track new books in this series'}
                  </AppText>
                </View>
              </Touchable>
            ) : null}
            <Touchable
              style={styles.overflowRow}
              disabled={marking}
              onPress={() => {
                overflowRef.current?.dismiss()
                onMarkSeries()
              }}
            >
              <Icon
                name={allFinished ? icons.removeDone : icons.doneAll}
                size={22}
                color={colors.text}
              />
              <AppText variant="body">
                {allFinished ? 'Mark series unfinished' : 'Mark series finished'}
              </AppText>
            </Touchable>
            {/* Ignore is not hide: the series stays in the library and in
                search, it just stops being suggested. */}
            {onToggleIgnore ? (
              <Touchable
                style={styles.overflowRow}
                onPress={() => {
                  overflowRef.current?.dismiss()
                  onToggleIgnore()
                }}
              >
                <Icon name={ignored ? icons.hidden : icons.visible} size={22} color={colors.text} />
                <View style={{ flex: 1 }}>
                  <AppText variant="body">{ignored ? 'Stop ignoring' : 'Ignore series'}</AppText>
                  <AppText variant="caption" color={colors.textMuted}>
                    {ignored
                      ? 'Suggest this series again'
                      : 'Stop suggesting it. Stays in your library'}
                  </AppText>
                </View>
              </Touchable>
            ) : null}
          </Sheet>
        </>
      ) : null}
    </View>
  )
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
    },
    headerBtn: {
      width: 42,
      height: 42,
      borderRadius: 21,
      backgroundColor: colors.fill,
      alignItems: 'center',
      justifyContent: 'center',
    },
    hero: { alignItems: 'center', paddingHorizontal: spacing.xl },
    title: { textAlign: 'center', marginTop: spacing.sm, marginBottom: spacing.xs },
    overflowChip: {
      position: 'absolute',
      top: 9,
      width: 32,
      height: 132,
      borderRadius: radius.card,
      backgroundColor: colors.elevated,
      alignItems: 'center',
      justifyContent: 'center',
    },
    statStrip: {
      flexDirection: 'row',
      alignItems: 'center',
      alignSelf: 'stretch',
      marginTop: spacing.lg,
      padding: spacing.lg,
      borderRadius: radius.card,
      backgroundColor: colors.card,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.hairline,
    },
    statDivider: {
      width: StyleSheet.hairlineWidth,
      height: '100%',
      backgroundColor: colors.hairline,
    },
    progCard: {
      marginHorizontal: spacing.lg,
      marginTop: spacing.lg,
      padding: spacing.lg,
      borderRadius: radius.card,
      backgroundColor: colors.card,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.hairline,
      gap: spacing.md,
    },
    progTop: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
    legend: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.md },
    legendItem: { flexDirection: 'row', alignItems: 'center', gap: 5 },
    legendDot: { width: 9, height: 9, borderRadius: 3 },
    legendDotPartial: {
      backgroundColor: colors.fillStrong,
      borderLeftWidth: 4.5,
      borderLeftColor: colors.accent,
    },
    legendDotMissing: {
      backgroundColor: 'rgba(216,68,58,0.22)',
      borderWidth: 1,
      borderColor: 'rgba(216,68,58,0.6)',
    },
    overflowRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      paddingVertical: spacing.md,
      paddingBottom: spacing.xl,
    },
    segTrack: { flexDirection: 'row', gap: 3 },
    seg: {
      flex: 1,
      height: 8,
      borderRadius: 3,
      backgroundColor: colors.elevated,
      overflow: 'hidden',
    },
    segFill: { height: '100%', backgroundColor: colors.accent, borderRadius: 3 },
    // Unowned book: a red-outlined, red-tinted segment - clearly distinct from a
    // not-started (grey) or finished (accent) segment.
    segMissing: {
      backgroundColor: 'rgba(216,68,58,0.22)',
      borderWidth: 1,
      borderColor: 'rgba(216,68,58,0.6)',
    },
    segMissingSlash: {
      position: 'absolute',
      top: -1,
      bottom: -1,
      left: '50%',
      width: 1,
      backgroundColor: 'rgba(216,68,58,0.75)',
      transform: [{ rotate: '22deg' }],
    },
    actions: {
      flexDirection: 'row',
      gap: spacing.md,
      marginHorizontal: spacing.lg,
      marginTop: spacing.lg,
    },
    listHead: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: spacing.lg,
      marginTop: spacing.xl,
      marginBottom: spacing.sm,
    },
    listHeadTitle: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    list: { paddingHorizontal: spacing.lg, gap: spacing.xs },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      paddingVertical: spacing.sm,
      paddingHorizontal: spacing.sm,
      borderRadius: radius.row,
    },
    rowSelected: { backgroundColor: colors.accentWash },
    rowDimmed: { opacity: 0.45 },
    // Unowned book row: dimmed but still legible/tappable (DS sl-row-missing).
    rowMissing: { opacity: 0.82 },
    missingCover: { opacity: 0.6 },
    missingTag: { flexDirection: 'row', alignItems: 'center', gap: 4 },
    sheetSecondaryBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.sm,
      paddingVertical: spacing.md,
      borderRadius: radius.card,
      backgroundColor: colors.fill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.hairline,
    },
    sheetGhostBtn: { alignItems: 'center', justifyContent: 'center', paddingVertical: spacing.sm },
    num: { width: 30, textAlign: 'center', fontWeight: '700' },
    // Omnibus ranges ("1-3.5") and half-steps ("10.5") step down to fit.
    numLong: { fontSize: 12 },
    check: {
      width: 24,
      height: 24,
      borderRadius: 7,
      borderWidth: 2,
      borderColor: colors.textFaint,
      alignItems: 'center',
      justifyContent: 'center',
    },
    checkOn: { backgroundColor: colors.accent, borderColor: colors.accent },
    rowPlay: {
      width: 38,
      height: 38,
      borderRadius: 19,
      backgroundColor: colors.fill,
      alignItems: 'center',
      justifyContent: 'center',
    },
  })
