/**
 * Find better details for a book from a metadata provider (the web app's Match
 * tab), plus a one-tap quick match.
 *
 * Quick match lets the server pick the provider's best result and fill in what
 * is missing, such as a cover or description, without overwriting what is
 * there. Picking a search result replaces the details and the cover with that
 * result, the same as the web app's "Use this".
 */
import { useEffect, useState } from 'react'
import { ActivityIndicator, ScrollView, View } from 'react-native'
import { useLocalSearchParams, useRouter } from 'expo-router'
import type { ABSLibraryItemDetail } from '@hearthshelf/core'
import { formatDuration } from '@hearthshelf/core'
import { AdminButton } from '@/admin/AdminButton'
import { AdminField } from '@/admin/AdminField'
import { adminWriteMessage } from '@/api/admin/errors'
import { getLibraries } from '@/api/abs'
import {
  getMetadataProviders,
  matchItem,
  searchBookMetadata,
  type MetadataMatch,
  type MetadataProvider,
} from '@/api/itemEdit'
import { refreshDownloadCover } from '@/player/downloads'
import { notifyCoverChanged } from '@/store/libraryEdits'
import { BookEditShell } from '@/ui/bookEdit/BookEditShell'
import { confirm } from '@/ui/confirm'
import { AppText, Card, Chip, Cover } from '@/ui/primitives'
import { SettingsLabel, SettingsPanel } from '@/ui/settingsControls'
import { showToast } from '@/ui/Toast'
import { useColors } from '@/ui/ThemeProvider'
import { spacing } from '@/ui/theme'

export default function MatchBookScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  return (
    <BookEditShell itemId={id ?? ''} title="Find better details" allowed={(a) => a.edit}>
      {({ detail }) => <MatchForm detail={detail} />}
    </BookEditShell>
  )
}

/** The provider the library itself matches with, so results agree with a scan. */
function useProviders(libraryId: string) {
  const [providers, setProviders] = useState<MetadataProvider[]>([])
  const [provider, setProvider] = useState('')
  useEffect(() => {
    let cancelled = false
    void Promise.all([getMetadataProviders(), getLibraries().catch(() => [])]).then(
      ([lists, libs]) => {
        if (cancelled) return
        setProviders(lists.books)
        const libProvider = libs.find((l) => l.id === libraryId)?.provider
        const preferred = lists.books.find((p) => p.value === libProvider)?.value
        setProvider(preferred ?? lists.books[0]?.value ?? 'google')
      },
    )
    return () => {
      cancelled = true
    }
  }, [libraryId])
  return { providers, provider, setProvider }
}

function MatchForm({ detail }: { detail: ABSLibraryItemDetail }) {
  const router = useRouter()
  const colors = useColors()
  const m = detail.media.metadata
  const { providers, provider, setProvider } = useProviders(detail.libraryId)
  const [title, setTitle] = useState(m.title ?? '')
  const [author, setAuthor] = useState(
    m.authors?.map((a) => a.name).join(', ') || m.authorName || '',
  )
  const [results, setResults] = useState<MetadataMatch[] | null>(null)
  const [searching, setSearching] = useState(false)
  const [applying, setApplying] = useState(false)

  const finish = (message: string) => {
    // A match can bring a new cover as well as new details.
    notifyCoverChanged(detail.id)
    void refreshDownloadCover(detail.id)
    showToast(message)
    router.back()
  }

  const quickMatch = async () => {
    if (applying || !provider) return
    setApplying(true)
    try {
      const outcome = await matchItem(detail.id, provider)
      if (outcome.warning) {
        showToast('No match found there. Try searching below.')
        setApplying(false)
        return
      }
      finish(outcome.updated ? 'Details filled in' : 'Nothing was missing from this book')
    } catch (e) {
      showToast(adminWriteMessage(e, "Couldn't match this book."))
      setApplying(false)
    }
  }

  const search = async () => {
    if (searching || !provider || !title.trim()) return
    setSearching(true)
    try {
      setResults(await searchBookMetadata(provider, title.trim(), author.trim()))
    } catch (e) {
      showToast(adminWriteMessage(e, "Couldn't search that provider."))
    } finally {
      setSearching(false)
    }
  }

  const use = async (r: MetadataMatch) => {
    if (applying) return
    const ok = await confirm({
      title: 'Use these details?',
      message: `The title, authors, description, cover and other details will be replaced with "${r.title}"${r.author ? ` by ${r.author}` : ''}.`,
      confirmLabel: 'Use these',
      destructive: false,
    })
    if (!ok) return
    setApplying(true)
    try {
      await matchItem(detail.id, provider, r)
      finish(`Matched to "${r.title}"`)
    } catch (e) {
      showToast(adminWriteMessage(e, "Couldn't apply that match."))
      setApplying(false)
    }
  }

  return (
    <SettingsPanel>
      <SettingsLabel>Where to look</SettingsLabel>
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
                  setResults(null)
                }}
              />
            ))}
          </View>
        </ScrollView>
      )}

      <SettingsLabel>Quick match</SettingsLabel>
      <AppText variant="meta" color={colors.textMuted}>
        Fills in what this book is missing, like a cover or description, from the best result.
        Details you already have stay as they are.
      </AppText>
      <AdminButton
        label="Quick match"
        icon="auto-awesome"
        busy={applying && results === null}
        disabled={!provider || applying}
        onPress={() => void quickMatch()}
      />

      <SettingsLabel>Search and pick</SettingsLabel>
      <AdminField
        label="Title"
        value={title}
        onChangeText={setTitle}
        autoCapitalize="words"
        returnKeyType="search"
        onSubmitEditing={() => void search()}
      />
      <AdminField
        label="Author"
        value={author}
        onChangeText={setAuthor}
        autoCapitalize="words"
        returnKeyType="search"
        onSubmitEditing={() => void search()}
      />
      <AdminButton
        label="Search"
        icon="search"
        kind="secondary"
        busy={searching}
        disabled={!provider || !title.trim()}
        onPress={() => void search()}
      />

      {results && results.length === 0 ? (
        <AppText variant="meta" color={colors.textMuted}>
          No results there. Try another place to look, or shorten the title.
        </AppText>
      ) : null}
      {results?.map((r, i) => (
        <Card key={`${r.asin ?? r.isbn ?? r.title}-${i}`} onPress={() => void use(r)}>
          <View style={{ flexDirection: 'row', gap: spacing.md }}>
            <Cover
              uri={r.cover ?? undefined}
              size={64}
              fallback={{ hue: '#5a4a3a', initial: (r.title || '?').charAt(0) }}
            />
            <View style={{ flex: 1, gap: 2 }}>
              <AppText variant="body" numberOfLines={2}>
                {r.title}
              </AppText>
              {r.subtitle ? (
                <AppText variant="meta" color={colors.textMuted} numberOfLines={1}>
                  {r.subtitle}
                </AppText>
              ) : null}
              <AppText variant="meta" color={colors.textMuted} numberOfLines={2}>
                {matchLine(r)}
              </AppText>
            </View>
          </View>
        </Card>
      ))}
    </SettingsPanel>
  )
}

function matchLine(r: MetadataMatch): string {
  return [
    r.author,
    r.narrator ? `read by ${r.narrator}` : null,
    r.series?.[0]?.series
      ? `${r.series[0].series}${r.series[0].sequence ? ` #${r.series[0].sequence}` : ''}`
      : null,
    r.publishedYear,
    r.duration ? formatDuration(r.duration * 60) : null,
  ]
    .filter(Boolean)
    .join(' · ')
}
