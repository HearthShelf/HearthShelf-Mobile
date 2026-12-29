/**
 * Book detail, phone-first. Sections render in ONE fixed order every time -
 * Hero, Status, CTA, Chapters, Series, About, Community, Notes, Club - so the
 * page reads the same for an in-progress, not-started, or finished book and you
 * build muscle memory (D-CONSIST). Only the CTA LABEL adapts to state (Resume /
 * Start listening / Listen again); the layout does not move under you.
 *
 * Everything visible is a real affordance backed by ABS data or an OS feature:
 * finished toggle (PATCH /api/me/progress), add-to-list, bookmarks (jump/
 * delete), share (OS sheet), download (browser), previous sessions, cover zoom.
 * No ratings-less star rows, no dead taps. Rating renders only when the server
 * has one.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Pressable, ScrollView, Share, StyleSheet, useWindowDimensions, View } from 'react-native'
import { BottomSheetScrollView } from '@gorhom/bottom-sheet'
import { useLocalSearchParams, useRouter } from 'expo-router'
import type {
  ABSBookmark,
  ABSChapter,
  ABSDeviceInfo,
  ABSLibraryItemDetail,
  ABSListeningSession,
  ABSMediaProgress,
  ABSSeries,
} from '@hearthshelf/core'
import type { HSFinishedByUser, HSListeningNowUser } from '@hearthshelf/core'
import { coverHue, formatDuration, formatTimestamp, stripHtml } from '@hearthshelf/core'
import {
  ABSRequestError,
  avatarUrl,
  coverUrl,
  deleteListeningSession,
  getItemDetail,
  getLibrarySeries,
  getMe,
  updateListeningSession,
} from '@/api/abs'
import { recentSessionsFor } from '@/player/sessionCache'
import { breadcrumb } from '@/lib/crashLog'
import { getFinishedBy, getListeningNow } from '@/api/social'
import { QuestGiverAssessment } from '@/ui/questgiver/QuestGiverAssessment'
import { qgBookTarget } from '@hearthshelf/core'
import { getNotes } from '@/api/notes'
import { NotesSheet } from '@/social/NotesSheet'
import { ClubCard } from '@/social/ClubCard'
import {
  getProgressState,
  subscribeProgress,
  refreshProgress,
  markItemsFinished,
  resetItemProgress,
} from '@/store/progress'
import { dismiss as dismissEntity } from '@/store/dismissals'
import { finishDatePrompt } from '@/ui/FinishDatePrompt'
import { choose, confirm } from '@/ui/confirm'
import { RemovedFromServerNotice } from '@/ui/RemovedFromServerNotice'
import { showToast } from '@/ui/Toast'
import { ShareBookSheet, type ShareBookHandle } from '@/ui/ShareBookSheet'
import {
  getDownloadsState,
  subscribeDownloads,
  downloadItem,
  cancelDownload,
  deleteDownload,
  downloadFor,
} from '@/player/downloads'
import { offlineDetailFor } from '@/player/offlineCatalog'
import {
  editAccessFrom,
  hasAnyEditAccess,
  NO_EDIT_ACCESS,
  removeItemFromLibrary,
  rescanItem,
  type EditAccess,
} from '@/api/itemEdit'
import { adminWriteMessage } from '@/api/admin/errors'
import {
  getLibraryEditVersion,
  notifyLibraryChanged,
  subscribeLibraryEdits,
} from '@/store/libraryEdits'
import { isOfflineMode } from '@/player/syncState'
import { QUEUED_MESSAGE } from '@/player/pendingActions'
import {
  getPendingSessionState,
  subscribePendingSessions,
  pendingSessionsFor,
} from '@/player/pendingProgress'
import { mergeBookmarks, removeBookmarkPending } from '@/player/pendingBookmarks'
import { requestSeek } from '@/player/store'
import { playItemById } from '@/player/playback'
import { resolveOpenId } from '@/player/duplicateResolve'
import { duplicateGroupOf, duplicatesVersion, subscribeDuplicates } from '@/api/duplicateIndex'
import { probeLibrary } from '@/api/duplicates'
import { getMeType } from '@/api/me'
import { getCleanupAccess, type CleanupAccess } from '@/api/hsDuplicates'
import { currentServerId } from '@/api/session'
import { AddToListSheet } from '@/player/AddToListSheet'
import type { SheetHandle } from '@/player/sheets'
import {
  AppText,
  Avatar,
  Chip,
  Cover,
  IconButton,
  PrimaryButton,
  Screen,
  Sheet,
  Touchable,
  type SheetRef,
  icons,
} from '@/ui/primitives'
import { ErrorState, Skeleton, SkeletonRow } from '@/ui/states'
import { useIsOffline } from '@/api/useIsOffline'
import { useConnection } from '@/api/ConnectionProvider'
import { Icon } from '@/ui/icons'
import { READ_ALONG_GOLD } from '@hearthshelf/core'
import { useFollowsAudio } from '@/store/readAlongBooks'
import { DeviceKindIcon } from '@/ui/DeviceKindIcon'
import { useSheetBackHandler } from '@/ui/useBackHandler'
import { AppTabBar, tabFromParam, useGoToTab } from '@/ui/AppTabBar'
import { CoverGlow } from '@/ui/CoverGlow'
import { CoverLightbox } from '@/ui/CoverLightbox'
import { EmberBurst } from '@/ui/EmberBurst'
import { Toast, useToast } from '@/ui/Toast'
import { haptics } from '@/ui/haptics'
import { radius, spacing, type Palette } from '@/ui/theme'
import { useMiniPlayerInset } from '@/ui/useContentInset'
import { adaptiveContentMaxWidth } from '@/ui/responsive'
import { useColors } from '@/ui/ThemeProvider'

const CHAPTER_PREVIEW_COUNT = 4
const DESCRIPTION_CLAMP_LINES = 6

function formatBytes(bytes: number): string {
  if (!bytes) return ''
  const mb = bytes / (1024 * 1024)
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`
}

type SectionKey =
  | 'status'
  | 'cta'
  | 'about'
  | 'fit'
  | 'finishedBy'
  | 'listeningNow'
  | 'notes'
  | 'club'
  | 'series'
  | 'chapters'

export default function ItemDetailScreen() {
  const router = useRouter()
  // Hardware back closes an open sheet first; only with none open does it pop
  // the route (dismiss() returns false, letting the default back proceed).
  useSheetBackHandler()
  const colors = useColors()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const { id, from } = useLocalSearchParams<{ id: string; from?: string }>()
  const followsAudio = useFollowsAudio(id)
  const active = tabFromParam(from, 'library')
  const { message, show } = useToast()
  const miniInset = useMiniPlayerInset()
  const { width: winWidth } = useWindowDimensions()
  const contentMaxWidth = adaptiveContentMaxWidth(winWidth)

  const [detail, setDetail] = useState<ABSLibraryItemDetail | null>(null)
  // Progress comes from the shared store, so mark-finished anywhere (here, a
  // long-press sheet, the series page) updates this screen immediately.
  const progressById = useSyncExternalStore(subscribeProgress, getProgressState).byId
  const progress: ABSMediaProgress | null = (id && progressById.get(id)) || null
  const download = useSyncExternalStore(subscribeDownloads, getDownloadsState).byId.get(id ?? '')
  const [bookmarks, setBookmarks] = useState<ABSBookmark[]>([])
  const [series, setSeries] = useState<ABSSeries | null>(null)
  const [finishedBy, setFinishedBy] = useState<HSFinishedByUser[]>([])
  const [listeningNow, setListeningNow] = useState<HSListeningNowUser[]>([])
  const [error, setError] = useState<string | null>(null)
  // True when the detail was rebuilt from the downloaded copy because the server
  // was unreachable - server-only extras (notes, who's listening, description)
  // are absent, so we show a chip explaining the trimmed page.
  const [offline, setOffline] = useState(false)
  // App-wide offline mode, live: a page opened from the local copy reloads from
  // the server once the connection comes back.
  const appOffline = useIsOffline()
  const { retry: retryConnection } = useConnection()
  const [reloadKey, setReloadKey] = useState(0)
  // What this account may change about the book (edit, cover, remove, rescan).
  // Read from the same /api/me answer the progress refresh already fetches.
  const [editAccess, setEditAccess] = useState<EditAccess>(NO_EDIT_ACCESS)
  // A change made on one of the edit screens reloads this page on the way back.
  const libraryEditVersion = useSyncExternalStore(subscribeLibraryEdits, getLibraryEditVersion)
  const seenEditVersion = useRef(libraryEditVersion)
  useEffect(() => {
    if (seenEditVersion.current === libraryEditVersion) return
    seenEditVersion.current = libraryEditVersion
    setReloadKey((k) => k + 1)
  }, [libraryEditVersion])
  const wasAppOffline = useRef(appOffline)
  useEffect(() => {
    if (wasAppOffline.current && !appOffline && (offline || error)) setReloadKey((k) => k + 1)
    wasAppOffline.current = appOffline
  }, [appOffline, offline, error])
  // Either the page came from the local copy or the app knows the server is gone:
  // server-only actions would just wait out a timeout and fail.
  const serverDown = offline || appOffline
  const [zoomed, setZoomed] = useState(false)
  // Increments each time the book is marked finished, firing the ember burst.
  const [finishBurst, setFinishBurst] = useState(0)

  // This screen is pushed above the tab navigator, so it renders its own copy
  // of the tab bar (see player.tsx) rather than inheriting the tabs layout's.
  //
  // MUST stay above the `if (error)` / `if (!detail)` early returns below. It
  // used to sit further down, next to its first use, which made it a CONDITIONAL
  // hook: the skeleton render returned early and never called it, then the
  // loaded render did - so the hook count grew between renders and React threw
  // "Rendered more hooks than during the previous render", unmounting the screen.
  // Every book open goes skeleton -> loaded, so this fired every single time.
  const goToTab = useGoToTab()

  // The server can record one book twice. Opening the extra entry (an old link,
  // Continue Listening, a download) lands on the copy we keep instead.
  const duplicatesSeen = useSyncExternalStore(subscribeDuplicates, duplicatesVersion)
  useEffect(() => {
    if (!id) return
    const target = resolveOpenId(id)
    if (target !== id) router.replace(`/item/${target}${from ? `?from=${from}` : ''}`)
  }, [id, from, duplicatesSeen, router])
  const duplicateGroup = useMemo(
    () => (id && duplicatesSeen >= 0 ? duplicateGroupOf(currentServerId(), id) : null),
    [id, duplicatesSeen],
  )
  // Who may clean this up is only worth asking once the book is known to be listed
  // twice. Null until the server answers.
  const [cleanupAccess, setCleanupAccess] = useState<CleanupAccess | null>(null)
  const hasDuplicateGroup = duplicateGroup !== null
  useEffect(() => {
    if (!hasDuplicateGroup) return
    let cancelled = false
    getCleanupAccess()
      .then((a) => {
        if (!cancelled) setCleanupAccess(a)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [hasDuplicateGroup])
  // The server's own cleanup needs only HearthShelf's permission. On an older
  // server the in-app cleanup still needs an admin with Delete.
  const isAdminAccount = getMeType() === 'admin' || getMeType() === 'root'
  const canCleanDuplicate =
    cleanupAccess === 'hs' || (cleanupAccess === 'legacy' && isAdminAccount && editAccess.remove)

  const chaptersSheetRef = useRef<SheetRef>(null)
  const shareSheetRef = useRef<ShareBookHandle>(null)
  const overflowSheetRef = useRef<SheetRef>(null)
  const manageSheetRef = useRef<SheetRef>(null)
  const bookmarksSheetRef = useRef<SheetRef>(null)
  const sessionsSheetRef = useRef<SheetRef>(null)
  const addToListRef = useRef<SheetHandle>(null)
  const notesSheetRef = useRef<SheetHandle>(null)

  useEffect(() => {
    if (!id) return
    let cancelled = false
    setError(null)
    void (async () => {
      let d: ABSLibraryItemDetail
      try {
        // In offline mode the server is known-unreachable, so don't spend the
        // request's timeout finding that out - the page would sit blank until it
        // gave up. Jump to the same local rebuild the catch block does.
        if (isOfflineMode()) throw new Error('offline_mode')
        d = await getItemDetail(id)
      } catch (e) {
        // Offline (or the server is unreachable): rebuild the detail from the
        // downloaded book's own cached metadata + audio, so a downloaded book
        // still opens and plays. Only the server-only extras (who's listening,
        // notes, description) are missing.
        const dl = downloadFor(id)
        const offlineDetail = dl
          ? offlineDetailFor(id, {
              duration: dl.duration,
              chapters: dl.chapters,
              tracks: dl.tracks,
            })
          : null
        if (!cancelled) {
          if (offlineDetail) {
            setDetail(offlineDetail)
            setOffline(true)
          } else if (isOfflineMode()) {
            setError('offline')
          } else if (e instanceof ABSRequestError && e.status === 404) {
            setError('missing')
          } else {
            // Never show the raw reason string (abs_request_unreachable ...).
            setError('unreachable')
          }
        }
        return
      }
      try {
        if (cancelled) return
        setDetail(d)
        setOffline(false)
        // A copy the server can no longer find may be the extra entry of a book
        // recorded twice; look for the one at the same place so we can switch.
        if (d.isMissing || d.isInvalid) void probeLibrary(d.libraryId).catch(() => undefined)

        // Progress + bookmarks ride the same /api/me call; both are best-effort.
        // Merge pending local writes over the server list so a bookmark added
        // offline shows up and one deleted offline doesn't spring back.
        refreshProgress()
          .then((me) => {
            if (cancelled) return
            setBookmarks(mergeBookmarks(me.bookmarks ?? [], id))
            setEditAccess(editAccessFrom(me))
          })
          .catch(() => undefined)

        const seriesRef = d.media.metadata.series?.[0]
        if (seriesRef) {
          getLibrarySeries(d.libraryId)
            .then((all) => {
              if (cancelled) return
              setSeries(all.find((s) => s.id === seriesRef.id) ?? null)
            })
            .catch(() => setSeries(null))
        }

        // Best-effort; hides itself when unavailable (older server, no ABS db).
        getFinishedBy(id)
          .then((res) => {
            if (cancelled) return
            setFinishedBy(res.available ? res.users : [])
          })
          .catch(() => setFinishedBy([]))

        // Who's listening recently; hidden when unavailable or nobody's sharing.
        getListeningNow(id)
          .then((res) => {
            if (cancelled) return
            setListeningNow(res.available ? res.users : [])
          })
          .catch(() => setListeningNow([]))
      } catch {
        if (!cancelled) setError('unreachable')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [id, reloadKey])

  if (error) {
    const tryAgain = () => {
      if (appOffline) retryConnection()
      else setReloadKey((k) => k + 1)
    }
    return (
      <Screen>
        <Header onBack={() => router.back()} />
        {error === 'missing' ? (
          <ErrorState
            title="Book not found"
            message="This book isn't on your server anymore."
            retryLabel="Go back"
            onRetry={() => router.back()}
          />
        ) : (
          <ErrorState
            title={error === 'offline' ? "You're offline" : "Couldn't reach your server"}
            message={
              error === 'offline'
                ? "This book isn't downloaded, so it can't open right now. Downloaded books still open and play."
                : 'Check your connection and try again.'
            }
            onRetry={tryAgain}
          />
        )}
      </Screen>
    )
  }

  if (!detail) {
    return (
      <Screen>
        <Header onBack={() => router.back()} />
        <DetailSkeleton />
      </Screen>
    )
  }

  const meta = detail.media.metadata
  const chapters = detail.media.chapters ?? []
  // The detail media shape omits the flat `duration`; derive it from the last
  // chapter's end (full-book absolute seconds), falling back to summed audio
  // file durations for single-file books with no chapter markers.
  const duration =
    chapters.length > 0
      ? chapters[chapters.length - 1].end
      : detail.media.audioFiles.reduce((s, f) => s + f.duration, 0)
  const description = meta.description ? stripHtml(meta.description) : ''
  const title = meta.title || 'Untitled'
  const hue = coverHue(detail.id)
  // The detail endpoint omits the flattened authorName/narratorName the list
  // shape carries; it exposes authors[]/narrators[] instead.
  const authorName = meta.authors?.map((a) => a.name).join(', ') || meta.authorName || ''
  const narratorName = meta.narrators?.join(', ') || meta.narratorName || ''

  // The expanded detail carries the ebook as `ebookFile`; the minified list
  // shape uses the flat `ebookFormat`. Either presence means the book is
  // readable, so offer the reader alongside the audio CTA.
  const hasEbook = Boolean(detail.media.ebookFile || detail.media.ebookFormat)

  const isFinished = progress?.isFinished ?? false
  const isInProgress = !isFinished && (progress?.progress ?? 0) > 0
  const currentTime = isInProgress ? (progress?.currentTime ?? 0) : 0
  const currentChapterIndex = isInProgress
    ? chapters.findIndex((c) => currentTime >= c.start && currentTime < c.end)
    : -1

  // No "· Ch. N" suffix on Resume: books with prologues make the marker ordinal
  // disagree with the chapter's own title, and the pinned chapter row right
  // below already names where you are.
  const ctaLabel = isFinished ? 'Listen again' : isInProgress ? 'Resume' : 'Start listening'

  // Streaming needs the server; a downloaded copy plays anywhere.
  const cantStream = serverDown && download?.status !== 'done'

  const play = async () => {
    if (cantStream) {
      show("You're offline - download this book to play it without a connection")
      return
    }
    haptics.transport()
    // playItemById resolves the resume position itself (play session, else the
    // saved media-progress spot), so no manual seek here.
    try {
      await playItemById(detail.id)
    } catch {
      show("Couldn't start this book. Check your connection and try again.")
      return
    }
    router.push('/player')
  }

  const playFrom = async (startSec: number) => {
    if (cantStream) {
      show("You're offline - download this book to play it without a connection")
      return
    }
    haptics.transport()
    try {
      await playItemById(detail.id)
    } catch {
      show("Couldn't start this book. Check your connection and try again.")
      return
    }
    requestSeek(startSec)
    chaptersSheetRef.current?.dismiss()
    bookmarksSheetRef.current?.dismiss()
    sessionsSheetRef.current?.dismiss()
    router.push('/player')
  }

  // Re-stamp an already-finished book's completion date. Reached only from the
  // finish toast's "Edit date" action - never a mandatory interstitial.
  const editFinishDate = async () => {
    const choice = await finishDatePrompt({ count: 1 })
    if (!choice) return
    try {
      const outcome = await markItemsFinished(
        [{ id: detail.id, duration }],
        true,
        choice.finishedAt ?? undefined,
      )
      show(outcome === 'queued' ? QUEUED_MESSAGE : 'Finish date updated')
    } catch {
      show('Could not update the date')
    }
  }

  const toggleFinished = async () => {
    const next = !isFinished
    try {
      // D-FINISH: finishing is ONE tap. Mark it now (server stamps "now"); the
      // date is editable afterward from the toast, not a blocking prompt.
      // Offline it is saved on the phone and sent once the connection is back.
      const outcome = await markItemsFinished([{ id: detail.id, duration }], next)
      const queued = outcome === 'queued'
      if (next) {
        haptics.success()
        setFinishBurst((b) => b + 1)
        showToast(queued ? `Finished. ${QUEUED_MESSAGE}` : 'Finished', {
          actions: [
            { label: 'Edit date', onPress: () => void editFinishDate() },
            { label: 'Undo', onPress: () => void markItemsFinished([{ id: detail.id }], false) },
          ],
        })
      } else {
        showToast(queued ? `Back in progress. ${QUEUED_MESSAGE}` : 'Back in progress', {
          action: {
            label: 'Undo',
            onPress: () => void markItemsFinished([{ id: detail.id, duration }], true),
          },
        })
      }
    } catch {
      show('Could not update')
    }
  }

  // Reset this book to the start (overflow action). Reversible-but-heavy, so it
  // confirms first, then reports through a toast.
  const resetProgress = async () => {
    overflowSheetRef.current?.dismiss()
    const ok = await confirm({
      title: 'Reset progress',
      message: `Start "${title}" over from the beginning?`,
      confirmLabel: 'Reset',
    })
    if (!ok) return
    try {
      const outcome = await resetItemProgress(detail.id)
      show(outcome === 'queued' ? `Progress reset. ${QUEUED_MESSAGE}` : 'Progress reset')
    } catch {
      show('Could not reset progress')
    }
  }

  // Hide this book (or its series) from Auto queue + Continue shelves. Reversible
  // via the Undo toast.
  const hideBook = async () => {
    overflowSheetRef.current?.dismiss()
    const seriesRef = series
    const useSeries = Boolean(seriesRef)
    const kind: 'series' | 'item' = useSeries ? 'series' : 'item'
    const entityId = useSeries ? seriesRef!.id : detail.id
    const label = useSeries ? seriesRef!.name : title
    try {
      const outcome = await dismissEntity(kind, entityId, label)
      showToast(outcome === 'queued' ? `Hid "${label}". ${QUEUED_MESSAGE}` : `Hid "${label}"`, {
        action: {
          label: 'Undo',
          onPress: () => {
            void import('@/store/dismissals').then((m) => m.restore(kind, entityId))
          },
        },
      })
    } catch {
      show('Could not hide that')
    }
  }

  const removeBookmark = async (b: ABSBookmark) => {
    haptics.warn()
    setBookmarks((list) => list.filter((x) => x.time !== b.time))
    // Write-ahead through the pending store: an offline delete is tombstoned and
    // replayed on reconnect, so it stays deleted instead of springing back on
    // the next /api/me refresh.
    const confirmed = await removeBookmarkPending(detail.id, b.time)
    if (!confirmed) show('Bookmark removed (will sync)')
  }

  const shareBook = () => {
    overflowSheetRef.current?.dismiss()
    // Opens the share sheet rather than firing the OS one: the link has to be
    // minted first, and whether to include the current position is a choice the
    // sharer has to make before it exists. The old behaviour here sent a bare
    // title string, which gave the recipient no way to open the book.
    shareSheetRef.current?.present({
      title,
      author: authorName,
      narrator: narratorName,
      asin: meta.asin ?? null,
      series: meta.series?.[0]?.name ?? null,
      // Deliberately NOT the local cover URL: it points at the self-hosted
      // server, which a stranger cannot reach. The landing page falls back to a
      // placeholder, which is better than a broken image and leaks nothing.
      coverUrl: null,
      duration,
      progressSec: currentTime,
      chapters,
    })
  }

  const downloadBook = () => {
    if (download?.status === 'done') {
      void deleteDownload(detail.id)
      show('Download removed')
    } else if (download?.status === 'downloading' || download?.status === 'queued') {
      void cancelDownload(detail.id)
      show('Download cancelled')
    } else if (serverDown) {
      show("You're offline - downloads start when you're back online")
    } else {
      void downloadItem(detail.id, title, authorName)
      show('Downloading for offline')
    }
  }

  // ---- Fixing the book on the server (edit, match, cover, rescan, remove) ----
  // These need the server and the right ABS permission; the menu only lists the
  // ones this account has, and each screen checks again on open.

  const openManage = () => {
    if (serverDown) {
      overflowSheetRef.current?.dismiss()
      show("You're offline - fix this book when you're back online")
      return
    }
    manageSheetRef.current?.present()
  }

  const openEditor = (screen: 'edit' | 'match' | 'cover') => {
    manageSheetRef.current?.dismiss()
    overflowSheetRef.current?.dismiss()
    router.push(`/item/${detail.id}/${screen}`)
  }

  const rescan = async () => {
    manageSheetRef.current?.dismiss()
    overflowSheetRef.current?.dismiss()
    show('Rescanning this book...')
    try {
      const result = await rescanItem(detail.id)
      if (result === 'REMOVED') {
        notifyLibraryChanged()
        show("The server couldn't find this book's files, so it's marked missing")
      } else if (result === 'UPDATED') {
        notifyLibraryChanged()
        show('Rescanned - the book was updated')
      } else {
        show('Rescanned - nothing changed')
      }
    } catch (e) {
      show(adminWriteMessage(e, "Couldn't rescan this book."))
    }
  }

  const removeFromLibrary = async () => {
    manageSheetRef.current?.dismiss()
    overflowSheetRef.current?.dismiss()
    // A missing book has no files left to delete, same as the web app.
    const missing = Boolean(detail.isMissing || detail.isInvalid)
    const downloaded = download?.status === 'done'
    const choice = await choose<'keep' | 'delete'>({
      title: `Remove "${title}"?`,
      message: [
        "It will disappear from the library for everyone on this server, and everyone's listening progress for it is lost.",
        missing
          ? null
          : '"Remove" keeps its files on the server, so a scan can add it back. "Remove and delete files" erases them for good.',
        downloaded ? 'The copy downloaded to this phone is removed too.' : null,
      ]
        .filter(Boolean)
        .join('\n\n'),
      options: missing
        ? [{ value: 'keep', label: 'Remove', destructive: true }]
        : [
            { value: 'keep', label: 'Remove' },
            { value: 'delete', label: 'Remove and delete files', destructive: true },
          ],
    })
    if (!choice) return
    if (choice === 'delete') {
      const sure = await confirm({
        title: 'Delete the files for good?',
        message: `The audio and other files for "${title}" will be erased from the server. This can't be undone.`,
        confirmLabel: 'Delete files',
      })
      if (!sure) return
    }
    try {
      await removeItemFromLibrary(detail.id, choice === 'delete' && !missing)
    } catch (e) {
      show(adminWriteMessage(e, "Couldn't remove this book."))
      return
    }
    if (downloaded) void deleteDownload(detail.id)
    notifyLibraryChanged()
    showToast(`Removed "${title}"`)
    router.back()
  }

  const openAuthor = () => {
    const author = meta.authors?.[0]
    if (!author) return
    router.push(
      `/group/authors/${encodeURIComponent(author.id)}?libraryId=${encodeURIComponent(detail.libraryId)}&name=${encodeURIComponent(author.name)}&from=${active}`,
    )
  }

  const openNarrator = () => {
    if (!narratorName) return
    router.push(
      `/group/narrators/${encodeURIComponent(narratorName)}?libraryId=${encodeURIComponent(detail.libraryId)}&name=${encodeURIComponent(narratorName)}&from=${active}`,
    )
  }

  // ONE fixed section order regardless of listening state, so the screen reads
  // the same every time and you build muscle memory (D-CONSIST). Only the CTA
  // label adapts (Resume / Start / Listen again). Status renders as a no-op when
  // there's no progress, so its slot collapses cleanly for not-started books.
  // Community = who's listening now + who's finished it.
  const sectionOrder: SectionKey[] = [
    'status',
    'cta',
    'chapters',
    'series',
    'about',
    'fit',
    'listeningNow',
    'finishedBy',
    'notes',
    'club',
  ].filter(
    // A page built from the downloaded copy has no server to ask, so these would
    // only sit empty or offer actions that can't work.
    (k) => !(offline && (k === 'fit' || k === 'notes' || k === 'club')),
  ) as SectionKey[]

  const sections: Record<SectionKey, React.ReactNode> = {
    status: (
      <StatusCard
        key="status"
        isFinished={isFinished}
        progress={progress}
        duration={duration}
        chapterCount={chapters.length}
      />
    ),
    cta: (
      <View key="cta" style={styles.ctaRow}>
        <PrimaryButton label={ctaLabel} icon={icons.play} onPress={play} style={{ flex: 1 }} />
        <View style={styles.burstWrap}>
          <ActionSquare
            icon={isFinished ? icons.taskAlt : icons.check}
            label={isFinished ? 'Done' : 'Finish'}
            active={isFinished}
            onPress={toggleFinished}
            grow
          />
          {/* Embers rise off the button when the book is marked finished. */}
          <EmberBurst burst={finishBurst} colors={[colors.accent, colors.brandHearth]} />
        </View>
        {hasEbook && (
          <ActionSquare
            icon={icons.readAlong}
            iconColor={followsAudio ? READ_ALONG_GOLD : undefined}
            label={followsAudio ? 'Read along' : 'Read'}
            onPress={() => {
              haptics.select()
              router.push(`/item/${detail.id}/read`)
            }}
          />
        )}
        <ActionSquare
          icon={
            download?.status === 'done'
              ? icons.downloadDone
              : download?.status === 'downloading' || download?.status === 'queued'
                ? icons.close
                : icons.download
          }
          label={
            download?.status === 'done'
              ? 'Downloaded'
              : download?.status === 'downloading' || download?.status === 'queued'
                ? `${Math.round((download.progress ?? 0) * 100)}%`
                : download?.status === 'failed'
                  ? 'Resume download'
                  : formatBytes(detail.media.size) || 'Download'
          }
          active={download?.status === 'done'}
          onPress={downloadBook}
        />
      </View>
    ),
    fit: (
      <QuestGiverAssessment
        key="fit"
        libraryId={detail.libraryId}
        target={qgBookTarget(detail)}
        progressById={progressById}
      />
    ),
    about: (
      <AboutSection
        key="about"
        description={description}
        narratorName={narratorName}
        onNarrator={openNarrator}
      />
    ),
    finishedBy:
      finishedBy.length > 0 ? <FinishedBySection key="finishedBy" users={finishedBy} /> : null,
    listeningNow:
      listeningNow.length > 0 ? (
        <ListeningNowSection key="listeningNow" users={listeningNow} />
      ) : null,
    notes: <NotesSection key="notes" onOpen={() => notesSheetRef.current?.present()} />,
    club: <ClubCard key="club" libraryItemId={detail.id} onToast={show} from={active} />,
    series: series ? (
      <SeriesCard
        key="series"
        series={series}
        highlight={isFinished}
        onPress={() =>
          router.push(
            `/series/${encodeURIComponent(series.id)}?libraryId=${encodeURIComponent(detail.libraryId)}&from=${active}`,
          )
        }
      />
    ) : null,
    chapters:
      chapters.length > 0 ? (
        <ChaptersPreview
          key="chapters"
          chapters={chapters}
          currentChapterIndex={currentChapterIndex}
          currentTime={currentTime}
          isFinished={isFinished}
          isInProgress={isInProgress}
          onOpenAll={() => chaptersSheetRef.current?.present()}
          onPlayFrom={playFrom}
        />
      ) : null,
  }

  return (
    <Screen tabBar={<AppTabBar activeName={active} onPressTab={goToTab} />}>
      <View style={StyleSheet.absoluteFill}>
        <CoverGlow hue={hue} height={320} />
      </View>

      <Header
        onBack={() => router.back()}
        bookmarkCount={bookmarks.length}
        onBookmarks={() => bookmarksSheetRef.current?.present()}
        onOverflow={() => overflowSheetRef.current?.present()}
      />

      {/* Deliberately NOT an entering animation.
       *
       * This screen is pushed with the navigator's own `fade_from_bottom`
       * transition (app/_layout.tsx). Running a Reanimated `entering` on the
       * screen's own root at the same time makes Reanimated drive props through
       * NodesManager while react-native-screens is mid-transition, and if the
       * push is interrupted (a fast back, or re-tapping a book) the Fabric
       * surface is torn down under it:
       *   ScreensAnimation.applyTransformation
       *     -> ScreenFragment.dispatchTransitionProgressEvent
       *     -> NodesManager.performNonLayoutOperations
       *     -> RetryableMountingLayerException: Unable to find
       *        SurfaceMountingManager for tag [N]
       * The screen then renders as a blank white page with no JS error - the
       * "crashes without actually crashing" report (HS-MOBILEAPP-13).
       *
       * The screen transition already provides the fade, so this was redundant
       * as well as harmful. Related: the entering-animation frame-snapshot trap
       * that clipped Home shelf authors - per-item entrances on this screen are
       * fine, it is the SCREEN ROOT that must not animate itself. */}
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{
          paddingBottom: miniInset,
          // Book detail is a reading column, so on a tablet it centres at a
          // comfortable measure instead of stretching hero art and paragraphs
          // across 1024pt.
          alignSelf: 'center',
          maxWidth: contentMaxWidth,
          width: '100%',
        }}
        showsVerticalScrollIndicator={false}
      >
        {offline && (
          <View style={styles.offlineChip}>
            <Icon name={icons.cloudOff} size={14} color={colors.brandHearth} />
            <AppText variant="caption" color={colors.textMuted}>
              Offline · showing your downloaded copy
            </AppText>
          </View>
        )}
        <RemovedFromServerNotice itemId={id} />
        {duplicateGroup && (canCleanDuplicate || editAccess.remove) && !offline && (
          <DuplicateNotice
            canClean={canCleanDuplicate}
            onClean={() =>
              router.push(
                cleanupAccess === 'hs'
                  ? '/settings/duplicates'
                  : `/settings/admin/libraries/${duplicateGroup.keeper.libraryId}/tools`,
              )
            }
          />
        )}
        <Hero
          detail={detail}
          title={title}
          authorName={authorName}
          hue={hue}
          duration={duration}
          chapterCount={chapters.length}
          onZoom={() => setZoomed(true)}
          onAuthor={meta.authors?.[0] ? openAuthor : undefined}
        />
        {sectionOrder.map((k) => sections[k])}
      </ScrollView>

      {/* Pushed above the tabs navigator, so it renders its own copy of the bar
          (see player.tsx) rather than inheriting the tabs layout's. */}

      <ShareBookSheet ref={shareSheetRef} onError={(m) => showToast(m)} />
      <Sheet ref={chaptersSheetRef} title="Chapters" snapPoints={['70%']}>
        <BottomSheetScrollView contentContainerStyle={{ paddingBottom: spacing.xxl }}>
          {chapters.map((c, i) => (
            <ChapterRow
              key={c.id ?? i}
              chapter={c}
              index={i}
              current={i === currentChapterIndex}
              finished={isFinished || (isInProgress && c.end <= currentTime)}
              currentTime={currentTime}
              onPress={() => void playFrom(i === currentChapterIndex ? currentTime : c.start)}
            />
          ))}
        </BottomSheetScrollView>
      </Sheet>

      <Sheet ref={overflowSheetRef} title={title}>
        <SheetRow icon={icons.share} label="Share" onPress={() => void shareBook()} />
        <SheetRow
          icon={icons.addList}
          label="Add to queue, collection, or playlist"
          onPress={() => {
            overflowSheetRef.current?.dismiss()
            if (serverDown) {
              show("You're offline - add it to a list when you're back online")
              return
            }
            addToListRef.current?.present()
          }}
        />
        <SheetRow
          icon={icons.recent}
          label="Recent Listens"
          onPress={() => {
            overflowSheetRef.current?.dismiss()
            sessionsSheetRef.current?.present()
          }}
        />
        {(isInProgress || isFinished) && (
          <SheetRow
            icon={icons.replay}
            label="Reset progress"
            destructive
            onPress={() => void resetProgress()}
          />
        )}
        <SheetRow
          icon={icons.hidden}
          label={series ? 'Not right now (hide series)' : 'Not right now (hide book)'}
          destructive
          onPress={() => void hideBook()}
        />
        {hasAnyEditAccess(editAccess) && !offline && (
          <SheetRow icon={icons.edit} label="Edit or fix this book" onPress={openManage} />
        )}
        <FileInfoLine detail={detail} />
      </Sheet>

      <Sheet
        ref={manageSheetRef}
        kicker="Fix this book"
        title={title}
        subtitle="Changes are saved on your server, for everyone who uses it."
        stackBehavior="push"
      >
        {editAccess.edit && (
          <SheetRow icon={icons.edit} label="Edit details" onPress={() => openEditor('edit')} />
        )}
        {editAccess.edit && (
          <SheetRow
            icon={icons.sparkle}
            label="Find better details"
            onPress={() => openEditor('match')}
          />
        )}
        {editAccess.cover && (
          <SheetRow icon={icons.image} label="Change cover" onPress={() => openEditor('cover')} />
        )}
        {editAccess.rescan && (
          <SheetRow icon={icons.scan} label="Rescan files" onPress={() => void rescan()} />
        )}
        {editAccess.remove && (
          <SheetRow
            icon={icons.delete}
            label="Remove from library"
            destructive
            onPress={() => void removeFromLibrary()}
          />
        )}
      </Sheet>

      <Sheet ref={bookmarksSheetRef} title="Bookmarks">
        {bookmarks.length === 0 ? (
          <AppText variant="meta" color={colors.textMuted} style={{ paddingVertical: spacing.lg }}>
            No bookmarks yet. Add them from the player.
          </AppText>
        ) : (
          bookmarks.map((b) => (
            <View key={b.time} style={styles.bookmarkRow}>
              <Touchable style={styles.bookmarkTap} onPress={() => void playFrom(b.time)}>
                <Icon name={icons.bookmarkFilled} size={20} color={colors.brandHearth} />
                <AppText variant="meta" numberOfLines={1} style={{ flex: 1 }}>
                  {b.title || 'Bookmark'}
                </AppText>
                <AppText variant="mono" color={colors.textMuted}>
                  {formatTimestamp(b.time)}
                </AppText>
              </Touchable>
              <IconButton
                accessibilityLabel="Close"
                name={icons.close}
                size={18}
                color={colors.textFaint}
                onPress={() => void removeBookmark(b)}
              />
            </View>
          ))
        )}
      </Sheet>

      <SessionsSheet ref={sessionsSheetRef} itemId={detail.id} onJump={playFrom} />

      <AddToListSheet
        ref={addToListRef}
        libraryId={detail.libraryId}
        libraryItemId={detail.id}
        queueEntries={[{ libraryItemId: detail.id, title, author: authorName }]}
        onAdded={show}
      />

      <NotesSheet
        ref={notesSheetRef}
        libraryItemId={detail.id}
        position={currentTime}
        finished={isFinished}
        onToast={show}
      />

      <CoverLightbox
        visible={zoomed}
        uri={coverUrl(detail.id)}
        title={title}
        author={authorName}
        hue={hue}
        onClose={() => setZoomed(false)}
      />

      <Toast message={message} />
    </Screen>
  )
}

// ---- Hero ----

function Hero({
  detail,
  title,
  authorName,
  hue,
  duration,
  chapterCount,
  onZoom,
  onAuthor,
}: {
  detail: ABSLibraryItemDetail
  title: string
  authorName: string
  hue: string
  duration: number
  chapterCount: number
  onZoom: () => void
  onAuthor?: () => void
}) {
  const colors = useColors()
  const styles = useStyles()
  const meta = detail.media.metadata
  const rating = meta.rating

  // One compact meta line instead of a stat-strip card: same facts, less chrome.
  const metaParts = [
    formatDuration(duration),
    chapterCount > 0 ? `${chapterCount} chapters` : null,
    meta.genres?.[0] ?? null,
    meta.publishedYear ?? null,
  ].filter(Boolean)

  return (
    <View style={styles.hero}>
      <Pressable onPress={onZoom}>
        <Cover
          uri={coverUrl(detail.id)}
          itemId={detail.id}
          size={172}
          radius={radius.card}
          fallback={{ hue, initial: title.charAt(0).toUpperCase(), title }}
        />
      </Pressable>
      <AppText variant="hero" style={styles.title}>
        {title}
      </AppText>
      {meta.subtitle ? (
        <AppText variant="quote" color={colors.textMuted} style={styles.subtitle}>
          {meta.subtitle}
        </AppText>
      ) : null}
      <View style={styles.byline}>
        <Pressable onPress={onAuthor} disabled={!onAuthor} hitSlop={6}>
          <AppText variant="label" color={onAuthor ? colors.text : colors.textMuted}>
            {authorName || 'Unknown author'}
          </AppText>
        </Pressable>
        {rating != null && rating > 0 ? (
          <>
            <AppText variant="label" color={colors.textFaint}>
              ·
            </AppText>
            <Icon name="star" size={15} color={colors.brandHearth} />
            <AppText variant="mono">{rating.toFixed(1)}</AppText>
          </>
        ) : null}
      </View>
      {metaParts.length > 0 ? (
        <AppText variant="mono" color={colors.textMuted} style={{ marginTop: spacing.sm }}>
          {metaParts.join(' · ')}
        </AppText>
      ) : null}
    </View>
  )
}

// ---- Status ----

function StatusCard({
  isFinished,
  progress,
  duration,
  chapterCount,
}: {
  isFinished: boolean
  progress: ABSMediaProgress | null
  duration: number
  chapterCount: number
}) {
  const colors = useColors()
  const styles = useStyles()
  if (!progress || progress.progress <= 0) return null
  const pct = Math.round(progress.progress * 100)
  const chaptersLeft = Math.max(0, Math.round((1 - progress.progress) * chapterCount))
  const remaining = formatDuration(Math.max(0, duration - progress.currentTime))
  return (
    <View style={styles.statusCard}>
      <View style={styles.statusCardRow}>
        <AppText variant="label">
          {pct}%{chapterCount > 0 ? ` · ${chaptersLeft} chapters left` : ''}
        </AppText>
        <AppText variant="mono" color={colors.textMuted}>
          {remaining} left
        </AppText>
      </View>
      <View style={styles.progressTrack}>
        <View style={[styles.progressFill, { width: `${pct}%` }]} />
      </View>
    </View>
  )
}

// ---- CTA squares ----

function ActionSquare({
  icon,
  label,
  active,
  iconColor,
  onPress,
  grow,
}: {
  icon: (typeof icons)[keyof typeof icons]
  iconColor?: string
  label: string
  active?: boolean
  onPress: () => void
  /** Fill the parent's height (when wrapped for an overlay like EmberBurst). */
  grow?: boolean
}) {
  const colors = useColors()
  const styles = useStyles()
  return (
    <Touchable
      style={[styles.square, active && styles.squareActive, grow && { flex: 1 }]}
      onPress={onPress}
    >
      <Icon
        name={icon}
        size={22}
        color={iconColor ?? (active ? colors.brandHearth : colors.text)}
      />
      <AppText
        variant="caption"
        numberOfLines={1}
        color={active ? colors.brandHearth : colors.textMuted}
      >
        {label}
      </AppText>
    </Touchable>
  )
}

// ---- About ----

function AboutSection({
  description,
  narratorName,
  onNarrator,
}: {
  description: string
  narratorName: string
  onNarrator: () => void
}) {
  const colors = useColors()
  const styles = useStyles()
  const [expanded, setExpanded] = useState(false)
  // Rough clamp check; RN can't cheaply report "did numberOfLines truncate".
  const clampable = description.length > 320
  if (!description && !narratorName) return null
  return (
    <View style={styles.section}>
      {description ? (
        <>
          <AppText variant="eyebrow" color={colors.textMuted}>
            About
          </AppText>
          <AppText
            variant="quote"
            numberOfLines={expanded || !clampable ? undefined : DESCRIPTION_CLAMP_LINES}
            style={{ marginTop: spacing.sm, lineHeight: 24 }}
          >
            {description}
          </AppText>
          {clampable ? (
            <Pressable onPress={() => setExpanded((e) => !e)} hitSlop={8}>
              <AppText variant="label" color={colors.accent} style={{ marginTop: spacing.sm }}>
                {expanded ? 'Read less' : 'Read more'}
              </AppText>
            </Pressable>
          ) : null}
        </>
      ) : null}
      {narratorName ? (
        <Pressable onPress={onNarrator} hitSlop={6}>
          <AppText variant="meta" color={colors.textMuted} style={{ marginTop: spacing.md }}>
            Narrated by <AppText variant="label">{narratorName}</AppText>
          </AppText>
        </Pressable>
      ) : null}
    </View>
  )
}

// ---- Finished by ----
// Small avatar chips for who's finished this book, privacy-filtered server-side
// (/hs/social/finished-by). Hidden entirely when empty/unavailable - the parent
// only renders this section when finishedBy.length > 0.

function FinishedBySection({ users }: { users: HSFinishedByUser[] }) {
  const colors = useColors()
  const styles = useStyles()
  return (
    <View style={styles.section}>
      <AppText variant="eyebrow" color={colors.textMuted}>
        Finished by {users.length} {users.length === 1 ? 'person' : 'people'}
      </AppText>
      <View style={styles.finishedByRow}>
        {users.map((u) => (
          <View key={u.userId} style={styles.finishedByChip}>
            <Avatar
              uri={avatarUrl(u.userId)}
              size={28}
              name={u.username}
              hue={coverHue(u.userId)}
            />
            <AppText variant="caption" color={colors.textMuted} numberOfLines={1}>
              {u.username}
            </AppText>
          </View>
        ))}
      </View>
    </View>
  )
}

// ---- Listening recently ----
// Small avatar chips for who's listening to this book right now-ish, filtered
// server-side by the shareCurrentlyListening presence setting. UI says
// "recently", not "online" (presence has first-sync lag by design).

function ListeningNowSection({ users }: { users: HSListeningNowUser[] }) {
  const colors = useColors()
  const styles = useStyles()
  return (
    <View style={styles.section}>
      <AppText variant="eyebrow" color={colors.textMuted}>
        {users.length} listening recently
      </AppText>
      <View style={styles.finishedByRow}>
        {users.map((u) => (
          <View key={u.userId} style={styles.finishedByChip}>
            <View>
              <Avatar
                uri={avatarUrl(u.userId)}
                size={28}
                name={u.username}
                hue={coverHue(u.userId)}
              />
              <View style={styles.listeningPulse} />
            </View>
            <AppText variant="caption" color={colors.textMuted} numberOfLines={1}>
              {u.username}
            </AppText>
          </View>
        ))}
      </View>
    </View>
  )
}

// ---- Notes opener ----
// A compact opener that fetches a lightweight count and pushes into the full
// NotesSheet. Hidden when notes are turned off on the server.

function NotesSection({ onOpen }: { onOpen: () => void }) {
  const colors = useColors()
  const styles = useStyles()
  const { id } = useLocalSearchParams<{ id: string }>()
  const [enabled, setEnabled] = useState(true)
  const [count, setCount] = useState(0)

  useEffect(() => {
    if (!id) return
    let cancelled = false
    // A position of 0 fetches only ungated/own notes for the count teaser; the
    // real (position-gated) list loads when the sheet opens.
    getNotes({ libraryItemId: id, position: 0 })
      .then((res) => {
        if (cancelled) return
        setEnabled(res.enabled)
        setCount(res.notes.length + res.hiddenAhead)
      })
      .catch(() => setEnabled(false))
    return () => {
      cancelled = true
    }
  }, [id])

  if (!enabled) return null

  return (
    <Pressable style={styles.section} onPress={onOpen}>
      <View style={styles.chaptersHeader}>
        <AppText variant="title">Notes</AppText>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}>
          <AppText variant="caption" color={colors.textMuted}>
            {count > 0 ? `${count} · View all` : 'Add the first'}
          </AppText>
          <Icon name={icons.chevronRight} size={18} color={colors.textMuted} />
        </View>
      </View>
    </Pressable>
  )
}

// ---- Duplicate entry ----

/** Shown to people who may remove books when the server lists this one twice. */
function DuplicateNotice({ canClean, onClean }: { canClean: boolean; onClean: () => void }) {
  const colors = useColors()
  const styles = useStyles()
  const body = (
    <View style={styles.offlineChip}>
      <Icon name={icons.info} size={14} color={colors.brandHearth} />
      <AppText variant="caption" color={colors.textMuted}>
        {canClean
          ? 'Your server lists this book twice · Clean up'
          : 'Your server lists this book twice · ask your server admin to clean it up'}
      </AppText>
    </View>
  )
  if (!canClean) return body
  return (
    <Touchable accessibilityRole="button" onPress={onClean}>
      {body}
    </Touchable>
  )
}

// ---- Series ----

function SeriesCard({
  series,
  highlight,
  onPress,
}: {
  series: ABSSeries
  /** Finished books promote the series card: the next book is the story now. */
  highlight: boolean
  onPress: () => void
}) {
  const colors = useColors()
  const styles = useStyles()
  return (
    <Touchable style={styles.seriesCard} onPress={onPress}>
      <View style={styles.seriesCovers}>
        {series.books.slice(0, 3).map((b, i) => (
          <Cover
            key={b.id}
            uri={coverUrl(b.id)}
            size={42}
            radius={radius.tile}
            style={{ position: 'absolute', left: i * 11, zIndex: 3 - i }}
            fallback={{
              hue: coverHue(b.id),
              initial: (b.media.metadata.title || '?').charAt(0).toUpperCase(),
            }}
          />
        ))}
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <AppText variant="eyebrow" color={colors.textMuted}>
          {highlight ? 'Next in series' : 'Series'}
        </AppText>
        <AppText variant="label" numberOfLines={1} style={{ marginTop: 2 }}>
          {series.name}
        </AppText>
      </View>
      <Icon name={icons.chevronRight} size={22} color={colors.textMuted} />
    </Touchable>
  )
}

// ---- Chapters ----

function ChapterRow({
  chapter,
  index,
  current,
  finished,
  currentTime,
  onPress,
}: {
  chapter: ABSChapter
  index: number
  current: boolean
  finished: boolean
  currentTime: number
  onPress: () => void
}) {
  const colors = useColors()
  const styles = useStyles()
  return (
    <Touchable style={[styles.chapterRow, current && styles.chapterRowNow]} onPress={onPress}>
      <Icon
        name={current ? icons.nowPlaying : finished ? icons.checkCircle : icons.play}
        size={20}
        color={current ? colors.accent : finished ? colors.success : colors.textMuted}
      />
      <AppText
        variant="meta"
        numberOfLines={1}
        style={[{ flex: 1 }, current && { fontWeight: '600' }]}
      >
        {chapter.title || `Chapter ${index + 1}`}
      </AppText>
      <AppText variant="mono" color={current ? colors.text : colors.textMuted}>
        {current
          ? `${formatDuration(Math.max(0, chapter.end - currentTime))} left`
          : formatTimestamp(Math.max(0, chapter.end - chapter.start))}
      </AppText>
    </Touchable>
  )
}

function ChaptersPreview({
  chapters,
  currentChapterIndex,
  currentTime,
  isFinished,
  isInProgress,
  onOpenAll,
  onPlayFrom,
}: {
  chapters: ABSChapter[]
  currentChapterIndex: number
  currentTime: number
  isFinished: boolean
  isInProgress: boolean
  onOpenAll: () => void
  onPlayFrom: (startSec: number) => Promise<void>
}) {
  const colors = useColors()
  const styles = useStyles()
  // In progress, the preview window starts at the current chapter; otherwise the top.
  const start = currentChapterIndex > 0 ? currentChapterIndex : 0
  const window = chapters.slice(start, start + CHAPTER_PREVIEW_COUNT)
  return (
    <View style={styles.section}>
      <Pressable style={styles.chaptersHeader} onPress={onOpenAll}>
        <AppText variant="title">Chapters</AppText>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}>
          <AppText variant="caption" color={colors.textMuted}>
            {chapters.length} · View all
          </AppText>
          <Icon name={icons.chevronRight} size={18} color={colors.textMuted} />
        </View>
      </Pressable>
      {window.map((c, i) => {
        const idx = start + i
        const current = idx === currentChapterIndex
        return (
          <ChapterRow
            key={c.id ?? idx}
            chapter={c}
            index={idx}
            current={current}
            finished={isFinished || (isInProgress && c.end <= currentTime)}
            currentTime={currentTime}
            onPress={() => void onPlayFrom(current ? currentTime : c.start)}
          />
        )
      })}
    </View>
  )
}

// ---- Sessions sheet ----

/** A unified Recent Listens row: a local offline session not yet on the server
 *  (unsynced) or a confirmed server session. `offline` drives the unsynced accent
 *  and lets a listen banked with no network still show here. */
interface SessionRow {
  key: string
  offline: boolean
  updatedAt: number
  currentTime: number
  timeListening: number
  deviceInfo?: ABSDeviceInfo
  /** The server session behind this row, when there is one - only these can be
   *  edited or deleted (an offline row hasn't reached ABS yet). */
  session?: ABSListeningSession
}

const SessionsSheet = ({
  ref,
  itemId,
  onJump,
}: {
  ref: React.RefObject<SheetRef | null>
  itemId: string
  onJump: (sec: number) => Promise<void>
}) => {
  const colors = useColors()
  const styles = useStyles()
  const [sessions, setSessions] = useState<ABSListeningSession[] | null>(null)
  // Offline listens banked locally (not on the server yet). Kept live so a
  // session recorded while offline appears the moment the sheet is open.
  const pending = useSyncExternalStore(subscribePendingSessions, getPendingSessionState)
  const editRef = useRef<SheetRef>(null)
  const [editing, setEditing] = useState<ABSListeningSession | null>(null)

  // Server-first, cache-on-failure: offline this returns the sessions we last
  // saw for this book instead of an empty list.
  const load = useCallback(() => {
    recentSessionsFor(itemId)
      .then(setSessions)
      .catch(() => setSessions([]))
  }, [itemId])

  // Unified rows: this book's local (offline) session first - a listen banked
  // with no network - then the server's confirmed sessions, newest first. The
  // server list can't load offline, but the local row still gives the listener
  // their most recent spot.
  const rows: SessionRow[] = useMemo(() => {
    const out: SessionRow[] = []
    // Every banked listen, newest first - a long outage is several sessions, and
    // only showing the latest hid the rest.
    for (const local of pendingSessionsFor(itemId)) {
      out.push({
        key: `pending:${local.id}`,
        offline: true,
        updatedAt: local.updatedAt,
        currentTime: local.currentTime,
        timeListening: local.timeListening,
      })
    }
    for (const s of sessions ?? []) {
      out.push({
        key: s.id,
        offline: false,
        updatedAt: s.updatedAt,
        currentTime: s.currentTime,
        timeListening: s.timeListening,
        deviceInfo: s.deviceInfo,
        session: s,
      })
    }
    return out
  }, [pending, sessions, itemId])

  return (
    <Sheet ref={ref} title="Recent Listens" snapPoints={['50%']}>
      <BottomSheetScrollView
        contentContainerStyle={{ paddingBottom: spacing.xxl }}
        onLayout={() => {
          if (sessions === null) load()
        }}
      >
        {sessions === null && rows.length === 0 ? (
          <AppText variant="meta" color={colors.textMuted} style={{ paddingVertical: spacing.lg }}>
            Loading…
          </AppText>
        ) : rows.length === 0 ? (
          <AppText variant="meta" color={colors.textMuted} style={{ paddingVertical: spacing.lg }}>
            You haven't listened to this book yet.
          </AppText>
        ) : (
          rows.map((r) => (
            <Touchable
              key={r.key}
              style={styles.sessionRow}
              onPress={() => void onJump(r.currentTime)}
              // Long-press to fix a session that logged time you didn't hear
              // (the classic: falling asleep with the timer off). Only confirmed
              // server sessions can be edited - an offline row isn't on the
              // server yet, so there's nothing to correct there.
              onLongPress={
                r.session
                  ? () => {
                      haptics.warn()
                      setEditing(r.session ?? null)
                      editRef.current?.present()
                    }
                  : undefined
              }
            >
              <DeviceKindIcon deviceInfo={r.deviceInfo} size={18} color={colors.textMuted} />
              <View style={{ flex: 1 }}>
                <AppText variant="meta">
                  {new Date(r.updatedAt).toLocaleDateString(undefined, {
                    month: 'short',
                    day: 'numeric',
                  })}
                  {' · '}
                  {formatDuration(r.timeListening)} listened
                  {r.offline ? ' · not synced yet' : ''}
                </AppText>
              </View>
              <AppText variant="mono" color={r.offline ? colors.accent : colors.textMuted}>
                {formatTimestamp(r.currentTime)}
              </AppText>
            </Touchable>
          ))
        )}
      </BottomSheetScrollView>
      <SessionEditSheet
        ref={editRef}
        session={editing}
        onChanged={() => {
          load()
          void refreshProgress()
        }}
      />
    </Sheet>
  )
}

// ---- Session editor ----

/**
 * Correct or remove one listening session.
 *
 * ABS has no session PATCH: an edit re-submits the session through the
 * local-session ingest with its original id, and only `timeListening` and the
 * day (from `updatedAt`) are honored. So those are the only two things this
 * offers - anything else would look editable and silently not save.
 */
const SessionEditSheet = ({
  ref,
  session,
  onChanged,
}: {
  ref: React.RefObject<SheetRef | null>
  session: ABSListeningSession | null
  onChanged: () => void
}) => {
  const colors = useColors()
  const [minutes, setMinutes] = useState(0)
  const [dayShift, setDayShift] = useState(0)
  const [saving, setSaving] = useState(false)
  const [canDelete, setCanDelete] = useState(false)

  // Same gate the History screen applies. ABS gates DELETE /api/sessions/:id on
  // `permissions.delete && isActive` with NO admin bypass, and its defaults grant
  // delete to root ONLY - so without this the Delete button shows for everyone
  // else and the server 403s every single tap. (HS-MOBILEAPP-V: "keep getting
  // told I can't delete the session".)
  useEffect(() => {
    void getMe()
      .then((me) => setCanDelete(me.permissions?.delete === true))
      .catch(() => setCanDelete(false))
  }, [])

  // Re-seed the draft whenever a different session is opened.
  useEffect(() => {
    if (!session) return
    setMinutes(Math.round(session.timeListening / 60))
    setDayShift(0)
    setSaving(false)
  }, [session])

  if (!session) return null

  const shiftedDate = new Date(session.updatedAt + dayShift * 86400_000)
  const changed = minutes !== Math.round(session.timeListening / 60) || dayShift !== 0

  const save = async () => {
    if (isOfflineMode()) {
      showToast("You're offline - edit this listen when you're back online")
      return
    }
    setSaving(true)
    try {
      await updateListeningSession({
        id: session.id,
        libraryItemId: session.libraryItemId,
        displayTitle: session.displayTitle,
        duration: session.duration,
        currentTime: session.currentTime,
        timeListening: Math.max(0, Math.round(minutes * 60)),
        startedAt: session.startedAt + dayShift * 86400_000,
        updatedAt: session.updatedAt + dayShift * 86400_000,
      })
      showToast('Session updated')
      onChanged()
      ref.current?.dismiss()
    } catch {
      showToast('Could not update session')
    } finally {
      setSaving(false)
    }
  }

  const remove = async () => {
    if (isOfflineMode()) {
      showToast("You're offline - delete this listen when you're back online")
      return
    }
    const ok = await confirm({
      title: 'Delete this listen?',
      message: `${formatDuration(session.timeListening)} on ${shiftedDate.toLocaleDateString()} will be removed from your stats.`,
      confirmLabel: 'Delete',
    })
    if (!ok) return
    setSaving(true)
    try {
      await deleteListeningSession(session.id)
      showToast('Session deleted')
      onChanged()
      ref.current?.dismiss()
    } catch (e) {
      // A 403 is the server saying this account lacks delete - retrying will
      // never work, so say so rather than implying a transient failure.
      const denied = e instanceof ABSRequestError && e.status === 403
      // Shown-then-refused means our gate and ABS's canDelete rule disagree - see
      // HS-MOBILEAPP-V. Leave a trail entry rather than only a toast.
      if (denied) breadcrumb('item', 'delete 403 despite permissions.delete:true')
      if (denied) setCanDelete(false)
      showToast(
        denied ? "Your account isn't allowed to delete sessions" : 'Could not delete session',
      )
    } finally {
      setSaving(false)
    }
  }

  return (
    <Sheet ref={ref} kicker="Edit listen" title="Fix this session" stackBehavior="push">
      <View style={{ gap: spacing.lg, paddingBottom: spacing.xxl }}>
        <View style={{ gap: spacing.sm }}>
          <AppText variant="meta" color={colors.textMuted}>
            Time listened
          </AppText>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.md }}>
            <Chip label="-30m" onPress={() => setMinutes((m) => Math.max(0, m - 30))} />
            <Chip label="-5m" onPress={() => setMinutes((m) => Math.max(0, m - 5))} />
            <AppText variant="mono" style={{ flex: 1, textAlign: 'center' }}>
              {formatDuration(Math.max(0, minutes * 60))}
            </AppText>
            <Chip label="+5m" onPress={() => setMinutes((m) => m + 5)} />
            <Chip label="+30m" onPress={() => setMinutes((m) => m + 30)} />
          </View>
        </View>

        <View style={{ gap: spacing.sm }}>
          <AppText variant="meta" color={colors.textMuted}>
            Day
          </AppText>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.md }}>
            <Chip label="-1 day" onPress={() => setDayShift((d) => d - 1)} />
            <AppText variant="mono" style={{ flex: 1, textAlign: 'center' }}>
              {shiftedDate.toLocaleDateString(undefined, {
                weekday: 'short',
                month: 'short',
                day: 'numeric',
              })}
            </AppText>
            <Chip
              label="+1 day"
              onPress={() =>
                setDayShift((d) =>
                  session.updatedAt + (d + 1) * 86400_000 > Date.now() ? d : d + 1,
                )
              }
            />
          </View>
        </View>

        <PrimaryButton
          label={saving ? 'Saving…' : 'Save'}
          onPress={saving || !changed ? undefined : save}
        />
        {canDelete && (
          <SheetRow icon={icons.delete} label="Delete this listen" destructive onPress={remove} />
        )}
      </View>
    </Sheet>
  )
}

// ---- Overflow bits ----

function SheetRow({
  icon,
  label,
  destructive,
  onPress,
}: {
  icon: (typeof icons)[keyof typeof icons]
  label: string
  destructive?: boolean
  onPress: () => void
}) {
  const colors = useColors()
  const styles = useStyles()
  const tint = destructive ? colors.destructive : undefined
  return (
    <Touchable style={styles.sheetRow} onPress={onPress}>
      <Icon name={icon} size={21} color={tint ?? colors.textMuted} />
      <AppText variant="body" color={tint}>
        {label}
      </AppText>
    </Touchable>
  )
}

function FileInfoLine({ detail }: { detail: ABSLibraryItemDetail }) {
  const colors = useColors()
  const files = detail.media.audioFiles
  if (files.length === 0) return null
  const first = files[0]
  const parts = [
    `${files.length} file${files.length === 1 ? '' : 's'}`,
    first.codec ? first.codec.toUpperCase() : null,
    first.bitRate ? `${Math.round(first.bitRate / 1000)} kbps` : null,
    formatBytes(detail.media.size) || null,
  ].filter(Boolean)
  return (
    <AppText variant="mono" color={colors.textFaint} style={{ paddingTop: spacing.md }}>
      {parts.join(' · ')}
    </AppText>
  )
}

// ---- Loading skeleton ----
// Mirrors the stable section order (cover, title lines, CTA row, chapter rows)
// so content fills the exact slots the skeleton reserves - no reflow on load.

function DetailSkeleton() {
  const styles = useStyles()
  return (
    <View style={{ paddingTop: spacing.sm }}>
      <View style={styles.hero}>
        <Skeleton width={172} height={258} radius={radius.card} />
        <SkeletonRow width={'70%'} height={22} style={{ marginTop: spacing.lg }} />
        <SkeletonRow width={'45%'} height={14} style={{ marginTop: spacing.sm }} />
        <SkeletonRow width={'55%'} height={12} style={{ marginTop: spacing.sm }} />
      </View>
      <View style={styles.ctaRow}>
        <Skeleton width={'100%'} height={52} radius={radius.card} style={{ flex: 1 }} />
        <Skeleton width={56} height={52} radius={radius.card} />
        <Skeleton width={56} height={52} radius={radius.card} />
      </View>
      <View style={[styles.section, { gap: spacing.md }]}>
        <SkeletonRow width={'30%'} height={16} />
        {[0, 1, 2, 3].map((i) => (
          <SkeletonRow key={i} width={'100%'} height={18} />
        ))}
      </View>
    </View>
  )
}

// ---- Header ----

function Header({
  onBack,
  bookmarkCount = 0,
  onBookmarks,
  onOverflow,
}: {
  onBack: () => void
  bookmarkCount?: number
  onBookmarks?: () => void
  onOverflow?: () => void
}) {
  const colors = useColors()
  const styles = useStyles()
  return (
    <View style={styles.header}>
      <IconButton
        name={icons.back}
        onPress={onBack}
        style={styles.headerBtn}
        accessibilityLabel="Back"
      />
      <View style={{ flexDirection: 'row', gap: spacing.sm }}>
        {onBookmarks ? (
          <View>
            <IconButton
              accessibilityLabel="Bookmarks"
              name={icons.bookmarks}
              size={20}
              onPress={onBookmarks}
              style={styles.headerBtn}
            />
            {bookmarkCount > 0 ? (
              <View style={styles.badge}>
                <AppText variant="caption" color={colors.onAccent} style={styles.badgeText}>
                  {bookmarkCount}
                </AppText>
              </View>
            ) : null}
          </View>
        ) : null}
        {onOverflow ? (
          <IconButton
            name={icons.more}
            onPress={onOverflow}
            style={styles.headerBtn}
            accessibilityLabel="More options"
          />
        ) : null}
      </View>
    </View>
  )
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
    },
    headerBtn: {
      width: 42,
      height: 42,
      borderRadius: 21,
      backgroundColor: colors.fill,
      alignItems: 'center',
      justifyContent: 'center',
    },
    badge: {
      position: 'absolute',
      top: -3,
      right: -3,
      minWidth: 17,
      height: 17,
      borderRadius: 9,
      paddingHorizontal: 4,
      backgroundColor: colors.accent,
      alignItems: 'center',
      justifyContent: 'center',
    },
    badgeText: { fontSize: 10, fontWeight: '700', lineHeight: 12 },
    offlineChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      alignSelf: 'center',
      marginBottom: spacing.xs,
      paddingHorizontal: spacing.md,
      paddingVertical: 5,
      borderRadius: radius.pill,
      backgroundColor: colors.fill,
    },
    hero: { alignItems: 'center', paddingHorizontal: spacing.xl },
    title: { textAlign: 'center', marginTop: spacing.lg },
    subtitle: { textAlign: 'center', marginTop: spacing.xs, fontSize: 14 },
    byline: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      marginTop: spacing.sm,
    },
    statusCard: {
      marginHorizontal: spacing.lg,
      marginTop: spacing.lg,
      padding: spacing.md,
      borderRadius: radius.card,
      backgroundColor: colors.card,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.hairline,
      gap: spacing.sm,
    },
    statusCardRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.sm,
    },
    progressTrack: {
      height: 5,
      borderRadius: 3,
      backgroundColor: colors.elevated,
      overflow: 'hidden',
    },
    progressFill: { height: '100%', backgroundColor: colors.accent, borderRadius: 3 },
    ctaRow: {
      flexDirection: 'row',
      gap: spacing.sm + 2,
      marginHorizontal: spacing.lg,
      marginTop: spacing.md,
    },
    square: {
      minWidth: 52,
      paddingHorizontal: spacing.xs,
      borderRadius: radius.card,
      backgroundColor: colors.fill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.hairline,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 2,
    },
    // Holds the Finish square + its ember-burst overlay; embers may rise above.
    burstWrap: { alignSelf: 'stretch', overflow: 'visible' },
    squareActive: {
      backgroundColor: colors.accentWash,
      borderColor: colors.accent,
    },
    section: { paddingHorizontal: spacing.lg, marginTop: spacing.xl },
    finishedByRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing.md,
      marginTop: spacing.sm,
    },
    finishedByChip: { alignItems: 'center', width: 64, gap: spacing.xs },
    // A small accent dot on the avatar's corner marking active listening.
    listeningPulse: {
      position: 'absolute',
      right: -1,
      bottom: -1,
      width: 10,
      height: 10,
      borderRadius: 5,
      backgroundColor: colors.accent,
      borderWidth: 1.5,
      borderColor: colors.scaffold,
    },
    seriesCard: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      marginHorizontal: spacing.lg,
      marginTop: spacing.lg,
      padding: spacing.md,
      borderRadius: radius.card,
      backgroundColor: colors.card,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.hairline,
    },
    seriesCovers: { width: 56, height: 46 },
    chaptersHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginBottom: spacing.sm,
    },
    chapterRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingVertical: spacing.md,
      paddingHorizontal: spacing.xs,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.hairline,
    },
    chapterRowNow: {
      backgroundColor: colors.rowNow,
      borderRadius: radius.row,
      borderBottomWidth: 0,
      paddingHorizontal: spacing.md,
      marginHorizontal: -spacing.sm,
    },
    bookmarkRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      paddingVertical: spacing.xs,
    },
    bookmarkTap: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      paddingVertical: spacing.md,
    },
    sessionRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      paddingVertical: spacing.md,
    },
    sheetRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.lg,
      paddingVertical: spacing.md + 2,
    },
  })

// Memoized stylesheet for the active theme, shared by the section components.
function useStyles() {
  const colors = useColors()
  return useMemo(() => makeStyles(colors), [colors])
}
