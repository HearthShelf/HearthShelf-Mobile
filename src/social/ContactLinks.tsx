/**
 * "Find me elsewhere": the handles a listener chose to show on this server, set
 * on their HearthShelf account. Each chip opens the matching site or app.
 * Discord can't open a profile from a username, so without a saved user id the
 * chip copies the name and opens Discord, saying so.
 */
import { Linking, Pressable, StyleSheet, View } from 'react-native'
import * as Clipboard from 'expo-clipboard'
import { contactAction, CONTACT_ICONS, CONTACT_LABELS, type HSContactLink } from '@hearthshelf/core'
import { AppText } from '@/ui/primitives'
import { Icon, type IconName } from '@/ui/icons'
import { showToast } from '@/ui/Toast'
import { radius, spacing } from '@/ui/theme'
import { useColors } from '@/ui/ThemeProvider'

/** The shared table uses Material Symbols names (underscores); MaterialIcons
 *  spells the same glyphs with hyphens. */
function iconFor(link: HSContactLink): IconName {
  return CONTACT_ICONS[link.kind].replace(/_/g, '-') as IconName
}

export function ContactLinks({ links }: { links: HSContactLink[] }) {
  const colors = useColors()
  if (!links.length) return null
  return (
    <View style={styles.row} accessibilityLabel="Find me elsewhere">
      {links.map((link) => {
        const action = contactAction(link)
        const label = CONTACT_LABELS[link.kind]
        return (
          <Pressable
            key={`${link.kind}|${link.value}`}
            accessibilityRole="link"
            accessibilityLabel={`${label}: ${action.display}`}
            onPress={async () => {
              if (action.copy) {
                await Clipboard.setStringAsync(action.copy).catch(() => {})
                showToast(action.hint || 'Copied')
              }
              Linking.openURL(action.href).catch(() =>
                showToast(action.copy ? `${label}: ${action.copy}` : `Couldn't open ${label}`),
              )
            }}
            style={({ pressed }) => [
              styles.chip,
              { borderColor: colors.border, backgroundColor: colors.card },
              pressed && { opacity: 0.7 },
            ]}
          >
            <Icon name={iconFor(link)} size={15} color={colors.accent} />
            <AppText variant="caption" color={colors.textMuted} style={styles.kind}>
              {label}
            </AppText>
            <AppText variant="caption" numberOfLines={1} style={styles.value}>
              {action.display}
            </AppText>
          </Pressable>
        )
      })}
    </View>
  )
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, marginTop: spacing.md },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    maxWidth: '100%',
    paddingVertical: 6,
    paddingLeft: 10,
    paddingRight: 12,
    borderWidth: 1,
    borderRadius: radius.pill,
  },
  kind: { fontWeight: '600' },
  value: { flexShrink: 1, maxWidth: 200 },
})
