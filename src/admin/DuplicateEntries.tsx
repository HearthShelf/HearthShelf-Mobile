/**
 * Library tools: books the server lists twice.
 *
 * The server can record one folder as two books (see src/api/duplicates.ts).
 * This finds them for one library and removes the extra entries in one tap,
 * after moving the admin's own place onto the kept copy and checking that no
 * other listener's place exists only on an entry being removed. Removal never
 * touches the files: both entries share one folder on disk.
 */
import { useCallback, useEffect, useState } from 'react'
import { cleanUpDuplicates, findLibraryDuplicates } from '@/api/duplicates'
import type { StoredGroup } from '@/api/duplicateIndex'
import { useAdminWrite } from '@/admin/useAdminWrite'
import { confirm } from '@/ui/confirm'
import { SettingsGroup, SettingsRow } from '@/ui/settingsControls'
import { showToast } from '@/ui/Toast'

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

function titleList(groups: StoredGroup[]): string {
  const titles = groups
    .map((g) => g.keeper.title || g.duplicates[0]?.title)
    .filter((t): t is string => !!t)
  if (titles.length === 0) return ''
  const shown = titles.slice(0, 3).join(', ')
  return titles.length > 3 ? `${shown} and ${titles.length - 3} more` : shown
}

export function DuplicateEntries({ libraryId }: { libraryId: string }) {
  const { run, busy } = useAdminWrite()
  const [groups, setGroups] = useState<StoredGroup[] | null>(null)
  const [failed, setFailed] = useState(false)

  const load = useCallback(() => {
    setFailed(false)
    setGroups(null)
    findLibraryDuplicates(libraryId)
      .then(setGroups)
      .catch(() => setFailed(true))
  }, [libraryId])

  useEffect(() => {
    load()
  }, [load])

  const extra = groups?.reduce((n, g) => n + g.duplicates.length, 0) ?? 0

  async function cleanUp() {
    if (!groups?.length) return
    const ok = await confirm({
      title: 'Clean up duplicate entries?',
      message: `${plural(groups.length, 'book is', 'books are')} listed twice. Clean up keeps one entry per book and moves your place to it. The book files stay exactly where they are.`,
      confirmLabel: 'Clean up',
      destructive: false,
    })
    if (!ok) return
    await run(
      async () => {
        const result = await cleanUpDuplicates(libraryId)
        const parts: string[] = []
        if (result.removed)
          parts.push(`Removed ${plural(result.removed, 'extra entry', 'extra entries')}.`)
        if (result.kept.length)
          parts.push(
            `Left ${plural(result.kept.length, 'entry', 'entries')} for now: someone's place is only on ${result.kept.length === 1 ? 'it' : 'them'}. It moves over the next time they open the app - then clean up again.`,
          )
        if (result.failed)
          parts.push(`${plural(result.failed, 'entry', 'entries')} couldn't be removed.`)
        showToast(parts.join(' ') || 'Nothing to clean up.')
      },
      { failed: "Couldn't clean up the duplicate entries.", reload: load },
    )
  }

  let title = 'Checking for duplicate entries...'
  let desc: string | undefined
  if (failed) {
    title = "Couldn't check for duplicate entries"
    desc = 'Tap to try again.'
  } else if (groups && groups.length === 0) {
    title = 'No duplicate entries'
    desc = 'Every book in this library is listed once.'
  } else if (groups) {
    title = 'Duplicate entries found'
    desc = `${plural(groups.length, 'book is', 'books are')} listed twice (${plural(extra, 'extra entry', 'extra entries')}): ${titleList(groups)}. Tap to clean up. Files are not touched.`
  }

  const onPress = busy
    ? undefined
    : failed
      ? load
      : groups && groups.length > 0
        ? () => void cleanUp()
        : undefined

  return (
    <SettingsGroup>
      <SettingsRow icon="content-copy" title={title} desc={desc} onPress={onPress} last />
    </SettingsGroup>
  )
}
