/**
 * The round book badge on a cover whose book has an ebook; gold when the page can
 * follow the audio. Draws nothing for a book without one. The caller places it.
 */
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native'
import { ebookFormatOf, READ_ALONG_GOLD, type ABSLibraryItem } from '@hearthshelf/core'
import { useFollowsAudio } from '@/store/readAlongBooks'
import { Icon, icons } from './icons'
import { useColors } from './ThemeProvider'

export function EbookBadge({
  item,
  style,
}: {
  item: ABSLibraryItem | undefined
  style?: StyleProp<ViewStyle>
}) {
  const colors = useColors()
  const followsAudio = useFollowsAudio(item?.id)
  const ebook = item ? ebookFormatOf(item) : null
  if (!ebook) return null
  return (
    <View
      style={[styles.badge, { backgroundColor: colors.scrim }, style]}
      pointerEvents="none"
      accessible
      accessibilityLabel={`Has a ${ebook} ebook${followsAudio ? ' that follows the audio' : ''}`}
    >
      <Icon name={icons.book} size={13} color={followsAudio ? READ_ALONG_GOLD : colors.scrimInk} />
    </View>
  )
}

const styles = StyleSheet.create({
  badge: {
    width: 22,
    height: 22,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
  },
})
