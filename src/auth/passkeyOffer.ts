/**
 * When to offer "save a passkey on this phone".
 *
 * The rule follows the published guidance (FIDO Alliance passkey UX guidelines,
 * Google's passkey user journeys, Android's "migrating users to passkeys"):
 *
 *  - ASK RIGHT AFTER A SIGN-IN THAT WAS NOT A PASSKEY. That is the moment people
 *    are already thinking about signing in, and the moment the next sign-in is
 *    easiest to picture. Never on a cold launch of a session that was already
 *    there, and never mid-task.
 *  - NEVER ASK SOMEONE WHO JUST USED ONE, or whose account already has a passkey
 *    made on this phone.
 *  - BACK OFF WHEN DECLINED. "Not now" waits a month; a second "Not now" stops
 *    asking for good. Settings > Sign-in & security still offers it any time.
 *    Asking forever turns a convenience into nagging, and nagging is what teaches
 *    people to tap past security prompts without reading them.
 *  - FAIL QUIET. Any doubt (offline, no screen lock, an emulator, a TV) means no
 *    prompt rather than a prompt that cannot finish.
 *
 * A sign-in only counts as fresh if it STARTED on this run (beginSignIn), so a
 * session that rehydrates at launch never triggers it.
 */
import AsyncStorage from '@react-native-async-storage/async-storage'
import * as Device from 'expo-device'
import { Platform } from 'react-native'
import { IS_TV } from '@/lib/tv'
import { authClient } from './client'
import { AUTH_FETCH, reachAuth } from './net'
import { passkeysSupported } from './passkeys'

export type SignInMethod = 'passkey' | 'google' | 'apple' | 'discord' | 'email-code' | 'phone'

/** How long a started sign-in stays "fresh" waiting for its session to land. */
const FRESH_MS = 15 * 60 * 1000
/** First "Not now" holds the offer back this long. */
const SNOOZE_MS = 30 * 24 * 60 * 60 * 1000
/** This many "Not now" answers and the offer stops for good on this phone. */
const MAX_DECLINES = 2

const key = (userId: string) => `hs.passkeyOffer.${userId}`

interface OfferState {
  /** A passkey for this account lives on this phone. */
  savedHere?: boolean
  declines?: number
  lastDeclinedAt?: number
}

let pending: { method: SignInMethod; at: number } | null = null

/** Record that the person is signing in now, and how. Call when the attempt starts. */
export function beginSignIn(method: SignInMethod): void {
  pending = { method, at: Date.now() }
}

/** The name a passkey made on this phone is saved under, here and in Settings. */
export function passkeyNameForThisPhone(): string {
  return Device.deviceName || 'This phone'
}

async function readState(userId: string): Promise<OfferState> {
  try {
    const raw = await AsyncStorage.getItem(key(userId))
    return raw ? (JSON.parse(raw) as OfferState) : {}
  } catch {
    return {}
  }
}

async function writeState(userId: string, next: OfferState): Promise<void> {
  try {
    await AsyncStorage.setItem(key(userId), JSON.stringify(next))
  } catch {
    // Best effort: losing this only means the offer may come back once more.
  }
}

/** A passkey was saved on this phone (from the offer or from Settings). */
export async function markPasskeySavedHere(userId: string): Promise<void> {
  const state = await readState(userId)
  await writeState(userId, { ...state, savedHere: true })
}

/** The person tapped "Not now". */
export async function declinePasskeyOffer(userId: string): Promise<void> {
  const state = await readState(userId)
  await writeState(userId, {
    ...state,
    declines: (state.declines ?? 0) + 1,
    lastDeclinedAt: Date.now(),
  })
}

/**
 * Whether to show the offer now. Consumes the pending sign-in either way, so one
 * sign-in can raise the offer at most once.
 */
export async function shouldOfferPasskey(userId: string): Promise<boolean> {
  const started = pending
  pending = null
  if (!started || Date.now() - started.at > FRESH_MS) return false

  if (started.method === 'passkey') {
    // They just proved a passkey for this account works on this phone.
    await markPasskeySavedHere(userId)
    return false
  }

  // A TV has no screen lock to hold a passkey; an emulator has no secure
  // hardware and fails at the last step (see passkeys.ts).
  if (IS_TV || !Device.isDevice || Platform.OS === 'web' || !passkeysSupported()) return false

  const state = await readState(userId)
  if (state.savedHere) return false
  const declines = state.declines ?? 0
  if (declines >= MAX_DECLINES) return false
  if (declines > 0 && Date.now() - (state.lastDeclinedAt ?? 0) < SNOOZE_MS) return false

  // The account may already hold a passkey from this phone, made before this
  // app tracked it (or before a reinstall). Ask the server; if it cannot answer,
  // say nothing rather than offer something that may already exist.
  try {
    const res = await reachAuth(authClient.passkey.listUserPasskeys({ fetchOptions: AUTH_FETCH }))
    if (res?.error || !res?.data) return false
    const name = passkeyNameForThisPhone()
    if ((res.data as { name?: string | null }[]).some((p) => p.name === name)) {
      await markPasskeySavedHere(userId)
      return false
    }
  } catch {
    return false
  }
  return true
}
