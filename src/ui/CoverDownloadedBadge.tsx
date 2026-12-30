/**
 * A small badge in the bottom-right corner of a book cover showing its offline
 * state: an accent check when the book is downloaded, a red "!" when a download
 * stopped partway (failed, or interrupted by the app being closed) and the book
 * cannot play offline yet, or a gold cloud-off when the server no longer has the
 * downloaded book (it was removed or replaced by a new copy).
 *
 * The downloaded / incomplete states are opt-in (`goneOnly` false: Library, Home,
 * Search) so they don't clutter every cover. The removed-from-server state shows
 * on EVERY cover of the book, because it needs the listener to act: tapping it
 * offers to download the server's new copy.
 *
 * Subscribes to the downloads store itself (like CoverDownloadOverlay) so it
 * stays live when a download finishes - callers only pass the item id. It hides
 * itself while a download is still in flight, since the progress ring overlay is
 * already communicating that state.
 */
import { useSyncExternalStore } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import FontAwesome from '@expo/vector-icons/FontAwesome'
import { subscribeDownloads, getDownloadsState } from '@/player/downloads'
import { Icon, icons } from './icons'
import { useColors } from './ThemeProvider'

type BadgeState = 'done' | 'failed' | 'gone' | null

function badgeState(itemId: string): BadgeState {
  const e = getDownloadsState().byId.get(itemId)
  if (!e) return null
  if (e.goneFromServer && (e.status === 'done' || e.status === 'failed')) return 'gone'
  if (e.status === 'done' && e.damaged) return 'failed'
  if (e.status === 'done' || e.status === 'failed') return e.status
  return null
}

export function CoverDownloadedBadge({
  itemId,
  size = 22,
  goneOnly = false,
}: {
  itemId: string
  size?: number
  /** Only show the removed-from-server state (for covers that don't opt in). */
  goneOnly?: boolean
}) {
  const colors = useColors()
  const state = useSyncExternalStore(subscribeDownloads, () => badgeState(itemId))
  if (!state || (goneOnly && state !== 'gone')) return null

  const inset = Math.max(3, Math.round(size * 0.28))
  const position = {
    right: inset,
    bottom: inset,
    width: size,
    height: size,
    borderRadius: size / 2,
    borderColor: colors.scaffold,
  }

  if (state === 'gone') {
    return (
      <Pressable
        style={[styles.badge, position, { backgroundColor: colors.brandHearth }]}
        // Loaded on tap: the prompt pulls in Toast, which imports the mini player,
        // which draws covers - a static import would close that cycle.
        onPress={() => void import('./redownloadPrompt').then((m) => m.promptRedownload(itemId))}
        hitSlop={10}
        accessibilityRole="button"
        accessibilityLabel="Removed from the server. Download the new copy"
      >
        <Icon name={icons.cloudOff} size={size * 0.6} color="#fff" />
      </Pressable>
    )
  }

  const incomplete = state === 'failed'
  return (
    <View
      style={[
        styles.badge,
        position,
        { backgroundColor: incomplete ? colors.destructive : colors.accent },
      ]}
      pointerEvents="none"
      accessible
      accessibilityLabel={incomplete ? 'Download incomplete' : 'Downloaded'}
    >
      {incomplete ? (
        <Icon name={icons.downloadIncomplete} size={size * 0.62} color="#fff" />
      ) : (
        <FontAwesome name="check" size={size * 0.5} color={colors.onAccent} />
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  badge: {
    position: 'absolute',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1.5,
  },
})
