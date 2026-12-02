/**
 * A small chip saying the server no longer has this downloaded book, with a tap
 * to find and download its new copy. Used where a cover is large enough that the
 * corner badge alone is easy to miss: the book page and the player.
 *
 * Renders nothing unless the book is a download the server has dropped, so
 * callers can place it unconditionally.
 */
import { useSyncExternalStore } from 'react'
import { Pressable, StyleSheet } from 'react-native'
import { subscribeDownloads, isGoneFromServer } from '@/player/downloads'
import { promptRedownload } from './redownloadPrompt'
import { AppText } from './primitives'
import { Icon, icons } from './icons'
import { useColors } from './ThemeProvider'
import { radius, spacing } from './theme'

export function RemovedFromServerNotice({ itemId }: { itemId: string | null | undefined }) {
  const colors = useColors()
  const gone = useSyncExternalStore(subscribeDownloads, () =>
    itemId ? isGoneFromServer(itemId) : false,
  )
  if (!itemId || !gone) return null
  return (
    <Pressable
      style={[styles.chip, { backgroundColor: colors.fill }]}
      onPress={() => void promptRedownload(itemId)}
      accessibilityRole="button"
      accessibilityLabel="Removed from the server. Find and download the new copy"
      hitSlop={6}
    >
      <Icon name={icons.cloudOff} size={14} color={colors.brandHearth} />
      <AppText variant="caption" color={colors.textMuted}>
        Removed from the server ·{' '}
        <AppText variant="caption" color={colors.accent}>
          Download new copy
        </AppText>
      </AppText>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    alignSelf: 'center',
    marginBottom: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingVertical: 5,
    borderRadius: radius.pill,
  },
})
