/**
 * Sign in another device: the APPROVER side of "sign in with your phone".
 *
 * Reached three ways:
 *  - scanning a TV's / browser's QR code with the system camera, which opens
 *    https://app.hearthshelf.com/link?code=... in the app (App Links / Universal
 *    Links) - straight to the question;
 *  - Settings > Sign-in & security > Sign in another device, which offers the
 *    in-app scanner;
 *  - typing the code shown on the other screen.
 *
 * Approving signs the OTHER device into THIS account. The screen says so plainly
 * and shows what asked and from roughly where, and warns against approving a
 * code someone sent you - the one way this flow can be turned against a person.
 * See auth-service/src/qrSignIn.ts (HearthShelf-WebApp) for the full reasoning.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Pressable, StyleSheet, TextInput, View } from 'react-native'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { CameraView, useCameraPermissions, type BarcodeScanningResult } from 'expo-camera'
import { MaterialIcons } from '@expo/vector-icons'
import { useAuth } from '@/auth/useAuth'
import {
  QrSignInError,
  approveQrSignIn,
  codeFromScan,
  denyQrSignIn,
  getQrRequest,
  type QrRequestInfo,
} from '@/auth/qrSignIn'
import { AppText, PrimaryButton, Screen } from '@/ui/primitives'
import { radius, spacing, type Palette } from '@/ui/theme'
import { useColors } from '@/ui/ThemeProvider'
import { haptics } from '@/ui/haptics'

type View_ =
  | { kind: 'enter' }
  | { kind: 'scan' }
  | { kind: 'loading' }
  | { kind: 'ask'; info: QrRequestInfo }
  | { kind: 'approved' }
  | { kind: 'denied' }

function errorText(e: unknown): string {
  if (e instanceof QrSignInError) {
    if (e.code === 'too_many_requests') return 'Too many codes tried. Wait a few minutes.'
    if (e.status === 404 || e.status === 409)
      return 'That code did not work. It may have expired - check the code on the other screen.'
    if (e.status === 401) return 'You need to be signed in on this phone to approve.'
  }
  return "Can't reach HearthShelf right now. Check your connection and try again."
}

const whenText = (ms: number) =>
  new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })

export default function LinkDeviceScreen() {
  const router = useRouter()
  const params = useLocalSearchParams<{ code?: string; scan?: string }>()
  const { isLoaded, isSignedIn, user } = useAuth()
  const colors = useColors()
  const styles = useMemo(() => makeStyles(colors), [colors])

  const [code, setCode] = useState(params.code ?? '')
  const [view, setView] = useState<View_>({ kind: params.scan ? 'scan' : 'enter' })
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [permission, requestPermission] = useCameraPermissions()
  // A camera fires many results a second for one code; act on the first.
  const scanned = useRef(false)

  const close = useCallback(() => {
    if (router.canGoBack()) router.back()
    else router.replace('/(tabs)')
  }, [router])

  const lookUp = useCallback(async (value: string) => {
    if (!value.trim()) return
    setBusy(true)
    setError(null)
    setView({ kind: 'loading' })
    try {
      const info = await getQrRequest(value)
      haptics.success()
      setView({ kind: 'ask', info })
    } catch (e) {
      setError(errorText(e))
      setView({ kind: 'enter' })
    } finally {
      setBusy(false)
    }
  }, [])

  // Opened from a scanned link: go straight to the question once auth is known.
  const handledParam = useRef(false)
  useEffect(() => {
    if (handledParam.current || !params.code || !isLoaded) return
    handledParam.current = true
    if (!isSignedIn) {
      setError('Sign in on this phone first, then scan the code again.')
      return
    }
    void lookUp(params.code)
  }, [params.code, isLoaded, isSignedIn, lookUp])

  useEffect(() => {
    if (view.kind === 'scan' && permission && !permission.granted && permission.canAskAgain) {
      void requestPermission()
    }
  }, [view.kind, permission, requestPermission])

  function onScan(result: BarcodeScanningResult) {
    if (scanned.current) return
    const found = codeFromScan(result.data)
    if (!found) return
    scanned.current = true
    setCode(found)
    void lookUp(found)
  }

  async function decide(approve: boolean) {
    if (view.kind !== 'ask') return
    setError(null)
    try {
      if (approve) {
        await approveQrSignIn(view.info.userCode)
        haptics.success()
        setView({ kind: 'approved' })
      } else {
        await denyQrSignIn(view.info.userCode)
        setView({ kind: 'denied' })
      }
    } catch (e) {
      setError(errorText(e))
      setView({ kind: 'enter' })
    }
  }

  const errorBanner = error ? (
    <View style={styles.error}>
      <MaterialIcons name="error-outline" size={18} color={colors.destructive} />
      <AppText variant="meta" color={colors.text} style={{ flex: 1 }}>
        {error}
      </AppText>
    </View>
  ) : null

  return (
    <Screen edges={['top', 'bottom']}>
      <View style={styles.header}>
        <Pressable onPress={close} hitSlop={12} accessibilityLabel="Close">
          <MaterialIcons name="close" size={24} color={colors.text} />
        </Pressable>
        <AppText variant="title" style={{ flex: 1 }}>
          Sign in another device
        </AppText>
      </View>

      <View style={styles.body}>
        {view.kind === 'scan' ? (
          <>
            {permission?.granted ? (
              <View style={styles.cameraWrap}>
                <CameraView
                  style={StyleSheet.absoluteFill}
                  facing="back"
                  barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
                  onBarcodeScanned={onScan}
                />
                <View style={styles.reticle} pointerEvents="none" />
              </View>
            ) : (
              <View style={[styles.cameraWrap, styles.cameraOff]}>
                <AppText color={colors.textMuted} style={{ textAlign: 'center' }}>
                  {permission && !permission.canAskAgain
                    ? 'Camera access is off for HearthShelf. Turn it on in your phone settings, or type the code instead.'
                    : 'HearthShelf needs the camera to scan the code on the other screen.'}
                </AppText>
                {permission && permission.canAskAgain ? (
                  <PrimaryButton label="Allow camera" onPress={requestPermission} />
                ) : null}
              </View>
            )}
            <AppText variant="meta" color={colors.textMuted} style={styles.center}>
              Point your camera at the QR code on the TV, car or computer you want to sign in.
            </AppText>
            {errorBanner}
            <Pressable style={styles.secondary} onPress={() => setView({ kind: 'enter' })}>
              <AppText variant="meta" color={colors.text}>
                Type the code instead
              </AppText>
            </Pressable>
          </>
        ) : view.kind === 'enter' || view.kind === 'loading' ? (
          <>
            <AppText color={colors.textMuted}>
              Enter the code shown on the TV, car or computer you want to sign in.
            </AppText>
            <TextInput
              style={styles.codeInput}
              value={code}
              onChangeText={setCode}
              placeholder="ABCD-EFGH"
              placeholderTextColor={colors.textFaint}
              autoCapitalize="characters"
              autoCorrect={false}
              maxLength={12}
              onSubmitEditing={() => void lookUp(code)}
              returnKeyType="go"
            />
            {errorBanner}
            <PrimaryButton
              label="Continue"
              onPress={() => lookUp(code)}
              busy={busy}
              busyLabel="Checking..."
              disabled={!code.trim()}
            />
            <Pressable
              style={styles.secondary}
              onPress={() => {
                scanned.current = false
                setError(null)
                setView({ kind: 'scan' })
              }}
            >
              <MaterialIcons name="qr-code-scanner" size={18} color={colors.text} />
              <AppText variant="meta" color={colors.text}>
                Scan a QR code
              </AppText>
            </Pressable>
          </>
        ) : view.kind === 'ask' ? (
          <>
            <AppText variant="title">Sign in on another device?</AppText>
            <AppText color={colors.textMuted}>
              Approving signs the device below into your account
              {user?.email ? ` (${user.email})` : ''}. It will see your library and your listening
              history.
            </AppText>
            <View style={styles.details}>
              <Detail label="Code" value={view.info.userCode} styles={styles} />
              <Detail label="Device" value={view.info.device || 'Unknown'} styles={styles} />
              {view.info.location ? (
                <Detail label="Near" value={view.info.location} styles={styles} />
              ) : null}
              <Detail label="Asked at" value={whenText(view.info.requestedAt)} styles={styles} />
            </View>
            <AppText variant="meta" color={colors.textMuted}>
              Only approve a code on a screen in front of you right now. If someone sent you this
              code or asked you to scan it, tap Deny.
            </AppText>
            {errorBanner}
            <PrimaryButton label="Approve" icon="check" onPress={() => decide(true)} />
            <Pressable style={styles.secondary} onPress={() => void decide(false)}>
              <AppText variant="meta" color={colors.text}>
                Deny
              </AppText>
            </Pressable>
          </>
        ) : (
          <>
            <AppText variant="title">
              {view.kind === 'approved' ? 'Approved' : 'Sign-in stopped'}
            </AppText>
            <AppText color={colors.textMuted}>
              {view.kind === 'approved'
                ? 'The other device is signing in now.'
                : 'Nothing was signed in. Your account is safe.'}
            </AppText>
            <PrimaryButton label="Done" onPress={close} />
          </>
        )}
      </View>
    </Screen>
  )
}

function Detail({
  label,
  value,
  styles,
}: {
  label: string
  value: string
  styles: ReturnType<typeof makeStyles>
}) {
  const colors = useColors()
  return (
    <View style={styles.detailRow}>
      <AppText variant="meta" color={colors.textMuted}>
        {label}
      </AppText>
      <AppText variant="meta" style={styles.detailValue}>
        {value}
      </AppText>
    </View>
  )
}

function makeStyles(c: Palette) {
  return StyleSheet.create({
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    body: { paddingHorizontal: spacing.lg, gap: spacing.md },
    center: { textAlign: 'center' },
    cameraWrap: {
      aspectRatio: 1,
      borderRadius: radius.card,
      overflow: 'hidden',
      backgroundColor: c.lowest,
      alignItems: 'center',
      justifyContent: 'center',
    },
    cameraOff: { padding: spacing.lg, gap: spacing.md },
    reticle: {
      width: '62%',
      aspectRatio: 1,
      borderRadius: radius.row,
      borderWidth: 3,
      borderColor: c.accent,
    },
    codeInput: {
      backgroundColor: c.low,
      borderColor: c.border,
      borderWidth: 1,
      borderRadius: radius.row,
      color: c.text,
      fontSize: 26,
      letterSpacing: 4,
      textAlign: 'center',
      paddingVertical: spacing.md,
      fontVariant: ['tabular-nums'],
    },
    secondary: {
      flexDirection: 'row',
      gap: spacing.sm,
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: spacing.md,
      borderRadius: radius.row,
      borderWidth: 1,
      borderColor: c.border,
    },
    details: {
      backgroundColor: c.low,
      borderRadius: radius.row,
      padding: spacing.md,
      gap: spacing.sm,
    },
    detailRow: { flexDirection: 'row', justifyContent: 'space-between', gap: spacing.md },
    detailValue: { flexShrink: 1, textAlign: 'right' },
    error: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      padding: spacing.md,
      borderRadius: radius.row,
      backgroundColor: c.accentWash,
    },
  })
}
