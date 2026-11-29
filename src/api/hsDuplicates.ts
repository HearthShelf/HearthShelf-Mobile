/**
 * Duplicate cleanup and HearthShelf's own user permissions, from the HearthShelf
 * backend (server/routes/duplicates.js).
 *
 * The server can list one book twice (see src/api/duplicates.ts). Removing the
 * extra entry used to be done here, as the signed-in user, which needed ABS's
 * "delete" permission: the power to remove ANY book. The backend now does the
 * job itself with its service account, moving every listener's place first, and
 * HearthShelf grants its own narrow permission ('cleanDuplicates') for it.
 *
 * Older servers do not have these routes. Every read returns null on a 404 so the
 * caller can fall back to the old in-app cleanup.
 */
import { ABSRequestError, adminRequest } from './abs'
import { currentServerId } from './session'

export const CLEAN_DUPLICATES = 'cleanDuplicates'

export interface HsDuplicateGroup {
  libraryId: string
  keeper: { id: string; title: string }
  duplicates: { id: string; isMissing: boolean }[]
}

export interface HsDuplicatesState {
  /** False on a server with no service account (slim image). */
  available: boolean
  /** False when the signed-in user may not clean up; `groups` is then empty. */
  canCleanUp: boolean
  groups: HsDuplicateGroup[]
}

export interface HsCleanupEntry {
  id: string
  title: string
  reason: string
}

export interface HsCleanupResult {
  removed: number
  kept: HsCleanupEntry[]
  failed: HsCleanupEntry[]
  movedPlaces: number
  movedBookmarks: number
}

export interface HsPermissionInfo {
  label: string
  description: string
}

export interface HsPermissions {
  catalog: Record<string, HsPermissionInfo>
  mine: string[]
  /** Admins only: every grant on this server, by user id. */
  grants?: Record<string, string[]>
}

/** The server reads every library before it answers. */
const LIST_TIMEOUT_MS = 60_000
/** The server moves every listener's place, then removes entries, before it answers. */
const CLEANUP_TIMEOUT_MS = 5 * 60_000

function isMissingRoute(e: unknown): boolean {
  return e instanceof ABSRequestError && e.status === 404
}

/** Null when this server is too old to clean up duplicates itself. */
export async function getHsDuplicates(fresh = false): Promise<HsDuplicatesState | null> {
  try {
    const res = await adminRequest<Partial<HsDuplicatesState>>(
      `/hs/duplicates${fresh ? '?fresh=1' : ''}`,
      undefined,
      { timeoutMs: LIST_TIMEOUT_MS },
    )
    return {
      available: res?.available !== false,
      canCleanUp: res?.canCleanUp === true,
      groups: Array.isArray(res?.groups) ? res.groups : [],
    }
  } catch (e) {
    if (isMissingRoute(e)) return null
    throw e
  }
}

/** True when the cleanup failed because the server has no service account. */
export function isNoServiceAccount(e: unknown): boolean {
  return e instanceof ABSRequestError && e.status === 503 && e.detail.includes('no_service_account')
}

export async function cleanUpHsDuplicates(): Promise<HsCleanupResult> {
  const res = await adminRequest<Partial<HsCleanupResult>>(
    '/hs/duplicates/cleanup',
    { method: 'POST' },
    { timeoutMs: CLEANUP_TIMEOUT_MS },
  )
  return {
    removed: res?.removed ?? 0,
    kept: res?.kept ?? [],
    failed: res?.failed ?? [],
    movedPlaces: res?.movedPlaces ?? 0,
    movedBookmarks: res?.movedBookmarks ?? 0,
  }
}

/** Null when this server has no HearthShelf permissions yet. */
export async function getHsPermissions(): Promise<HsPermissions | null> {
  try {
    const res = await adminRequest<Partial<HsPermissions>>('/hs/permissions')
    return {
      catalog: res?.catalog ?? {},
      mine: res?.mine ?? [],
      grants: res?.grants,
    }
  } catch (e) {
    if (isMissingRoute(e)) return null
    throw e
  }
}

export async function setHsPermission(
  userId: string,
  permission: string,
  granted: boolean,
): Promise<string[]> {
  const res = await adminRequest<{ permissions?: string[] }>(
    `/hs/permissions/${encodeURIComponent(userId)}`,
    { method: 'PUT', body: JSON.stringify({ permission, granted }) },
  )
  return res?.permissions ?? []
}

/**
 * Who may clean up duplicates on the connected server:
 *  - 'hs': the server does it, and this user may ask it to;
 *  - 'legacy': the server is too old, so only the in-app cleanup exists;
 *  - 'none': the server does it, but this user was not given the job.
 */
export type CleanupAccess = 'hs' | 'legacy' | 'none'

const access = new Map<string, CleanupAccess>()

/** Remembered per server for the run; a failed read is not remembered. */
export async function getCleanupAccess(): Promise<CleanupAccess> {
  const serverId = currentServerId()
  if (!serverId) return 'none'
  const known = access.get(serverId)
  if (known) return known
  const perms = await getHsPermissions()
  const value: CleanupAccess = !perms
    ? 'legacy'
    : perms.mine.includes(CLEAN_DUPLICATES)
      ? 'hs'
      : 'none'
  if (currentServerId() === serverId) access.set(serverId, value)
  return value
}

/** Plain words for why the server left an entry in place. */
export function keptReasonText(reason: string): string {
  switch (reason) {
    case 'other-listener-progress':
      return "Someone's place couldn't be moved to the kept copy yet, so this entry stays. Try again later."
    case 'library-mismatch':
      return 'The two entries are in different libraries, so neither was removed.'
    default:
      return reason || 'Left in place for now.'
  }
}
