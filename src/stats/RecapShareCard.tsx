import { useEffect, useMemo, useRef, useState } from 'react'
import { Image, StyleSheet, View } from 'react-native'
import { BottomSheetScrollView } from '@gorhom/bottom-sheet'
import { buildRecap, recapPeriod, type RecapKind } from '@hearthshelf/core'
import { getRecapInputs } from '@/api/abs'
import {
  AppText,
  IconButton,
  PrimaryButton,
  Sheet,
  type SheetRef,
  Touchable,
} from '@/ui/primitives'
import { Icon } from '@/ui/icons'
import { Seg } from '@/ui/settingsControls'
import { radius, spacing, type Palette } from '@/ui/theme'
import { useColors } from '@/ui/ThemeProvider'
import {
  MAX_RECAP_TILES,
  RECAP_HEIGHT,
  RECAP_WIDTH,
  recapTiles,
  renderRecapCard,
  type RecapTileKey,
} from './recapCard'

const KINDS: { value: RecapKind; label: string }[] = [
  { value: 'week', label: 'Week' },
  { value: 'month', label: 'Month' },
  { value: 'year', label: 'Year' },
]

type Inputs = Awaited<ReturnType<typeof getRecapInputs>>

/** The stats screen's one share button; the card is built in its sheet. */
export function RecapShareButton() {
  const colors = useColors()
  const sheetRef = useRef<SheetRef>(null)
  const [opened, setOpened] = useState(false)
  return (
    <>
      <IconButton
        name="share"
        color={colors.accent}
        accessibilityLabel="Share your listening"
        onPress={() => {
          setOpened(true)
          sheetRef.current?.present()
        }}
      />
      <Sheet ref={sheetRef} kicker="Share" title="Your listening" snapPoints={['92%']}>
        {opened && <RecapShareBody />}
      </Sheet>
    </>
  )
}

// December starts on the year.
function RecapShareBody() {
  const colors = useColors()
  const s = useMemo(() => makeStyles(colors), [colors])
  const [kind, setKind] = useState<RecapKind>(() =>
    new Date().getMonth() === 11 ? 'year' : 'month',
  )
  const [picked, setPicked] = useState<RecapTileKey[] | null>(null)
  const [covers, setCovers] = useState(true)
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
  const available = useMemo(() => (recap ? recapTiles(recap) : []), [recap])
  const tiles = useMemo(
    () =>
      (picked ?? available.slice(0, MAX_RECAP_TILES).map((t) => t.key)).filter((k) =>
        available.some((t) => t.key === k),
      ),
    [picked, available],
  )
  const hasCovers = !!recap?.finishedItemIds.length

  useEffect(() => {
    if (!recap) return
    let live = true
    renderRecapCard(recap, { tiles, covers })
      .then((c) => live && setCard(c))
      .catch(() => live && setFailed(true))
    return () => {
      live = false
    }
  }, [recap, tiles, covers])

  const toggle = (key: RecapTileKey) =>
    setPicked(tiles.includes(key) ? tiles.filter((k) => k !== key) : [...tiles, key])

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

  const check = (on: boolean, disabled: boolean) => (
    <View style={[s.box, on && s.boxOn, disabled && s.dim]}>
      {on ? <Icon name="check" size={16} color={colors.onAccent} /> : null}
    </View>
  )

  return (
    <BottomSheetScrollView contentContainerStyle={s.body}>
      <View style={s.previewWrap}>
        {card ? (
          <Image
            source={{ uri: `data:image/png;base64,${card.base64}` }}
            style={s.preview}
            accessibilityLabel={recap ? `Listening recap for ${recap.period.label}` : undefined}
          />
        ) : (
          <View style={[s.preview, { backgroundColor: colors.hairline }]} />
        )}
      </View>
      {failed && !card ? (
        <AppText color={colors.textMuted}>Could not make the image. Try again later.</AppText>
      ) : null}
      <Seg value={kind} onChange={setKind} options={KINDS} fill />
      <AppText variant="caption" color={colors.textMuted}>
        {`INCLUDE UP TO ${MAX_RECAP_TILES} STATS`}
      </AppText>
      <View>
        {available.map((t) => {
          const on = tiles.includes(t.key)
          const disabled = !on && tiles.length >= MAX_RECAP_TILES
          return (
            <Touchable
              key={t.key}
              onPress={disabled ? undefined : () => toggle(t.key)}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: on, disabled }}
              accessibilityLabel={t.label}
            >
              <View style={s.checkRow}>
                {check(on, disabled)}
                <AppText style={s.grow} color={disabled ? colors.textMuted : undefined}>
                  {t.label}
                </AppText>
                <AppText color={colors.textMuted}>{t.value}</AppText>
              </View>
            </Touchable>
          )
        })}
        <Touchable
          onPress={hasCovers ? () => setCovers((v) => !v) : undefined}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: covers && hasCovers, disabled: !hasCovers }}
          accessibilityLabel="Covers of books I finished"
        >
          <View style={s.checkRow}>
            {check(covers && hasCovers, !hasCovers)}
            <AppText color={hasCovers ? undefined : colors.textMuted}>
              Covers of books I finished
            </AppText>
          </View>
        </Touchable>
      </View>
      <PrimaryButton label="Share" icon="share" onPress={share} disabled={!card} />
    </BottomSheetScrollView>
  )
}

function makeStyles(c: Palette) {
  return StyleSheet.create({
    body: { gap: spacing.md, paddingBottom: spacing.xl },
    previewWrap: { alignItems: 'center' },
    preview: {
      width: '72%',
      aspectRatio: RECAP_WIDTH / RECAP_HEIGHT,
      borderRadius: radius.card,
    },
    checkRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      minHeight: 44,
    },
    grow: { flex: 1 },
    box: {
      width: 22,
      height: 22,
      borderRadius: radius.tile,
      borderWidth: 1,
      borderColor: c.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    boxOn: { backgroundColor: c.accent, borderColor: c.accent },
    dim: { opacity: 0.45 },
  })
}
