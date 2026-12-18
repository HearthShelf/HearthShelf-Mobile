import { useCallback } from 'react'
import { Image, StyleSheet, Text, View } from 'react-native'
import { useFocusEffect } from 'expo-router'
import { LinearGradient } from 'expo-linear-gradient'
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from 'react-native-reanimated'
import Svg, { Defs, RadialGradient, Rect, Stop } from 'react-native-svg'
import { FlameLogo } from '@/ui/FlameLogo'
import { Icon, icons } from '@/ui/icons'
import { PULSE_MS, useReducedMotion } from '@/ui/motion'
import { fonts } from '@/ui/theme'

export function FiresideBanner() {
  const reduced = useReducedMotion()
  const glow = useSharedValue(0.35)
  useFocusEffect(
    useCallback(() => {
      if (reduced) {
        glow.value = 0.55
        return
      }
      glow.value = 0.32
      glow.value = withRepeat(
        withTiming(1, { duration: PULSE_MS / 2, easing: Easing.inOut(Easing.sin) }),
        -1,
        true,
      )
      return () => cancelAnimation(glow)
    }, [glow, reduced]),
  )
  const breathing = useAnimatedStyle(() => ({ opacity: glow.value }))
  return (
    <View style={styles.row}>
      <View style={StyleSheet.absoluteFill} pointerEvents="none" aria-hidden>
        <Image source={require('../../assets/images/hearth-centered.webp')} style={styles.hearth} />
        <LinearGradient
          style={StyleSheet.absoluteFill}
          start={{ x: 0, y: 0.5 }}
          end={{ x: 1, y: 0.5 }}
          colors={['#1f1009', '#2b160d', '#2715091a', '#140805ba']}
          locations={[0, 0.41, 0.73, 1]}
        />
        <Animated.View style={[StyleSheet.absoluteFill, breathing]}>
          <Svg width="100%" height="100%">
            <Defs>
              <RadialGradient id="firelight" cx="73%" cy="62%" rx="22%" ry="115%">
                <Stop offset="0" stopColor="#ff9f34" stopOpacity={0.32} />
                <Stop offset="1" stopColor="#ff9f34" stopOpacity={0} />
              </RadialGradient>
            </Defs>
            <Rect width="100%" height="100%" fill="url(#firelight)" />
          </Svg>
        </Animated.View>
      </View>
      <FlameLogo size={21} />
      <Text style={styles.label}>Your {new Date().getFullYear()} year in review</Text>
      <Icon name={icons.chevronRight} size={20} color="#ffe0a5" />
    </View>
  )
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 52,
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 12,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: '#99633688',
    backgroundColor: '#21140d',
  },
  hearth: {
    position: 'absolute',
    left: '40%',
    top: '55%',
    width: '68%',
    height: undefined,
    aspectRatio: 1.76,
    transform: [{ translateY: '-55%' }],
  },
  label: {
    flex: 1,
    fontFamily: fonts.brand,
    fontWeight: '700',
    fontSize: 16,
    color: '#ffe0a5',
    textShadowColor: '#1f1009',
    textShadowRadius: 4,
  },
})
