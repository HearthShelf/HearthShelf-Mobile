/**
 * Edit a book's details: the same fields as the web app's edit modal (Details
 * tab), saved with one PATCH /api/items/:id/media.
 *
 * Series, authors, narrators and genres replace the whole list on the server, so
 * the form always sends every entry it shows (see updateItemDetails).
 */
import { useState } from 'react'
import { TextInput, View } from 'react-native'
import { useLocalSearchParams, useRouter } from 'expo-router'
import type { ABSItemSeriesPatch, ABSLibraryItemDetail } from '@hearthshelf/core'
import { AdminButton } from '@/admin/AdminButton'
import { AdminField } from '@/admin/AdminField'
import { adminWriteMessage } from '@/api/admin/errors'
import { updateItemDetails } from '@/api/itemEdit'
import { BookEditShell } from '@/ui/bookEdit/BookEditShell'
import { ListField, SeriesField } from '@/ui/bookEdit/fields'
import { AppText } from '@/ui/primitives'
import { SettingsGroup, SettingsPanel, SettingsRow, SettingsToggle } from '@/ui/settingsControls'
import { notifyLibraryChanged } from '@/store/libraryEdits'
import { showToast } from '@/ui/Toast'
import { useColors } from '@/ui/ThemeProvider'
import { fonts, radius, spacing } from '@/ui/theme'

export default function EditBookScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  return (
    <BookEditShell itemId={id ?? ''} title="Edit details" allowed={(a) => a.edit}>
      {({ detail }) => <DetailsForm detail={detail} />}
    </BookEditShell>
  )
}

function DetailsForm({ detail }: { detail: ABSLibraryItemDetail }) {
  const router = useRouter()
  const colors = useColors()
  const m = detail.media.metadata
  const [title, setTitle] = useState(m.title ?? '')
  const [subtitle, setSubtitle] = useState(m.subtitle ?? '')
  const [authors, setAuthors] = useState<string[]>(() => (m.authors ?? []).map((a) => a.name))
  const [narrators, setNarrators] = useState<string[]>(m.narrators ?? [])
  const [series, setSeries] = useState<ABSItemSeriesPatch[]>(() =>
    (m.series ?? []).map((s) => ({ name: s.name, sequence: s.sequence ?? null })),
  )
  const [description, setDescription] = useState(m.description ?? '')
  const [genres, setGenres] = useState<string[]>(m.genres ?? [])
  const [tags, setTags] = useState<string[]>(detail.media.tags ?? [])
  const [publishedYear, setPublishedYear] = useState(m.publishedYear ?? '')
  const [publisher, setPublisher] = useState(m.publisher ?? '')
  const [isbn, setIsbn] = useState(m.isbn ?? '')
  const [asin, setAsin] = useState(m.asin ?? '')
  const [language, setLanguage] = useState(m.language ?? '')
  const [explicit, setExplicit] = useState(Boolean(m.explicit))
  const [abridged, setAbridged] = useState(Boolean(m.abridged))
  const [saving, setSaving] = useState(false)

  const titleMissing = title.trim().length === 0

  const save = async () => {
    if (saving || titleMissing) return
    setSaving(true)
    try {
      await updateItemDetails(
        detail.id,
        {
          title: title.trim(),
          subtitle: subtitle.trim() || null,
          description: description.trim() || null,
          publishedYear: publishedYear.trim() || null,
          publisher: publisher.trim() || null,
          language: language.trim() || null,
          isbn: isbn.trim() || null,
          asin: asin.trim() || null,
          genres,
          narrators,
          series,
          authors: authors.map((name) => ({ name })),
          explicit,
          abridged,
        },
        tags,
      )
      notifyLibraryChanged()
      showToast('Details saved')
      router.back()
    } catch (e) {
      showToast(adminWriteMessage(e, "Couldn't save the details."))
      setSaving(false)
    }
  }

  return (
    <SettingsPanel>
      <AdminField
        label="Title"
        value={title}
        onChangeText={setTitle}
        autoCapitalize="words"
        error={titleMissing ? 'A book needs a title.' : undefined}
      />
      <AdminField
        label="Subtitle"
        value={subtitle}
        onChangeText={setSubtitle}
        autoCapitalize="words"
      />
      <ListField
        label="Authors"
        values={authors}
        onChange={setAuthors}
        placeholder="Add an author"
      />
      <ListField
        label="Narrators"
        values={narrators}
        onChange={setNarrators}
        placeholder="Add a narrator"
      />
      <SeriesField values={series} onChange={setSeries} />

      <View style={{ gap: spacing.xs }}>
        <AppText variant="label">Description</AppText>
        <TextInput
          value={description}
          onChangeText={setDescription}
          multiline
          textAlignVertical="top"
          placeholder="What the book is about"
          placeholderTextColor={colors.textFaint}
          accessibilityLabel="Description"
          style={{
            minHeight: 140,
            fontFamily: fonts.sans,
            fontSize: 16,
            padding: spacing.md,
            borderRadius: radius.row,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.fill,
            color: colors.text,
          }}
        />
      </View>

      <ListField label="Genres" values={genres} onChange={setGenres} placeholder="Add a genre" />
      <ListField
        label="Tags"
        values={tags}
        onChange={setTags}
        placeholder="Add a tag"
        autoCapitalize="none"
      />

      <AdminField
        label="Publish year"
        value={publishedYear}
        onChangeText={setPublishedYear}
        keyboardType="number-pad"
        maxLength={4}
      />
      <AdminField
        label="Publisher"
        value={publisher}
        onChangeText={setPublisher}
        autoCapitalize="words"
      />
      <AdminField label="ISBN" value={isbn} onChangeText={setIsbn} />
      <AdminField label="ASIN" value={asin} onChangeText={setAsin} autoCapitalize="characters" />
      <AdminField
        label="Language"
        value={language}
        onChangeText={setLanguage}
        autoCapitalize="words"
      />

      <SettingsGroup>
        <SettingsRow
          title="Explicit"
          desc="Hidden from accounts that can't see explicit books."
          control={<SettingsToggle on={explicit} onChange={setExplicit} />}
        />
        <SettingsRow
          title="Abridged"
          control={<SettingsToggle on={abridged} onChange={setAbridged} />}
          last
        />
      </SettingsGroup>

      <AdminButton
        label="Save details"
        icon="save"
        busy={saving}
        disabled={titleMissing}
        onPress={() => void save()}
      />
    </SettingsPanel>
  )
}
