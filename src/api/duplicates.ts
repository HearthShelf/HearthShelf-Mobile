/**
 * Finding books the server recorded twice, and tidying up after it.
 *
 * Detection has two sources, both feeding src/api/duplicateIndex.ts:
 *  - every whole-library read (Library tab, Home suggestions) learns from the full
 *    list in passing (src/api/abs.ts);
 *  - checkDuplicates() below asks the server for items it flags as missing or
 *    unreadable (the losing copy is usually marked missing by the next scan) and
 *    searches each one's title to find the copy at the same path.
 *
 * After a check, the listener's own place and bookmarks are moved onto the copy
 * that is kept, and any download filed under a duplicate is moved too. Admins
 * can then remove the extra entries (cleanUpDuplicates).
 */
import {
  planDuplicateCarryOver,
  planDuplicateCleanup,
  type DuplicateCleanupPlan,
  type ListenerProgress,
} from '@hearthshelf/core'
import {
  createBookmark,
  getLibraries,
  getLibraryIssueItems,
  getLibraryItemsPage,
  getMe,
  invalidateAllLibraryItemsCache,
  invalidateSeriesCache,
  patchMyProgress,
  removeDuplicateEntry,
  searchLibraryRaw,
} from './abs'
import { getUserDetail, getUsers } from './admin/users'
import {
  duplicateGroupsFor,
  forgetItems,
  hydrateDuplicates,
  learnFromProbe,
  type StoredGroup,
} from './duplicateIndex'
import { currentServerId } from './session'
import { adoptDownload, downloadFor } from '@/player/downloads'
import { refreshProgress } from '@/store/progress'
import { breadcrumb } from '@/lib/crashLog'

/** At most this many problem items get a title search per library per check. */
const MAX_PROBE_SEARCHES = 25
const CHECK_INTERVAL_MS = 15 * 60_000
const lastCheck = new Map<string, number>()
let inFlight: Promise<void> | null = null

function titleOf(item: { media?: { metadata?: { title?: string | null } } }): string {
  return (item.media?.metadata?.title ?? '').trim()
}

/** Probe one library: problem items plus the same-path items a title search finds. */
export async function probeLibrary(libraryId: string): Promise<void> {
  const serverId = currentServerId()
  if (!serverId) return
  const issues = await getLibraryIssueItems(libraryId)
  const candidates = [...issues]
  const titles = [...new Set(issues.map(titleOf).filter(Boolean))].slice(0, MAX_PROBE_SEARCHES)
  for (const title of titles) {
    try {
      const res = await searchLibraryRaw(libraryId, title, 10)
      candidates.push(...(res.book ?? []).map((b) => b.libraryItem))
    } catch {
      // One failed search only means that book is not matched this time.
    }
  }
  if (currentServerId() !== serverId) return
  learnFromProbe(serverId, libraryId, candidates)
}

/** Move downloads made under duplicate entries onto the kept copies. */
async function adoptDownloads(groups: readonly StoredGroup[]): Promise<void> {
  for (const g of groups) {
    for (const d of g.duplicates) {
      if (!downloadFor(d.id)) continue
      try {
        await adoptDownload(d.id, g.keeper.id)
      } catch {
        // Left where it is; it still plays, and the next check tries again.
      }
    }
  }
}

/**
 * Copy the signed-in listener's place and bookmarks from duplicate entries onto
 * the kept copies. Safe to run any number of times: a place is copied only when
 * it is newer than what the kept copy has, so a second run finds nothing to do.
 */
export async function carryMyProgress(groups?: readonly StoredGroup[]): Promise<number> {
  const serverId = currentServerId()
  if (!serverId) return 0
  const all = groups ?? duplicateGroupsFor(serverId)
  if (all.length === 0) return 0
  const me = await getMe()
  let moved = 0
  for (const g of all) {
    const plan = planDuplicateCarryOver(g, me.mediaProgress ?? [], me.bookmarks ?? [])
    try {
      if (plan.progress) {
        await patchMyProgress(plan.keeperId, plan.progress.patch)
        moved++
      }
      for (const b of plan.bookmarks) {
        await createBookmark(plan.keeperId, b.time, b.title)
      }
    } catch {
      // Tried again on the next check.
    }
  }
  if (moved > 0) {
    breadcrumb('library', `moved place for ${moved} book(s) recorded twice`)
    void refreshProgress().catch(() => undefined)
  }
  return moved
}

/**
 * The background check, run after connecting. Throttled per server; `force`
 * skips the throttle (the admin screen, a book page for a missing copy).
 */
export function checkDuplicates(force = false): Promise<void> {
  if (inFlight) return inFlight
  const serverId = currentServerId()
  if (!serverId) return Promise.resolve()
  if (!force && Date.now() - (lastCheck.get(serverId) ?? 0) < CHECK_INTERVAL_MS)
    return Promise.resolve()
  lastCheck.set(serverId, Date.now())
  inFlight = (async () => {
    await hydrateDuplicates()
    const libraries = await getLibraries()
    for (const lib of libraries) {
      if (lib.mediaType !== 'book') continue
      try {
        await probeLibrary(lib.id)
      } catch {
        // Next library.
      }
    }
    if (currentServerId() !== serverId) return
    const groups = duplicateGroupsFor(serverId)
    await adoptDownloads(groups)
    await carryMyProgress(groups)
  })()
    .catch(() => undefined)
    .finally(() => {
      inFlight = null
    })
  return inFlight
}

/** Run the check a little after connecting, off the launch path. */
export function scheduleDuplicateCheck(delayMs = 8000): void {
  setTimeout(() => void checkDuplicates(), delayMs)
}

/** A full read of one library for the admin screen; returns its groups. */
export async function findLibraryDuplicates(libraryId: string): Promise<StoredGroup[]> {
  const serverId = currentServerId()
  if (!serverId) return []
  await hydrateDuplicates()
  // limit=0 is the whole library; abs.ts learns every group from it.
  await getLibraryItemsPage(libraryId, 0, 0, true)
  try {
    await probeLibrary(libraryId)
  } catch {
    // The whole-library read already covers most cases.
  }
  return duplicateGroupsFor(serverId, libraryId)
}

export interface CleanupResult {
  removed: number
  /** Entries left in place on purpose, with the listeners whose place is on them. */
  kept: DuplicateCleanupPlan['keep']
  failed: number
}

/**
 * Admin cleanup for one library. Order matters:
 *  1. move the admin's own place and downloads to the kept copies;
 *  2. read every listener's progress, so no one's place is erased;
 *  3. remove only the entries planDuplicateCleanup says are safe.
 * Removal never deletes files (see removeDuplicateEntry in abs.ts).
 */
export async function cleanUpDuplicates(libraryId: string): Promise<CleanupResult> {
  const serverId = currentServerId()
  if (!serverId) return { removed: 0, kept: [], failed: 0 }
  const groups = await findLibraryDuplicates(libraryId)
  if (groups.length === 0) return { removed: 0, kept: [], failed: 0 }
  await adoptDownloads(groups)
  await carryMyProgress(groups)

  const { users } = await getUsers()
  const listeners: ListenerProgress[] = []
  for (const user of users) {
    // A listener we cannot read could be about to lose their place: stop.
    const detail = await getUserDetail(user.id)
    listeners.push({ userId: user.id, progress: detail.progress })
  }
  const plan = planDuplicateCleanup(groups, listeners)
  const removed: string[] = []
  let failed = 0
  for (const id of plan.remove) {
    try {
      await removeDuplicateEntry(id)
      removed.push(id)
    } catch {
      failed++
    }
  }
  if (removed.length) {
    forgetItems(serverId, removed)
    invalidateAllLibraryItemsCache()
    invalidateSeriesCache()
    breadcrumb(
      'library',
      `removed ${removed.length} duplicate entr${removed.length === 1 ? 'y' : 'ies'}`,
    )
  }
  return { removed: removed.length, kept: plan.keep, failed }
}
