/**
 * "You don't own this book" tray, shared by the series screen's missing-books
 * rows and the search screen's "Not in your library" results. Opens on an intro
 * step and, when the request backend is connected, advances to a request
 * confirm + success. Mirrors the web app's RequestConfirmModal flow.
 *
 * This is also where the per-book actions for an unowned book live, so they sit
 * in one tray the way an owned book's actions do:
 *   Follow  - tell me when it lands. Independent of requesting: a request is
 *             often made on someone else's behalf, so it never follows the book
 *             for you. Say so here if you also want to be told.
 *   Ignore  - it will never be an audiobook (an ebook-only side story, a print
 *             edition), so stop counting it against the series
 */
import { forwardRef, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { Linking, StyleSheet, View } from 'react-native'
import type { BottomSheetModal } from '@gorhom/bottom-sheet'
import type { HSAudibleSearchResult } from '@hearthshelf/core'
import { coverHue } from '@hearthshelf/core'
import { isUpcoming } from '@hearthshelf/core'
import { audibleStoreUrl } from '@/api/absAudible'
import * as Sentry from '@sentry/react-native'
import { isRmabRetryable, rmabRejectionMessage } from '@hearthshelf/core'
import { submitRequest, type RmabRequestResult } from '@/api/absRmab'
import {
  findSubscription,
  subscribe,
  unsubscribe,
  getSubscriptionsState,
  subscribeSubscriptions,
} from '@/player/subscriptions'
import {
  dismiss as dismissEntity,
  restore as restoreEntity,
  getDismissalsState,
  subscribeDismissals,
} from '@/store/dismissals'
import { AppText, Cover, IconButton, PrimaryButton, Sheet, Touchable, icons } from '@/ui/primitives'
import { radius, spacing, type Palette } from '@/ui/theme'
import { showToast } from '@/ui/Toast'
import { isOfflineMode } from '@/player/syncState'
import { QUEUED_MESSAGE, type WriteOutcome } from '@/player/pendingActions'
import { useColors } from '@/ui/ThemeProvider'

export const NotOwnedSheet = forwardRef<
  BottomSheetModal,
  { book: HSAudibleSearchResult | null; rmabEnabled: boolean; onDismiss: () => void }
>(function NotOwnedSheet({ book, rmabEnabled, onDismiss }, ref) {
  const colors = useColors()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const [phase, setPhase] = useState<'intro' | 'confirm'>('intro')
  // Follow + ignore state, read live so the tray reflects a change made here or
  // anywhere else in the app.
  useSyncExternalStore(subscribeSubscriptions, getSubscriptionsState)
  const dismissals = useSyncExternalStore(subscribeDismissals, getDismissalsState)
  const [pending, setPending] = useState(false)
  const [result, setResult] = useState<RmabRequestResult | null>(null)
  const [error, setError] = useState<string | null>(null)

  // Reset to the intro step whenever a new book opens the sheet.
  useEffect(() => {
    if (book) {
      setPhase('intro')
      setPending(false)
      setResult(null)
      setError(null)
    }
  }, [book])

  const reset = () => {
    setPhase('intro')
    setPending(false)
    setResult(null)
    setError(null)
    onDismiss()
  }

  const openAudible = () => {
    if (book) void Linking.openURL(audibleStoreUrl(book))
  }

  const sub = book ? findSubscription({ kind: 'book', asin: book.asin }) : undefined
  const following = Boolean(sub)
  const ignored = book
    ? (dismissals.rosterAsins ?? []).some((a) => a.toLowerCase() === book.asin.toLowerCase())
    : false

  // Follow and ignore live on the server. Offline they are saved on the phone
  // and sent once back online; only a refusal from the server is an error.
  const saveFailed = () => showToast("Couldn't save that. Check your connection and try again.")
  const report = (outcome: WriteOutcome) => {
    if (outcome === 'queued') showToast(QUEUED_MESSAGE)
  }

  const toggleFollow = () => {
    if (!book) return
    if (sub) {
      void unsubscribe(sub.id).then(report, saveFailed)
      return
    }
    void subscribe({
      kind: 'book',
      asin: book.asin,
      seriesAsin: book.seriesAsin,
      title: book.title,
      author: book.author,
      seriesTitle: book.series,
      coverArtUrl: book.coverArtUrl,
      narrator: book.narrator,
      durationMinutes: book.durationMinutes,
      releaseDate: book.releaseDate,
      publicationDatetime: book.publicationDatetime,
    }).then(report, saveFailed)
  }

  const toggleIgnore = () => {
    if (!book) return
    const done = ignored
      ? restoreEntity('roster', book.asin)
      : dismissEntity('roster', book.asin, book.title)
    void done
      .then((outcome) => {
        report(outcome)
        reset()
      })
      .catch(saveFailed)
  }

  const confirm = async () => {
    if (!book) return
    if (isOfflineMode()) {
      setError("You're offline. Send the request when you're back online.")
      return
    }
    setPending(true)
    setError(null)
    const res = await submitRequest({
      asin: book.asin,
      title: book.title,
      author: book.author,
      narrator: book.narrator,
      description: book.description,
      coverArtUrl: book.coverArtUrl,
    })
    setPending(false)
    if (res.success && res.request) {
      setResult(res)
      return
    }
    // No answer at all (timeout, dropped link): the request may or may not have
    // reached the server, and sending it again could make a second one. Say so
    // rather than "try again".
    if (res.status == null && !res.error) {
      setError(
        "We couldn't tell if your request went through. Check your requests before sending it again.",
      )
      return
    }
    // Say what the server actually answered. This was a flat "Request failed.
    // Please try again." for every outcome, which for an already-owned title or
    // a permission refusal is both uninformative and wrong advice: retrying a
    // settled refusal fails identically forever. The reason was on the wire the
    // whole time -- the proxy logs it (server/routes/rmab.js) -- and only this
    // line threw it away.
    const rejection = { code: res.error, detail: res.detail, status: res.status }
    setError(rmabRejectionMessage(rejection))
    // An outcome nobody has copy for is the shape that kept this bug invisible:
    // nothing useful on screen AND no Sentry event, so it could only ever reach
    // us as someone mentioning it. File those once; stay quiet for the refusals
    // we already explain, and for a plain offline attempt (no status at all),
    // which is the network's problem rather than a defect.
    if (res.status != null && isRmabRetryable(rejection)) {
      Sentry.captureException(
        new Error(`rmab request refused: ${res.error ?? `http_${res.status}`}`),
        {
          tags: { area: 'rmab_request', rmab_code: res.error ?? 'none' },
          extra: { ...rejection, asin: book.asin, title: book.title },
        },
      )
    }
  }

  const approved = result?.request?.status !== 'awaiting_approval'
  const title = result ? 'Request sent' : phase === 'confirm' ? 'Request audiobook' : undefined
  const kicker = result || phase === 'confirm' ? 'ReadMeABook' : undefined

  return (
    <Sheet ref={ref} kicker={kicker} title={title ?? "You don't own this book"} onDismiss={reset}>
      {book ? (
        <View style={{ gap: spacing.lg, paddingBottom: spacing.md }}>
          <View style={{ flexDirection: 'row', gap: spacing.md }}>
            <Cover
              uri={book.coverArtUrl}
              size={64}
              radius={radius.tile}
              fallback={{
                hue: coverHue(book.asin),
                initial: (book.title || '?').charAt(0).toUpperCase(),
              }}
            />
            <View style={{ flex: 1, minWidth: 0 }}>
              <AppText variant="label" numberOfLines={2}>
                {book.title}
              </AppText>
              <AppText
                variant="caption"
                color={colors.textMuted}
                numberOfLines={1}
                style={{ marginTop: 2 }}
              >
                {book.author}
              </AppText>
            </View>
          </View>

          {result ? (
            <>
              <AppText variant="meta" color={colors.textMuted}>
                {approved
                  ? `We'll add ${book.title} to your library when it's ready.`
                  : `Your request was sent - an admin needs to approve it before it downloads.`}
              </AppText>
              <AppText variant="meta" color={colors.textMuted}>
                We'll let you know when it lands in your library.
              </AppText>
              <PrimaryButton label="Done" icon={icons.check} onPress={reset} />
            </>
          ) : phase === 'confirm' ? (
            <>
              <AppText variant="meta" color={colors.textMuted}>
                ReadMeABook will search for it, download it, and add it to your library
                automatically, and we'll notify you when it arrives.
              </AppText>
              {error ? (
                <AppText variant="meta" color={colors.destructive}>
                  {error}
                </AppText>
              ) : null}
              <PrimaryButton
                label={pending ? 'Requesting...' : 'Request'}
                icon={icons.add}
                onPress={pending ? undefined : () => void confirm()}
              />
              <Touchable
                onPress={pending ? undefined : () => setPhase('intro')}
                style={styles.sheetGhostBtn}
              >
                <AppText variant="label" color={colors.textMuted}>
                  Back
                </AppText>
              </Touchable>
            </>
          ) : (
            <>
              <AppText variant="meta" color={colors.textMuted}>
                {book.title} isn't in your library yet.
                {rmabEnabled
                  ? ' Request it through ReadMeABook, or open it on Audible.'
                  : ' You can open it on Audible.'}
              </AppText>
              {rmabEnabled ? (
                <PrimaryButton
                  label="Request"
                  icon={icons.bolt}
                  onPress={() => setPhase('confirm')}
                />
              ) : null}
              <Touchable onPress={toggleFollow} style={styles.sheetSecondaryBtn}>
                <IconButton
                  name={following ? icons.bellActive : icons.bell}
                  size={18}
                  color={following ? colors.accent : colors.text}
                />
                <AppText variant="label" color={following ? colors.accent : colors.text}>
                  {following ? 'Following' : 'Notify me when it lands'}
                </AppText>
              </Touchable>
              <Touchable onPress={openAudible} style={styles.sheetSecondaryBtn}>
                <IconButton
                  name={icons.openInNew}
                  size={18}
                  color={colors.text}
                  accessibilityLabel="Open in browser"
                />
                <AppText variant="label">Open Audible</AppText>
              </Touchable>
              <Touchable onPress={toggleIgnore} style={styles.sheetSecondaryBtn}>
                <IconButton
                  name={ignored ? icons.visible : icons.hidden}
                  size={18}
                  color={colors.textMuted}
                />
                <AppText variant="label" color={colors.textMuted}>
                  {ignored ? 'Stop ignoring' : 'Ignore'}
                </AppText>
              </Touchable>
              <Touchable onPress={reset} style={styles.sheetGhostBtn}>
                <AppText variant="label" color={colors.textMuted}>
                  Close
                </AppText>
              </Touchable>
            </>
          )}
        </View>
      ) : null}
    </Sheet>
  )
})

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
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
  })
