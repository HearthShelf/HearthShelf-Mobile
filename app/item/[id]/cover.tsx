/**
 * Change a book's cover (the web app's Cover tab): search a provider for covers
 * and tap one, paste a link to a picture, or pick one from the phone's photos.
 *
 * All three need the ABS upload permission: the server downloads (or receives)
 * the picture and saves it with the book.
 */
import { useEffect, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from 'react-native'
import { useLocalSearchParams, useRouter } from 'expo-router'
import * as ImagePicker from 'expo-image-picker'
import type { ABSLibraryItemDetail } from '@hearthshelf/core'
import { AdminButton } from '@/admin/AdminButton'
import { AdminField } from '@/admin/AdminField'
import { adminWriteMessage } from '@/api/admin/errors'
import { coverUrl } from '@/api/abs'
import {
  getMetadataProviders,
  searchCovers,
  setItemCoverFromUrl,
  uploadItemCover,
  type MetadataProvider,
} from '@/api/itemEdit'
import { refreshDownloadCover } from '@/player/downloads'
import { notifyCoverChanged } from '@/store/libraryEdits'
import { BookEditShell } from '@/ui/bookEdit/BookEditShell'
import { AppText, Chip, Cover } from '@/ui/primitives'
import { SettingsLabel, SettingsPanel } from '@/ui/settingsControls'
import { showToast } from '@/ui/Toast'
import { useColors } from '@/ui/ThemeProvider'
import { radius, spacing } from '@/ui/theme'

export default function CoverScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  return (
    <BookEditShell itemId={id ?? ''} title="Change cover" allowed={(a) => a.cover}>
      {({ detail }) => <CoverForm detail={detail} />}
    </BookEditShell>
  )
}

const GRID_GAP = spacing.sm
const COLUMNS = 3

function CoverForm({ detail }: { detail: ABSLibraryItemDetail }) {
  const router = useRouter()
  const colors = useColors()
  const m = detail.media.metadata
  const author = m.authors?.[0]?.name ?? m.authorName ?? ''
  const [providers, setProviders] = useState<MetadataProvider[]>([])
  const [provider, setProvider] = useState('')
  const [title, setTitle] = useState(m.title ?? '')
  const [link, setLink] = useState('')
  const [covers, setCovers] = useState<string[] | null>(null)
  const [searching, setSearching] = useState(false)
  const [saving, setSaving] = useState(false)
  const [gridWidth, setGridWidth] = useState(0)
  const tile = gridWidth > 0 ? (gridWidth - GRID_GAP * (COLUMNS - 1)) / COLUMNS : 0

  useEffect(() => {
    let cancelled = false
    void getMetadataProviders().then((lists) => {
      if (cancelled) return
      setProviders(lists.covers)
      // "best" asks every provider and keeps the sharpest result.
      setProvider(
        lists.covers.find((p) => p.value === 'best')?.value ?? lists.covers[0]?.value ?? '',
      )
    })
    return () => {
      cancelled = true
    }
  }, [])

  const done = () => {
    notifyCoverChanged(detail.id)
    void refreshDownloadCover(detail.id)
    showToast('Cover updated')
    router.back()
  }

  const apply = async (url: string) => {
    if (saving) return
    setSaving(true)
    try {
      await setItemCoverFromUrl(detail.id, url)
      done()
    } catch (e) {
      showToast(adminWriteMessage(e, "Couldn't use that picture. Try another one."))
      setSaving(false)
    }
  }

  const search = async () => {
    if (searching || !provider || !title.trim()) return
    setSearching(true)
    try {
      setCovers(await searchCovers(provider, title.trim(), author))
    } catch (e) {
      showToast(adminWriteMessage(e, "Couldn't search for covers."))
    } finally {
      setSearching(false)
    }
  }

  const pickPhoto = async () => {
    if (saving) return
    try {
      const res = await ImagePicker.launchImageLibraryAsync({ mediaTypes: 'images', quality: 0.9 })
      if (res.canceled) return
      const asset = res.assets?.[0]
      if (!asset) return
      const type = asset.mimeType ?? 'image/jpeg'
      const ext = type.split('/')[1] ?? 'jpg'
      setSaving(true)
      await uploadItemCover(detail.id, {
        uri: asset.uri,
        name: asset.fileName ?? `cover.${ext}`,
        type,
      })
      done()
    } catch (e) {
      showToast(adminWriteMessage(e, "Couldn't upload that picture."))
      setSaving(false)
    }
  }

  const linkOk = /^https?:\/\/\S+$/i.test(link.trim())

  return (
    <SettingsPanel>
      <View style={styles.current}>
        <Cover
          uri={coverUrl(detail.id, 200)}
          size={120}
          itemId={detail.id}
          fallback={{ hue: '#5a4a3a', initial: (m.title || '?').charAt(0), title: m.title ?? '' }}
        />
        <View style={{ flex: 1, gap: spacing.sm }}>
          <AppText variant="meta" color={colors.textMuted}>
            Current cover
          </AppText>
          <AdminButton
            label="Choose from photos"
            icon="photo-library"
            kind="secondary"
            busy={saving}
            onPress={() => void pickPhoto()}
          />
        </View>
      </View>

      <SettingsLabel>Search for a cover</SettingsLabel>
      {providers.length === 0 ? (
        <ActivityIndicator color={colors.textMuted} />
      ) : (
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <View style={{ flexDirection: 'row', gap: spacing.sm }}>
            {providers.map((p) => (
              <Chip
                key={p.value}
                label={p.text}
                active={p.value === provider}
                onPress={() => {
                  setProvider(p.value)
                  setCovers(null)
                }}
              />
            ))}
          </View>
        </ScrollView>
      )}
      <AdminField
        label="Title"
        value={title}
        onChangeText={setTitle}
        autoCapitalize="words"
        returnKeyType="search"
        onSubmitEditing={() => void search()}
      />
      <AdminButton
        label="Search"
        icon="search"
        busy={searching}
        disabled={!provider || !title.trim() || saving}
        onPress={() => void search()}
      />
      {covers && covers.length === 0 ? (
        <AppText variant="meta" color={colors.textMuted}>
          No covers found there. Try another place to look.
        </AppText>
      ) : null}
      {covers && covers.length > 0 ? (
        <View style={styles.grid} onLayout={(e) => setGridWidth(e.nativeEvent.layout.width)}>
          {tile > 0 &&
            covers.map((url) => (
              <Pressable
                key={url}
                disabled={saving}
                onPress={() => void apply(url)}
                accessibilityRole="button"
                accessibilityLabel="Use this cover"
                style={({ pressed }) => [pressed && { opacity: 0.7 }]}
              >
                <Cover uri={url} size={tile} radius={radius.tile} />
              </Pressable>
            ))}
        </View>
      ) : null}

      <SettingsLabel>Use a link</SettingsLabel>
      <AdminField
        label="Picture link"
        placeholder="https://example.com/cover.jpg"
        keyboardType="url"
        value={link}
        onChangeText={setLink}
      />
      <AdminButton
        label="Use this link"
        icon="link"
        kind="secondary"
        busy={saving}
        disabled={!linkOk}
        onPress={() => void apply(link.trim())}
      />
    </SettingsPanel>
  )
}

const styles = StyleSheet.create({
  current: { flexDirection: 'row', alignItems: 'center', gap: spacing.lg },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: GRID_GAP },
})
