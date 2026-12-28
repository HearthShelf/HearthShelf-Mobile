/**
 * "Also reading this": shown on the player when other people on the server are
 * partway through the playing book, or have finished it, and no club of
 * yours is reading it. Tapping it offers to start a club with the people still
 * reading, or to open anyone's profile - the nudge that turns "oh, you're on
 * this one too?" into reading together.
 */
import { useCallback, useRef, useState } from 'react'
import { StyleSheet, useWindowDimensions } from 'react-native'
import { BottomSheetScrollView } from '@gorhom/bottom-sheet'
import { useRouter } from 'expo-router'
import { joinNames, type HSCoReader, type HSReaderProgress } from '@hearthshelf/core'
import { createClub, inviteClubUsers } from '@/api/clubs'
import { getMeId } from '@/api/me'
import {
  ReaderProgressCard,
  ReaderProgressLink,
  readerProgressContext,
} from '@/social/ReaderProgress'
import { ActionRow } from '@/ui/ActionRow'
import { AppText, Sheet, type SheetRef } from '@/ui/primitives'
import { icons } from '@/ui/icons'
import { haptics } from '@/ui/haptics'
import { spacing } from '@/ui/theme'
import { useColors } from '@/ui/ThemeProvider'

const CLUB_NAME_MAX = 120

/** The co-readers plus the current reader at their live position, so the rail
 *  shows where you are against them. */
export function withMe(
  readers: HSCoReader[],
  position: number,
  duration: number,
): HSReaderProgress[] {
  const meId = getMeId()
  if (!meId) return readers
  return [
    ...readers,
    { userId: meId, username: 'You', currentTime: position, duration, isFinished: false },
  ]
}

export function PlayerCoReadersStrip({
  readers,
  itemId,
  bookTitle,
  position,
  duration,
  onToast,
}: {
  readers: HSCoReader[]
  itemId: string
  bookTitle: string
  position: number
  duration: number
  onToast: (message: string) => void
}) {
  const colors = useColors()
  const router = useRouter()
  const { height } = useWindowDimensions()
  const sheetRef = useRef<SheetRef>(null)
  const [busy, setBusy] = useState(false)

  const reading = readers.filter((r) => !r.isFinished)
  const finished = readers.filter((r) => r.isFinished)
  const names = readers.map((r) => r.username)
  const readingNames = reading.map((r) => r.username)
  const finishedNames = finished.map((r) => r.username)
  const listening = reading.find((r) => r.listeningNow)
  const rail = withMe(readers, position, duration)
  const context = readerProgressContext(rail, position, duration)
  const count = readers.length
  const onlyFinished = reading.length === 0
  const title = onlyFinished ? 'Already read this' : 'Also reading this'
  const summary = [
    reading.length
      ? `${joinNames(readingNames)} ${reading.length === 1 ? 'is' : 'are'} partway through this book too.`
      : null,
    finished.length ? `${joinNames(finishedNames)} finished it.` : null,
  ]
    .filter(Boolean)
    .join(' ')

  const startClub = useCallback(async () => {
    if (busy) return
    setBusy(true)
    const name = bookTitle.trim().slice(0, CLUB_NAME_MAX) || 'Reading together'
    const club = await createClub(name, itemId, 'closed')
    if (!club) {
      setBusy(false)
      onToast('Could not start the club')
      return
    }
    // Only the people reading along: anyone who finished can join later.
    const results = await inviteClubUsers(
      club.id,
      reading.map((r) => r.userId),
    )
    setBusy(false)
    sheetRef.current?.dismiss()
    haptics.success()
    const invited = results.filter((r) => r.invited).length
    onToast(
      invited > 0
        ? `Started ${club.name} and invited ${joinNames(readingNames)}`
        : `Started ${club.name}. Invite people from the club page.`,
    )
    router.push(`/club/${encodeURIComponent(club.id)}?from=now`)
  }, [bookTitle, busy, itemId, onToast, reading, readingNames, router])

  const openProfile = useCallback(
    (userId: string) => {
      sheetRef.current?.dismiss()
      router.push(`/user/${encodeURIComponent(userId)}?from=now`)
    },
    [router],
  )

  return (
    <>
      <ReaderProgressCard
        icon={icons.club}
        title={title}
        count={`${count} ${count === 1 ? 'other' : 'others'}`}
        readers={rail}
        position={position}
        duration={duration}
        accessibilityLabel={`${summary} ${context}`}
        accessibilityHint={
          onlyFinished ? 'See their profile' : 'Start a book club with them or see their profile'
        }
        footer={
          listening
            ? `${listening.username} is listening now`
            : onlyFinished
              ? `${joinNames(finishedNames)} finished it`
              : context
        }
        footerRight={<ReaderProgressLink label={onlyFinished ? 'Say hi ›' : 'Read together ›'} />}
        onPress={() => {
          haptics.select()
          sheetRef.current?.present()
        }}
      />
      <Sheet
        ref={sheetRef}
        kicker={title}
        title={joinNames(names)}
        maxDynamicContentSize={height * 0.8}
      >
        <BottomSheetScrollView
          style={{ maxHeight: height * 0.65 }}
          contentContainerStyle={styles.body}
        >
          <AppText variant="meta" color={colors.textMuted}>
            {summary}
          </AppText>
          {reading.length ? (
            <ActionRow
              icon={icons.club}
              label={busy ? 'Starting club…' : `Start a book club with ${joinNames(readingNames)}`}
              disabled={busy}
              onPress={() => void startClub()}
            />
          ) : null}
          {readers.map((reader) => (
            <ActionRow
              key={reader.userId}
              icon={reader.isFinished ? icons.checkCircle : icons.person}
              label={`View ${reader.username}'s profile`}
              chevron
              onPress={() => openProfile(reader.userId)}
            />
          ))}
        </BottomSheetScrollView>
      </Sheet>
    </>
  )
}

const styles = StyleSheet.create({
  body: { paddingHorizontal: spacing.lg, paddingBottom: spacing.lg },
})
