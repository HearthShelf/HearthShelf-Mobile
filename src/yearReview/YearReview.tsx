import { useEffect, useRef, useState } from 'react'
import {
  ActivityIndicator,
  useWindowDimensions,
  Alert,
  AppState,
  ImageBackground,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { ImageFormat, Skia } from '@shopify/react-native-skia'
import { Asset } from 'expo-asset'
import { File, Paths } from 'expo-file-system'
import { StatusBar } from 'expo-status-bar'
import { WebView } from 'react-native-webview'
import { adaptiveContentMaxWidth } from '@/ui/responsive'
import { spacing } from '@/ui/theme'
import { useAuth } from '@/auth/useAuth'
import { coverUrl, getMe, getStatsHistory, getYearListening } from '@/api/abs'
import { currentServerId } from '@/api/session'
import { getRatings } from '@/api/ratings'
import { getProfile } from '@/api/social'
import { FiresideBanner } from './FiresideBanner'
import { decemberKey } from './december'
import { withoutUncounted } from '@hearthshelf/core'
import { getUncounted } from '@/api/completions'
import { buildYears, type ReviewYear } from './model'
import { reviewDocument } from './document'

const background = require('../../assets/images/hearth-centered.webp')
const viewed = new Set<string>()
const listeners = new Set<() => void>()

function useDecember(userId: string | undefined, home: boolean) {
  const [eligible, setEligible] = useState(false)
  useEffect(() => {
    if (!home) return
    let current = true,
      revision = 0
    const refresh = () => {
      const version = ++revision
      const now = new Date()
      const key = decemberKey(userId, now.getFullYear(), now)
      if (!key || viewed.has(key)) {
        setEligible(false)
        return
      }
      AsyncStorage.getItem(key)
        .catch(() => null)
        .then((value) => {
          if (current && version === revision) setEligible(!value && !viewed.has(key))
        })
    }
    refresh()
    listeners.add(refresh)
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') refresh()
    })
    const timer = setInterval(refresh, 60000)
    return () => {
      current = false
      clearInterval(timer)
      sub.remove()
      listeners.delete(refresh)
    }
  }, [userId, home])
  return eligible
}

function markOpened(user: string | undefined, year: number) {
  const key = decemberKey(user, year)
  if (!key || viewed.has(key)) return
  viewed.add(key)
  listeners.forEach((refresh) => refresh())
  void AsyncStorage.setItem(key, '1').catch(() => viewed.delete(key))
}

async function load(home: boolean) {
  const asset = Asset.fromModule(background)
  const [me, stats, history, ratings, uncounted] = await Promise.all([
    getMe(),
    getYearListening(),
    getStatsHistory('all'),
    getRatings().catch(() => ({})),
    getUncounted(),
    asset.downloadAsync(),
  ])
  const profile = await getProfile(me.id)
  const days = {
    ...Object.fromEntries(history.days.map((d) => [d.date, d.secondsListened])),
    ...stats.days,
  }
  const years = buildYears(
    { ...stats, days },
    withoutUncounted(me.mediaProgress, uncounted),
    ratings,
    profile.status === 'ok' ? profile.profile : undefined,
  )
  const data = await Skia.Data.fromURI(asset.localUri ?? asset.uri)
  const image = Skia.Image.MakeImageFromEncoded(data)?.encodeToBase64(ImageFormat.JPEG, 90)
  if (!image) throw Error('Hearth artwork unavailable')
  return {
    years,
    source: { html: reviewDocument(years, 'data:image/jpeg;base64,' + image, true, home) },
  }
}

async function sharePng(src: string) {
  if (src.length > 12000000 || !src.startsWith('data:image/png;base64,iVBORw0KGgo')) return
  const Sharing = await import('expo-sharing')
  if (!(await Sharing.isAvailableAsync())) throw Error('Unavailable')
  const file = new File(Paths.cache, 'HearthShelf-review-' + Date.now() + '.png')
  file.create()
  try {
    file.write(src.slice(src.indexOf(',') + 1), { encoding: 'base64' })
    await Sharing.shareAsync(file.uri, {
      mimeType: 'image/png',
      UTI: 'public.png',
      dialogTitle: 'Share year in review',
    })
  } finally {
    if (file.exists) file.delete()
  }
}

function Reader({ userId, home, close }: { userId?: string; home: boolean; close: () => void }) {
  const [review, setReview] = useState<Awaited<ReturnType<typeof load>>>()
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const web = useRef<WebView>(null)
  const sent = useRef(new Set<number>())
  const insets = useSafeAreaInsets()
  const server = currentServerId()
  const layout = JSON.stringify({ type: 'insets', ...insets })
  useEffect(() => {
    web.current?.postMessage(layout)
  }, [layout])
  useEffect(() => {
    let live = true
    sent.current.clear()
    setReview(undefined)
    setFailed(false)
    load(home)
      .then((result) => {
        if (live && server === currentServerId()) setReview(result)
      })
      .catch(() => {
        if (live) setFailed(true)
      })
    return () => {
      live = false
    }
  }, [retry, server, userId, home])
  async function covers(row: ReviewYear) {
    if (sent.current.has(row.year)) return
    sent.current.add(row.year)
    const destination = web.current
    for (const id of new Set(Object.values(row.covers))) {
      if (!destination || destination !== web.current || server !== currentServerId()) return
      try {
        const image = Skia.Image.MakeImageFromEncoded(await Skia.Data.fromURI(coverUrl(id, 400)))
        if (!image) continue
        const src = 'data:image/jpeg;base64,' + image.encodeToBase64(ImageFormat.JPEG, 85)
        for (const [kind, item] of Object.entries(row.covers)) {
          if (item === id && destination === web.current)
            destination.postMessage(JSON.stringify({ type: 'cover', kind, year: row.year, src }))
        }
      } catch {
        continue
      }
    }
  }
  function message(raw: string) {
    if (server !== currentServerId()) return
    try {
      const event: unknown = JSON.parse(raw)
      if (!event || typeof event !== 'object' || !('type' in event)) return
      if (event.type === 'exit') {
        close()
        return
      }
      if (event.type === 'opened' && 'year' in event) {
        const row = review?.years.find((r) => r.year === event.year)
        if (row) {
          web.current?.postMessage(layout)
          markOpened(userId, row.year)
          void covers(row)
        }
      }
      if (event.type === 'png' && 'src' in event && typeof event.src === 'string') {
        void sharePng(event.src).catch(() =>
          Alert.alert('Could not share image', 'Please try again.'),
        )
      }
    } catch {
      return
    }
  }
  return (
    <Modal
      visible
      presentationStyle="fullScreen"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={close}
      animationType="slide"
    >
      <StatusBar style="light" />
      <View
        style={{
          flex: 1,
          backgroundColor: '#160f0e',
          paddingTop: !review || failed ? insets.top : 0,
        }}
      >
        {(!review || failed) && (
          <Pressable
            accessibilityRole="button"
            onPress={close}
            style={{ alignSelf: 'flex-end', paddingHorizontal: 22, paddingVertical: 12 }}
          >
            <Text style={styles.text}>Done</Text>
          </Pressable>
        )}
        {failed ? (
          <Pressable
            accessibilityRole="button"
            style={styles.banner}
            onPress={() => setRetry((n) => n + 1)}
          >
            <Text style={styles.text}>Could not load your review. Tap to retry.</Text>
          </Pressable>
        ) : review ? (
          <WebView
            ref={web}
            source={review.source}
            automaticallyAdjustContentInsets={false}
            contentInsetAdjustmentBehavior="never"
            bounces={false}
            originWhitelist={['*']}
            onShouldStartLoadWithRequest={(req) =>
              req.url === 'about:blank' || req.url.startsWith('data:text/html')
            }
            onMessage={(e) => message(e.nativeEvent.data)}
            onError={() => setFailed(true)}
            allowFileAccess={false}
            setSupportMultipleWindows={false}
            style={{ backgroundColor: '#160f0e' }}
          />
        ) : (
          <ActivityIndicator color="#ffdb92" style={{ flex: 1 }} />
        )}
      </View>
    </Modal>
  )
}

export function YearReview({ home = false }: { home?: boolean }) {
  const { user } = useAuth()
  const { width } = useWindowDimensions()
  const eligible = useDecember(user?.id, home)
  const [opened, setOpened] = useState<string | null>(null)
  const open = opened !== null && opened === user?.id
  return (
    <>
      {(!home || eligible) && (
        <Pressable
          style={
            home
              ? {
                  alignSelf: 'center',
                  width: Math.min(width - 2 * spacing.md, adaptiveContentMaxWidth(width)),
                  marginTop: spacing.sm,
                }
              : undefined
          }
          accessibilityRole="button"
          onPress={() => setOpened(user?.id ?? null)}
        >
          {home ? (
            <FiresideBanner />
          ) : (
            <ImageBackground
              source={background}
              style={styles.banner}
              imageStyle={{ opacity: 0.55 }}
            >
              <Text style={styles.text}>Year in review</Text>
              <Text style={styles.text}>View ›</Text>
            </ImageBackground>
          )}
        </Pressable>
      )}
      {open && <Reader home={home} userId={user?.id} close={() => setOpened(null)} />}
    </>
  )
}
const styles = StyleSheet.create({
  banner: {
    minHeight: 48,
    paddingVertical: 10,
    paddingHorizontal: 16,
    backgroundColor: '#281709',
    borderRadius: 12,
    overflow: 'hidden',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  text: { fontSize: 16, color: '#ffe5b2', fontWeight: '600', flexShrink: 1 },
})
