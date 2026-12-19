/**
 * "Also reading this": shown on the player when other people on the server are
 * partway through the playing book and no club of yours is reading it. Tapping
 * it offers to start a club with them, or to open their profile - the nudge that
 * turns "oh, you're on this one too?" into reading together.
 */
import { useCallback, useRef, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { useRouter } from 'expo-router'
import type { HSCoReader, HSReaderProgress } from '@hearthshelf/core'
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

function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? ''
  if (names.length === 2) return `${names[0]} and ${names[1]}`
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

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
  const sheetRef = useRef<SheetRef>(null)
  const [busy, setBusy] = useState(false)

  const names = readers.map((r) => r.username)
  const listening = readers.find((r) => r.listeningNow)
  const rail = withMe(readers, position, duration)
  const context = readerProgressContext(rail, position, duration)
  const count = readers.length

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
    const results = await inviteClubUsers(
      club.id,
      readers.map((r) => r.userId),
    )
    setBusy(false)
    sheetRef.current?.dismiss()
    haptics.success()
    const invited = results.filter((r) => r.invited).length
    onToast(
      invited > 0
        ? `Started ${club.name} and invited ${joinNames(names)}`
        : `Started ${club.name}. Invite people from the club page.`,
    )
    router.push(`/club/${encodeURIComponent(club.id)}?from=now`)
  }, [bookTitle, busy, itemId, names, onToast, readers, router])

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
        title="Also reading this"
        count={`${count} ${count === 1 ? 'other' : 'others'}`}
        readers={rail}
        position={position}
        duration={duration}
        accessibilityLabel={`${joinNames(names)} ${count === 1 ? 'is' : 'are'} also reading this book. ${context}`}
        accessibilityHint="Start a book club with them or see their profile"
        footer={listening ? `${listening.username} is listening now` : context}
        footerRight={<ReaderProgressLink label="Read together ›" />}
        onPress={() => {
          haptics.select()
          sheetRef.current?.present()
        }}
      />
      <Sheet ref={sheetRef} kicker="Also reading this" title={joinNames(names)}>
        <View style={styles.body}>
          <AppText variant="meta" color={colors.textMuted}>
            {count === 1 ? 'They are' : 'They are all'} partway through this book too.
          </AppText>
          <ActionRow
            icon={icons.club}
            label={busy ? 'Starting club…' : `Start a book club with ${joinNames(names)}`}
            disabled={busy}
            onPress={() => void startClub()}
          />
          {readers.map((reader) => (
            <ActionRow
              key={reader.userId}
              icon={icons.person}
              label={`View ${reader.username}'s profile`}
              chevron
              onPress={() => openProfile(reader.userId)}
            />
          ))}
        </View>
      </Sheet>
    </>
  )
}

const styles = StyleSheet.create({
  body: { paddingHorizontal: spacing.lg, paddingBottom: spacing.lg },
})
