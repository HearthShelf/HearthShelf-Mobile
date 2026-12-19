import { useMemo } from 'react'
import { StyleSheet, View } from 'react-native'
import type { HSClubMember } from '@hearthshelf/core'
import { ReaderProgressPanel } from '@/social/ReaderProgress'
import { AppText } from '@/ui/primitives'
import { Icon, icons } from '@/ui/icons'
import { radius, spacing, type Palette } from '@/ui/theme'
import { useTheme } from '@/ui/ThemeProvider'

/** Members working through THIS book right now (not finished, not on another
 *  club book), furthest six. */
function readersOnBook(members: HSClubMember[], itemId: string): HSClubMember[] {
  const readers = members.filter((member) => {
    const duration = member.duration ?? 0
    if (duration <= 0 || member.isFinished === true) return false
    // Reach identifies the furthest club book this member is currently working
    // through. On older/no-db responses it can be absent, so a real non-zero
    // progress row remains a safe fallback.
    return member.reach
      ? member.reach.libraryItemId === itemId && !member.reach.isFinished
      : (member.currentTime ?? 0) > 0
  })
  const fraction = (m: HSClubMember) => (m.currentTime ?? 0) / (m.duration || 1)
  return readers.sort((a, b) => fraction(a) - fraction(b)).slice(-6)
}

/** Informational overlay for a non-live carousel cover. A club book always
 *  carries its club name; once focused detail confirms readers on this book,
 *  the compact label expands into their avatar progress race. */
export function CarouselBookClubStrip({
  clubName,
  itemId,
  members,
}: {
  clubName: string
  itemId: string
  members?: HSClubMember[]
}) {
  const { colors } = useTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const readers = useMemo(() => readersOnBook(members ?? [], itemId), [itemId, members])

  if (!readers.length) {
    return (
      <View
        pointerEvents="none"
        accessible
        accessibilityLabel={`${clubName} book club`}
        style={styles.namePill}
      >
        <Icon name={icons.club} size={15} color={colors.accent} />
        <AppText variant="caption" color="#fff" numberOfLines={1} style={styles.clubName}>
          {clubName}
        </AppText>
      </View>
    )
  }

  return (
    <View
      pointerEvents="none"
      accessible
      accessibilityLabel={`${clubName}. ${readers.length} ${readers.length === 1 ? 'reader' : 'readers'} on this book`}
      style={styles.racePanel}
    >
      <ReaderProgressPanel
        compact
        icon={icons.club}
        title={clubName}
        count={`${readers.length} ${readers.length === 1 ? 'reader' : 'readers'} here`}
        readers={readers}
        duration={1}
        showFill={false}
        maxPips={6}
      />
    </View>
  )
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    namePill: {
      position: 'absolute',
      left: 10,
      bottom: 10,
      maxWidth: '78%',
      minHeight: 36,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      paddingHorizontal: 11,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: 'rgba(255,242,228,0.16)',
      borderRadius: radius.pill,
      backgroundColor: 'rgba(15,11,10,0.86)',
    },
    racePanel: {
      position: 'absolute',
      right: 10,
      bottom: 10,
      left: 10,
      minHeight: 66,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: 'rgba(255,242,228,0.16)',
      borderRadius: radius.card,
      backgroundColor: 'rgba(15,11,10,0.86)',
    },
    clubName: { flexShrink: 1, fontWeight: '800' },
  })
