/**
 * Offline downloads: pull a book's audio (and cover) into the app's own
 * storage so it plays without the server, and track how much space that uses.
 *
 * Design:
 * - One folder per item under <documentDir>/downloads/<itemId>/. Audio files
 *   are named track-<index>.<ext>; the cover is cover.jpg.
 * - A manifest per item (enough to rebuild the player's NowPlaying offline:
 *   tracks with local uri + startOffset + duration, chapters, title/author).
 * - The whole index (manifests + in-flight download state) persists to
 *   AsyncStorage so downloads and their metadata survive a restart. An
 *   interrupted download (app killed in the background, crash, force quit) is
 *   restored as 'failed' on next boot carrying the tracks it already finished
 *   plus a resume token for the track it was mid-way through, so retrying
 *   continues from where it stopped instead of restarting from zero.
 *
 * Plain subscribe/snapshot store (same shape as the other stores) for
 * useSyncExternalStore + non-React reads (offline playback resolution).
 *
 * NOTE: expo-file-system is a native module; download/playback behavior can
 * only be verified in a dev build, not in this environment.
 */
import AsyncStorage from '@react-native-async-storage/async-storage'
import NetInfo from '@react-native-community/netinfo'
import { Paths, File, Directory } from 'expo-file-system'
import { createDownloadResumable, type DownloadResumable } from 'expo-file-system/legacy'
import type { ABSChapter, ABSLibraryItemDetail } from '@hearthshelf/core'
import {
  ABSRequestError,
  startPlay,
  mediaUrl,
  coverUrl,
  closeSession,
  getItemDetail,
  getLibraries,
  getLibrarySeries,
  searchLibrary,
} from '@/api/abs'
import { getSession, currentServerId, subscribeSignedOut } from '@/api/session'
import { getMeId, subscribeMeId } from '@/api/me'
import {
  saveCatalogItem,
  saveSeriesSkeleton,
  removeCatalogItem,
  backfillFromDownloads,
  setCatalogHidden,
} from './offlineCatalog'
import { subscribeQueue } from './queue'
import { isOfflineMode } from './syncState'
import { partsFor, markPartsFailed } from './parts'
import { saveEbookWithDownload } from '@/reader/ebookFile'
import { breadcrumb } from '@/lib/crashLog'

export interface DownloadedTrack {
  index: number
  uri: string
  startOffset: number
  duration: number
  /** Bytes the finished file had. A file of any other size is damaged. */
  size?: number
}

export type DownloadStatus = 'queued' | 'downloading' | 'done' | 'failed'

export interface DownloadEntry {
  itemId: string
  title: string
  author: string
  status: DownloadStatus
  /** 0-1 across all of the item's tracks. */
  progress: number
  /** Bytes on disk so far (best-effort; finalized when done). */
  bytes: number
  coverUri: string | null
  duration: number
  chapters: ABSChapter[]
  tracks: DownloadedTrack[]
  /**
   * 'parts' when the audio on disk is the server's small parts of the book
   * (part-<index>.m4a) rather than the book's own files (track-<index>.<ext>).
   * Absent for the book's own files. Tracks carry their offsets either way, so
   * playback treats both alike; this only says whether a huge single file still
   * needs replacing (see migrateOversizedDownloads).
   */
  layout?: 'parts'
  /**
   * The server no longer has this book under this id (it answered 404, or lists
   * the entry as missing). The copy on the device still plays; covers show it so
   * the listener can download the server's current copy (redownloadItem).
   */
  goneFromServer?: boolean
  error?: string
  /**
   * Where an interrupted download left off, so a retry resumes instead of
   * restarting. Present only on 'failed'/'downloading' entries; cleared on 'done'.
   * `tracks` above holds the tracks that fully completed - this describes the one
   * that was in flight when we stopped.
   */
  partial?: PartialTrack
  /**
   * Who downloaded it: `<server>|<ABS user id>`. Only that account sees and plays
   * the copy; entries from builds that did not record it are claimed by the
   * first account that signs in (see regroup).
   */
  owner?: string
  /**
   * The files can be trusted. Absent on copies from builds where two downloads
   * could write one book at once: a finished one is compared with the server
   * (repairIfDamaged), an unfinished one starts over instead of resuming.
   */
  checked?: boolean
  /** Found cut short or unreadable. Streams while online, and is downloaded again
   *  as soon as the server answers (checkDownloads). */
  damaged?: boolean
}

/** The in-flight track of an interrupted download, and how to continue it. */
export interface PartialTrack {
  index: number
  /** Absolute uri of the half-written file (rebased on hydrate, like tracks). */
  uri: string
  startOffset: number
  duration: number
  /** Source url, so a resume can rebuild the request without a fresh ABS session. */
  contentUrl: string
  /** expo-file-system resume token (HTTP Range state) from pauseAsync(). */
  resumeData?: string
  /** Bytes already on disk for this track, for progress display before resuming. */
  bytes: number
}

/** Device-local auto-download preferences (not synced - storage is per-device). */
export interface AutoDownloadPrefs {
  /** Download a book automatically when you start listening to it. */
  onStart: boolean
  /** Keep the next N queued books downloaded ahead of you (0 = off). */
  queueAhead: number
  /** Auto-download everything in Continue Listening. */
  continueListening: boolean
  /** Save a book's EPUB with its audio, for reading along offline. */
  ebooks: boolean
}

export interface AutoDownloadCandidate {
  itemId: string
  title: string
  author: string
}

/** The subset of a queue entry auto-download needs. Kept structural rather than
 *  importing QueueEntry so this module doesn't depend on the queue's full shape. */
export interface AutoDownloadQueueEntry {
  libraryItemId: string
  title: string
  author?: string
}

/** Sentinel for "no cap - use any available space" (the slider's far right). */
export const UNLIMITED_BYTES = -1

export interface DownloadsState {
  byId: ReadonlyMap<string, DownloadEntry>
  /** Cap on total download bytes; UNLIMITED_BYTES = no cap, 0 = downloads off. */
  maxBytes: number
  auto: AutoDownloadPrefs
}

/** How long a post-connect prefetch waits for the queue sync's pull to land before
 *  giving up on it. Bounded so this never becomes a standing subscription. */
const QUEUE_SETTLE_MS = 30000

/** Minimum gap between download-progress writes to the store.
 *
 *  expo-file-system reports every chunk, which on a fast connection is many
 *  callbacks a second; each one re-renders every subscriber. ~4 updates a second
 *  is smooth for a progress bar and cheap enough that a slow device keeps up. */
const PROGRESS_EMIT_MS = 250

const STORE_KEY = 'hs.downloads.v1'
const DEFAULT_MAX_BYTES = UNLIMITED_BYTES
const DEFAULT_AUTO: AutoDownloadPrefs = {
  onStart: false,
  queueAhead: 0,
  continueListening: true,
  ebooks: true,
}

let state: DownloadsState = { byId: new Map(), maxBytes: DEFAULT_MAX_BYTES, auto: DEFAULT_AUTO }
const listeners = new Set<() => void>()
// Live resumables, so a download can be cancelled. Not persisted.
const active = new Map<string, DownloadResumable>()
/** The one run allowed to write each book. Two runs for a book write the same
 *  files at once. Deleting the book drops its run, which then stops itself. */
const runs = new Map<string, symbol>()
/** True once the saved index is in memory. Until then "not downloaded" only
 *  means "not read yet", so nothing may download or save the index. */
let hydrated = false
let hydration: Promise<void> | null = null
/** Auto-downloads asked for before the account's downloads were known. */
const waiting = new Map<string, AutoDownloadCandidate>()
/** Copies the player could not read this run. They stream until replaced, even if
 *  their size turns out to be right. */
const unreadable = new Set<string>()
let latestContinueListening: AutoDownloadCandidate[] = []
// The single pending "wait for the queue pull after a reconnect" (see
// applyAutoDownloadsOnReconnect). Module-level so repeat reconnects replace the
// wait instead of stacking subscriptions and timers.
let queueSettleTimer: ReturnType<typeof setTimeout> | null = null
let queueSettleUnsub: (() => void) | null = null

function emit(next: Partial<DownloadsState>): void {
  state = { ...state, ...next }
  listeners.forEach((l) => l())
}

/**
 * Downloads that belong to another account or server. They stay on disk and in
 * the saved index, but every reader of `state.byId` (screens, playback, the car)
 * only ever sees the signed-in account's copies, so a shared or handed-over
 * phone does not show or play the previous account's books.
 */
let hidden = new Map<string, DownloadEntry>()
/** Last account seen signed in, kept so downloads still show offline on a cold
 *  start, before /api/me can answer. Cleared on sign-out. */
let lastOwner: string | null = null
const LAST_OWNER_KEY = 'hs.downloads.owner.v1'

function liveOwner(): string | null {
  const session = getSession()
  const me = getMeId()
  const server = currentServerId()
  if (!session || !me || !server) return null
  return `${server}|${me}`
}

/** The account downloads are shown for right now, or null when signed out. An
 *  offline or still-connecting launch has no session yet and uses the last one. */
function viewOwner(): string | null {
  return liveOwner() ?? lastOwner
}

/** Whether "this book is not downloaded" can be trusted enough to act on. */
function downloadsKnown(): boolean {
  return hydrated && liveOwner() !== null
}

function startWaiting(): void {
  if (waiting.size === 0 || !downloadsKnown()) return
  const items = [...waiting.values()]
  waiting.clear()
  for (const i of items) autoDownload(i.itemId, i.title, i.author)
}

/** Books lined up for one account must not download into the next one. */
function forgetCandidates(): void {
  waiting.clear()
  latestContinueListening = []
}

let wasLive = false

/** Re-split every entry into shown (this account's) and hidden. */
function regroup(): void {
  const live = liveOwner()
  if (live && live !== lastOwner) {
    lastOwner = live
    void AsyncStorage.setItem(LAST_OWNER_KEY, live).catch(() => {})
  }
  if (!live && wasLive) forgetCandidates()
  wasLive = live !== null
  const owner = viewOwner()
  const shown = new Map<string, DownloadEntry>()
  const away = new Map<string, DownloadEntry>()
  let claimed = false
  for (const map of [state.byId, hidden]) {
    for (const [id, e0] of map) {
      let e = e0
      // Untagged entries predate owners; the first live account claims them.
      // An owner naming the server by address is this account from before its
      // server id was known.
      const byAddress = e.owner?.startsWith('http') && e.owner.endsWith(`|${getMeId()}`)
      if (live && (!e.owner || byAddress)) {
        e = { ...e, owner: live }
        claimed = true
      }
      if (e.owner && e.owner !== owner) {
        away.set(id, e)
        continue
      }
      // Two records of one book: keep the one being written, else a finished one.
      const other = shown.get(id)
      if (other && (runs.has(id) || other.status === 'done')) continue
      shown.set(id, e)
    }
  }
  const changed =
    claimed ||
    shown.size !== state.byId.size ||
    [...shown.keys()].some((id) => state.byId.get(id) !== shown.get(id))
  hidden = away
  setCatalogHidden((id) => hidden.has(id) && !shown.has(id))
  if (changed) emit({ byId: shown })
  if (claimed) persist()
  startWaiting()
}
subscribeMeId(regroup)
subscribeSignedOut(() => {
  forgetCandidates()
  lastOwner = null
  void AsyncStorage.removeItem(LAST_OWNER_KEY).catch(() => {})
  regroup()
})

function persist(): void {
  // Saving before the index was read would replace it with an empty one, and
  // the next launch would then delete every folder as an orphan.
  if (!hydrated) return
  const payload = {
    // Cap schema marker: v2 payloads mean maxBytes 0 = downloads off and -1 =
    // unlimited. Absent marker = legacy payload where 0 meant unlimited.
    capV: 2,
    maxBytes: state.maxBytes,
    auto: state.auto,
    // Persist finished downloads (playable) AND interrupted ones (resumable).
    // A 'downloading' entry is written as 'failed': if we're reading it back at
    // all, the process died mid-transfer, so that's what it is on next launch.
    // Its completed tracks + partial-track resume token come along, which is
    // what lets a retry continue instead of restarting from zero.
    items: [
      ...state.byId.values(),
      ...[...hidden.values()].filter((e) => !state.byId.has(e.itemId)),
    ]
      .filter((e) => e.status === 'done' || e.status === 'failed' || e.status === 'downloading')
      .map((e) => (e.status === 'downloading' ? { ...e, status: 'failed' as const } : e)),
  }
  void AsyncStorage.setItem(STORE_KEY, JSON.stringify(payload)).catch(() => {})
}

export function getDownloadsState(): DownloadsState {
  return state
}

export function subscribeDownloads(fn: () => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

export function downloadFor(itemId: string): DownloadEntry | undefined {
  return state.byId.get(itemId)
}

export function isDownloaded(itemId: string): boolean {
  return state.byId.get(itemId)?.status === 'done'
}

/**
 * A download that stopped partway (failed, or interrupted by the app closing).
 * The book is listed offline but cannot play until the download finishes;
 * calling downloadItem() again resumes it from where it stopped.
 */
export function isDownloadIncomplete(itemId: string): boolean {
  return state.byId.get(itemId)?.status === 'failed'
}

/** The server no longer has this downloaded book (see DownloadEntry.goneFromServer). */
export function isGoneFromServer(itemId: string): boolean {
  return state.byId.get(itemId)?.goneFromServer === true
}

function setGoneFromServer(itemId: string, gone: boolean): void {
  const cur = state.byId.get(itemId)
  if (!cur || (cur.goneFromServer === true) === gone) return
  patch(itemId, { goneFromServer: gone || undefined })
  persist()
  if (gone) breadcrumb('downloads', `${itemId.slice(0, 8)} is no longer on the server`)
}

/** The toast for a book that could not start offline, naming an unfinished download. */
export function offlinePlayBlockedMessage(itemId?: string): string {
  if (itemId && state.byId.get(itemId)?.damaged) {
    return 'This download is damaged - reconnect and it will be downloaded again'
  }
  return itemId && isDownloadIncomplete(itemId)
    ? "This download didn't finish - reconnect to finish it"
    : "You're offline - only downloaded books can play"
}

/** Load persisted downloads on app start. Runs once; later calls wait for it. */
export function hydrateDownloads(): Promise<void> {
  hydration ??= readDownloads()
  return hydration
}

async function readDownloads(): Promise<void> {
  try {
    lastOwner = (await AsyncStorage.getItem(LAST_OWNER_KEY)) || lastOwner
    const raw = await AsyncStorage.getItem(STORE_KEY)
    if (!raw) {
      hydrated = true
      regroup()
      return
    }
    let parsed: {
      capV?: number
      maxBytes?: number
      auto?: Partial<AutoDownloadPrefs>
      items?: DownloadEntry[]
    }
    try {
      parsed = JSON.parse(raw)
    } catch {
      // Unreadable for good: start empty. Any other failure leaves the index
      // alone so the next launch can read it.
      hydrated = true
      return
    }
    const byId = new Map<string, DownloadEntry>()
    // Heal absolute file:// URIs against the current document dir. On iOS the
    // container path changes on every app update/reinstall, so the URIs we
    // persisted point at a dead container path even though the files survive.
    let healed = false
    for (const e of parsed.items ?? []) {
      // Anything not already finished was interrupted mid-transfer (the process
      // died); surface it as failed-but-resumable rather than silently gone.
      const status: DownloadStatus = e.status === 'done' ? 'done' : 'failed'
      const rebased = rebaseEntry({ ...e, status })
      // If nothing survived on disk - no completed tracks AND no partial - the
      // download is truly gone (app data cleared), so drop it rather than claim
      // it's saved. A partial alone is still worth keeping: it's a resume point.
      if (rebased.tracks.length === 0 && !rebased.partial) {
        healed = true
        continue
      }
      if (
        rebased.coverUri !== e.coverUri ||
        rebased.partial?.uri !== e.partial?.uri ||
        rebased.tracks.some((t, i) => t.uri !== e.tracks[i]?.uri)
      ) {
        healed = true
      }
      byId.set(e.itemId, {
        ...rebased,
        error: status === 'failed' ? (e.error ?? 'interrupted') : rebased.error,
      })
    }
    // Migrate legacy payloads (no capV): 0 used to mean "no limit" before it
    // became "downloads off" - carry those users over to the unlimited sentinel.
    let maxBytes = parsed.maxBytes ?? DEFAULT_MAX_BYTES
    if (!parsed.capV && maxBytes <= 0) maxBytes = UNLIMITED_BYTES
    emit({
      byId,
      maxBytes,
      auto: { ...DEFAULT_AUTO, ...(parsed.auto ?? {}) },
    })
    hydrated = true
    // Rewrite the index with healed URIs so later saves don't reintroduce the
    // stale container path.
    if (healed) persist()
    // Reclaim space from folders no entry points at anymore (every account's).
    void sweepOrphanedDownloads(byId)
    regroup()
    // Connecting may have beaten this hydrate, in which case its call found
    // nothing to move. The run itself waits for a session.
    migrateOversizedDownloads()
    // Seed the offline catalog from what we know locally, so downloaded books are
    // browseable offline even before (or without) a richer server-detail backfill.
    // libraryId isn't stored per download; a shared 'offline' placeholder is fine -
    // the Library screen only needs a stable id to mount its list offline.
    void backfillFromDownloads(
      [...state.byId.values()].map((e) => ({
        id: e.itemId,
        libraryId: 'offline',
        title: e.title,
        author: e.author,
        duration: e.duration,
        addedAt: 0,
      })),
    )
  } catch {
    // Not loaded this launch; nothing downloads or saves over it.
  }
}

function upsert(entry: DownloadEntry): void {
  const byId = new Map(state.byId)
  const owner = entry.owner ?? state.byId.get(entry.itemId)?.owner ?? viewOwner() ?? undefined
  byId.set(entry.itemId, owner ? { ...entry, owner } : entry)
  emit({ byId })
}

/**
 * Last path segment of a uri (e.g. "track-0.m4a"), ignoring its directory.
 *
 * Trailing slashes are stripped first: expo-file-system reports DIRECTORY uris
 * with one ("file:///.../downloads/li_abc/") and file uris without, so without
 * the strip a directory would resolve to the empty string.
 */
function baseName(uri: string): string {
  const clean = uri.split('?')[0].replace(/\/+$/, '')
  const slash = clean.lastIndexOf('/')
  return slash >= 0 ? clean.slice(slash + 1) : clean
}

/**
 * Re-point a persisted entry's file URIs at the CURRENT document directory.
 *
 * iOS moves the app's data container to a new UUID path on every update/reinstall,
 * so the absolute file:// URIs we persisted (track uri, coverUri) go stale even
 * though the files themselves survive under Documents. The on-disk layout is
 * deterministic - downloads/<itemId>/<fileName> - so we rebuild each uri from the
 * live document dir plus the file name we stored. Returns the entry with healed
 * URIs, dropping any track/cover whose file is missing under the new path.
 */
function rebaseEntry(entry: DownloadEntry): DownloadEntry {
  const dir = itemDir(entry.itemId)
  const tracks = entry.tracks
    .map((t) => {
      const file = new File(dir, baseName(t.uri))
      return file.exists ? { ...t, uri: file.uri } : null
    })
    .filter((t): t is DownloadedTrack => t !== null)

  let coverUri: string | null = null
  if (entry.coverUri) {
    const coverFile = new File(dir, baseName(entry.coverUri))
    if (coverFile.exists) coverUri = coverFile.uri
  }

  // Heal the resume point the same way. If the half-written file is gone the
  // resume token is meaningless, so drop it and let that track start over -
  // the already-completed tracks are still worth keeping.
  let partial: PartialTrack | undefined
  if (entry.partial) {
    const pf = new File(dir, baseName(entry.partial.uri))
    if (pf.exists) partial = { ...entry.partial, uri: pf.uri, bytes: pf.size ?? 0 }
  }

  return { ...entry, tracks, coverUri, partial }
}

function patch(itemId: string, p: Partial<DownloadEntry>): void {
  const cur = state.byId.get(itemId)
  if (!cur) return
  upsert({ ...cur, ...p })
}

function itemDir(itemId: string): Directory {
  return new Directory(Paths.document, 'downloads', itemId)
}

/** How long one "is this part ready" request may wait. The server itself gives
 *  up after 15 minutes of cutting and answers 503. */
const PART_READY_TIMEOUT_MS = 16 * 60 * 1000
/** Rounds of 503 part_not_ready to sit through before calling the part stuck. */
const PART_READY_MAX_WAITS = 20

/** The server answered that it cannot provide a part at all. */
class PartUnavailableError extends Error {
  constructor(readonly status: number) {
    super(`part_unavailable ${status}`)
  }
}

/**
 * Wait until the server has a part ready to send.
 *
 * A part the server has not cut yet is made on demand, and the request for it
 * is held open until it is done - minutes for a four-hour part. The file
 * download would time out long before that, so ask first with a HEAD (which
 * waits the same way, and whose answer is cheap), and only download once the
 * part is there. 503 part_not_ready means "still going, ask again after
 * Retry-After".
 */
async function waitForPart(url: string): Promise<void> {
  for (let round = 0; round < PART_READY_MAX_WAITS; round += 1) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), PART_READY_TIMEOUT_MS)
    let res: Response
    try {
      res = await fetch(url, { method: 'HEAD', signal: controller.signal })
    } catch {
      throw new Error('part_unreachable')
    } finally {
      clearTimeout(timer)
    }
    if (res.ok) return
    if (res.status !== 503) throw new PartUnavailableError(res.status)
    const retryAfter = Number(res.headers.get('Retry-After'))
    const waitSec = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 300) : 30
    await new Promise((r) => setTimeout(r, waitSec * 1000))
  }
  throw new Error('part_not_ready')
}

/** One file to fetch for a download: a book file or a server part. */
interface DownloadSource {
  index: number
  /** Server path, turned into a fetchable url by mediaUrl(). */
  contentUrl: string
  /** Name on disk inside the book's folder. */
  fileName: string
  startOffset: number
  duration: number
}

/**
 * AAC frames per second of audio, taken at 48 kHz (1024 samples a frame). The
 * frame count is what sizes an MP4's sample table, which Media3 holds in memory
 * whole: roughly 24 bytes a frame.
 */
const AAC_FRAMES_PER_SEC = 48000 / 1024

/** Frames past which a single MP4 file is treated as too big to open. The 70-hour
 *  book that failed had ~10.9M; this leaves room for books half that long,
 *  which open, while catching anything in the range that does not. */
const OVERSIZED_FRAMES = 4_500_000

/**
 * A finished download that is ONE huge MP4-family file - the shape the player
 * cannot open (its sample table outgrows the heap, HS-MOBILEAPP-44). Such a copy
 * is replaced by server parts when the server offers them (see
 * migrateOversizedDownloads), and until then playback prefers streaming the
 * parts over this file.
 */
export function isOversizedDownload(e: DownloadEntry): boolean {
  if (e.layout === 'parts' || e.tracks.length !== 1) return false
  const only = e.tracks[0]
  if (!/\.(m4a|m4b|mp4)$/i.test(baseName(only.uri))) return false
  const seconds = only.duration > 0 ? only.duration : e.duration
  return seconds * AAC_FRAMES_PER_SEC > OVERSIZED_FRAMES
}

/** The whole file's size as the server reported it with the transfer, or 0. */
function fullSize(result: { status: number; headers: Record<string, string> }): number {
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(result.headers ?? {})) headers[k.toLowerCase()] = v
  if (headers['content-encoding']) return 0
  if (result.status === 206)
    return Number(/\/(\d+)$/.exec(headers['content-range'] ?? '')?.[1]) || 0
  return Number(headers['content-length']) || 0
}

function extFor(mimeType: string, contentUrl: string): string {
  if (mimeType.includes('mp4') || mimeType.includes('m4b') || mimeType.includes('m4a')) return 'm4a'
  if (mimeType.includes('mpeg') || mimeType.includes('mp3')) return 'mp3'
  if (mimeType.includes('ogg')) return 'ogg'
  const m = /\.([a-z0-9]{2,4})(?:\?|$)/i.exec(contentUrl)
  return m ? m[1] : 'mp3'
}

/**
 * Download all of an item's audio (and its cover) into app storage. Starts an
 * ABS play session only to enumerate the audio tracks + chapters, then closes
 * it immediately (this is not a listening session). Idempotent: a book already
 * downloaded or in flight is a no-op.
 */
export async function downloadItem(itemId: string, title: string, author: string): Promise<void> {
  await hydrateDownloads()
  if (!hydrated || state.maxBytes === 0) return
  if (runs.has(itemId)) return
  const existing = state.byId.get(itemId)
  if (existing && (existing.status === 'done' || existing.status === 'downloading')) return
  const run = Symbol(itemId)
  runs.set(itemId, run)
  const mine = (): boolean => runs.get(itemId) === run
  const stopIfCancelled = (): void => {
    if (!mine()) throw new Error('download_cancelled')
  }

  // Resume point from an interrupted run, if any: the tracks that finished and
  // the one that was in flight. Retrying a failed download continues from here.
  let priorTracks = existing?.tracks ?? []
  let priorPartial = existing?.partial

  upsert({
    itemId,
    title,
    author,
    status: 'queued',
    progress: existing?.progress ?? 0,
    bytes: existing?.bytes ?? 0,
    coverUri: existing?.coverUri ?? null,
    duration: existing?.duration ?? 0,
    chapters: existing?.chapters ?? [],
    tracks: priorTracks,
    partial: priorPartial,
    layout: existing?.layout,
    checked: existing?.checked,
  })

  let sessionId: string | null = null
  let sessionResumeTime = 0
  let sessionDuration = 0
  try {
    // 'download' gives this session its own deviceId. Without it ABS treats it
    // as the same device as the player and force-closes the live listening
    // session (PlaybackSessionManager.startSession), silently stopping playback
    // mid-listen - the auto-download-while-listening bug.
    const session = await startPlay(itemId, 'download')
    sessionId = session.id
    sessionResumeTime = Math.max(0, session.currentTime ?? 0)
    sessionDuration = session.duration
    stopIfCancelled()
    const dir = itemDir(itemId)
    if (!dir.exists) dir.create({ intermediates: true })

    // A book the server offers as small parts is downloaded AS those parts.
    // A huge single-file .m4b saved as-is cannot be opened by the player at all
    // (its sample table outgrows the heap, HS-MOBILEAPP-44), so the parts are
    // the only copy worth having. Everything else keeps the book's own files.
    const parts = await partsFor(itemId)
    stopIfCancelled()
    const layout: DownloadEntry['layout'] = parts ? 'parts' : undefined
    const audioTracks: DownloadSource[] = parts
      ? parts.map((p) => ({
          index: p.index,
          contentUrl: p.url,
          fileName: `part-${p.index}.m4a`,
          startOffset: p.start,
          duration: p.duration,
        }))
      : session.audioTracks.map((t) => ({
          index: t.index,
          contentUrl: t.contentUrl,
          fileName: `track-${t.index}.${extFor(t.mimeType, t.contentUrl)}`,
          startOffset: t.startOffset,
          duration: t.duration,
        }))
    // A resume point left by the OTHER layout (the server started or stopped
    // offering parts since) names different files, so it cannot be continued.
    // Start clean rather than mix the two. Same for one that cannot be trusted.
    if (
      existing &&
      (existing.layout !== layout || !existing.checked) &&
      (priorTracks.length > 0 || priorPartial)
    ) {
      for (const f of [...priorTracks.map((t) => t.uri), priorPartial?.uri]) {
        if (!f) continue
        try {
          const file = new File(dir, baseName(f))
          if (file.exists) file.delete()
        } catch {
          // leftovers are reclaimed with the folder when the book is removed
        }
      }
      priorTracks = []
      priorPartial = undefined
    }
    breadcrumb(
      'downloads',
      `download ${itemId.slice(0, 8)}: ${audioTracks.length} ${parts ? 'parts' : 'files'}${priorTracks.length > 0 || priorPartial ? ' (resuming)' : ''}`,
    )

    patch(itemId, {
      status: 'downloading',
      duration: session.duration,
      chapters: session.chapters ?? [],
      tracks: priorTracks,
      partial: priorPartial,
      layout,
      checked: true,
    })

    const totalDuration = Math.max(1, session.duration)
    // Carry over tracks a previous run already finished, so we neither re-fetch
    // them nor lose them. Keyed by index - track order comes from the session.
    const doneIndexes = new Set(priorTracks.map((t) => t.index))
    const downloaded: DownloadedTrack[] = [...priorTracks]
    let cumulativeBytes = priorTracks.reduce((s, t) => {
      const f = new File(dir, baseName(t.uri))
      return s + (f.exists ? (f.size ?? 0) : 0)
    }, 0)

    for (const track of audioTracks) {
      if (doneIndexes.has(track.index)) continue

      const dest = new File(dir, track.fileName)
      // Resume this track only if the interrupted run stopped inside THIS one
      // and its half-written file is still on disk.
      const resumeData =
        priorPartial && priorPartial.index === track.index && dest.exists
          ? priorPartial.resumeData
          : undefined
      // A stale partial for a different track (or a vanished file) is dead
      // weight - clear it so we don't try to resume against the wrong file.
      if (!resumeData && dest.exists && priorPartial?.index === track.index) {
        try {
          dest.delete()
        } catch {
          // fall through; the download overwrites it
        }
      }

      // expo-file-system fires this for every chunk written - many times a
      // second on a fast connection. Each call used to patch() -> emit(), which
      // re-renders every subscriber of the downloads store, and on a slow device
      // React gave up: "Maximum update depth exceeded", thrown from the emit
      // inside the progress callback (HS-MOBILEAPP-E, a 2-core Android 11 phone
      // downloading in the background).
      //
      // A download bar does not need more than a few updates a second, so the
      // store write is throttled to PROGRESS_EMIT_MS. The LATEST value is always
      // kept and flushed by the next call past the interval, so the bar cannot
      // freeze mid-download; completion is written by the code after the
      // transfer (which sets progress 1 / done) rather than by a trailing tick,
      // so a dropped final callback costs nothing.
      let lastEmit = 0
      const onProgress = (p: {
        totalBytesWritten: number
        totalBytesExpectedToWrite: number
      }): void => {
        const now = Date.now()
        if (!mine() || now - lastEmit < PROGRESS_EMIT_MS) return
        lastEmit = now
        const trackFrac =
          p.totalBytesExpectedToWrite > 0 ? p.totalBytesWritten / p.totalBytesExpectedToWrite : 0
        // Weight each track by its share of the book's duration.
        const doneDuration = downloaded.reduce((s, t) => s + t.duration, 0)
        const overall = (doneDuration + trackFrac * track.duration) / totalDuration
        patch(itemId, {
          progress: Math.min(0.999, overall),
          bytes: cumulativeBytes + p.totalBytesWritten,
        })
      }

      // A server part may still need cutting; wait for it rather than let the
      // download time out on a request the server is holding open.
      if (layout === 'parts') {
        try {
          await waitForPart(mediaUrl(track.contentUrl))
        } catch (e) {
          // The server cannot make this book's parts. Forget them, so a retry
          // downloads the book's own files instead.
          if (e instanceof PartUnavailableError) markPartsFailed(itemId)
          throw e
        }
        stopIfCancelled()
      }

      const resumable = createDownloadResumable(
        mediaUrl(track.contentUrl),
        dest.uri,
        {},
        onProgress,
        resumeData,
      )
      active.set(itemId, resumable)
      // Record where we are BEFORE the transfer, so a hard kill mid-download
      // still leaves a resume point on disk. There's no token yet on a fresh
      // track, so this alone resumes at the partial file's size; the catch block
      // upgrades it with a real pauseAsync() token when the failure is graceful.
      patch(itemId, {
        partial: {
          index: track.index,
          uri: dest.uri,
          startOffset: track.startOffset,
          duration: track.duration,
          contentUrl: track.contentUrl,
          resumeData,
          bytes: dest.exists ? (dest.size ?? 0) : 0,
        },
      })
      persist()

      const result = resumeData ? await resumable.resumeAsync() : await resumable.downloadAsync()
      if (active.get(itemId) === resumable) active.delete(itemId)
      stopIfCancelled()
      if (!result) throw new Error('download_stopped')
      // An error page saved as audio would pass for a finished track and then
      // fail to play; count it as a failed download instead.
      if (result.status >= 400) {
        try {
          if (dest.exists) dest.delete()
        } catch {
          // the retry overwrites it
        }
        throw new Error(`download_http_${result.status}`)
      }
      const info = dest.exists ? (dest.size ?? 0) : 0
      const want = fullSize(result)
      if (want && info !== want) {
        // Not a resume point either: the bytes on disk are not a clean start.
        try {
          if (dest.exists) dest.delete()
        } catch {
          // the retry overwrites it
        }
        patch(itemId, { partial: undefined })
        throw new Error(`download_size ${info} of ${want}`)
      }
      cumulativeBytes += info
      downloaded.push({
        index: track.index,
        uri: dest.uri,
        startOffset: track.startOffset,
        duration: track.duration,
        size: info,
      })
      // This track is whole now: fold it into tracks and drop the resume point,
      // then checkpoint. A kill after this resumes at the NEXT track.
      patch(itemId, { tracks: [...downloaded], bytes: cumulativeBytes, partial: undefined })
      persist()
    }

    // Cover: best-effort, not fatal if it fails.
    let coverUri: string | null = null
    try {
      const coverFile = new File(dir, 'cover.jpg')
      const cres = createDownloadResumable(coverUrl(itemId), coverFile.uri, {})
      const r = await cres.downloadAsync()
      if (r && coverFile.exists) coverUri = coverFile.uri
    } catch {
      // no cover offline; the player falls back to the typeset cover
    }
    stopIfCancelled()

    patch(itemId, {
      status: 'done',
      progress: 1,
      bytes: cumulativeBytes,
      coverUri,
      tracks: downloaded,
      partial: undefined,
      error: undefined,
      layout,
    })
    persist()
    runs.delete(itemId)
    breadcrumb(
      'downloads',
      `download ${itemId.slice(0, 8)} done (${Math.round(cumulativeBytes / 1e6)} MB)`,
    )
    // The book may be loaded and streaming right now - it usually is, since
    // starting a book is what auto-downloads it. Nothing used to tell the player,
    // so it kept streaming (and, for a huge file, kept failing) with the copy
    // sitting on disk (HS-MOBILEAPP-44: "downloaded" flipped to true two minutes
    // after a play that had to stream).
    void adoptDownloadIfLoaded(itemId)

    // Snapshot the book's library metadata (genres, series, narrator, year) so
    // Home / Library / Series can browse it offline. Best-effort: the download
    // itself is already done and plays fine without this.
    try {
      const detail = await getItemDetail(itemId)
      await saveCatalogItem(detail, sessionDuration)
      void saveEbookWithDownload(detail, state.auto.ebooks)
      // If it's part of a series, also capture the WHOLE series' metadata (not
      // audio) so the series page shows the full reading order offline - the
      // undownloaded siblings appear as greyed "not downloaded" skeletons.
      const seriesRef = detail.media.metadata.series?.[0]
      if (seriesRef) {
        const allSeries = await getLibrarySeries(detail.libraryId)
        const match = allSeries.find((s) => s.id === seriesRef.id)
        if (match) await saveSeriesSkeleton(match.id, match.name, match.books ?? [])
      }
    } catch {
      // Rich offline browse for this item is degraded, but playback is intact.
    }
  } catch (e) {
    const msg = (e as Error).message
    // Not ours any more: the delete that took it already removed entry + files.
    if (mine()) {
      const resumable = active.get(itemId)
      active.delete(itemId)
      breadcrumb('downloads', `download ${itemId.slice(0, 8)} failed: ${msg}`)
      // Capture a fresh resume token where we can. On a network drop the
      // resumable is still live, and pauseAsync() yields the exact byte offset
      // to continue from - better than the pre-transfer checkpoint. Best-effort:
      // if it fails we keep the coarser checkpoint already on disk.
      let resumeData: string | undefined
      try {
        resumeData = (await resumable?.pauseAsync())?.resumeData
      } catch {
        // keep the existing checkpoint
      }
      const cur = state.byId.get(itemId)
      patch(itemId, {
        status: 'failed',
        error: msg,
        partial: cur?.partial && resumeData ? { ...cur.partial, resumeData } : cur?.partial,
        // Opening the play session 404s when the book itself is gone, as opposed
        // to one of its files (download_http_404), which a fresh download fixes.
        goneFromServer:
          e instanceof ABSRequestError && e.status === 404 && !sessionId
            ? true
            : cur?.goneFromServer,
      })
      persist()
      // List it offline (with its "download incomplete" badge) right away,
      // as hydrate does on the next launch; without a row it stays hidden until
      // then. INSERT OR IGNORE, so a richer row already there is kept.
      const failed = state.byId.get(itemId)
      if (failed && (failed.tracks.length > 0 || failed.partial || failed.bytes > 0)) {
        void backfillFromDownloads([
          {
            id: itemId,
            libraryId: 'offline',
            title: failed.title,
            author: failed.author,
            duration: failed.duration,
            addedAt: 0,
          },
        ])
      }
    }
  } finally {
    if (mine()) runs.delete(itemId)
    if (sessionId) {
      try {
        await closeSession(sessionId, {
          currentTime: Math.round(sessionResumeTime),
          timeListened: 0,
          duration: sessionDuration,
        })
      } catch {
        // ignore
      }
    }
  }
}

/** Cancel an in-flight download and remove its partial files. */
export async function cancelDownload(itemId: string): Promise<void> {
  await deleteDownload(itemId)
}

function normalizeTitle(s: string | null | undefined): string {
  return (s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/**
 * The server's current copy of a book whose own id is gone. Replacing a book's
 * file on the server often makes it a NEW library item (and deletes the old
 * one), so the downloaded id answers 404 forever. Look it up by title, preferring
 * the same author and a copy the server can play.
 */
async function findReplacement(
  oldId: string,
  title: string,
  author: string,
): Promise<string | null> {
  const wantTitle = normalizeTitle(title)
  if (!wantTitle) return null
  const wantAuthor = normalizeTitle(author)
  const libraries = (await getLibraries()).filter((l) => l.mediaType === 'book')
  for (const lib of libraries) {
    const hits = await searchLibrary(lib.id, title, 10).catch(() => [])
    for (const item of hits) {
      // The old entry itself can still be listed as missing; it is not a copy.
      if (item.id === oldId || item.isMissing || item.isInvalid) continue
      const meta = item.media?.metadata
      if (normalizeTitle(meta?.title) !== wantTitle) continue
      if (wantAuthor && !normalizeTitle(meta?.authorName).includes(wantAuthor)) continue
      return item.id
    }
  }
  return null
}

async function itemExists(itemId: string): Promise<boolean> {
  try {
    const detail = await getItemDetail(itemId)
    return !detail.isMissing && !detail.isInvalid
  } catch (e) {
    if (e instanceof ABSRequestError && e.status === 404) return false
    throw e
  }
}

export type RedownloadResult =
  { kind: 'started'; itemId: string; replaced: boolean } | { kind: 'not_found' }

/**
 * Throw away a book's local copy and download the server's current one.
 *
 * For a download the server can no longer serve: a retry resumes the old files
 * and the old resume point, so it keeps failing (404) once the file on the
 * server was replaced. This starts clean instead. When the book's own id is
 * gone, it finds the replacement by title and author, moves the local listening
 * place to it if that copy has none, and downloads that.
 *
 * The old copy is only removed once a target is known, so a book that is simply
 * not on the server any more keeps playing offline.
 */
export async function redownloadItem(itemId: string): Promise<RedownloadResult> {
  const entry = state.byId.get(itemId)
  const title = entry?.title ?? ''
  const author = entry?.author ?? ''

  let targetId: string | null = itemId
  if (!(await itemExists(itemId))) targetId = await findReplacement(itemId, title, author)
  if (!targetId) {
    breadcrumb('downloads', `redownload ${itemId.slice(0, 8)}: not on the server any more`)
    return { kind: 'not_found' }
  }
  const replaced = targetId !== itemId

  if (replaced) {
    // Dynamic import: progress imports from this module's dependents, and the
    // place only needs moving on this rare path.
    const { progressFor, recordLocalProgress } = await import('@/store/progress')
    const old = progressFor(itemId)
    const current = progressFor(targetId)
    if (old && old.currentTime > 0 && !current) {
      recordLocalProgress(targetId, old.currentTime, old.duration)
    }
  }

  breadcrumb(
    'downloads',
    `redownload ${itemId.slice(0, 8)}${replaced ? ` as ${targetId.slice(0, 8)}` : ''}`,
  )
  await deleteDownload(itemId)
  // The replacement may already be downloaded (or downloading); keep that copy.
  const existing = state.byId.get(targetId)
  if (existing && (existing.status === 'done' || existing.status === 'downloading')) {
    return { kind: 'started', itemId: targetId, replaced }
  }
  if (existing) await deleteDownload(targetId)
  void downloadItem(targetId, title, author)
  return { kind: 'started', itemId: targetId, replaced }
}

/** Delete a downloaded (or partially downloaded) book and free its space. */
export async function deleteDownload(itemId: string): Promise<void> {
  // Stop a download in flight first, so it cannot write into the folder or
  // bring the entry back.
  runs.delete(itemId)
  waiting.delete(itemId)
  unreadable.delete(itemId)
  const loading = active.get(itemId)
  if (loading) {
    active.delete(itemId)
    try {
      await loading.cancelAsync()
    } catch {
      // the delete below wins either way
    }
  }
  // A move to parts in flight for this book is writing into the folder about to
  // go; stop it first so it does not recreate files or swap in a dead entry.
  const moving = migrationActive.get(itemId)
  if (moving) {
    migrationActive.delete(itemId)
    try {
      await moving.cancelAsync()
    } catch {
      // the delete below wins either way
    }
  }
  try {
    // Another account on this device may hold the same book in the same folder.
    const dir = itemDir(itemId)
    if (dir.exists && !hidden.has(itemId)) dir.delete()
  } catch {
    // ignore fs errors; still drop it from the index
  }
  const byId = new Map(state.byId)
  byId.delete(itemId)
  emit({ byId })
  persist()
  // Drop its offline browse metadata too.
  void removeCatalogItem(itemId)
  // If the player is holding THIS book on a file:// url, that url now points at
  // a file we just deleted. Nothing else tells it, so it keeps trying to play a
  // path that cannot open: the reload fails in milliseconds, the retry cap
  // trips, and the listener gets "Playback stopped" with no way out
  // (HS-MOBILEAPP-2 - reported with downloaded:false alongside localSource:true,
  // which is exactly this mismatch: the downloads index had dropped the book
  // while the loaded track still pointed into it).
  //
  // Re-resolve so it falls back to streaming. Dynamic import because playback
  // imports this module, so a static one would close a cycle.
  void reResolveIfPlaying(itemId)
}

/**
 * Reload a book from its best remaining source, if it is the one loaded.
 *
 * Called after the local copy goes away. Best-effort throughout: this runs on a
 * delete path, and a failure here must never stop the delete from completing.
 */
async function reResolveIfPlaying(itemId: string): Promise<void> {
  try {
    const [{ getState }, { playItemById }] = await Promise.all([
      import('./store'),
      import('./playback'),
    ])
    const s = getState()
    if (s.nowPlaying?.itemId !== itemId) return
    if (!s.nowPlaying.url?.startsWith('file://')) return
    // A book deleted BECAUSE it just finished (removeDownloadOnFinish) must not
    // be re-resolved: it would open a streaming session for a book nobody is
    // listening to any more, which is the phantom-listen shape loadPreview was
    // written to avoid. Only a book still in progress needs its source back.
    const { isFinished } = await import('@/store/progress')
    if (isFinished(itemId)) return
    breadcrumb('play', `download removed for ${itemId.slice(0, 8)} while loaded; re-resolving`)
    await playItemById(itemId, s.isPlaying, { resumeAt: s.position })
  } catch {
    // Best-effort: the delete itself has already succeeded.
  }
}

/**
 * Move the player onto a finished (or re-shaped) download of the book it has
 * loaded, when that copy is now the better source.
 *
 * Only while paused: swapping the source reloads the player, which a listener
 * would hear. If the book is playing, wait for the next pause (or for the book
 * to change, which makes it moot). Best-effort throughout.
 */
async function adoptDownloadIfLoaded(itemId: string): Promise<void> {
  try {
    const [{ getState, subscribe }, { playItemById }] = await Promise.all([
      import('./store'),
      import('./playback'),
    ])
    // The copy wins only when it is playable and not already what is loaded.
    const wanted = (): boolean => {
      const s = getState()
      const np = s.nowPlaying
      if (!np || np.itemId !== itemId || s.carActive || !np.url) return false
      const local = localSourceFor(itemId)
      if (!local || isOversizedDownload(local)) return false
      const first = [...local.tracks].sort((a, b) => a.startOffset - b.startOffset)[0]
      return !!first && np.url !== first.uri
    }
    const swap = (): void => {
      const s = getState()
      breadcrumb(
        'play',
        `download ready for ${itemId.slice(0, 8)} while loaded; switching to it @${Math.round(s.position)}s`,
      )
      void playItemById(itemId, false, { resumeAt: s.position }).catch(() => {})
    }
    if (!wanted()) return
    if (!getState().isPlaying) {
      swap()
      return
    }
    const unsubscribe = subscribe(() => {
      const s = getState()
      if (s.nowPlaying?.itemId !== itemId) {
        unsubscribe()
        return
      }
      if (s.isPlaying) return
      unsubscribe()
      if (wanted()) swap()
    })
  } catch {
    // The download itself is done; the next play picks it up regardless.
  }
}

// ---- moving huge single-file downloads to server parts ----

/** In-flight part fetches of a migration, so deleting the book can stop them. */
const migrationActive = new Map<string, DownloadResumable>()
let migrating = false
let migrationTimer: ReturnType<typeof setTimeout> | null = null
/** How long after connecting the migration waits, to stay off the launch path. */
const MIGRATION_DELAY_MS = 30_000
/** Headroom kept free on top of the new copy while both exist on disk. */
const MIGRATION_SPARE_BYTES = 500 * 1024 * 1024

/**
 * Replace every downloaded huge single MP4 file with the server's parts of
 * the same book, in the background, one book at a time.
 *
 * Such a download cannot be played (see isOversizedDownload), and nothing the
 * listener can do fixes it - so this happens on its own. The parts are fetched
 * next to the old file (each under a temporary name, renamed only once whole,
 * so a part on disk under its real name is always complete and an interrupted
 * run picks up where it stopped). When every part is in, the entry's tracks
 * are swapped in one write and only then is the old file deleted. Until then
 * the old file stays, and online playback streams the parts instead of it.
 *
 * Skipped on cellular (it is the size of the book), when the disk cannot hold
 * both copies at once, and against a server with no parts for the book. Safe to
 * call on every connect.
 */
export function migrateOversizedDownloads(delayMs = MIGRATION_DELAY_MS): void {
  if (migrating) return
  const any = [...state.byId.values()].some((e) => e.status === 'done' && isOversizedDownload(e))
  if (!any) return
  // The latest call wins: an earlier one (say, at launch before connecting)
  // may fire with no session, so re-arm rather than keep it.
  if (migrationTimer) clearTimeout(migrationTimer)
  migrationTimer = setTimeout(() => {
    migrationTimer = null
    void runMigration()
  }, delayMs)
}

async function runMigration(): Promise<void> {
  if (migrating) return
  migrating = true
  try {
    const ids = [...state.byId.values()]
      .filter((e) => e.status === 'done' && isOversizedDownload(e))
      .map((e) => e.itemId)
    for (const id of ids) {
      if (!getSession()) break
      try {
        await migrateOne(id)
      } catch (e) {
        breadcrumb(
          'downloads',
          `move to parts for ${id.slice(0, 8)} stopped: ${(e as Error).message}`,
        )
      }
    }
  } finally {
    migrating = false
  }
}

async function migrateOne(itemId: string): Promise<void> {
  const entry = state.byId.get(itemId)
  if (!entry || entry.status !== 'done' || !isOversizedDownload(entry)) return
  const parts = await partsFor(itemId)
  if (!parts) return

  const net = await NetInfo.fetch().catch(() => null)
  if (net?.type === 'cellular') {
    breadcrumb('downloads', `move to parts for ${itemId.slice(0, 8)} waits for Wi-Fi`)
    return
  }

  const dir = itemDir(itemId)
  const oldName = baseName(entry.tracks[0].uri)
  const oldFile = new File(dir, oldName)
  const oldBytes = (oldFile.exists ? oldFile.size : null) ?? entry.bytes
  // Parts already on disk from an earlier, interrupted run count as room made.
  const have = parts.reduce((sum, p) => {
    const f = new File(dir, `part-${p.index}.m4a`)
    return sum + (f.exists ? (f.size ?? 0) : 0)
  }, 0)
  const free = diskSpace().free
  if (free > 0 && free < Math.max(0, oldBytes - have) + MIGRATION_SPARE_BYTES) {
    breadcrumb(
      'downloads',
      `move to parts for ${itemId.slice(0, 8)} needs ${Math.round((oldBytes - have) / 1e6)} MB free; skipped`,
    )
    return
  }

  breadcrumb('downloads', `moving ${itemId.slice(0, 8)} to ${parts.length} parts`)
  const tracks: DownloadedTrack[] = []
  let bytes = 0
  for (const p of parts) {
    const finalName = `part-${p.index}.m4a`
    const final = new File(dir, finalName)
    if (!final.exists) {
      const tmp = new File(dir, `${finalName}.partial`)
      if (tmp.exists) tmp.delete()
      try {
        await waitForPart(mediaUrl(p.url))
      } catch (e) {
        if (e instanceof PartUnavailableError) markPartsFailed(itemId)
        throw e
      }
      if (!state.byId.has(itemId)) return
      const resumable = createDownloadResumable(mediaUrl(p.url), tmp.uri, {})
      migrationActive.set(itemId, resumable)
      const result = await resumable.downloadAsync()
      const cancelled = migrationActive.get(itemId) !== resumable
      migrationActive.delete(itemId)
      // Deleted (or cancelled) meanwhile: the folder is going, nothing to swap.
      if (cancelled || !state.byId.has(itemId)) return
      if (!result || result.status < 200 || result.status >= 300) {
        try {
          if (tmp.exists) tmp.delete()
        } catch {
          // retried next run
        }
        throw new Error(`part ${p.index} http ${result?.status ?? 'none'}`)
      }
      tmp.rename(finalName)
    }
    const done = new File(dir, finalName)
    tracks.push({ index: p.index, uri: done.uri, startOffset: p.start, duration: p.duration })
    bytes += done.size ?? 0
  }

  // Swap only onto the entry we started from. Anything else (deleted, re-
  // downloaded, already swapped) means this result is no longer wanted.
  const cur = state.byId.get(itemId)
  if (!cur || cur.status !== 'done' || !isOversizedDownload(cur)) return
  patch(itemId, { tracks, layout: 'parts', bytes })
  persist()
  try {
    if (oldFile.exists) oldFile.delete()
  } catch {
    // An undeleted old file wastes space but breaks nothing; the entry no
    // longer points at it.
  }
  breadcrumb('downloads', `moved ${itemId.slice(0, 8)} to ${tracks.length} parts`)
  // If the old file is what the player holds, move it to the parts now (paused)
  // or at the next pause.
  void adoptDownloadIfLoaded(itemId)
}

/** True when two chapter lists differ in length, title, or bounds. */
function chaptersDiffer(a: ABSChapter[], b: ABSChapter[]): boolean {
  if (a.length !== b.length) return true
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].title !== b[i].title || a[i].start !== b[i].start || a[i].end !== b[i].end) return true
  }
  return false
}

/**
 * Re-read a downloaded book's metadata from the server and update the cached
 * copy in place. Metadata only - no audio is re-fetched, so this is cheap
 * enough to run on cellular.
 *
 * Chapters, title, and author are snapshotted once at download time, so an edit
 * made on the server afterwards was invisible to this device forever: the
 * download is a no-op once `done`, and playback prefers the local copy
 * unconditionally. This is what closes that gap.
 *
 * Compares CONTENT rather than a timestamp on purpose. ABS's chapter endpoint
 * (POST /api/items/:id/chapters) saves `libraryItem.media` and the metadata
 * file but never marks the libraryItem row itself changed, so `updatedAt` does
 * NOT move on a chapters-only edit - the exact case this exists to catch.
 *
 * Safe to call opportunistically: it no-ops when the book isn't a finished
 * download, and any network failure leaves the cached copy untouched.
 *
 * @returns true when something actually changed on this device.
 */
export async function refreshDownloadMetadata(itemId: string): Promise<boolean> {
  const cur = state.byId.get(itemId)
  if (!cur || cur.status !== 'done') return false

  let detail
  try {
    detail = await getItemDetail(itemId)
  } catch (e) {
    // A 404 is the server saying the book is gone (often replaced by a new
    // entry); flag it so covers can offer the new copy. Anything else is offline
    // or the server being unhappy: keep what we have.
    if (e instanceof ABSRequestError && e.status === 404) setGoneFromServer(itemId, true)
    return false
  }
  setGoneFromServer(itemId, Boolean(detail.isMissing || detail.isInvalid))
  if (await repairIfDamaged(itemId, detail)) return true
  void saveEbookWithDownload(detail, state.auto.ebooks)

  const meta = detail.media?.metadata
  if (!meta) return false

  const chapters = detail.media?.chapters ?? []
  const title = meta.title || cur.title
  const author = meta.authorName || cur.author

  // Never let a book that legitimately has chapters get blanked by a response
  // that arrived without them.
  const chaptersChanged = chapters.length > 0 && chaptersDiffer(cur.chapters, chapters)
  const changed = chaptersChanged || title !== cur.title || author !== cur.author

  if (changed) {
    patch(itemId, {
      title,
      author,
      ...(chaptersChanged ? { chapters } : {}),
    })
    // patch() only updates memory; without this the corrected titles are lost
    // on the next launch, which is the very bug this function exists to fix.
    persist()
  }

  // Refresh the browse metadata (genres, series, narrator, published year) too,
  // which is frozen at download time for the same reason. Keep the duration we
  // already measured - the detail response has no top-level duration field.
  try {
    await saveCatalogItem(detail, cur.duration)
  } catch {
    // Catalog is a browse convenience; a failure here doesn't undo the above.
  }

  return changed
}

/** How far a file's size may be from the server's before it counts as damaged.
 *  Editing a file's tags on the server moves its size a little. */
const SIZE_TOLERANCE = 0.01
/** Set when a damaged copy was left alone because it is playing right now. */
let repairWaiting = false

/** Sizes the server has for this copy's files by track index; empty if unknown. */
async function serverFileSizes(
  entry: DownloadEntry,
  detail: ABSLibraryItemDetail,
): Promise<Map<number, number>> {
  const sizes = new Map<number, number>()
  if (entry.layout !== 'parts') {
    for (const t of entry.tracks) {
      const file = detail.media?.audioFiles?.find((f) => f.index === t.index)
      // A different length is a replaced file, not a damaged copy of this one.
      if (file?.metadata?.size && Math.abs(file.duration - t.duration) < 1) {
        sizes.set(t.index, file.metadata.size)
      }
    }
    return sizes
  }
  for (const p of (await partsFor(entry.itemId)) ?? []) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 60_000)
    try {
      const res = await fetch(mediaUrl(p.url), { method: 'HEAD', signal: controller.signal })
      const size = Number(res.headers.get('Content-Length'))
      if (res.ok && size > 0) sizes.set(p.index, size)
    } catch {
      // Unknown size: that part is taken as it is.
    } finally {
      clearTimeout(timer)
    }
  }
  return sizes
}

/** Whether any file is not the size it should be: the size it had when it
 *  finished, or for older copies the server's. */
function hasWrongSize(entry: DownloadEntry, sizes: ReadonlyMap<number, number>): boolean {
  try {
    return entry.tracks.some((t) => {
      const have = new File(t.uri).size ?? 0
      if (t.size) return have !== t.size
      const want = entry.checked ? 0 : (sizes.get(t.index) ?? 0)
      return want > 0 && Math.abs(have - want) > want * SIZE_TOLERANCE
    })
  } catch {
    return false
  }
}

/**
 * Whether a download can be played, judged by its file sizes. `tracks` is the
 * play session's list, which already carries the server's sizes, so asking at
 * play time costs no request.
 */
export function downloadLooksWhole(
  itemId: string,
  tracks: { index: number; duration: number; metadata?: { size?: number } | null }[] = [],
): boolean {
  const entry = state.byId.get(itemId)
  if (!entry || entry.status !== 'done') return true
  const sizes = new Map<number, number>()
  if (entry.layout !== 'parts') {
    for (const t of entry.tracks) {
      const server = tracks.find((s) => s.index === t.index)
      const size = server?.metadata?.size
      if (server && size && Math.abs(server.duration - t.duration) < 1) sizes.set(t.index, size)
    }
  }
  return !hasWrongSize(entry, sizes)
}

/**
 * A download turned out to be cut short, or the player could not read it. From
 * here it streams while online, and a new copy replaces it on its own: now if
 * the server answers, else on the next connect.
 */
export function flagDamagedDownload(itemId: string): void {
  const entry = state.byId.get(itemId)
  if (!entry || entry.status !== 'done' || unreadable.has(itemId)) return
  breadcrumb('downloads', `download ${itemId.slice(0, 8)} is damaged; replacing it`)
  unreadable.add(itemId)
  patch(itemId, { damaged: true })
  persist()
  if (getSession() && !isOfflineMode()) void refreshDownloadMetadata(itemId)
}

let checking = false

/** Check every copy that is flagged or was never checked, one at a time. Runs on
 *  each connect; costs nothing once all copies are known to be whole. */
export async function checkDownloads(): Promise<void> {
  if (checking) return
  checking = true
  try {
    const ids = [...state.byId.values()]
      .filter((e) => e.status === 'done' && (e.damaged || !e.checked))
      .map((e) => e.itemId)
    for (const id of ids) {
      if (!getSession() || isOfflineMode()) return
      await refreshDownloadMetadata(id)
    }
  } catch {
    // The next connect tries again.
  } finally {
    checking = false
  }
}

/**
 * Download a finished book again when its files are not the size the server says.
 *
 * Builds before `checked` could download a book over its own finished copy. If
 * the app closed partway, the book still counts as downloaded but its file is
 * cut short. Each copy from such a build is compared once.
 *
 * @returns true when the copy was thrown away and a new download started.
 */
async function repairIfDamaged(itemId: string, detail: ABSLibraryItemDetail): Promise<boolean> {
  const entry = state.byId.get(itemId)
  if (!entry || entry.status !== 'done' || runs.has(itemId)) return false
  if (entry.checked && !entry.damaged) return false
  if (detail.isMissing || detail.isInvalid || migrationActive.has(itemId)) return false
  const sizes = await serverFileSizes(entry, detail)
  const compared = sizes.size === entry.tracks.length
  // A copy that already failed and cannot be compared is not worth keeping.
  const damaged = hasWrongSize(entry, sizes) || (entry.damaged === true && !compared)
  if (state.byId.get(itemId) !== entry) return false
  if (!damaged) {
    if (compared) {
      patch(itemId, { checked: true, damaged: undefined })
      persist()
    }
    return false
  }
  if (state.maxBytes === 0) return false
  const { getState } = await import('./store')
  const onFile = (): boolean => {
    const s = getState()
    return s.nowPlaying?.itemId === itemId && s.nowPlaying.url.startsWith('file://')
  }
  const busy = (): boolean =>
    getState().nowPlaying?.itemId === itemId &&
    (getState().carActive || (getState().isPlaying && onFile()))
  // A flagged copy is being swapped for the stream right now; let that finish
  // rather than reload the book underneath it.
  for (let i = 0; entry.damaged && onFile() && i < 30; i += 1) {
    await new Promise((r) => setTimeout(r, 1000))
  }
  if (busy()) {
    repairWaiting = true
    return false
  }
  if (state.byId.get(itemId)?.status !== 'done' || runs.has(itemId)) return false
  breadcrumb('downloads', `${itemId.slice(0, 8)} is not whole on this phone; downloading again`)
  await deleteDownload(itemId)
  void downloadItem(itemId, entry.title, entry.author)
  return true
}

/** How long to wait before the startup metadata sweep begins. */
const METADATA_SWEEP_DELAY_MS = 20_000
/** Random extra delay on top, so many devices don't all sweep at once. */
const METADATA_SWEEP_JITTER_MS = 40_000
/** Gap between books, to keep the sweep off the critical path. */
const METADATA_SWEEP_GAP_MS = 1_500
/** Don't re-sweep more often than this (ms). */
const METADATA_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000

// v2: run once right away on the build that checks for damaged copies.
const SWEEP_KEY = 'hs.downloads.metaSweptAt.v2'

let sweepTimer: ReturnType<typeof setTimeout> | null = null
let sweeping = false

/**
 * Refresh the cached metadata of every downloaded book, a few seconds after the
 * app settles.
 *
 * Without this, a metadata fix made on the server only ever reached a device if
 * the listener happened to open that exact book - so a corrected title or series
 * stayed wrong on the library and series screens indefinitely. Sweeping on
 * launch means edits land everywhere on their own.
 *
 * Deliberately lazy: it starts well after launch, spaces the books out, and
 * skips entirely if it ran recently, so it never competes with playback start
 * or the progress flush. Metadata only - no audio is fetched.
 */
export function startMetadataSweep(): void {
  if (sweepTimer || sweeping) return
  const delay = METADATA_SWEEP_DELAY_MS + Math.random() * METADATA_SWEEP_JITTER_MS
  sweepTimer = setTimeout(() => {
    sweepTimer = null
    void runMetadataSweep()
  }, delay)
}

/** Cancel a scheduled sweep (e.g. the server went away before it fired). */
export function cancelMetadataSweep(): void {
  if (sweepTimer) {
    clearTimeout(sweepTimer)
    sweepTimer = null
  }
}

/**
 * Refresh every downloaded book's metadata right now, ignoring the throttle.
 *
 * This is the pull-to-refresh path: the gesture means "make this current", so
 * it must not be silently swallowed by the 6-hour interval the background sweep
 * uses. Still serialized against a sweep already running.
 */
export async function refreshAllDownloadMetadata(): Promise<void> {
  cancelMetadataSweep()
  await runMetadataSweep(true)
}

async function runMetadataSweep(force = false): Promise<void> {
  if (sweeping) return
  sweeping = true
  try {
    const last = Number((await AsyncStorage.getItem(SWEEP_KEY)) ?? 0)
    if (!force && Number.isFinite(last) && Date.now() - last < METADATA_SWEEP_INTERVAL_MS) return

    // Snapshot the ids first: refreshing mutates the store, and a download
    // finishing mid-sweep would otherwise change what we're iterating.
    const ids = [...state.byId.values()].filter((e) => e.status === 'done').map((e) => e.itemId)
    if (ids.length === 0) return

    let changed = 0
    repairWaiting = false
    for (const id of ids) {
      // The entry can disappear mid-sweep (deleted from the UI); refresh no-ops.
      if (await refreshDownloadMetadata(id)) changed += 1
      // Space the background sweep out so it stays off the critical path. A
      // forced sweep is the user waiting on a spinner, so it runs flat out.
      if (!force) await new Promise((r) => setTimeout(r, METADATA_SWEEP_GAP_MS))
    }
    if (!repairWaiting) await AsyncStorage.setItem(SWEEP_KEY, String(Date.now()))
    if (changed > 0) breadcrumb('downloads', `metadata sweep updated ${changed}/${ids.length}`)
  } catch {
    // Best-effort: a failed sweep just means the next launch tries again.
  } finally {
    sweeping = false
  }
}

/**
 * Delete download folders with no entry in the index.
 *
 * Interrupted downloads used to vanish from the index while their half-written
 * files stayed on disk, so those bytes were unreclaimable and invisible to the
 * storage meter. Entries now survive a kill, but a folder can still be orphaned
 * (index dropped as unrecoverable at hydrate, a failed delete). Runs after
 * hydrate, once, best-effort.
 *
 * Takes the hydrated index as an argument rather than reading `state`: this
 * deletes files, so what counts as "kept" must be passed in explicitly instead
 * of depending on the caller having already emitted its map.
 */
async function sweepOrphanedDownloads(keep: ReadonlyMap<string, DownloadEntry>): Promise<void> {
  try {
    const root = new Directory(Paths.document, 'downloads')
    if (!root.exists) return
    for (const child of root.list()) {
      if (!(child instanceof Directory)) continue
      // Folder name is the itemId (see itemDir). Directory uris carry a trailing
      // slash, which baseName() strips; before it did, every folder here resolved
      // to '', matched no entry, and so every downloaded book on the device was
      // deleted on the first launch after it was saved. The empty-name guard is
      // the second line of defence: a name we can't read is not evidence the
      // folder is garbage.
      const itemId = baseName(child.uri)
      if (!itemId || keep.has(itemId)) continue
      try {
        child.delete()
      } catch {
        // leave it; next sweep retries
      }
    }
  } catch {
    // listing unavailable - nothing to reclaim this launch
  }
}

/** Total bytes used by all downloads. */
export function totalBytes(): number {
  let sum = 0
  for (const e of state.byId.values()) sum += e.bytes
  // Other accounts' copies use the same disk.
  for (const e of hidden.values()) if (!state.byId.has(e.itemId)) sum += e.bytes
  return sum
}

export interface DiskSpace {
  /** Total device internal storage, in bytes. */
  total: number
  /** Free device storage, in bytes. */
  free: number
  /** Bytes this app's downloads currently occupy. */
  used: number
}

/**
 * Device storage snapshot for the storage meter. Reads Paths.total/available
 * DiskSpace (synchronous native getters). Returns zeroed totals if the native
 * module can't report them (e.g. web), so callers can hide the meter.
 */
export function diskSpace(): DiskSpace {
  let total = 0
  let free = 0
  try {
    total = Paths.totalDiskSpace ?? 0
    free = Paths.availableDiskSpace ?? 0
  } catch {
    // native getters unavailable; leave zeroed
  }
  return { total, free, used: totalBytes() }
}

export function setMaxBytes(maxBytes: number): void {
  emit({ maxBytes })
  persist()
}

export function setAutoPrefs(patch: Partial<AutoDownloadPrefs>): void {
  const { continueListening: wasContinueListening, ebooks: hadEbooks } = state.auto
  emit({ auto: { ...state.auto, ...patch } })
  persist()
  if (!wasContinueListening && state.auto.continueListening) {
    applyAutoDownloads({ continueListening: latestContinueListening })
  }
  if (!hadEbooks && state.auto.ebooks) void saveMissingEbooks()
}

/** Fetch the EPUBs of books downloaded while that was turned off. */
async function saveMissingEbooks(): Promise<void> {
  const ids = [...state.byId.values()].filter((e) => e.status === 'done').map((e) => e.itemId)
  for (const id of ids) {
    if (!state.auto.ebooks || !getSession() || isOfflineMode()) return
    try {
      await saveEbookWithDownload(await getItemDetail(id), true)
    } catch {
      // The next metadata sweep tries again.
    }
  }
}

/** Kick off a download only if the item isn't already downloaded/in flight and
 *  the size cap (if any) isn't already exceeded. Silent - for auto-download. */
export function autoDownload(itemId: string, title: string, author: string): void {
  if (!downloadsKnown()) {
    waiting.set(itemId, { itemId, title, author })
    return
  }
  if (runs.has(itemId)) return
  const cur = state.byId.get(itemId)
  if (cur && (cur.status === 'done' || cur.status === 'downloading' || cur.status === 'queued'))
    return
  if (state.maxBytes === 0) return
  if (state.maxBytes > 0 && totalBytes() >= state.maxBytes) return
  void downloadItem(itemId, title, author)
}

/** Whether downloads are allowed at all (storage cap isn't set to Off). */
export function downloadsAllowed(): boolean {
  return state.maxBytes !== 0
}

/**
 * Apply the auto-download preferences given the current playing item and the
 * up-next queue. Called from the play path and on queue changes. Continue-
 * Listening items are passed in by the caller (Home has that list).
 */
export function applyAutoDownloads(input: {
  nowPlaying?: { itemId: string; title: string; author: string } | null
  queue?: AutoDownloadQueueEntry[]
  continueListening?: AutoDownloadCandidate[]
}): void {
  const { auto } = state
  if (auto.onStart && input.nowPlaying) {
    autoDownload(input.nowPlaying.itemId, input.nowPlaying.title, input.nowPlaying.author)
  }
  if (auto.queueAhead > 0 && input.queue) {
    for (const e of input.queue.slice(0, auto.queueAhead)) {
      autoDownload(e.libraryItemId, e.title, e.author ?? '')
    }
  }
  if (auto.continueListening && input.continueListening) {
    for (const e of input.continueListening) autoDownload(e.itemId, e.title, e.author)
  }
}

/** Update the latest Continue Listening shelf snapshot and apply it immediately
 * when that auto-download preference is enabled. */
export function setAutoDownloadContinueListening(items: AutoDownloadCandidate[]): void {
  latestContinueListening = items
  applyAutoDownloads({ continueListening: latestContinueListening })
}

/**
 * Re-apply the auto-download prefs now that a server is reachable again.
 *
 * downloadItem() needs an ABS play session to enumerate tracks, so prefetch is
 * inherently online-only - which means the trip that most needs it (drive out of
 * signal and come back) is exactly the one that never got it. Every other trigger
 * is a user action (starting a book, toggling a pref) or a queue change, so a
 * reconnect could leave "keep the next N downloaded" unhonored indefinitely.
 *
 * The queue is the wrinkle: the connect flow starts its queue sync in the same
 * breath, and that pull is asynchronous, so `items` is still empty the instant
 * connect finishes. Rather than poll for it, apply twice - once immediately (so
 * onStart/continueListening prefetch doesn't wait on a network round-trip that
 * may never land) and once more on the first queue change, which is the queue
 * sync's pull arriving. The second pass is a ONE-SHOT subscription that also
 * self-cancels on a timer, so a connect against a server whose queue never
 * changes leaves nothing subscribed and nothing running.
 *
 * Safe to call on every connect: autoDownload() no-ops for done/downloading/
 * queued items and honors the size cap, so repeats can't double-download.
 */
export function applyAutoDownloadsOnReconnect(queueItems: () => AutoDownloadQueueEntry[]): void {
  // Nothing to do at all when the user has storage set to Off, or hasn't enabled
  // any prefetch pref - don't arm a subscription for it.
  const { auto } = state
  if (!downloadsAllowed()) return
  if (!auto.queueAhead && !auto.continueListening) return

  applyAutoDownloads({ queue: queueItems(), continueListening: latestContinueListening })
  if (!auto.queueAhead) return

  // Only ever one pending wait: reconnects can fire in bursts (a NetInfo edge, a
  // foreground probe, and a Clerk flip can all land together), and arming a fresh
  // subscription + timer per call would stack them.
  cancelQueueSettleWait()
  const settle = () => {
    cancelQueueSettleWait()
  }
  // The pull may legitimately produce no change (queue unchanged since last run),
  // so the wait has to end on its own rather than linger for the session.
  queueSettleTimer = setTimeout(settle, QUEUE_SETTLE_MS)
  queueSettleUnsub = subscribeQueue(() => {
    settle()
    applyAutoDownloads({ queue: queueItems() })
  })
}

/** Tear down any pending post-connect queue wait (see above). */
function cancelQueueSettleWait(): void {
  if (queueSettleTimer) {
    clearTimeout(queueSettleTimer)
    queueSettleTimer = null
  }
  queueSettleUnsub?.()
  queueSettleUnsub = null
}

/**
 * Build a NowPlaying-shaped source from a completed download, or null if the
 * item isn't downloaded. Used by playback to prefer local files when offline.
 *
 * The first track is checked against the disk rather than trusted from the
 * index, because an entry can outlive its files (an OS storage reclaim, a
 * partial delete). Handing the player a uri with nothing behind it fails the
 * load with no fallback - the book just won't play - so a missing file drops
 * the entry instead: the UI stops claiming the book is saved, auto-download can
 * fetch it again, and this listen streams. One stat per play.
 */
export function localSourceFor(itemId: string): DownloadEntry | null {
  const e = state.byId.get(itemId)
  if (!e || e.status !== 'done' || e.tracks.length === 0) return null
  // Offline a damaged copy is still the only one, and plays up to where it stops.
  if ((e.damaged || unreadable.has(itemId)) && getSession() && !isOfflineMode()) return null
  try {
    // Check EVERY track, not just the first. A multi-track book whose later
    // files went missing passed this check and then failed in native the moment
    // playback reached them - reported as an instant, repeating "native lost the
    // track" with the position frozen (HS-MOBILEAPP-2 / -38 / -39). Checking the
    // whole set is a handful of stats on a list we already hold, and it turns a
    // mid-book dead end into an honest "not downloaded" before playback starts.
    // NON-DESTRUCTIVE on purpose. This used to call deleteDownload(), which is
    // not a de-index: it does `dir.delete()` FIRST, so one stat coming back
    // false destroyed every remaining good file in the book. It also emptied the
    // book out of the car's offline snapshot (buildOfflineLibrary iterates this
    // index), which is what left Android Auto showing "no items" and refusing to
    // load the book on every single attempt (HS-MOBILEAPP-3H / -3J).
    //
    // Returning null already delivers the fix this check was written for - the
    // listen falls back to streaming instead of dying on a dead play button.
    // Erasing the download was never needed for that, and a stale absolute uri
    // (an OS storage migration, a reinstall, a container rebase) is a far more
    // likely reading than the files genuinely being gone. So the entry stays:
    // this listen streams, and a re-download or a path repair can still find it.
    if (e.tracks.some((t) => !new File(t.uri).exists)) return null
  } catch {
    // Can't stat: trust the index. Refusing to play here would break offline
    // playback on any device that won't answer the question.
    return e
  }
  return e
}

/**
 * Fetch a downloaded book's cover again after it changed on the server.
 *
 * Covers prefer the saved cover.jpg, which is fetched once at download time, so
 * without this a new cover never reached a downloaded book on this phone. The
 * new picture goes to a new file name: the image cache keys on the uri, so
 * overwriting cover.jpg in place would keep drawing the old picture. The old
 * file is removed only once the new one is saved, so a failed fetch keeps it.
 */
export async function refreshDownloadCover(itemId: string): Promise<void> {
  const cur = state.byId.get(itemId)
  if (!cur || cur.status !== 'done') return
  const url = coverUrl(itemId)
  if (!url) return
  const dir = itemDir(itemId)
  const next = new File(dir, `cover-${Date.now()}.jpg`)
  try {
    const r = await createDownloadResumable(url, next.uri, {}).downloadAsync()
    if (!r || r.status >= 400 || !next.exists) {
      if (next.exists) next.delete()
      return
    }
  } catch {
    return
  }
  const old = state.byId.get(itemId)?.coverUri
  patch(itemId, { coverUri: next.uri })
  persist()
  if (old && old !== next.uri) {
    try {
      const oldFile = new File(dir, baseName(old))
      if (oldFile.exists) oldFile.delete()
    } catch {
      // a leftover file only costs a little space; deleteDownload removes the folder
    }
  }
}

/** Local file uri of a downloaded book's cover, or null. Covers show offline
 *  (and save a network round-trip online) by reading the saved cover.jpg. */
export function localCoverFor(itemId: string): string | null {
  return state.byId.get(itemId)?.coverUri ?? null
}

/**
 * Hand a download made under a duplicate entry of a book to the copy the app
 * keeps (see src/api/duplicateIndex.ts).
 *
 * Both entries are one folder on the server, so the files on disk are the same
 * book either way; only the id they are filed under changes. Moving them (rather
 * than downloading again) keeps the book playable offline the whole time, and
 * listening after the move is reported against the kept entry, which is the one
 * that survives a cleanup.
 *
 * - 'moved': the files now live under `toId`.
 * - 'dropped': `toId` already had its own finished download, so the extra copy
 *   was deleted to give the space back.
 * - 'kept': nothing changed - the copy is still downloading, being reworked, or
 *   loaded in the player right now; a later check tries again.
 */
export async function adoptDownload(
  fromId: string,
  toId: string,
): Promise<'moved' | 'dropped' | 'kept'> {
  if (!fromId || !toId || fromId === toId) return 'kept'
  const from = state.byId.get(fromId)
  if (!from || from.status !== 'done' || active.has(fromId) || migrationActive.has(fromId))
    return 'kept'
  try {
    const { getState } = await import('./store')
    if (getState().nowPlaying?.itemId === fromId) return 'kept'
  } catch {
    return 'kept'
  }
  const to = state.byId.get(toId)
  if (to) {
    if (to.status !== 'done') return 'kept'
    await deleteDownload(fromId)
    return 'dropped'
  }
  const oldDir = itemDir(fromId)
  const newDir = itemDir(toId)
  const moved: { name: string }[] = []
  try {
    if (newDir.exists) return 'kept'
    newDir.create({ intermediates: true })
    for (const entry of oldDir.list()) {
      if (!(entry instanceof File)) continue
      const name = baseName(entry.uri)
      await entry.move(new File(newDir, name))
      moved.push({ name })
    }
  } catch {
    // Put back what already moved so the old entry still plays.
    for (const { name } of moved) {
      try {
        await new File(newDir, name).move(new File(oldDir, name))
      } catch {
        // Nothing more to do; the next hydrate drops tracks it cannot find.
      }
    }
    try {
      if (newDir.exists && newDir.list().length === 0) newDir.delete()
    } catch {
      // ignore
    }
    return 'kept'
  }
  const rebased = rebaseEntry({ ...from, itemId: toId })
  const byId = new Map(state.byId)
  byId.delete(fromId)
  byId.set(toId, rebased)
  emit({ byId })
  persist()
  try {
    if (oldDir.exists && oldDir.list().length === 0) oldDir.delete()
  } catch {
    // An empty folder left behind is swept as an orphan later.
  }
  void removeCatalogItem(fromId)
  void backfillFromDownloads([
    {
      id: toId,
      libraryId: 'offline',
      title: from.title,
      author: from.author,
      duration: from.duration,
      addedAt: 0,
    },
  ])
  breadcrumb('downloads', `moved download ${fromId.slice(0, 8)} to kept copy ${toId.slice(0, 8)}`)
  return 'moved'
}
