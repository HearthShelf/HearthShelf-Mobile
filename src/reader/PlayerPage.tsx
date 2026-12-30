/**
 * The page in the player, where the cover normally is: the audio is the main thing
 * and the book follows it like subtitles. Only text here - the full reader has
 * chapters, text settings and the rest, one tap away.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { useRouter } from 'expo-router'
import { Reader, ReaderProvider, useReader } from '@epubjs-react-native/core'
import type { Location } from '@epubjs-react-native/core'
import { cfiStorageKey, READ_ALONG_COLORS, READER_THEMES } from '@hearthshelf/core'
import { useConnectionLost, useIsOffline } from '@/api/useIsOffline'
import { AppText, IconButton } from '@/ui/primitives'
import { icons } from '@/ui/icons'
import { radius } from '@/ui/theme'
import { EbookError, ebookErrorText, fetchEbookFileUri } from './ebookFile'
import { hydrateReaderPrefs, useReaderPrefs } from './readerPrefs'
import { buildReaderTheme } from './readerTheme'
import { useReaderFileSystem } from './readerFileSystem'
import { useReadAlong } from './useReadAlong'

interface PlayerPageProps {
  itemId: string
  onShowCover: () => void
}

export function PlayerPage(props: PlayerPageProps) {
  return (
    <ReaderProvider>
      {/* Keyed, so another book starts with a fresh page. */}
      <Page key={props.itemId} {...props} />
    </ReaderProvider>
  )
}

function Page({ itemId, onShowCover }: PlayerPageProps) {
  const router = useRouter()
  const prefs = useReaderPrefs()
  const { injectJavascript, changeTheme, changeFontSize } = useReader()
  const [src, setSrc] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [rendered, setRendered] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const lost = useConnectionLost()
  const offline = useIsOffline() || lost
  const wasOffline = useRef(offline)
  const startAt = useRef<string | undefined>(undefined)
  const paper = READER_THEMES[prefs.theme]
  const epubTheme = useMemo(
    () => buildReaderTheme(prefs),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [prefs.theme, prefs.font, prefs.size, prefs.lh, prefs.width, prefs.align],
  )

  useEffect(() => {
    let cancelled = false
    setError(null)
    void hydrateReaderPrefs()
    ;(async () => {
      try {
        startAt.current = (await AsyncStorage.getItem(cfiStorageKey(itemId))) || undefined
        const uri = await fetchEbookFileUri(itemId)
        if (!cancelled) setSrc(uri)
      } catch (e) {
        if (!cancelled) setError(e instanceof EbookError ? e.message : 'load_failed')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [itemId, attempt])

  // Back online: a page that could not load tries again on its own.
  useEffect(() => {
    if (wasOffline.current && !offline && error && !src) setAttempt((n) => n + 1)
    wasOffline.current = offline
  }, [offline, error, src])

  // changeTheme and changeFontSize are new functions every render.
  useEffect(() => {
    if (!rendered) return
    changeTheme(epubTheme)
    changeFontSize(`${prefs.size}px`)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rendered, epubTheme, prefs.size])

  const readAlong = useReadAlong({
    itemId,
    ready: rendered,
    color: READ_ALONG_COLORS[prefs.theme],
    injectJavascript,
  })

  const onLocationChange = useCallback(
    (_total: number, current: Location) => {
      setRendered(true)
      const cfi = current?.start?.cfi
      if (cfi) void AsyncStorage.setItem(cfiStorageKey(itemId), cfi)
    },
    [itemId],
  )

  const button = [styles.button, { backgroundColor: paper.surface, borderColor: paper.line }]
  return (
    <View style={[styles.page, { backgroundColor: paper.bg }]}>
      {src ? (
        <Reader
          src={src}
          fileSystem={useReaderFileSystem}
          width="100%"
          height="100%"
          initialLocation={startAt.current}
          defaultTheme={epubTheme}
          flow={prefs.layout === 'paged' ? 'paginated' : 'scrolled-doc'}
          onLocationChange={onLocationChange}
          onDisplayError={setError}
          onWebViewMessage={readAlong.onMessage}
          // Book files are untrusted: never run their scripts or open popups.
          allowScriptedContent={false}
          allowPopups={false}
        />
      ) : null}
      {error || !src ? (
        <View style={[StyleSheet.absoluteFill, styles.center]}>
          {error ? (
            <>
              <AppText style={{ color: paper.ink, textAlign: 'center' }}>
                {ebookErrorText(error)}
              </AppText>
              {src ? null : (
                <Pressable
                  onPress={() => setAttempt((n) => n + 1)}
                  accessibilityRole="button"
                  style={[
                    styles.retry,
                    { backgroundColor: paper.surface, borderColor: paper.line },
                  ]}
                >
                  <AppText style={{ color: paper.ink, fontSize: 14, fontWeight: '600' }}>
                    Try again
                  </AppText>
                </Pressable>
              )}
            </>
          ) : (
            <ActivityIndicator color={paper.ink} />
          )}
        </View>
      ) : null}
      <View style={styles.buttons}>
        <IconButton
          name={icons.fullScreen}
          size={19}
          color={paper.ink}
          accessibilityLabel="Read full screen"
          onPress={() => router.push(`/item/${itemId}/read`)}
          style={button}
        />
        <IconButton
          name={icons.image}
          size={19}
          color={paper.ink}
          accessibilityLabel="Show the cover"
          onPress={onShowCover}
          style={button}
        />
      </View>
      {readAlong.active && !readAlong.following ? (
        <Pressable
          onPress={readAlong.follow}
          accessibilityRole="button"
          style={[styles.follow, { backgroundColor: paper.surface, borderColor: paper.line }]}
        >
          <AppText style={{ color: paper.ink, fontSize: 14, fontWeight: '600' }}>
            Back to the narration
          </AppText>
        </Pressable>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  page: { flex: 1, alignSelf: 'stretch', borderRadius: radius.card, overflow: 'hidden' },
  center: { alignItems: 'center', justifyContent: 'center', padding: 24 },
  retry: {
    marginTop: 16,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 18,
    paddingVertical: 12,
  },
  buttons: { position: 'absolute', top: 8, right: 8, flexDirection: 'row', gap: 8 },
  button: {
    width: 38,
    height: 38,
    borderRadius: 19,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  follow: {
    position: 'absolute',
    bottom: 12,
    alignSelf: 'center',
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 18,
    paddingVertical: 12,
  },
})
