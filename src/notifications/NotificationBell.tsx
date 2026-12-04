import { useCallback, useEffect, useState } from 'react'
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native'
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withTiming,
} from 'react-native-reanimated'
import { useFocusEffect, useRouter } from 'expo-router'
import { getNotifications } from '@/api/notifications'
import { AppText, Touchable } from '@/ui/primitives'
import { Icon, icons } from '@/ui/icons'
import { useReducedMotion } from '@/ui/motion'
import { useColors } from '@/ui/ThemeProvider'

const POLL_MS = 30_000

/** Unread bell swings once every 10-15s (random, so it never feels mechanical). */
const RING_MIN_MS = 10_000
const RING_JITTER_MS = 5_000
/** First swing soon after unread appears, so it is noticed on arrival. */
const RING_FIRST_MS = 1_500
const RING_ANGLES = [16, -14, 10, -6, 3, 0]
const RING_STEP_MS = 90

/**
 * Rotation (degrees) for the unread bell's periodic swing. Idle while nothing is
 * unread, while the screen is off focus, or with Reduce Motion on.
 */
function useBellRing(active: boolean) {
  const reduceMotion = useReducedMotion()
  const angle = useSharedValue(0)

  useFocusEffect(
    useCallback(() => {
      if (!active || reduceMotion) return
      let timer: ReturnType<typeof setTimeout>
      const ring = () => {
        angle.value = withSequence(
          ...RING_ANGLES.map((deg) =>
            withTiming(deg, { duration: RING_STEP_MS, easing: Easing.inOut(Easing.quad) }),
          ),
        )
        timer = setTimeout(ring, RING_MIN_MS + Math.random() * RING_JITTER_MS)
      }
      timer = setTimeout(ring, RING_FIRST_MS)
      return () => {
        clearTimeout(timer)
        cancelAnimation(angle)
        angle.value = 0
      }
    }, [active, reduceMotion, angle]),
  )

  useEffect(() => {
    if (!active) angle.value = 0
  }, [active, angle])

  return useAnimatedStyle(() => ({ transform: [{ rotate: `${angle.value}deg` }] }))
}

/**
 * Bell that opens the notifications inbox.
 *
 * Two looks: the default filled 44px circle for screen headers (Home), and a
 * `compact` plain glyph sized to sit among the player header's other 22px
 * icons. Compact also only appears while something is UNREAD - the player
 * header has no room to spare, and Home always carries the route back to the
 * inbox for re-reading.
 */
export function NotificationBell({
  style,
  compact = false,
}: {
  style?: StyleProp<ViewStyle>
  compact?: boolean
}) {
  const router = useRouter()
  const colors = useColors()
  const [unread, setUnread] = useState(0)
  // Total rows, not just unread: the bell hides when the inbox is EMPTY, but
  // must stay put once there is anything to go back and re-read. Hiding on
  // `unread` alone would make it vanish the instant you read a notification,
  // taking the only route to the inbox with it.
  const [total, setTotal] = useState(0)

  useFocusEffect(
    useCallback(() => {
      let active = true
      const refresh = async () => {
        const response = await getNotifications()
        if (!active) return
        setUnread(response.unreadCount)
        setTotal(response.notifications.length)
      }
      void refresh()
      const timer = setInterval(() => void refresh(), POLL_MS)
      return () => {
        active = false
        clearInterval(timer)
      }
    }, []),
  )

  const ringStyle = useBellRing(unread > 0)

  if (compact ? unread === 0 : total === 0) return null

  return (
    <Touchable
      style={[
        compact ? styles.compactButton : [styles.button, { backgroundColor: colors.fill }],
        style,
      ]}
      onPress={() => router.push('/notifications')}
      accessibilityRole="button"
      accessibilityLabel={unread > 0 ? `Notifications, ${unread} unread` : 'Notifications'}
      hitSlop={compact ? 10 : 4}
    >
      {/* Only the glyph swings, pivoting near its top like a real bell; the
          count badge stays still so it remains readable. */}
      <Animated.View style={[styles.ring, ringStyle]}>
        <Icon
          name={unread > 0 ? icons.bellActive : icons.bell}
          size={compact ? 22 : 20}
          color={unread > 0 ? colors.accent : colors.text}
        />
      </Animated.View>
      {unread > 0 ? (
        <View
          style={[
            styles.badge,
            compact && [styles.compactBadge, { borderColor: colors.scaffold }],
            { backgroundColor: colors.accent },
          ]}
        >
          <AppText
            variant="caption"
            color={colors.onAccent}
            style={[styles.badgeText, compact && styles.compactBadgeText]}
          >
            {unread > 99 ? '99+' : unread}
          </AppText>
        </View>
      ) : null}
    </Touchable>
  )
}

const styles = StyleSheet.create({
  button: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  compactButton: {
    alignItems: 'center',
    justifyContent: 'center',
    // Room for the badge that hangs off the glyph's corner, so it does not
    // crowd the next header icon.
    marginRight: 6,
  },
  ring: {
    transformOrigin: '50% 10%',
  },
  badge: {
    position: 'absolute',
    top: -2,
    right: -3,
    minWidth: 18,
    height: 18,
    borderRadius: 9,
    paddingHorizontal: 4,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // The compact glyph is only 22px, so the full-size badge tucked into its
  // corner covered half the bell. This one is smaller, sits off the corner, and
  // is outlined in the screen colour so the bell and the count read as two
  // shapes.
  compactBadge: {
    top: -7,
    right: -10,
    minWidth: 16,
    height: 16,
    borderRadius: 8,
    paddingHorizontal: 3,
    borderWidth: 1.5,
  },
  compactBadgeText: {
    fontSize: 8.5,
    lineHeight: 11,
  },
  badgeText: {
    fontSize: 9,
    lineHeight: 12,
    fontWeight: '800',
  },
})
