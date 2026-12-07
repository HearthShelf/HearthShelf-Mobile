import { useLocalSearchParams, useRouter } from 'expo-router'
import { useEffect, useRef, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import {
  formatSharePosition,
  formatTimestamp,
  matchSharedBook,
  normalizeShareId,
  parseSharePosition,
} from '@hearthshelf/core'
import { searchLibrary } from '@/api/abs'
import { catalogLibraryId } from '@/player/offlineCatalog'
import { resolveShareLink, type SharedBookResponse } from '@/api/controlPlane'
import { useConnection } from '@/api/ConnectionProvider'
import { AppText, Centered, Loading, PrimaryButton, Screen } from '@/ui/primitives'
import { spacing } from '@/ui/theme'
import { useColors } from '@/ui/ThemeProvider'

/**
 * Landing for a shared book link: app.hearthshelf.com/share/<id>?t=<seconds>,
 * opened in-app via associated domains / App Links (see app.config.js and the
 * AASA file in HearthShelf-WebApp/public/.well-known).
 *
 * Opening in the app rather than the browser is the whole reason those are
 * configured: only the app can check THIS listener's own library and jump
 * straight into their copy. The web page cannot - it has no credentials for a
 * self-hosted box.
 *
 * The match goes through `matchSharedBook`, which prefers ASIN over normalized
 * title+author. Unlike the web app, mobile's search returns full ABSLibraryItems
 * (which carry `asin`), so the stronger signal actually fires here.
 *
 * The position is an OFFER, never an overwrite: we pass it to the book screen,
 * which decides whether to seek there or ask. Silently moving someone's bookmark
 * because they tapped a friend's link would be a data-loss bug.
 */
export default function ShareScreen() {
  const params = useLocalSearchParams<{ id?: string; t?: string; pos?: string }>()
  const router = useRouter()
  const colors = useColors()
  const { status } = useConnection()
  const handled = useRef(false)

  const id = normalizeShareId(params.id)
  // Reads t / pos / start, and both `4210` and `1:10:10`, the same way the web
  // app does - the grammar lives in core so the two cannot drift.
  const position = parseSharePosition(params as Record<string, string | undefined>)

  const [book, setBook] = useState<SharedBookResponse | null>(null)
  const [state, setState] = useState<'loading' | 'ready' | 'missing'>('loading')

  useEffect(() => {
    if (!id) {
      setState('missing')
      return
    }
    let alive = true
    resolveShareLink(id)
      .then((found) => {
        if (!alive) return
        setBook(found)
        setState(found ? 'ready' : 'missing')
      })
      .catch(() => alive && setState('missing'))
    return () => {
      alive = false
    }
  }, [id])

  // Once the link has resolved AND we are connected to a server, look for the
  // book in this listener's library and go straight there. Waiting on the
  // connection matters: a cold start from a tapped link reaches here before the
  // server is up, and searching then would always miss.
  useEffect(() => {
    if (state !== 'ready' || !book || handled.current || status.phase !== 'ready') return
    handled.current = true
    let alive = true
    ;(async () => {
      try {
        const libraryId = catalogLibraryId()
        if (!libraryId) return
        const query = [book.title, book.author].filter(Boolean).join(' ')
        const hits = await searchLibrary(libraryId, query)
        const mine = matchSharedBook(
          { title: book.title, author: book.author, asin: book.asin },
          hits.map((h) => ({
            ...h,
            title: h.media?.metadata?.title ?? '',
            author: h.media?.metadata?.authorName ?? null,
            asin: h.media?.metadata?.asin ?? null,
          })),
        )
        if (!alive || !mine) return
        const t = position ?? book.t ?? null
        router.replace(
          t !== null
            ? `/item/${encodeURIComponent(mine.id)}?t=${t}`
            : `/item/${encodeURIComponent(mine.id)}`,
        )
      } catch {
        // Leave the card up; the buttons below still work. A failed search is
        // not a reason to strand someone on a spinner.
      }
    })()
    return () => {
      alive = false
    }
  }, [state, book, status.phase, position, router])

  if (state === 'loading') {
    return (
      <Screen>
        <Centered>
          <Loading label="Opening the book" />
        </Centered>
      </Screen>
    )
  }

  if (state === 'missing' || !book) {
    return (
      <Screen>
        <Centered>
          <AppText variant="title">This link isn&rsquo;t available</AppText>
          <AppText variant="caption" color={colors.textMuted} style={styles.note}>
            The link may have been mistyped, or taken back by whoever sent it.
          </AppText>
          <PrimaryButton label="Go to my library" onPress={() => router.replace('/')} />
        </Centered>
      </Screen>
    )
  }

  const t = position ?? book.t ?? null
  const byline = [
    book.author && `by ${book.author}`,
    book.narrator && `narrated by ${book.narrator}`,
  ]
    .filter(Boolean)
    .join(', ')

  return (
    <Screen>
      <View style={styles.body}>
        <AppText variant="eyebrow" color={colors.textMuted}>
          SOMEONE SHARED A BOOK WITH YOU
        </AppText>
        <AppText variant="title">{book.title}</AppText>
        {byline ? (
          <AppText variant="caption" color={colors.textMuted}>
            {byline}
          </AppText>
        ) : null}
        {t !== null ? (
          <AppText variant="caption" color={colors.textMuted}>
            Starts at {formatSharePosition(book, t)}
            {book.duration ? ` of ${formatTimestamp(book.duration)}` : ''}
          </AppText>
        ) : null}

        <PrimaryButton
          label="Find it in my library"
          onPress={() =>
            router.replace(
              `/search?q=${encodeURIComponent([book.title, book.author].filter(Boolean).join(' '))}`,
            )
          }
        />
      </View>
    </Screen>
  )
}

const styles = StyleSheet.create({
  body: { gap: spacing.sm, padding: spacing.lg },
  note: { textAlign: 'center', marginVertical: spacing.sm },
})
