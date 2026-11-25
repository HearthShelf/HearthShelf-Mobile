/**
 * Which library items are the same folder recorded twice by the server.
 *
 * The server can add one folder as two books (a full scan works from a list it
 * took minutes earlier, and re-adds a folder something else added meanwhile).
 * The rules for spotting them and picking the copy to keep live in
 * @hearthshelf/core (lib/duplicates.ts); this module only remembers what has
 * been learned, per server and per library, so every list can hide the extra
 * copy and every "open this book" can land on the one we keep.
 *
 * A leaf on purpose: src/api/abs.ts reads it on every list call, and the module
 * that does the network work (./duplicates.ts) imports abs.ts.
 *
 * Persisted, so a cold start offline still knows which download belongs to
 * which book.
 */
import AsyncStorage from '@react-native-async-storage/async-storage'
import {
  buildDuplicateIndex,
  findDuplicateItems,
  type DuplicateCandidate,
  type DuplicateGroup,
  type DuplicateIndex,
} from '@hearthshelf/core'

const STORE_KEY = 'hs.duplicates.v1'

/** The few fields kept per item; enough to re-run the core rules. */
export type StoredCandidate = DuplicateCandidate & { title?: string }
export type StoredGroup = DuplicateGroup<StoredCandidate>

interface LibraryRecord {
  /** Learned from the whole library in one read - complete for that library. */
  full?: StoredGroup[]
  /** Learned from the "items with problems" probe plus a title search. */
  probe?: StoredGroup[]
}

type ServerRecord = Record<string, LibraryRecord>

let servers: Record<string, ServerRecord> = {}
let hydrated = false
const indexCache = new Map<string, DuplicateIndex>()
const listeners = new Set<() => void>()
let version = 0

function emit(): void {
  version++
  indexCache.clear()
  listeners.forEach((l) => l())
}

function persist(): void {
  void AsyncStorage.setItem(STORE_KEY, JSON.stringify(servers)).catch(() => {})
}

export async function hydrateDuplicates(): Promise<void> {
  if (hydrated) return
  hydrated = true
  try {
    const raw = await AsyncStorage.getItem(STORE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as Record<string, ServerRecord> | null
    if (parsed && typeof parsed === 'object') {
      // Anything learned live before the read finished is newer; keep it.
      servers = { ...parsed, ...servers }
      emit()
    }
  } catch {
    // A bad payload starts empty; the next check fills it again.
  }
}

function slim<T extends DuplicateCandidate>(item: T): StoredCandidate {
  const title = (item as { media?: { metadata?: { title?: unknown } } }).media?.metadata?.title
  return {
    id: item.id,
    libraryId: item.libraryId,
    folderId: item.folderId ?? null,
    path: item.path ?? null,
    ino: item.ino ?? null,
    isMissing: !!item.isMissing,
    isInvalid: !!item.isInvalid,
    addedAt: item.addedAt ?? null,
    ...(typeof title === 'string' ? { title } : {}),
  }
}

function slimGroups<T extends DuplicateCandidate>(groups: DuplicateGroup<T>[]): StoredGroup[] {
  return groups.map((g) => ({
    keeper: slim(g.keeper),
    duplicates: g.duplicates.map(slim),
    match: g.match,
  }))
}

function sameGroups(a: StoredGroup[] | undefined, b: StoredGroup[]): boolean {
  return JSON.stringify(a ?? []) === JSON.stringify(b)
}

function update(serverId: string, libraryId: string, next: LibraryRecord): void {
  const server = servers[serverId] ?? {}
  const cur = server[libraryId] ?? {}
  if (sameGroups(cur.full, next.full ?? []) && sameGroups(cur.probe, next.probe ?? [])) return
  servers = { ...servers, [serverId]: { ...server, [libraryId]: next } }
  persist()
  emit()
}

/**
 * Learn from a read of the WHOLE library (every item, missing ones included).
 * That read is complete, so it replaces whatever was known for the library.
 */
export function learnFromWholeLibrary<T extends DuplicateCandidate>(
  serverId: string,
  libraryId: string,
  items: readonly T[],
): void {
  if (!serverId || !libraryId) return
  update(serverId, libraryId, { full: slimGroups(findDuplicateItems(items)), probe: [] })
}

/** Learn from the probe (problem items + their same-path matches). */
export function learnFromProbe<T extends DuplicateCandidate>(
  serverId: string,
  libraryId: string,
  items: readonly T[],
): void {
  if (!serverId || !libraryId) return
  const cur = servers[serverId]?.[libraryId] ?? {}
  update(serverId, libraryId, {
    full: cur.full ?? [],
    probe: slimGroups(findDuplicateItems(items)),
  })
}

/** Forget a copy that no longer exists (it was removed). */
export function forgetItems(serverId: string, ids: readonly string[]): void {
  const server = servers[serverId]
  if (!server || ids.length === 0) return
  const gone = new Set(ids)
  const prune = (groups: StoredGroup[] | undefined): StoredGroup[] =>
    (groups ?? [])
      .map((g) => ({ ...g, duplicates: g.duplicates.filter((d) => !gone.has(d.id)) }))
      .filter((g) => g.duplicates.length > 0 && !gone.has(g.keeper.id))
  const next: ServerRecord = {}
  for (const [libraryId, rec] of Object.entries(server)) {
    next[libraryId] = { full: prune(rec.full), probe: prune(rec.probe) }
  }
  servers = { ...servers, [serverId]: next }
  persist()
  emit()
}

/**
 * Every group known for a server, one per keeper. Groups for the same keeper
 * (learned both ways) are merged by running the core rules again over their
 * members, so a later read can never pick a different keeper than the rules do.
 */
export function duplicateGroupsFor(serverId: string, libraryId?: string): StoredGroup[] {
  const server = servers[serverId]
  if (!server) return []
  const members = new Map<string, StoredCandidate>()
  for (const [lib, rec] of Object.entries(server)) {
    if (libraryId && lib !== libraryId) continue
    for (const g of [...(rec.full ?? []), ...(rec.probe ?? [])]) {
      for (const item of [g.keeper, ...g.duplicates]) members.set(item.id, item)
    }
  }
  return findDuplicateItems([...members.values()])
}

export function duplicateIndexFor(serverId: string | null | undefined): DuplicateIndex {
  if (!serverId) return {}
  const hit = indexCache.get(serverId)
  if (hit) return hit
  const index = buildDuplicateIndex(duplicateGroupsFor(serverId))
  indexCache.set(serverId, index)
  return index
}

/** The group an item belongs to (as keeper or duplicate), if any. */
export function duplicateGroupOf(
  serverId: string | null | undefined,
  itemId: string,
): StoredGroup | null {
  if (!serverId) return null
  for (const g of duplicateGroupsFor(serverId)) {
    if (g.keeper.id === itemId || g.duplicates.some((d) => d.id === itemId)) return g
  }
  return null
}

export function subscribeDuplicates(fn: () => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

/** Changes whenever anything is learned; for useSyncExternalStore. */
export function duplicatesVersion(): number {
  return version
}
