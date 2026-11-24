/**
 * Form pieces for the book edit screen: a list of names shown as removable chips
 * with a box to add more (authors, narrators, genres, tags), and the series list
 * with a book number per series.
 */
import { useState } from 'react'
import { Pressable, StyleSheet, TextInput, View } from 'react-native'
import type { ABSItemSeriesPatch } from '@hearthshelf/core'
import { Icon, icons } from '@/ui/icons'
import { AppText, IconButton } from '@/ui/primitives'
import { useColors } from '@/ui/ThemeProvider'
import { fonts, radius, spacing } from '@/ui/theme'

function useInputStyle() {
  const colors = useColors()
  return [
    styles.input,
    { color: colors.text, backgroundColor: colors.fill, borderColor: colors.border },
  ]
}

/** Names as chips. Typing a comma or pressing return adds what was typed. */
export function ListField({
  label,
  values,
  onChange,
  placeholder,
  autoCapitalize = 'words',
}: {
  label: string
  values: string[]
  onChange: (next: string[]) => void
  placeholder: string
  autoCapitalize?: 'none' | 'words' | 'sentences'
}) {
  const colors = useColors()
  const inputStyle = useInputStyle()
  const [draft, setDraft] = useState('')

  const add = (raw: string) => {
    const parts = raw
      .split(',')
      .map((p) => p.trim())
      .filter((p) => p.length > 0)
    if (parts.length === 0) return
    const have = new Set(values.map((v) => v.toLowerCase()))
    const next = [...values]
    for (const p of parts) {
      if (!have.has(p.toLowerCase())) {
        next.push(p)
        have.add(p.toLowerCase())
      }
    }
    onChange(next)
  }

  const onText = (text: string) => {
    if (text.includes(',')) {
      add(text)
      setDraft('')
    } else {
      setDraft(text)
    }
  }

  return (
    <View style={{ gap: spacing.xs }}>
      <AppText variant="label">{label}</AppText>
      {values.length > 0 ? (
        <View style={styles.chips}>
          {values.map((v) => (
            <View key={v} style={[styles.chip, { backgroundColor: colors.fillStrong }]}>
              <AppText variant="meta" numberOfLines={1} style={{ flexShrink: 1 }}>
                {v}
              </AppText>
              <Pressable
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={`Remove ${v}`}
                onPress={() => onChange(values.filter((x) => x !== v))}
              >
                <Icon name={icons.close} size={16} color={colors.textMuted} />
              </Pressable>
            </View>
          ))}
        </View>
      ) : null}
      <TextInput
        value={draft}
        onChangeText={onText}
        onSubmitEditing={() => {
          add(draft)
          setDraft('')
        }}
        onBlur={() => {
          if (draft.trim()) {
            add(draft)
            setDraft('')
          }
        }}
        submitBehavior="submit"
        returnKeyType="done"
        placeholder={placeholder}
        placeholderTextColor={colors.textFaint}
        autoCapitalize={autoCapitalize}
        autoCorrect={false}
        accessibilityLabel={`Add to ${label}`}
        style={inputStyle}
      />
    </View>
  )
}

/** Series memberships, each with an optional book number ("3", "2.5"). */
export function SeriesField({
  values,
  onChange,
}: {
  values: ABSItemSeriesPatch[]
  onChange: (next: ABSItemSeriesPatch[]) => void
}) {
  const colors = useColors()
  const inputStyle = useInputStyle()
  const update = (i: number, patch: Partial<ABSItemSeriesPatch>) =>
    onChange(values.map((s, j) => (j === i ? { ...s, ...patch } : s)))

  return (
    <View style={{ gap: spacing.xs }}>
      <AppText variant="label">Series</AppText>
      {values.map((s, i) => (
        <View key={i} style={styles.seriesRow}>
          <TextInput
            value={s.name}
            onChangeText={(name) => update(i, { name })}
            placeholder="Series name"
            placeholderTextColor={colors.textFaint}
            autoCapitalize="words"
            autoCorrect={false}
            accessibilityLabel="Series name"
            style={[inputStyle, { flex: 1 }]}
          />
          <TextInput
            value={s.sequence ?? ''}
            onChangeText={(sequence) => update(i, { sequence })}
            placeholder="Book #"
            placeholderTextColor={colors.textFaint}
            keyboardType="decimal-pad"
            accessibilityLabel="Book number in the series"
            style={[inputStyle, { width: 84 }]}
          />
          <IconButton
            name={icons.close}
            size={20}
            color={colors.textMuted}
            accessibilityLabel={`Remove ${s.name || 'this series'}`}
            onPress={() => onChange(values.filter((_, j) => j !== i))}
          />
        </View>
      ))}
      <Pressable
        accessibilityRole="button"
        onPress={() => onChange([...values, { name: '', sequence: null }])}
        style={({ pressed }) => [styles.addRow, pressed && { opacity: 0.7 }]}
      >
        <Icon name={icons.add} size={18} color={colors.accent} />
        <AppText variant="label" color={colors.accent}>
          Add a series
        </AppText>
      </Pressable>
    </View>
  )
}

const styles = StyleSheet.create({
  input: {
    fontFamily: fonts.sans,
    fontSize: 16,
    padding: spacing.md,
    borderRadius: radius.row,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    maxWidth: '100%',
    paddingVertical: 6,
    paddingLeft: spacing.md,
    paddingRight: spacing.sm,
    borderRadius: radius.pill,
  },
  seriesRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  addRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingVertical: spacing.sm,
    alignSelf: 'flex-start',
  },
})
