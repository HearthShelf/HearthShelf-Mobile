/**
 * Books the server lists twice, and the one-tap cleanup.
 *
 * The server can record one folder as two books (see src/api/duplicates.ts).
 * HearthShelf's backend removes the extra entries with its own service account,
 * after moving every listener's place and bookmarks onto the kept copy, so the
 * person tapping Clean up needs no "delete" permission: admins can always do it,
 * and an admin can give the job to anyone else (user permissions, HearthShelf).
 * Removal never touches the files: both entries share one folder on disk.
 *
 * Older servers have no such cleanup. There the library tools fall back to the
 * in-app one (LegacyDuplicateEntries), which runs as the signed-in admin and so
 * still needs their Delete permission.
 *
 * `libraryId` narrows the list to one library (the library tools page). The
 * cleanup itself always covers every library on the server.
 */
import { useCallback, useEffect, useState } from 'react'
import { View } from 'react-native'
import { cleanUpDuplicates, findLibraryDuplicates } from '@/api/duplicates'
import type { StoredGroup } from '@/api/duplicateIndex'
import { getMe, invalidateAllLibraryItemsCache, invalidateSeriesCache } from '@/api/abs'
import { editAccessFrom } from '@/api/itemEdit'
import {
  cleanUpHsDuplicates,
  getHsDuplicates,
  isNoServiceAccount,
  keptReasonText,
  type HsCleanupResult,
  type HsDuplicateGroup,
} from '@/api/hsDuplicates'
import { forgetItems } from '@/api/duplicateIndex'
import { currentServerId } from '@/api/session'
import { useAdminWrite } from '@/admin/useAdminWrite'
import { confirm } from '@/ui/confirm'
import { SettingsGroup, SettingsLabel, SettingsRow } from '@/ui/settingsControls'
import { showToast } from '@/ui/Toast'
import { refreshProgress } from '@/store/progress'

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

function titleList(titles: (string | undefined)[]): string {
  const named = titles.filter((t): t is string => !!t)
  if (named.length === 0) return ''
  const shown = named.slice(0, 3).join(', ')
  return named.length > 3 ? `${shown} and ${named.length - 3} more` : shown
}

type Mode =
  | { kind: 'loading' }
  | { kind: 'failed' }
  | { kind: 'server'; groups: HsDuplicateGroup[] }
  | { kind: 'legacy' }
  /** The server has no service account, and the in-app cleanup is not possible. */
  | { kind: 'unavailable' }
  /** A server too old for the HearthShelf cleanup, outside the library tools. */
  | { kind: 'outdated' }
  | { kind: 'denied' }

const UNAVAILABLE_TEXT =
  "Cleaning up needs HearthShelf's service account, which comes with the all-in-one server image. Ask whoever runs your server to set one up."

export function DuplicateEntries({ libraryId }: { libraryId?: string }) {
  const [mode, setMode] = useState<Mode>({ kind: 'loading' })
  const [result, setResult] = useState<HsCleanupResult | null>(null)
  const { run, busy } = useAdminWrite()

  const load = useCallback(() => {
    setMode({ kind: 'loading' })
    void (async () => {
      try {
        const state = await getHsDuplicates(true)
        if (!state) {
          setMode(libraryId ? { kind: 'legacy' } : { kind: 'outdated' })
          return
        }
        if (!state.canCleanUp) {
          setMode({ kind: 'denied' })
          return
        }
        if (!state.available) {
          // Without the service account, an admin with Delete can still use the
          // old in-app cleanup on the library tools page.
          const canDelete = libraryId ? editAccessFrom(await getMe()).remove : false
          setMode(canDelete ? { kind: 'legacy' } : { kind: 'unavailable' })
          return
        }
        setMode({ kind: 'server', groups: state.groups })
      } catch {
        setMode({ kind: 'failed' })
      }
    })()
  }, [libraryId])

  useEffect(() => {
    load()
  }, [load])

  if (mode.kind === 'legacy' && libraryId) return <LegacyDuplicateEntries libraryId={libraryId} />

  const allGroups = mode.kind === 'server' ? mode.groups : []
  const groups = libraryId ? allGroups.filter((g) => g.libraryId === libraryId) : allGroups
  const extra = groups.reduce((n, g) => n + g.duplicates.length, 0)
  const elsewhere = allGroups.length - groups.length

  async function cleanUp() {
    if (allGroups.length === 0) return
    const ok = await confirm({
      title: 'Clean up duplicate entries?',
      message: `${plural(allGroups.length, 'book is', 'books are')} listed twice on this server. Clean up keeps one entry per book and moves everyone's place and bookmarks to it. The book files stay exactly where they are.`,
      confirmLabel: 'Clean up',
      destructive: false,
    })
    if (!ok) return
    await run(
      async () => {
        let res: HsCleanupResult
        try {
          res = await cleanUpHsDuplicates()
        } catch (e) {
          if (isNoServiceAccount(e)) {
            setMode({ kind: 'unavailable' })
            return
          }
          throw e
        }
        setResult(res)
        afterCleanup(allGroups, res)
        showToast(summary(res))
      },
      { failed: "Couldn't clean up the duplicate entries.", reload: load },
    )
  }

  let title = 'Checking for duplicate entries...'
  let desc: string | undefined
  let onPress: (() => void) | undefined
  switch (mode.kind) {
    case 'failed':
      title = "Couldn't check for duplicate entries"
      desc = 'Tap to try again.'
      onPress = load
      break
    case 'unavailable':
      title = "Duplicate cleanup isn't set up"
      desc = UNAVAILABLE_TEXT
      break
    case 'outdated':
      title = "Your server can't clean up duplicates yet"
      desc = 'Update HearthShelf on your server to use this.'
      break
    case 'denied':
      title = 'Duplicate cleanup is off for your account'
      desc = 'Ask your server admin to turn on "Clean up duplicate books" for you.'
      break
    case 'server':
      if (groups.length === 0) {
        title = 'No duplicate entries'
        desc =
          elsewhere > 0
            ? `Every book in this library is listed once. ${plural(elsewhere, 'book', 'books')} in other libraries ${elsewhere === 1 ? 'is' : 'are'} listed twice: tap to clean up.`
            : libraryId
              ? 'Every book in this library is listed once.'
              : 'Every book on this server is listed once.'
        if (elsewhere > 0) onPress = () => void cleanUp()
      } else {
        title = 'Duplicate entries found'
        desc = `${plural(groups.length, 'book is', 'books are')} listed twice (${plural(extra, 'extra entry', 'extra entries')}): ${titleList(groups.map((g) => g.keeper.title))}. Tap to clean up. Everyone keeps their place, and files are not touched.`
        onPress = () => void cleanUp()
      }
      break
    default:
      break
  }

  return (
    <View>
      <SettingsGroup>
        <SettingsRow
          icon="content-copy"
          title={title}
          desc={desc}
          onPress={busy ? undefined : onPress}
          last
        />
      </SettingsGroup>
      {result ? <CleanupReport result={result} /> : null}
    </View>
  )
}

function summary(res: HsCleanupResult): string {
  const parts: string[] = []
  if (res.removed) parts.push(`Removed ${plural(res.removed, 'extra entry', 'extra entries')}.`)
  if (res.movedPlaces) parts.push(`Moved ${plural(res.movedPlaces, 'place', 'places')}.`)
  if (res.kept.length) parts.push(`Left ${plural(res.kept.length, 'entry', 'entries')} for now.`)
  if (res.failed.length)
    parts.push(`${plural(res.failed.length, 'entry', 'entries')} couldn't be removed.`)
  return parts.join(' ') || 'Nothing to clean up.'
}

/** Forget removed entries locally so lists stop hiding or showing them. */
function afterCleanup(groups: HsDuplicateGroup[], res: HsCleanupResult): void {
  const serverId = currentServerId()
  const notRemoved = new Set([...res.kept, ...res.failed].map((e) => e.id))
  const removed = groups
    .flatMap((g) => g.duplicates.map((d) => d.id))
    .filter((id) => !notRemoved.has(id))
  if (serverId && removed.length) forgetItems(serverId, removed)
  if (res.removed) {
    invalidateAllLibraryItemsCache()
    invalidateSeriesCache()
  }
  if (res.movedPlaces || res.movedBookmarks) void refreshProgress().catch(() => undefined)
}

function CleanupReport({ result }: { result: HsCleanupResult }) {
  const moved: string[] = []
  if (result.movedPlaces) moved.push(plural(result.movedPlaces, 'place', 'places'))
  if (result.movedBookmarks) moved.push(plural(result.movedBookmarks, 'bookmark', 'bookmarks'))
  const rows: {
    key: string
    icon: 'check-circle' | 'sync' | 'info' | 'error'
    title: string
    desc?: string
  }[] = [
    {
      key: 'removed',
      icon: 'check-circle',
      title: result.removed
        ? `Removed ${plural(result.removed, 'extra entry', 'extra entries')}`
        : 'Nothing was removed',
    },
  ]
  if (moved.length) {
    rows.push({
      key: 'moved',
      icon: 'sync',
      title: `Moved ${moved.join(' and ')}`,
      desc: 'Listeners pick up where they left off on the kept copy.',
    })
  }
  for (const k of result.kept) {
    rows.push({
      key: `kept-${k.id}`,
      icon: 'info',
      title: `Kept: ${k.title}`,
      desc: keptReasonText(k.reason),
    })
  }
  for (const f of result.failed) {
    rows.push({
      key: `failed-${f.id}`,
      icon: 'error',
      title: `Not removed: ${f.title}`,
      desc: f.reason,
    })
  }
  return (
    <View>
      <SettingsLabel>Last cleanup</SettingsLabel>
      <SettingsGroup>
        {rows.map((r, i) => (
          <SettingsRow
            key={r.key}
            icon={r.icon}
            title={r.title}
            desc={r.desc}
            last={i === rows.length - 1}
          />
        ))}
      </SettingsGroup>
    </View>
  )
}

/**
 * The in-app cleanup for servers without HearthShelf's: moves the admin's own
 * place onto the kept copy, checks that no other listener's place exists only on
 * an entry being removed, and removes the rest as the signed-in admin.
 */
function LegacyDuplicateEntries({ libraryId }: { libraryId: string }) {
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
        const res = await cleanUpDuplicates(libraryId)
        const parts: string[] = []
        if (res.removed)
          parts.push(`Removed ${plural(res.removed, 'extra entry', 'extra entries')}.`)
        if (res.kept.length)
          parts.push(
            `Left ${plural(res.kept.length, 'entry', 'entries')} for now: someone's place is only on ${res.kept.length === 1 ? 'it' : 'them'}. It moves over the next time they open the app - then clean up again.`,
          )
        if (res.failed) parts.push(`${plural(res.failed, 'entry', 'entries')} couldn't be removed.`)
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
    desc = `${plural(groups.length, 'book is', 'books are')} listed twice (${plural(extra, 'extra entry', 'extra entries')}): ${titleList(groups.map((g) => g.keeper.title || g.duplicates[0]?.title))}. Tap to clean up. Files are not touched.`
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
