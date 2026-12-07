/**
 * "Send someone this book" - and, optionally, the moment you are at.
 *
 * WHY A SHEET AND NOT JUST Share.share(). The share button used to fire the OS
 * sheet immediately with `"<title> by <author>"` and nothing else: a recipient
 * got a book's name and no way to open it. The link has to be minted before the
 * sheet opens, and the one decision worth asking about - from here, or from the
 * start? - has to be made first, because the position is baked into the link.
 * Asking also keeps "how far through this book I am" from being broadcast to
 * everyone a book is ever sent to.
 *
 * The position controls follow the convention people know from video sites:
 * include-or-not, nudge buttons, a scrubber, and the chapter name so the sharer
 * can tell they are dropping someone into the right scene. The chapter is
 * display only - the link carries seconds, because the recipient may hold a
 * different edition whose chapter table does not line up.
 *
 * One instance serves a whole screen: hold a ref and call `present(book)`,
 * exactly like BookActionsSheet and DiscoverFeedbackSheet.
 */
import { forwardRef, useImperativeHandle, useMemo, useRef, useState } from 'react'
import { Share, StyleSheet, View } from 'react-native'
import { clampPosition, formatTimestamp, shareMessage } from '@hearthshelf/core'
import { createShareLink } from '@/api/controlPlane'
import { getSessionToken } from '@/auth/token'
import { AppSlider } from '@/ui/AppSlider'
import { AppText, PrimaryButton, Sheet, type SheetRef, Touchable } from '@/ui/primitives'
import { Icon } from '@/ui/icons'
import { radius, spacing, type Palette } from '@/ui/theme'
import { useColors } from '@/ui/ThemeProvider'

/** Only what the position readout needs - not ABSChapter, because callers hold
 *  several chapter shapes and this sheet uses nothing but the window. */
export interface ChapterWindow {
  title: string
  start: number
  end: number
}

export interface ShareBookTarget {
  title: string
  author?: string | null
  narrator?: string | null
  asin?: string | null
  series?: string | null
  coverUrl?: string | null
  duration?: number | null
  /** Where this listener is, in seconds. 0/undefined means not started. */
  progressSec?: number | null
  chapters?: readonly ChapterWindow[]
}

export interface ShareBookHandle {
  present: (book: ShareBookTarget) => void
}

export const ShareBookSheet = forwardRef<
  ShareBookHandle,
  {
    /** Reported so the caller can toast. */
    onError?: (message: string) => void
  }
>(function ShareBookSheet({ onError }, ref) {
  const colors = useColors()
  const s = useMemo(() => makeStyles(colors), [colors])
  const sheetRef = useRef<SheetRef>(null)

  const [book, setBook] = useState<ShareBookTarget | null>(null)
  const [includePosition, setIncludePosition] = useState(false)
  const [position, setPosition] = useState(0)
  const [busy, setBusy] = useState(false)

  useImperativeHandle(ref, () => ({
    present: (next) => {
      const duration = next.duration && next.duration > 0 ? Math.floor(next.duration) : null
      const progress = clampPosition(next.progressSec ?? 0)
      // Only default to "from here" when there is a moment worth sharing: not at
      // the very start, and not on a book that is essentially finished (whose
      // position is a spoiler rather than a recommendation).
      const started = progress > 5
      const nearlyDone = duration !== null && progress > duration - 30
      setBook(next)
      setPosition(progress)
      setIncludePosition(started && !nearlyDone)
      setBusy(false)
      sheetRef.current?.present()
    },
  }))

  const duration = book?.duration && book.duration > 0 ? Math.floor(book.duration) : null
  const progress = clampPosition(book?.progressSec ?? 0)
  const canOfferPosition = progress > 5 && !(duration !== null && progress > duration - 30)

  const chapterTitle = useMemo(() => {
    if (!book?.chapters?.length) return null
    return book.chapters.find((c) => position >= c.start && position < c.end)?.title ?? null
  }, [book, position])

  function nudge(by: number) {
    setPosition((p) => {
      const next = clampPosition(p + by)
      return duration === null ? next : Math.min(next, duration)
    })
  }

  async function onShare() {
    if (!book || busy) return
    setBusy(true)
    try {
      const created = await createShareLink(getSessionToken, {
        title: book.title,
        author: book.author ?? null,
        narrator: book.narrator ?? null,
        asin: book.asin ?? null,
        series: book.series ?? null,
        coverUrl: book.coverUrl ?? null,
        duration,
        t: includePosition ? position : null,
        chapterTitle: includePosition ? chapterTitle : null,
      })
      sheetRef.current?.dismiss()
      // `message` carries the URL too: Android's share targets often take only
      // the message, and a bare `url` would arrive as a book with no name.
      await Share.share({
        message: `${shareMessage(book)}\n${created.url}`,
        url: created.url,
        title: book.title,
      })
    } catch {
      // Falling back to the old text-only share rather than failing outright:
      // sharing a book should never be blocked by the network, and the title is
      // still worth something to the recipient.
      sheetRef.current?.dismiss()
      onError?.('Could not create a link - shared the title instead')
      try {
        await Share.share({ message: shareMessage(book) })
      } catch {
        // The person dismissed the OS sheet; nothing to report.
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <Sheet ref={sheetRef} kicker="Share" title={book?.title ?? 'Share'}>
      <View style={s.body}>
        {canOfferPosition ? (
          <>
            <Touchable
              onPress={() => setIncludePosition((v) => !v)}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: includePosition }}
              accessibilityLabel="Start at a specific moment"
            >
              <View style={s.checkRow}>
                <View style={[s.box, includePosition && s.boxOn]}>
                  {includePosition ? <Icon name="check" size={16} color={colors.onAccent} /> : null}
                </View>
                <AppText>Start at a specific moment</AppText>
              </View>
            </Touchable>

            {includePosition && (
              <View style={s.posBox}>
                <AppText variant="title" style={s.time}>
                  {formatTimestamp(position)}
                  {duration !== null ? (
                    <AppText color={colors.textMuted}>{` of ${formatTimestamp(duration)}`}</AppText>
                  ) : null}
                </AppText>
                {chapterTitle ? (
                  <AppText variant="caption" color={colors.textMuted}>
                    {chapterTitle}
                  </AppText>
                ) : null}

                {duration !== null && (
                  <AppSlider
                    value={position}
                    min={0}
                    max={duration}
                    step={1}
                    commitMode="release"
                    onChange={setPosition}
                    style={s.slider}
                  />
                )}

                <View style={s.nudgeRow}>
                  <Touchable onPress={() => nudge(-15)} accessibilityLabel="Back 15 seconds">
                    <View style={s.nudge}>
                      <AppText>-15s</AppText>
                    </View>
                  </Touchable>
                  <Touchable onPress={() => nudge(15)} accessibilityLabel="Forward 15 seconds">
                    <View style={s.nudge}>
                      <AppText>+15s</AppText>
                    </View>
                  </Touchable>
                  <Touchable
                    onPress={() => setPosition(progress)}
                    accessibilityLabel="Reset to where I am"
                  >
                    <View style={s.nudge}>
                      <AppText>Where I am</AppText>
                    </View>
                  </Touchable>
                </View>
              </View>
            )}
          </>
        ) : null}

        <AppText variant="caption" color={colors.textMuted} style={s.note}>
          Anyone with the link sees what the book is. If they have HearthShelf, it opens their own
          copy. Your library stays private.
        </AppText>

        <PrimaryButton
          label="Share"
          icon="share"
          busy={busy}
          busyLabel="Creating link..."
          onPress={onShare}
        />
      </View>
    </Sheet>
  )
})

function makeStyles(c: Palette) {
  return StyleSheet.create({
    body: { gap: spacing.md, paddingBottom: spacing.md },
    checkRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingVertical: spacing.sm,
    },
    posBox: {
      gap: spacing.sm,
      padding: spacing.md,
      borderRadius: radius.row,
      backgroundColor: c.high,
    },
    time: { fontVariant: ['tabular-nums'] },
    slider: { marginTop: spacing.xs },
    nudgeRow: { flexDirection: 'row', gap: spacing.sm, flexWrap: 'wrap' },
    nudge: {
      paddingVertical: spacing.sm,
      paddingHorizontal: spacing.md,
      borderRadius: radius.pill,
      backgroundColor: c.fill,
      minHeight: 44,
      justifyContent: 'center',
    },
    note: { lineHeight: 18 },
    box: {
      width: 22,
      height: 22,
      borderRadius: radius.tile,
      borderWidth: 1,
      borderColor: c.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    boxOn: { backgroundColor: c.accent, borderColor: c.accent },
  })
}
