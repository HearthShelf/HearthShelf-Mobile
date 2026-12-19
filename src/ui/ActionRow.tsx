import { useMemo } from 'react'
import { StyleSheet } from 'react-native'
import { AppText, Touchable } from '@/ui/primitives'
import { Icon, icons } from '@/ui/icons'
import { spacing, type Palette } from '@/ui/theme'
import { useColors } from '@/ui/ThemeProvider'

/** One tappable icon + label row in an action sheet. */
export function ActionRow({
  icon,
  label,
  destructive,
  chevron,
  disabled,
  onPress,
}: {
  icon: (typeof icons)[keyof typeof icons]
  label: string
  destructive?: boolean
  chevron?: boolean
  disabled?: boolean
  onPress: () => void
}) {
  const colors = useColors()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const tint = destructive ? colors.destructive : undefined
  return (
    <Touchable style={styles.row} onPress={onPress} disabled={disabled}>
      <Icon name={icon} size={21} color={tint ?? colors.textMuted} />
      <AppText variant="body" color={tint} style={{ flex: 1 }}>
        {label}
      </AppText>
      {chevron ? <Icon name={icons.chevronRight} size={20} color={colors.textMuted} /> : null}
    </Touchable>
  )
}

const makeStyles = (_colors: Palette) =>
  StyleSheet.create({
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      paddingVertical: spacing.md,
    },
  })
