import { useEffect, useMemo, useState } from 'react'
import { Image, StyleSheet, View } from 'react-native'
import { buildRecap, recapPeriod, type RecapKind } from '@hearthshelf/core'
import { getRecapInputs } from '@/api/abs'
import { AppText, PrimaryButton } from '@/ui/primitives'
import { Seg } from '@/ui/settingsControls'
import { radius, spacing } from '@/ui/theme'
import { useTheme } from '@/ui/ThemeProvider'
import { RECAP_HEIGHT, RECAP_WIDTH, renderRecapCard } from './recapCard'

const KINDS: { value: RecapKind; label: string }[] = [
  { value: 'week', label: 'Week' },
  { value: 'month', label: 'Month' },
  { value: 'year', label: 'Year' },
]

type Inputs = Awaited<ReturnType<typeof getRecapInputs>>

// "Share your listening": a picture of the week, month or year that goes out
// through the system share sheet. December starts on the year.
export function RecapShareCard() {
  const { colors } = useTheme()
  const [kind, setKind] = useState<RecapKind>(() =>
    new Date().getMonth() === 11 ? 'year' : 'month',
  )
  const [inputs, setInputs] = useState<Inputs | null>(null)
  const [card, setCard] = useState<{ base64: string; uri: string } | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let live = true
    getRecapInputs()
      .then((r) => live && setInputs(r))
      .catch(() => live && setFailed(true))
    return () => {
      live = false
    }
  }, [])

  const recap = useMemo(
    () => (inputs ? buildRecap(inputs.days, inputs.finished, recapPeriod(kind, new Date())) : null),
    [inputs, kind],
  )

  useEffect(() => {
    if (!recap) return
    let live = true
    setCard(null)
    renderRecapCard(recap)
      .then((c) => live && setCard(c))
      .catch(() => live && setFailed(true))
    return () => {
      live = false
    }
  }, [recap])

  const share = async () => {
    if (!card) return
    const Sharing = await import('expo-sharing').catch(() => null)
    if (!Sharing || !(await Sharing.isAvailableAsync())) return
    await Sharing.shareAsync(card.uri, {
      mimeType: 'image/png',
      UTI: 'public.png',
      dialogTitle: 'Share your listening',
    })
  }

  if (failed && !card) return null

  return (
    <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.hairline }]}>
      <AppText variant="title">Share your listening</AppText>
      <Seg value={kind} onChange={setKind} options={KINDS} fill />
      <View style={styles.previewWrap}>
        {card ? (
          <Image
            source={{ uri: `data:image/png;base64,${card.base64}` }}
            style={styles.preview}
            accessibilityLabel={recap ? `Listening recap for ${recap.period.label}` : undefined}
          />
        ) : (
          <View style={[styles.preview, { backgroundColor: colors.hairline }]} />
        )}
      </View>
      <PrimaryButton label="Share" icon="share" onPress={share} disabled={!card} />
    </View>
  )
}

const styles = StyleSheet.create({
  card: {
    borderRadius: radius.card,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.lg,
    gap: spacing.md,
  },
  previewWrap: { alignItems: 'center' },
  preview: {
    width: '80%',
    aspectRatio: RECAP_WIDTH / RECAP_HEIGHT,
    borderRadius: radius.card,
  },
})
