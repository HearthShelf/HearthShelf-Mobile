/**
 * Compact book tile for the 4-column library grid and search results. 2:3 cover
 * with title/author below, tap opens the item detail. Matches the web mobile
 * `.lib-grid .book` treatment.
 *
 * When a selection is active (long-press to begin), the tile shows a corner
 * checkbox and tapping toggles selection instead of opening the book.
 */
import { memo, useSyncExternalStore } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import { useRouter } from 'expo-router'
import type { ABSLibraryItem } from '@hearthshelf/core'
import { coverHue, coverInitial, ebookFormatOf, READ_ALONG_GOLD } from '@hearthshelf/core'
import { useFollowsAudio } from '@/store/readAlongBooks'
import { coverUrl, itemAuthor, itemTitle } from '@/api/abs'
import { getSettingsState, subscribeSettings, COVER_ASPECT_RATIO } from '@/store/settings'
import { AppText, Cover } from './primitives'
import { SpringPressable } from './motion'
import { Icon, icons } from './icons'
import { radius, spacing } from './theme'
import { useColors } from './ThemeProvider'

/**
 * Memoized: this is the tile every grid, shelf and library screen renders, so a
 * parent re-render otherwise re-renders hundreds of them.
 *
 * The comparator is deliberate rather than the default shallow one. Callers pass
 * the callbacks as inline arrows (`onQuickPlay={() => quickPlay(item.id)}`),
 * which are a fresh identity on every parent render - a plain React.memo would
 * therefore never hit. Those handlers are only invoked on press and close over
 * the item id the tile already has, so a changed identity alone does not change
 * what the tile draws. We compare the props that do.
 */
export const BookTile = memo(BookTileBase, (a, b) => {
  return (
    a.item === b.item &&
    a.width === b.width &&
    a.selecting === b.selecting &&
    a.selected === b.selected &&
    a.progress === b.progress &&
    a.finished === b.finished &&
    a.from === b.from &&
    // Presence flips the chip on and off; identity does not matter (see above).
    Boolean(a.onQuickPlay) === Boolean(b.onQuickPlay) &&
    Boolean(a.onLongPress) === Boolean(b.onLongPress) &&
    Boolean(a.onToggle) === Boolean(b.onToggle)
  )
})

function BookTileBase({
  item,
  width,
  selecting = false,
  selected = false,
  progress,
  finished = false,
  onQuickPlay,
  from,
  onLongPress,
  onToggle,
}: {
  item: ABSLibraryItem
  width: number
  selecting?: boolean
  selected?: boolean
  /** Listening progress 0..1. When 0<p<1, a thin bar shows under the cover. */
  progress?: number
  /** Marks the book done: an accent check badge sits top-right of the cover. */
  finished?: boolean
  /** When set AND the book is in progress, a play chip appears bottom-right of
   *  the cover. Tapping it plays without opening detail. */
  onQuickPlay?: () => void
  /** Owning tab, forwarded to the item screen so it keeps the right tab lit. */
  from?: string
  onLongPress?: () => void
  onToggle?: () => void
}) {
  const router = useRouter()
  const colors = useColors()
  const { coverAspect } = useSyncExternalStore(subscribeSettings, getSettingsState)
  const title = itemTitle(item)
  const ebook = ebookFormatOf(item)
  const followsAudio = useFollowsAudio(item.id)
  const inProgress = progress != null && progress > 0 && progress < 1
  const showChip = !selecting && !!onQuickPlay && inProgress
  const openDetail = () => router.push(from ? `/item/${item.id}?from=${from}` : `/item/${item.id}`)
  return (
    <SpringPressable
      style={[styles.tile, { width }]}
      onPress={() => (selecting ? onToggle?.() : openDetail())}
      onLongPress={onLongPress}
      delayLongPress={300}
    >
      <View>
        <Cover
          uri={coverUrl(item.id)}
          itemId={item.id}
          width={width}
          aspectRatio={COVER_ASPECT_RATIO[coverAspect]}
          fallback={{ hue: coverHue(item.id), initial: coverInitial(title), title }}
          showDownloadBadge
        />
        {finished && !selecting ? (
          <View style={[styles.finBadge, { backgroundColor: colors.accent }]} pointerEvents="none">
            <Icon name={icons.check} size={13} color={colors.onAccent} />
          </View>
        ) : null}
        {ebook && !selecting ? (
          <View
            style={[styles.ebookBadge, { backgroundColor: colors.scrim }]}
            pointerEvents="none"
            accessible
            accessibilityLabel={`Has a ${ebook} ebook${followsAudio ? ' that follows the audio' : ''}`}
          >
            <Icon
              name={icons.book}
              size={13}
              color={followsAudio ? READ_ALONG_GOLD : colors.scrimInk}
            />
          </View>
        ) : null}
        {showChip ? (
          <Pressable
            onPress={(e) => {
              e.stopPropagation()
              onQuickPlay?.()
            }}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={`Play ${title}`}
            style={({ pressed }) => [
              styles.playChip,
              { backgroundColor: colors.scrim, borderColor: colors.hairline },
              pressed && styles.playChipPressed,
            ]}
          >
            {/* The chip's ground is `scrim` - a dark translucent wash over the
                cover, NOT the accent - so this takes the fixed light ink that
                pairs with a scrim in every theme, not onAccent. */}
            <Icon name={icons.play} size={18} color={colors.scrimInk} />
          </Pressable>
        ) : null}
        {selecting ? (
          <View
            style={[
              styles.check,
              { borderColor: colors.text, backgroundColor: colors.scrim },
              selected && { backgroundColor: colors.accent, borderColor: colors.accent },
            ]}
          >
            {selected ? <Icon name={icons.check} size={16} color={colors.onAccent} /> : null}
          </View>
        ) : null}
        {selected ? (
          <View style={[styles.selOverlay, { borderColor: colors.accent }]} pointerEvents="none" />
        ) : null}
      </View>
      {/* Always laid out, even with no progress to draw. Rendering this
          conditionally made a tile with a bar 10px taller than one without, so
          in any row mixing the two the titles sat on different baselines - most
          visible on the home shelves, where the in-progress book leads the row
          and every tile after it rode up. */}
      <View
        style={[styles.track, inProgress && { backgroundColor: colors.fillStrong }]}
        pointerEvents="none"
      >
        {inProgress ? (
          <View
            style={[
              styles.trackFill,
              { width: `${progress! * 100}%`, backgroundColor: colors.accent },
            ]}
          />
        ) : null}
      </View>
      <View style={styles.meta}>
        <AppText variant="caption" numberOfLines={2}>
          {title}
        </AppText>
        <AppText variant="caption" color={colors.textMuted} numberOfLines={1}>
          {itemAuthor(item)}
        </AppText>
      </View>
    </SpringPressable>
  )
}

const styles = StyleSheet.create({
  tile: { marginBottom: spacing.md },
  meta: { marginTop: spacing.xs, gap: 1 },
  // Progress bar under the cover (Continue shelf treatment: 3px .track).
  track: {
    marginTop: 7,
    height: 3,
    borderRadius: radius.pill,
    overflow: 'hidden',
  },
  trackFill: { height: '100%', borderRadius: radius.pill },
  // Circular quick-play chip, bottom-right of the cover (the web .playchip).
  playChip: {
    position: 'absolute',
    right: 7,
    bottom: 7,
    width: 32,
    height: 32,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  playChipPressed: { opacity: 0.7 },
  // Finished badge: accent circle + check, top-right of the cover.
  finBadge: {
    position: 'absolute',
    top: spacing.sm,
    right: spacing.sm,
    width: 22,
    height: 22,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // Ebook badge: bottom-left, clear of the finished, download and play marks.
  ebookBadge: {
    position: 'absolute',
    bottom: spacing.sm,
    left: spacing.sm,
    width: 22,
    height: 22,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
  },
  check: {
    position: 'absolute',
    top: spacing.sm,
    right: spacing.sm,
    width: 24,
    height: 24,
    borderRadius: 7,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  selOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    borderRadius: radius.tile,
    borderWidth: 2,
  },
})
