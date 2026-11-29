/** Books the server lists twice, for anyone allowed to clean them up: admins,
 *  and people an admin gave the job to. It lives outside Server Admin so a
 *  trusted listener can reach it without any admin access. */
import { View } from 'react-native'
import { DuplicateEntries } from '@/admin/DuplicateEntries'
import { AppText } from '@/ui/primitives'
import { SettingsPanel } from '@/ui/settingsControls'
import { useColors } from '@/ui/ThemeProvider'

export default function DuplicateBooksScreen() {
  const colors = useColors()
  return (
    <SettingsPanel>
      <View>
        <AppText variant="meta" color={colors.textMuted}>
          Sometimes the server lists one book twice. Clean up keeps one entry, moves everyone's
          place and bookmarks to it, and never touches the book files.
        </AppText>
      </View>
      <DuplicateEntries />
    </SettingsPanel>
  )
}
