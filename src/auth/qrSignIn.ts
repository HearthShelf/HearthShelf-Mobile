/**
 * "Sign in with your phone" (auth service: auth-service/src/qrSignIn.ts in
 * HearthShelf-WebApp).
 *
 * Two sides, both in this app:
 *  - REQUESTER: a device with no session (an Android TV, a tablet) shows a QR
 *    code and a short code, and polls. Once a signed-in phone approves, it gets
 *    a one-time magic link token and redeems it through Better Auth's own
 *    /magic-link/verify, which stores the session exactly like any other
 *    sign-in (the Expo plugin keeps the cookie).
 *  - APPROVER: a signed-in phone scans the QR code or types the code, sees what
 *    asked, and approves. The session travels as the bearer token.
 *
 * Native requests carry no Origin header; the service accepts that as the app
 * (browsers always send one).
 */
import { Platform } from 'react-native'
import * as Device from 'expo-device'
import { APP_SCHEME, AUTH_SERVICE_URL } from '@/lib/config'
import { authClient } from './client'
import { getSessionToken } from './token'

export interface StartedQrSignIn {
  requestId: string
  pollSecret: string
  userCode: string
  approveUrl: string
  expiresAt: number
}

export type QrPollStatus = 'pending' | 'scanned' | 'approved' | 'denied' | 'gone'

export interface QrRequestInfo {
  userCode: string
  device?: string
  location?: string
  requestedAt: number
  expiresAt: number
}

export class QrSignInError extends Error {
  readonly code: string
  readonly status: number
  constructor(code: string, status: number) {
    super(code)
    this.code = code
    this.status = status
  }
}

async function qrCall<T>(action: string, body: object, signedIn = false): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (signedIn) {
    const token = await getSessionToken()
    if (!token) throw new QrSignInError('unauthorized', 401)
    headers.Authorization = `Bearer ${token}`
  }
  const res = await fetch(`${AUTH_SERVICE_URL.replace(/\/$/, '')}/hs/qr-sign-in${action}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null
  if (!res.ok || !data) throw new QrSignInError(data?.error || 'unavailable', res.status)
  return data
}

/** What the approving phone will see as "Device". */
export function deviceLabel(): string {
  const model = Device.modelName || Device.deviceName || ''
  const kind =
    Device.deviceType === Device.DeviceType.TV || Platform.isTV
      ? Platform.OS === 'android'
        ? 'Android TV'
        : 'TV'
      : Device.deviceType === Device.DeviceType.TABLET
        ? 'Tablet'
        : Platform.OS === 'ios'
          ? 'iPhone'
          : 'Android phone'
  return model && !model.toLowerCase().includes(kind.toLowerCase())
    ? `HearthShelf app on ${kind} (${model})`
    : `HearthShelf app on ${kind}`
}

export const startQrSignIn = () =>
  qrCall<StartedQrSignIn>('/start', {
    callbackURL: `${APP_SCHEME}://sign-in`,
    deviceLabel: deviceLabel(),
  })

export const pollQrSignIn = (requestId: string, pollSecret: string) =>
  qrCall<{ status: QrPollStatus; url?: string }>('/poll', { requestId, pollSecret })

/**
 * Turn an approved poll's verify URL into a session on this device. Posting the
 * token without a callbackURL makes Better Auth answer with JSON (not a
 * redirect), and the Expo plugin stores the session cookie from that reply.
 */
export async function redeemApprovedSignIn(url: string): Promise<void> {
  const token = new URL(url).searchParams.get('token')
  if (!token) throw new QrSignInError('invalid_token', 400)
  const res = await authClient.magicLink.verify({ query: { token } })
  if (res.error) throw new QrSignInError(res.error.code || 'invalid_token', res.error.status || 400)
}

export const getQrRequest = (code: string) => qrCall<QrRequestInfo>('/info', { code }, true)
export const approveQrSignIn = (code: string) => qrCall<object>('/approve', { code }, true)
export const denyQrSignIn = (code: string) => qrCall<object>('/deny', { code }, true)

/**
 * Pull a user code out of whatever a scan produced: the approve URL from our QR
 * code, or a bare code. Returns null for anything else (some other QR code).
 */
export function codeFromScan(data: string): string | null {
  const text = data.trim()
  const fromUrl = /[?&#]code=([A-Za-z0-9-]+)/.exec(text)
  const raw = fromUrl ? fromUrl[1] : text
  const code = raw.toUpperCase().replace(/[^A-Z0-9]/g, '')
  return code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : null
}
