/**
 * Upcoming / unowned book page. Distinct from the owned-item page (app/item):
 * this is for a book you don't have yet - typically an unreleased Audible title
 * from a series you're partway through. Shows the cover, release date + a live
 * countdown, a Follow toggle (get notified when it lands), and a Buy-on-Audible
 * link. Reached from the series screen's missing books, the Home countdown
 * banner, or a push deep-link.
 *
 * The book data comes from the followed-subscription (if any) so it renders
 * instantly; otherwise it's fetched by ASIN. Both carry the full display payload.
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Linking, ScrollView, StyleSheet, View } from 'react-native'
import Animated, { FadeIn } from 'react-native-reanimated'
import { useLocalSearchParams, useRouter } from 'expo-router'
import {
  coverHue,
  countdownLabel,
  daysUntilRelease,
  isUnscheduled,
  isUpcoming,
  releaseMs,
  type HSAudibleSearchResult,
} from '@hearthshelf/core'
import { fetchAudibleProduct, audibleStoreUrl } from '@/api/absAudible'
import { getLibraries, getLibrarySeries } from '@/api/abs'
import {
  dismiss as dismissEntity,
  restore as restoreEntity,
  getDismissalsState,
  subscribeDismissals,
} from '@/store/dismissals'
import {
  getSubscriptionsState,
  subscribeSubscriptions,
  findSubscription,
  subscribe,
  unsubscribe,
  setAutoQueue,
} from '@/player/subscriptions'
import { AppText, Cover, IconButton, Loading, Screen, Touchable, icons } from '@/ui/primitives'
import { AppTabBar, tabFromParam, useGoToTab } from '@/ui/AppTabBar'
import { useMiniPlayerInset } from '@/ui/useContentInset'
import { CoverLightbox } from '@/ui/CoverLightbox'
import { CoverGlow } from '@/ui/CoverGlow'
import { Icon } from '@/ui/icons'
import { DUR } from '@/ui/motion'
import { haptics } from '@/ui/haptics'
import { formatDuration } from '@hearthshelf/core'
import { radius, spacing, type Palette } from '@/ui/theme'
import { useTheme } from '@/ui/ThemeProvider'
import { parseUpcomingBookFallback } from '@/lib/upcomingBookRoute'
import { isOfflineMode } from '@/player/syncState'
import { QUEUED_MESSAGE } from '@/player/pendingActions'
import { useIsOffline } from '@/api/useIsOffline'
import { useConnection } from '@/api/ConnectionProvider'
import { ErrorState } from '@/ui/states'
import { showToast } from '@/ui/Toast'

// A book the page can render: the Audible result shape plus an optional series
// sequence (present on subscriptions + series-roster books).
type UpcomingBook = HSAudibleSearchResult & { sequence?: string | null; seriesTitle?: string }

export default function UpcomingBookScreen() {
  const { asin, fallback, from } = useLocalSearchParams<{
    asin: string
    fallback?: string | string[]
    from?: string
  }>()
  const router = useRouter()
  const goToTab = useGoToTab()
  // Pushed above the tabs navigator, so it renders its own copy of the bar (see
  // item/[id].tsx). Reached from Following, a series page, the Home countdown
  // banner, or a push deep-link; 'more' is the fallback because Following - the
  // common entry point - lives under More, and a deep-link has no origin tab.
  const active = tabFromParam(from, 'more')
  const tabBar = <AppTabBar activeName={active} onPressTab={goToTab} />
  const miniInset = useMiniPlayerInset()
  const styles = useStyles()
  const { colors } = useTheme()
  const routeAsin = String(asin)
  const routeFallback = useMemo(
    () => parseUpcomingBookFallback(fallback, routeAsin),
    [fallback, routeAsin],
  )

  const { subscriptions } = useSyncExternalStore(subscribeSubscriptions, getSubscriptionsState)
  const dismissals = useSyncExternalStore(subscribeDismissals, getDismissalsState)
  // The followed book (if any), converted to the page's book shape. A book sub
  // always has an asin, so it's safe to coalesce to the route asin.
  const existing = useMemo<UpcomingBook | null>(() => {
    const sub = subscriptions.find((s) => s.kind === 'book' && s.asin === asin)
    if (!sub) return null
    return {
      asin: sub.asin ?? routeAsin,
      title: sub.title,
      author: sub.author ?? '',
      seriesAsin: sub.seriesAsin,
      seriesTitle: sub.seriesTitle,
      sequence: sub.sequence,
      coverArtUrl: sub.coverArtUrl,
      narrator: sub.narrator,
      durationMinutes: sub.durationMinutes,
      releaseDate: sub.releaseDate,
      publicationDatetime: sub.publicationDatetime,
    }
  }, [subscriptions, asin, routeAsin])

  const [book, setBook] = useState<UpcomingBook | null>(existing ?? routeFallback)
  const [loading, setLoading] = useState(!existing && !routeFallback)
  const [productResolved, setProductResolved] = useState(false)
  const [productChecked, setProductChecked] = useState(false)
  const [lightbox, setLightbox] = useState(false)
  const [busy, setBusy] = useState(false)
  // The owned series this upcoming book belongs to, once resolved. null = not
  // resolved yet or not in the library.
  //
  // Declared here with the rest of the hooks, ABOVE the `if (loading)` /
  // `if (!book)` early returns below - a hook placed next to its use further
  // down would be conditional and blow up the screen (see the fixes in
  // app/item/[id].tsx and app/series/[id].tsx).
  const [ownedSeries, setOwnedSeries] = useState<{ id: string; libraryId: string } | null>(null)
  const appOffline = useIsOffline()
  const { retry: retryConnection } = useConnection()
  const [reloadKey, setReloadKey] = useState(0)

  // A roster fallback renders immediately. We still try the product endpoint so
  // a healthy listing can enrich it, but a removed ASIN no longer blanks the
  // page or leaves an unhandled request behind.
  useEffect(() => {
    if (existing) {
      setBook(existing)
      setLoading(false)
      setProductResolved(true)
      setProductChecked(true)
      return
    }
    let cancelled = false
    setBook(routeFallback)
    setLoading(!routeFallback)
    setProductResolved(false)
    setProductChecked(false)
    // The product lookup is on the server; offline, show what the route carried.
    if (isOfflineMode()) {
      setProductChecked(true)
      setLoading(false)
      return
    }
    void (async () => {
      const p = await fetchAudibleProduct(routeAsin)
      if (!cancelled) {
        setBook(p ? { ...routeFallback, ...p } : routeFallback)
        setProductResolved(!!p)
        setProductChecked(true)
        setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [existing, routeAsin, routeFallback, reloadKey])

  // Resolve the SERIES PAGE this book belongs to, when the listener owns it.
  //
  // The route only carries an Audible ASIN, and the series screen is keyed by an
  // ABS series id + libraryId - two different identifier spaces with nothing
  // linking them but the series NAME. So match on name against the library's
  // series list. A coming-soon book is frequently the next entry in a series the
  // listener already owns, which is exactly the case worth linking.
  //
  // Best-effort by design: an unowned series (or an offline/failed lookup)
  // leaves this null and the row falls back to its previous back() behaviour
  // rather than offering a link that would dead-end.
  const seriesName = book?.seriesTitle ?? book?.series ?? null
  useEffect(() => {
    if (!seriesName) {
      setOwnedSeries(null)
      return
    }
    if (isOfflineMode()) return
    let cancelled = false
    void (async () => {
      try {
        const libs = await getLibraries()
        const lib = libs.find((l) => l.mediaType === 'book') ?? libs[0]
        if (!lib) return
        const all = await getLibrarySeries(lib.id)
        const wanted = seriesName.trim().toLowerCase()
        const hit = all.find((s) => s.name.trim().toLowerCase() === wanted)
        if (!cancelled && hit) setOwnedSeries({ id: hit.id, libraryId: lib.id })
      } catch {
        // Unowned, offline, or the lookup failed - stay on the back() fallback.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [seriesName])

  // Keep hooks unconditional: a fresh deep-link starts in loading state while
  // a roster handoff does not, but both must use the same hook order.
  const now = useTickingNow(book)

  if (loading) {
    return (
      <Screen tabBar={tabBar}>
        <Header onBack={() => router.back()} />
        <Loading />
      </Screen>
    )
  }
  if (!book) {
    return (
      <Screen tabBar={tabBar}>
        <Header onBack={() => router.back()} />
        <ErrorState
          title={appOffline ? "You're offline" : "Couldn't load this book"}
          message={
            appOffline
              ? 'This book needs a connection to your server to show its details.'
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

  // A live clock so the countdown actually ticks down instead of lying after
  // midnight: re-derive every 60s, or every 1s in the final hour before release.
  const bookSub = findSubscription({ kind: 'book', asin: book.asin })
  const followed = !!bookSub
  const autoQueued = bookSub?.autoQueue === true
  const upcoming = isUpcoming(book, now)
  const days = daysUntilRelease(book, now)
  const countdown = countdownLabel(book, now)
  const unscheduled = isUnscheduled(book)
  // Audible's 2200 placeholder accompanies catalog-only announcements whose
  // direct product page is not live. Never send the listener to that dead ASIN.
  const hasDirectAudibleListing = productResolved && !unscheduled
  const hue = coverHue(book.asin)
  const seriesLine =
    book.seriesTitle && book.sequence
      ? `${book.seriesTitle}, Book ${book.sequence}`
      : (book.series ?? book.seriesTitle)

  const ignored = (dismissals.rosterAsins ?? []).some(
    (a) => a.toLowerCase() === book.asin.toLowerCase(),
  )

  // Some series entries are ebook-only side stories or print editions that will
  // never be audiobooks. Ignoring one stops it counting against the series and
  // keeps it out of Upcoming and the Home countdown.
  const toggleIgnore = async () => {
    if (busy) return
    setBusy(true)
    haptics.select()
    try {
      // Offline this is saved on the phone and sent once back online.
      const outcome = ignored
        ? await restoreEntity('roster', book.asin)
        : await dismissEntity('roster', book.asin, book.title)
      if (outcome === 'queued') showToast(QUEUED_MESSAGE)
    } catch {
      // The store rolled the change back; say so instead of looking like a no-op.
      showToast("Couldn't save that. Check your connection and try again.")
    } finally {
      setBusy(false)
    }
  }

  // "Add it to my queue when it arrives." The server does the adding (the
  // release job appends the book to the hand-queued list as it lands), so this
  // only records the choice on the follow.
  const toggleAutoQueue = async () => {
    if (busy) return
    const sub = findSubscription({ kind: 'book', asin: book.asin })
    if (!sub) return
    setBusy(true)
    haptics.select()
    try {
      const outcome = await setAutoQueue(sub.id, !autoQueued)
      if (outcome === 'queued') showToast(QUEUED_MESSAGE)
    } catch {
      showToast("Couldn't save that. Check your connection and try again.")
    } finally {
      setBusy(false)
    }
  }

  const toggleFollow = async () => {
    if (busy) return
    setBusy(true)
    haptics.select()
    try {
      let outcome: 'synced' | 'queued' = 'synced'
      if (followed) {
        const sub = findSubscription({ kind: 'book', asin: book.asin })
        if (sub) outcome = await unsubscribe(sub.id)
      } else {
        outcome = await subscribe({
          kind: 'book',
          asin: book.asin,
          seriesAsin: book.seriesAsin,
          title: book.title,
          author: book.author,
          seriesTitle: book.seriesTitle,
          sequence: book.sequence ?? null,
          coverArtUrl: book.coverArtUrl,
          narrator: book.narrator,
          durationMinutes: book.durationMinutes,
          releaseDate: book.releaseDate,
          publicationDatetime: book.publicationDatetime,
        })
      }
      if (outcome === 'queued') showToast(QUEUED_MESSAGE)
    } catch {
      showToast("Couldn't save that. Check your connection and try again.")
    } finally {
      setBusy(false)
    }
  }

  const metaParts = [
    book.durationMinutes ? formatDuration(book.durationMinutes * 60) : null,
    book.narrator ? `Narrated by ${book.narrator}` : null,
  ].filter(Boolean)

  const canGoBack = router.canGoBack()

  return (
    <Screen tabBar={tabBar}>
      <View style={StyleSheet.absoluteFill}>
        <CoverGlow hue={hue} height={320} />
      </View>
      <Header onBack={() => router.back()} />
      {/* Measured clearance, not a fixed pad: the docked mini player floats over
          this list and would otherwise clip the last card. */}
      <ScrollView contentContainerStyle={{ paddingBottom: miniInset }}>
        <Animated.View entering={FadeIn.duration(DUR.base)} style={styles.hero}>
          <Touchable onPress={() => setLightbox(true)}>
            <Cover
              uri={book.coverArtUrl}
              size={180}
              radius={radius.card}
              fallback={{ hue, initial: book.title.charAt(0).toUpperCase(), title: book.title }}
            />
          </Touchable>

          {/* Release status pill */}
          {upcoming && countdown ? (
            <View style={styles.releasePill}>
              <Icon name={icons.newRelease} size={15} color={colors.onAccent} />
              <AppText variant="label" color={colors.onAccent}>
                {countdown === 'Date TBD'
                  ? 'Release date TBD'
                  : countdown === 'Out today'
                    ? 'Out today'
                    : `${countdown} until release`}
              </AppText>
            </View>
          ) : null}

          <AppText variant="hero" style={styles.title}>
            {book.title}
          </AppText>
          {seriesLine ? (
            <AppText variant="quote" color={colors.textMuted} style={{ textAlign: 'center' }}>
              {seriesLine}
            </AppText>
          ) : null}
          <AppText variant="label" color={colors.text} style={{ marginTop: spacing.xs }}>
            {book.author || 'Unknown author'}
          </AppText>
          {metaParts.length > 0 ? (
            <AppText variant="mono" color={colors.textMuted} style={{ marginTop: spacing.sm }}>
              {metaParts.join(' · ')}
            </AppText>
          ) : null}
          {unscheduled || book.publicationDatetime || book.releaseDate ? (
            <View style={styles.dateRow}>
              <Icon name={icons.calendar} size={15} color={colors.textMuted} />
              <AppText variant="meta" color={colors.textMuted}>
                {unscheduled
                  ? 'Release date TBD'
                  : `Releases ${formatReleaseDate(book.publicationDatetime || book.releaseDate!)}`}
              </AppText>
            </View>
          ) : null}
        </Animated.View>

        {/* Follow (notify) + Buy on Audible + Ignore */}
        <View style={styles.actions}>
          <Touchable
            style={[styles.followBtn, followed && styles.followBtnOn]}
            onPress={toggleFollow}
            disabled={busy}
          >
            <Icon
              name={followed ? icons.bellActive : icons.bell}
              size={20}
              color={followed ? colors.onAccent : colors.accent}
            />
            <AppText variant="label" color={followed ? colors.onAccent : colors.accent}>
              {followed
                ? days != null && days > 0
                  ? "We'll notify you"
                  : 'Following'
                : 'Notify me when it’s out'}
            </AppText>
          </Touchable>
          {/* Only meaningful once you're following: the server queues the book
              off the follow when it lands in your library. */}
          {followed ? (
            <Touchable style={styles.buyBtn} onPress={toggleAutoQueue} disabled={busy}>
              <Icon
                name={autoQueued ? icons.checkCircle : icons.queue}
                size={18}
                color={autoQueued ? colors.accent : colors.textMuted}
              />
              <AppText variant="label" color={autoQueued ? colors.accent : colors.textMuted}>
                {autoQueued ? 'Will be added to your queue' : 'Add to my queue when it arrives'}
              </AppText>
            </Touchable>
          ) : null}
          {hasDirectAudibleListing ? (
            <Touchable style={styles.buyBtn} onPress={() => Linking.openURL(audibleStoreUrl(book))}>
              <AppText variant="label" color={colors.text}>
                View on Audible
              </AppText>
              <Icon name={icons.chevronRight} size={18} color={colors.textMuted} />
            </Touchable>
          ) : productChecked || unscheduled ? (
            <Touchable
              style={styles.buyBtn}
              onPress={() =>
                Linking.openURL(audibleStoreUrl({ title: book.title, author: book.author }))
              }
            >
              <AppText variant="label" color={colors.text}>
                Search Audible
              </AppText>
              <Icon name={icons.search} size={18} color={colors.textMuted} />
            </Touchable>
          ) : null}
          <Touchable style={styles.buyBtn} onPress={toggleIgnore} disabled={busy}>
            <Icon
              name={ignored ? icons.visible : icons.hidden}
              size={18}
              color={colors.textMuted}
            />
            <AppText variant="label" color={colors.textMuted}>
              {ignored ? 'Stop ignoring this book' : 'Ignore'}
            </AppText>
          </Touchable>
        </View>

        {/* Series context: where this book sits in its series.
            Opens the SERIES PAGE when the listener owns that series - tapping
            here used to call router.back(), which just returned you to whatever
            screen you arrived from (Home, Following, ...) rather than the series.
            Falls back to back() only when the series isn't in the library, so
            the row never becomes a dead end. */}
        {seriesLine ? (
          <Touchable
            style={styles.seriesRow}
            onPress={
              ownedSeries
                ? () => {
                    haptics.select()
                    router.push(
                      `/series/${encodeURIComponent(ownedSeries.id)}?libraryId=${encodeURIComponent(ownedSeries.libraryId)}&from=${active}`,
                    )
                  }
                : canGoBack
                  ? () => router.back()
                  : undefined
            }
            disabled={!ownedSeries && !canGoBack}
          >
            <Icon name={icons.book} size={18} color={colors.textMuted} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <AppText variant="eyebrow" color={colors.textMuted}>
                Part of a series
              </AppText>
              <AppText variant="label" numberOfLines={1} style={{ marginTop: 2 }}>
                {seriesLine}
              </AppText>
            </View>
            {ownedSeries || canGoBack ? (
              <Icon name={icons.chevronRight} size={20} color={colors.textMuted} />
            ) : null}
          </Touchable>
        ) : null}

        {book.description ? (
          <View style={styles.descBlock}>
            <AppText variant="body" color={colors.textMuted}>
              {stripHtml(book.description)}
            </AppText>
          </View>
        ) : null}
      </ScrollView>

      <CoverLightbox
        visible={lightbox}
        uri={book.coverArtUrl}
        title={book.title}
        author={book.author}
        hue={hue}
        onClose={() => setLightbox(false)}
      />
    </Screen>
  )
}

/**
 * A `Date.now()` that re-renders on an interval so the countdown stays honest.
 * Ticks every 60s normally, every 1s inside the final hour before release, and
 * stops entirely once the book is out (no point re-rendering a static "Out
 * today"). Cleans its timer up on unmount and re-arms when the release changes.
 */
function useTickingNow(book: UpcomingBook | null): number {
  const [now, setNow] = useState(() => Date.now())
  const releaseAt = useMemo(() => {
    return book ? releaseMs(book) : null
  }, [book?.publicationDatetime, book?.releaseDate])
  const timer = useRef<ReturnType<typeof setInterval> | null>(null)

  useEffect(() => {
    if (timer.current) clearInterval(timer.current)
    // Already released: nothing to tick.
    if (releaseAt == null || Date.now() >= releaseAt) {
      setNow(Date.now())
      return
    }
    const withinHour = releaseAt - Date.now() < 60 * 60 * 1000
    timer.current = setInterval(() => setNow(Date.now()), withinHour ? 1000 : 60000)
    return () => {
      if (timer.current) clearInterval(timer.current)
    }
    // Re-arm when we cross into the final hour (now advances past the boundary).
  }, [releaseAt, now])

  return now
}

function Header({ onBack }: { onBack: () => void }) {
  const styles = useStyles()
  const { colors } = useTheme()
  return (
    <View style={styles.header}>
      <IconButton
        name={icons.back}
        size={24}
        color={colors.text}
        onPress={onBack}
        accessibilityLabel="Back"
      />
    </View>
  )
}

/** "July 14, 2026" from a date or ISO string. Falls back to the raw string. */
function formatReleaseDate(raw: string): string {
  const t = Date.parse(raw)
  if (Number.isNaN(t)) return raw
  return new Date(t).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  })
}

/** Strip HTML tags from Audible's publisher_summary for plain display. */
function stripHtml(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.sm,
    },
    hero: { alignItems: 'center', paddingHorizontal: spacing.xl, paddingTop: spacing.md },
    releasePill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      marginTop: spacing.lg,
      paddingVertical: 6,
      paddingHorizontal: spacing.md,
      borderRadius: radius.pill,
      backgroundColor: colors.accent,
    },
    title: { textAlign: 'center', marginTop: spacing.lg },
    dateRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: spacing.sm },
    actions: { paddingHorizontal: spacing.xl, marginTop: spacing.xl, gap: spacing.md },
    followBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.sm,
      paddingVertical: spacing.md + 2,
      borderRadius: radius.card,
      borderWidth: 1.5,
      borderColor: colors.accent,
      backgroundColor: colors.accentWash,
    },
    followBtnOn: { backgroundColor: colors.accent, borderColor: colors.accent },
    buyBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.xs,
      paddingVertical: spacing.md,
      borderRadius: radius.card,
      backgroundColor: colors.fill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.hairline,
    },
    seriesRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      marginHorizontal: spacing.xl,
      marginTop: spacing.xl,
      padding: spacing.md,
      borderRadius: radius.card,
      backgroundColor: colors.card,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.hairline,
    },
    descBlock: { paddingHorizontal: spacing.xl, marginTop: spacing.xl },
  })

function useStyles() {
  const { colors } = useTheme()
  return useMemo(() => makeStyles(colors), [colors])
}
