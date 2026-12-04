/**
 * "Sign in with your phone": the REQUESTER side, shown on the sign-in screen.
 *
 * Shows a QR code and a short code; a phone that is already signed in scans it
 * (or types the code at app.hearthshelf.com/link) and approves. This screen then
 * redeems the one-time token and is signed in. It is the default on Android TV,
 * where typing an email with a remote is miserable and there is often no browser
 * for social sign-in to open.
 *
 * The code renews itself when it expires, so a TV left on this screen always
 * shows one that works.
 *
 * Takes the sign-in screen's fixed dark palette as a prop rather than reading
 * the theme, for the same reason that screen does (see app/sign-in.tsx).
 */
import { useEffect, useState } from 'react'
import {
  ActivityIndicator,
  StyleSheet,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native'
import * as Sentry from '@sentry/react-native'
import { QrCode } from '@/ui/QrCode'
import { pollQrSignIn, redeemApprovedSignIn, startQrSignIn, type StartedQrSignIn } from './qrSignIn'

type State = 'loading' | 'waiting' | 'scanned' | 'signing-in' | 'denied' | 'error'

const POLL_MS = 2000

export interface PanelInk {
  text: string
  muted: string
  faint: string
  line: string
  accent: string
  onAccent: string
  field: string
}

export function PhoneSignInPanel({
  ink,
  onSignedIn,
  onBack,
  backLabel = 'Back to all sign-in options',
}: {
  ink: PanelInk
  onSignedIn: () => void
  onBack?: () => void
  backLabel?: string
}) {
  const { width, height } = useWindowDimensions()
  const wide = width > height
  const qrSize = Math.round(Math.min(wide ? height * 0.5 : width * 0.62, 320))

  const [request, setRequest] = useState<StartedQrSignIn | null>(null)
  const [state, setState] = useState<State>('loading')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let stopped = false
    setState('loading')
    startQrSignIn()
      .then((started) => {
        if (stopped) return
        setRequest(started)
        setState('waiting')
      })
      .catch(() => !stopped && setState('error'))
    return () => {
      stopped = true
    }
  }, [attempt])

  useEffect(() => {
    if (!request || (state !== 'waiting' && state !== 'scanned')) return
    let stopped = false
    let misses = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      if (stopped) return
      if (Date.now() > request.expiresAt) return setAttempt((n) => n + 1)
      try {
        const res = await pollQrSignIn(request.requestId, request.pollSecret)
        if (stopped) return
        if (res.status === 'approved' && res.url) {
          setState('signing-in')
          try {
            await redeemApprovedSignIn(res.url)
            Sentry.addBreadcrumb({ category: 'auth', message: 'sign-in accepted (QR code)' })
            onSignedIn()
          } catch (e) {
            Sentry.captureException(e)
            if (!stopped) setState('error')
          }
          return
        }
        if (res.status === 'denied') return setState('denied')
        if (res.status === 'scanned') setState('scanned')
        if (res.status === 'gone') {
          misses += 1
          if (misses >= 3) return setAttempt((n) => n + 1)
        } else misses = 0
      } catch {
        // A dropped poll is not an answer; keep waiting.
      }
      timer = setTimeout(tick, POLL_MS)
    }
    timer = setTimeout(tick, POLL_MS)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [request, state, onSignedIn])

  const linkHost = request ? request.approveUrl.replace(/^https?:\/\//, '').split('/')[0] : ''
  const showCode = state === 'waiting' || state === 'scanned' || state === 'loading'

  const qrBox = (
    <View style={[styles.qrBox, { width: qrSize + 16, height: qrSize + 16 }]}>
      {request && state !== 'loading' ? (
        <QrCode value={request.approveUrl} size={qrSize} />
      ) : (
        <ActivityIndicator color="#1b1a18" />
      )}
    </View>
  )

  const instructions = (
    <View style={[styles.instructions, wide && styles.instructionsWide]}>
      <Text style={[styles.title, { color: ink.text }, wide && styles.left]}>
        Sign in with your phone
      </Text>
      {showCode ? (
        <>
          <Text style={[styles.hint, { color: ink.muted }, wide && styles.left]}>
            Point your phone's camera at the code, or open HearthShelf on your phone and choose Sign
            in another device. Then tap Approve.
          </Text>
          <View style={[styles.codeCard, { backgroundColor: ink.field }]}>
            <Text style={[styles.codeLabel, { color: ink.muted }]}>
              {linkHost ? `Or go to ${linkHost}/link and enter` : 'Getting a code...'}
            </Text>
            <Text
              style={[styles.code, { color: ink.text }]}
              accessibilityLabel={
                request ? `Code ${request.userCode.split('').join(' ')}` : undefined
              }
            >
              {request?.userCode ?? '....-....'}
            </Text>
          </View>
          <Text style={[styles.status, { color: ink.faint }]} accessibilityLiveRegion="polite">
            {state === 'scanned' ? 'Check your phone to approve.' : 'Waiting for your phone...'}
          </Text>
        </>
      ) : state === 'signing-in' ? (
        <View style={styles.row}>
          <ActivityIndicator color={ink.text} />
          <Text style={[styles.hint, { color: ink.muted }]}>Approved. Signing you in...</Text>
        </View>
      ) : (
        <>
          <Text style={[styles.hint, { color: ink.muted }, wide && styles.left]}>
            {state === 'denied'
              ? 'That sign-in was declined on your phone.'
              : "We couldn't make a sign-in code. Check your connection and try again."}
          </Text>
          <TouchableOpacity
            style={[styles.primary, { backgroundColor: ink.accent }]}
            onPress={() => setAttempt((n) => n + 1)}
            hasTVPreferredFocus
          >
            <Text style={[styles.primaryText, { color: ink.onAccent }]}>Show a new code</Text>
          </TouchableOpacity>
        </>
      )}
      {onBack && state !== 'signing-in' ? (
        <TouchableOpacity
          style={[styles.back, { borderColor: ink.line }]}
          onPress={onBack}
          hasTVPreferredFocus={showCode}
        >
          <Text style={[styles.backText, { color: ink.muted }]}>{backLabel}</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  )

  return wide ? (
    <View style={styles.wide}>
      {showCode ? qrBox : null}
      {instructions}
    </View>
  ) : (
    <View style={styles.tall}>
      {showCode ? qrBox : null}
      {instructions}
    </View>
  )
}

const styles = StyleSheet.create({
  tall: { alignItems: 'center', gap: 16 },
  wide: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 48 },
  qrBox: {
    backgroundColor: '#fffaf6',
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  instructions: { gap: 12, alignSelf: 'stretch' },
  instructionsWide: { alignSelf: 'auto', maxWidth: 440 },
  title: { fontSize: 20, fontWeight: '700', textAlign: 'center' },
  hint: { fontSize: 14, lineHeight: 20, textAlign: 'center' },
  left: { textAlign: 'left' },
  codeCard: { borderRadius: 14, paddingVertical: 12, paddingHorizontal: 16, alignItems: 'center' },
  codeLabel: { fontSize: 12.5, marginBottom: 4 },
  code: { fontSize: 30, fontWeight: '700', letterSpacing: 4, fontVariant: ['tabular-nums'] },
  status: { fontSize: 12.5, textAlign: 'center' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, justifyContent: 'center' },
  primary: { borderRadius: 16, paddingVertical: 15, alignItems: 'center' },
  primaryText: { fontSize: 15, fontWeight: '700' },
  back: { alignItems: 'center', paddingVertical: 10, borderRadius: 16, borderWidth: 1 },
  backText: { fontSize: 13.5, fontWeight: '600' },
})
