/**
 * The one reader-progress UI: a whole-book rail with an avatar per reader, plus
 * the dark panel and card built around it. Book Club strips, the club room, the
 * carousel cover overlay and the "also reading" strip all draw through here, so
 * a change to how readers are shown lands everywhere at once.
 *
 * Readers are HSReaderProgress (club members and co-readers both carry it).
 */
import { useMemo, type ReactNode } from 'react'
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native'
import { formatTimestamp, joinNames } from '@hearthshelf/core'
import type { HSNote, HSNoteStub, HSReaderProgress } from '@hearthshelf/core'
import { avatarUrl } from '@/api/abs'
import { getMeId } from '@/api/me'
import { AppText, Avatar, Touchable } from '@/ui/primitives'
import { Icon, icons } from '@/ui/icons'
import { radius, spacing, type Palette } from '@/ui/theme'
import { useTheme } from '@/ui/ThemeProvider'

const DEFAULT_MAX_PIPS = 5

interface ReaderPip {
  id: string
  name: string
  fraction: number
  me: boolean
  finished: boolean
  /** Everyone this pip stands for: finishers share one. */
  label: string
}

export function readerFraction(reader: HSReaderProgress): number | null {
  if (reader.isFinished) return 1
  if (reader.currentTime == null || reader.duration == null || reader.duration <= 0) return null
  return Math.max(0, Math.min(1, reader.currentTime / reader.duration))
}

function clampFraction(position: number, duration: number): number {
  return Math.max(0, Math.min(1, position / duration))
}

/** Pips sorted by progress, capped to the furthest `maxPips`, always keeping
 *  the current reader. A live `position` overrides the server's row for "me".
 *  Everyone who finished would sit on the same spot at the end, so one pip
 *  stands in for all of them and leaves the rest for people still reading. */
function readerPips(
  readers: HSReaderProgress[],
  meId: string,
  position: number | undefined,
  duration: number,
  maxPips: number,
): ReaderPip[] {
  const done = readers.filter((r) => r.isFinished && !(meId && r.userId === meId))
  const pips = readers.flatMap<ReaderPip>((reader) => {
    const isMe = !!meId && reader.userId === meId
    const finished = !isMe && !!reader.isFinished
    if (finished && reader !== done[0]) return []
    const fraction =
      isMe && position != null && duration > 0
        ? clampFraction(position, duration)
        : readerFraction(reader)
    if (fraction == null) return []
    return [
      {
        id: reader.userId,
        name: reader.username,
        fraction,
        me: isMe,
        finished,
        label: finished ? joinNames(done.map((r) => r.username)) : reader.username,
      },
    ]
  })
  pips.sort((a, b) => a.fraction - b.fraction)
  if (pips.length <= maxPips) return pips

  const visible = pips.slice(-maxPips)
  const me = pips.find((pip) => pip.me)
  if (me && !visible.some((pip) => pip.id === me.id)) visible[0] = me
  return visible.sort((a, b) => a.fraction - b.fraction)
}

/** "2 ahead · 1 behind" relative to the current reader's live position, with
 *  people who finished the book counted on their own ("· 1 finished"). */
export function readerProgressContext(
  readers: HSReaderProgress[],
  position: number,
  duration: number,
): string {
  const meId = getMeId()
  if (!meId || duration <= 0) return 'See where everyone is in the book'
  const mine = clampFraction(position, duration)
  let ahead = 0
  let behind = 0
  let finished = 0
  for (const reader of readers) {
    if (reader.userId === meId) continue
    if (reader.isFinished) {
      finished++
      continue
    }
    const fraction = readerFraction(reader)
    if (fraction == null) continue
    if (fraction > mine + 0.002) ahead++
    else if (fraction < mine - 0.002) behind++
  }
  const place =
    ahead && behind
      ? `${ahead} ahead · ${behind} behind`
      : ahead
        ? `${ahead} ${ahead === 1 ? 'reader' : 'readers'} ahead`
        : behind
          ? `Ahead of ${behind} ${behind === 1 ? 'reader' : 'readers'}`
          : null
  const done = finished ? `${finished} finished` : null
  if (place && done) return `${place} · ${done}`
  return place ?? done ?? 'Reading together here'
}

function NoteMarkers({
  notes,
  locked,
  duration,
  colors,
  styles,
  onPage,
}: {
  notes: HSNote[]
  locked: HSNoteStub[]
  duration: number
  colors: Palette
  styles: ReturnType<typeof makeStyles>
  onPage: boolean
}) {
  if (duration <= 0) return null

  const markers = [
    ...notes.flatMap((note) =>
      note.timeSec == null ? [] : [{ id: note.id, timeSec: note.timeSec, locked: false }],
    ),
    ...locked.map((stub) => ({ id: stub.id, timeSec: stub.timeSec, locked: true })),
  ]

  return markers.map((marker) => {
    const fraction = clampFraction(marker.timeSec, duration)
    return (
      <View
        key={`${marker.locked ? 'locked' : 'visible'}-${marker.id}`}
        style={[
          styles.noteMarker,
          marker.locked && styles.noteMarkerLocked,
          onPage && styles.noteMarkerPage,
          onPage && marker.locked && styles.noteMarkerLockedPage,
          { left: `${fraction * 100}%` as `${number}%` },
        ]}
        accessible
        accessibilityLabel={`${marker.locked ? 'Locked comment unlocks' : 'Comment'} at ${formatTimestamp(marker.timeSec)}`}
      >
        <Icon
          name={icons.chat}
          size={11}
          color={
            marker.locked ? (onPage ? colors.textMuted : 'rgba(255,255,255,0.48)') : colors.accent
          }
        />
      </View>
    )
  })
}

/** The whole-book rail: the current reader's fill, an avatar per reader, and
 *  readable/locked chat markers on one timeline. `tone="page"` themes it for the
 *  player page; the default suits the dark panel over cover art. Leave
 *  `position` undefined when the rail is not showing the live book. */
export function ReaderProgressRail({
  readers,
  position,
  duration,
  notes = [],
  locked = [],
  tone = 'surface',
  showFill = true,
  maxPips = DEFAULT_MAX_PIPS,
  accessibilityLabel = 'Reading progress',
  style,
}: {
  readers: HSReaderProgress[]
  position?: number
  duration: number
  notes?: HSNote[]
  locked?: HSNoteStub[]
  tone?: 'surface' | 'page'
  showFill?: boolean
  maxPips?: number
  accessibilityLabel?: string
  style?: StyleProp<ViewStyle>
}) {
  const { colors } = useTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const meId = getMeId()
  const pips = useMemo(
    () => readerPips(readers, meId, position, duration, maxPips),
    [duration, maxPips, meId, position, readers],
  )
  const fill =
    pips.find((pip) => pip.me)?.fraction ??
    (position != null && duration > 0 ? clampFraction(position, duration) : 0)
  const onPage = tone === 'page'

  return (
    <View
      style={[styles.track, style]}
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={accessibilityLabel}
      accessibilityValue={{ min: 0, max: 100, now: Math.round(fill * 100) }}
    >
      <View style={[styles.line, onPage && styles.linePage]} />
      {showFill ? (
        <View
          style={[
            styles.fill,
            onPage && styles.fillPage,
            { width: `${fill * 100}%` as `${number}%` },
          ]}
        />
      ) : null}
      <NoteMarkers
        notes={notes}
        locked={locked}
        duration={duration}
        colors={colors}
        styles={styles}
        onPage={onPage}
      />
      {pips.map((pip) => (
        <View
          key={pip.id}
          style={[
            styles.pip,
            { left: `${pip.fraction * 100}%` as `${number}%` },
            onPage && styles.pipPage,
            pip.me && styles.pipMe,
          ]}
          accessible={pip.finished}
          accessibilityLabel={pip.finished ? `${pip.label} finished the book` : undefined}
        >
          <View style={pip.finished && styles.pipFinishedFace}>
            <Avatar uri={avatarUrl(pip.id)} size={18} name={pip.name} />
          </View>
          {pip.finished ? (
            <View style={[styles.finishedBadge, onPage && styles.finishedBadgePage]}>
              <Icon name={icons.check} size={8} color={colors.onAccent} />
            </View>
          ) : null}
        </View>
      ))}
    </View>
  )
}

/** Header (icon, title, count) + rail + footer, laid out for the dark panel.
 *  Not pressable: wrap it (ReaderProgressCard) or place it in your own control. */
export function ReaderProgressPanel({
  title,
  icon,
  count,
  footer,
  footerRight,
  compact = false,
  ...rail
}: {
  title: string
  icon?: (typeof icons)[keyof typeof icons]
  count?: string
  footer?: string
  footerRight?: ReactNode
  compact?: boolean
} & Parameters<typeof ReaderProgressRail>[0]) {
  const { colors } = useTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  return (
    <View style={compact ? styles.panelCompact : styles.panel}>
      <View style={styles.header}>
        <View style={styles.titleRow}>
          {icon ? <Icon name={icon} size={15} color={colors.accent} /> : null}
          <AppText variant="caption" color="#fff" numberOfLines={1} style={styles.title}>
            {title}
          </AppText>
        </View>
        {count ? (
          <AppText variant="caption" color="rgba(255,255,255,0.6)">
            {count}
          </AppText>
        ) : null}
      </View>
      <ReaderProgressRail {...rail} />
      {footer || footerRight ? (
        <View style={styles.footer}>
          <AppText
            variant="caption"
            color="rgba(255,255,255,0.62)"
            numberOfLines={1}
            style={styles.footerText}
          >
            {footer ?? ''}
          </AppText>
          {footerRight}
        </View>
      ) : null}
    </View>
  )
}

/** Accent link text for a panel footer ("Club ›"). */
export function ReaderProgressLink({ label }: { label: string }) {
  const { colors } = useTheme()
  return (
    <AppText variant="caption" color={colors.accent} style={{ fontWeight: '800' }}>
      {label}
    </AppText>
  )
}

/** The panel on the dark card surface, pressable as a whole. */
export function ReaderProgressCard({
  onPress,
  accessibilityLabel,
  accessibilityHint,
  accessibilityState,
  style,
  ...panel
}: Parameters<typeof ReaderProgressPanel>[0] & {
  onPress: () => void
  accessibilityLabel: string
  accessibilityHint?: string
  accessibilityState?: { expanded?: boolean }
  style?: StyleProp<ViewStyle>
}) {
  return (
    <Touchable
      onPress={onPress}
      style={[readerSurface.surface, readerSurface.quiet, style]}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      accessibilityState={accessibilityState}
    >
      <ReaderProgressPanel {...panel} />
    </Touchable>
  )
}

/** The dark card surface the panel sits on. Fixed dark, not themed: it is drawn
 *  over cover art and paints its own scrim, so its white text reads against
 *  this surface rather than the app background. */
export const readerSurface = StyleSheet.create({
  surface: {
    backgroundColor: 'rgba(15,11,10,0.86)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,242,228,0.16)',
    borderRadius: radius.card,
    shadowColor: '#000',
    shadowOpacity: 0.34,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 8 },
    elevation: 8,
  },
  quiet: { flex: 1, minHeight: 92, justifyContent: 'center', overflow: 'hidden' },
})

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    panel: { minHeight: 92, paddingHorizontal: spacing.md, paddingTop: 11, paddingBottom: 10 },
    panelCompact: { paddingHorizontal: spacing.md, paddingTop: 9, paddingBottom: 4 },
    header: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    titleRow: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 6 },
    title: { flexShrink: 1, fontWeight: '800' },
    footer: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.sm,
    },
    footerText: { flex: 1, minWidth: 0 },
    track: { height: 28, marginTop: 6, marginBottom: 4, position: 'relative' },
    line: {
      position: 'absolute',
      left: 0,
      right: 0,
      top: 13,
      height: 3,
      borderRadius: 4,
      backgroundColor: 'rgba(255,255,255,0.16)',
    },
    fill: {
      position: 'absolute',
      left: 0,
      top: 13,
      height: 3,
      borderRadius: 4,
      backgroundColor: 'rgba(255,255,255,0.6)',
    },
    linePage: { backgroundColor: colors.fillStrong },
    fillPage: { backgroundColor: colors.accent },
    noteMarker: {
      position: 'absolute',
      top: 5,
      width: 18,
      height: 18,
      marginLeft: -9,
      zIndex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      borderWidth: 1,
      borderColor: colors.accent,
      borderRadius: 9,
      backgroundColor: 'rgba(15,11,10,0.96)',
    },
    noteMarkerLocked: {
      borderColor: 'rgba(255,255,255,0.28)',
      backgroundColor: 'rgba(15,11,10,0.9)',
    },
    noteMarkerPage: { backgroundColor: colors.scaffold },
    noteMarkerLockedPage: { borderColor: colors.textFaint, backgroundColor: colors.scaffold },
    pip: {
      position: 'absolute',
      top: 3,
      width: 22,
      height: 22,
      marginLeft: -11,
      alignItems: 'center',
      justifyContent: 'center',
      zIndex: 2,
      borderWidth: 2,
      borderColor: 'rgba(13,10,9,0.96)',
      borderRadius: 11,
    },
    pipPage: { borderColor: colors.scaffold },
    // Finished readers sit at the end, a step back from the people still reading.
    pipFinishedFace: { opacity: 0.62 },
    finishedBadge: {
      position: 'absolute',
      right: -5,
      bottom: -4,
      width: 12,
      height: 12,
      borderRadius: 6,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.accent,
      borderWidth: 1.5,
      borderColor: 'rgba(13,10,9,0.96)',
    },
    finishedBadgePage: { borderColor: colors.scaffold },
    pipMe: {
      zIndex: 3,
      borderColor: colors.accent,
      shadowColor: colors.accent,
      shadowOpacity: 0.5,
      shadowRadius: 3,
    },
  })
