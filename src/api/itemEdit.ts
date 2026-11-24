/**
 * Fixing a book on the server: edit its details, match it against a metadata
 * provider, change its cover, rescan its files, or remove it from the library.
 *
 * Same endpoints and bodies as the self-hosted web app's edit modal
 * (src/api/libraries.ts there), checked against AudiobookShelf's own routes
 * (server/routers/ApiRouter.js, controllers/LibraryItemController.js):
 *
 *   PATCH  /api/items/:id/media    { metadata, tags }   needs permissions.update
 *   POST   /api/items/:id/match    quick match          needs permissions.update
 *   POST   /api/items/:id/cover    { url } or a file    needs permissions.upload
 *   POST   /api/items/:id/scan                          admin or root only
 *   DELETE /api/items/:id[?hard=1]                      needs permissions.delete
 *
 * A cover set from a URL is a POST. PATCH on the same path only accepts the path
 * of an image file already inside the book's folder.
 *
 * Every call here does real work on the server and nothing falls back to local
 * data, so they ride adminRequest's longer timeout.
 */
import {
  normalizeAuthorsPatch,
  normalizeSeriesPatch,
  normalizeStringList,
  type ABSItemMetadataPatch,
  type ABSMeResponse,
} from '@hearthshelf/core'
import { adminRequest, invalidateAllLibraryItemsCache, invalidateSeriesCache } from './abs'

/** Drop the short-lived library caches so the next read sees the change. */
function afterWrite(): void {
  invalidateAllLibraryItemsCache()
  invalidateSeriesCache()
}

/** What this account may do to a book. ABS checks the permission flags with no
 *  admin bypass (User.canUpdate / canDelete / canUpload), so the flags decide
 *  every action except a rescan, which is for admins and root only. */
export interface EditAccess {
  edit: boolean
  cover: boolean
  remove: boolean
  rescan: boolean
}

export const NO_EDIT_ACCESS: EditAccess = {
  edit: false,
  cover: false,
  remove: false,
  rescan: false,
}

export function editAccessFrom(me: ABSMeResponse | null | undefined): EditAccess {
  if (!me) return NO_EDIT_ACCESS
  const p = me.permissions
  return {
    edit: p?.update === true,
    cover: p?.upload === true,
    remove: p?.delete === true,
    rescan: me.type === 'admin' || me.type === 'root',
  }
}

export function hasAnyEditAccess(access: EditAccess): boolean {
  return access.edit || access.cover || access.remove || access.rescan
}

/** Provider lookups go out to the internet from the server, which can be slow. */
const PROVIDER_TIMEOUT_MS = 45000
/** The server downloads the picture, then writes it next to the book. */
const COVER_TIMEOUT_MS = 60000

export interface MetadataProvider {
  text: string
  value: string
}

/** What AudiobookShelf ships when the server cannot list its providers. */
const FALLBACK_BOOK_PROVIDERS: MetadataProvider[] = [
  { value: 'google', text: 'Google Books' },
  { value: 'openlibrary', text: 'Open Library' },
  { value: 'itunes', text: 'iTunes' },
  { value: 'audible', text: 'Audible.com' },
  { value: 'audible.uk', text: 'Audible.co.uk' },
  { value: 'fantlab', text: 'FantLab.ru' },
]

export interface ProviderLists {
  books: MetadataProvider[]
  covers: MetadataProvider[]
}

export async function getMetadataProviders(): Promise<ProviderLists> {
  try {
    const res = await adminRequest<{
      providers?: { books?: MetadataProvider[]; booksCovers?: MetadataProvider[] }
    }>('/api/search/providers')
    const books = res?.providers?.books ?? []
    const covers = res?.providers?.booksCovers ?? []
    return {
      books: books.length ? books : FALLBACK_BOOK_PROVIDERS,
      covers: covers.length ? covers : FALLBACK_BOOK_PROVIDERS,
    }
  } catch {
    // Older servers have no provider list. The search itself still works.
    return { books: FALLBACK_BOOK_PROVIDERS, covers: FALLBACK_BOOK_PROVIDERS }
  }
}

/** One result from a metadata provider search. */
export interface MetadataMatch {
  title: string
  subtitle?: string | null
  author?: string | null
  narrator?: string | null
  publisher?: string | null
  publishedYear?: string | null
  description?: string | null
  cover?: string | null
  asin?: string | null
  isbn?: string | null
  genres?: string[]
  series?: { series: string; sequence: string | null }[]
  /** Minutes, as the providers report it. */
  duration?: number | null
}

export async function searchBookMetadata(
  provider: string,
  title: string,
  author: string,
): Promise<MetadataMatch[]> {
  const p = new URLSearchParams({ provider, title, author })
  const res = await adminRequest<MetadataMatch[]>(`/api/search/books?${p.toString()}`, undefined, {
    timeoutMs: PROVIDER_TIMEOUT_MS,
  })
  return Array.isArray(res) ? res : []
}

export async function searchCovers(
  provider: string,
  title: string,
  author: string,
): Promise<string[]> {
  const p = new URLSearchParams({ provider, title, author })
  const res = await adminRequest<{ results?: string[] | null }>(
    `/api/search/covers?${p.toString()}`,
    undefined,
    { timeoutMs: PROVIDER_TIMEOUT_MS },
  )
  return (res?.results ?? []).filter((u) => typeof u === 'string' && u.length > 0)
}

/**
 * Save the edit form. Series, authors, narrators and genres REPLACE on the
 * server, so the caller sends the full lists it shows, never a change set. The
 * core normalizers drop the entries ABS would silently reject.
 */
export async function updateItemDetails(
  itemId: string,
  metadata: ABSItemMetadataPatch,
  tags: string[],
): Promise<void> {
  const clean: ABSItemMetadataPatch = { ...metadata }
  if (clean.series) clean.series = normalizeSeriesPatch(clean.series)
  if (clean.authors) clean.authors = normalizeAuthorsPatch(clean.authors)
  if (clean.narrators) clean.narrators = normalizeStringList(clean.narrators)
  if (clean.genres) clean.genres = normalizeStringList(clean.genres)
  await adminRequest(`/api/items/${encodeURIComponent(itemId)}/media`, {
    method: 'PATCH',
    body: JSON.stringify({ metadata: clean, tags: normalizeStringList(tags) }),
  })
  afterWrite()
}

export interface MatchOutcome {
  /** False when the server found nothing to change. */
  updated: boolean
  /** Set when the provider had no match at all. */
  warning?: string
}

/**
 * Match the book against a provider. With no `pick` this is a quick match: the
 * server takes the provider's best result and, unless the server is set to
 * prefer matched details, only fills fields that are empty (a missing cover,
 * a blank description). With a `pick` the chosen result overwrites the details
 * and the cover, as the web app's "Use this" does.
 */
export async function matchItem(
  itemId: string,
  provider: string,
  pick?: { title: string; author?: string | null; asin?: string | null; isbn?: string | null },
): Promise<MatchOutcome> {
  const body = pick
    ? {
        provider,
        title: pick.title,
        author: pick.author ?? undefined,
        asin: pick.asin ?? undefined,
        isbn: pick.isbn ?? undefined,
        overrideCover: true,
        overrideDetails: true,
      }
    : { provider }
  const res = await adminRequest<{ updated?: boolean; warning?: string }>(
    `/api/items/${encodeURIComponent(itemId)}/match`,
    { method: 'POST', body: JSON.stringify(body) },
    { timeoutMs: PROVIDER_TIMEOUT_MS },
  )
  afterWrite()
  return { updated: res?.updated === true, warning: res?.warning }
}

/** Set the cover from a picture on the internet. The server downloads it. */
export async function setItemCoverFromUrl(itemId: string, url: string): Promise<void> {
  await adminRequest(
    `/api/items/${encodeURIComponent(itemId)}/cover`,
    { method: 'POST', body: JSON.stringify({ url }) },
    { timeoutMs: COVER_TIMEOUT_MS },
  )
  afterWrite()
}

/** Upload a picture from the phone as the cover. */
export async function uploadItemCover(
  itemId: string,
  file: { uri: string; name: string; type: string },
): Promise<void> {
  const form = new FormData()
  // React Native's FormData takes a { uri, name, type } descriptor for a file;
  // the DOM typings only know Blob, hence the cast through unknown.
  form.append('cover', file as unknown as Blob)
  await adminRequest(
    `/api/items/${encodeURIComponent(itemId)}/cover`,
    { method: 'POST', body: form },
    { timeoutMs: COVER_TIMEOUT_MS },
  )
  afterWrite()
}

/** Re-read the book's folder: new or removed files, embedded tags, a cover file.
 *  Resolves the server's verdict: UPDATED, UPTODATE, REMOVED or NOTHING. */
export async function rescanItem(itemId: string): Promise<string> {
  const res = await adminRequest<{ result?: string }>(
    `/api/items/${encodeURIComponent(itemId)}/scan`,
    { method: 'POST' },
    { timeoutMs: PROVIDER_TIMEOUT_MS },
  )
  afterWrite()
  return res?.result ?? 'NOTHING'
}

/** Take the book out of the library. `deleteFiles` also removes its folder from
 *  the server's disk, which cannot be undone. */
export async function removeItemFromLibrary(itemId: string, deleteFiles: boolean): Promise<void> {
  await adminRequest(`/api/items/${encodeURIComponent(itemId)}${deleteFiles ? '?hard=1' : ''}`, {
    method: 'DELETE',
  })
  afterWrite()
}
