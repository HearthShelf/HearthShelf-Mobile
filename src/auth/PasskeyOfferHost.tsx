/**
 * "Sign in faster next time": the offer to save a passkey on this phone, shown
 * once, right after someone signs in another way. src/auth/passkeyOffer.ts
 * decides WHEN; this is the sheet.
 *
 * The copy follows the FIDO Alliance and Google passkey guidance: lead with what
 * the person gets (no codes, no typing), name the thing they already use to
 * unlock their phone rather than explaining cryptography, keep "Not now" as easy
 * as yes, and say where to find it later. The word "passkey" stays on the button
 * so it matches what the system sheet that follows calls it.
 *
 * A bottom sheet over Home rather than a step between sign-in and Home: they are
 * already in, so nothing is in their way, and swiping it down is a plain no.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { useSegments } from 'expo-router'
import { MaterialIcons } from '@expo/vector-icons'
import { AppText, PrimaryButton, Sheet, Touchable, type SheetRef } from '@/ui/primitives'
import { radius, spacing, type Palette } from '@/ui/theme'
import { useColors } from '@/ui/ThemeProvider'
import { haptics } from '@/ui/haptics'
import { useConnection } from '@/api/ConnectionProvider'
import { useAuth } from './useAuth'
import { registerPasskey } from './passkeys'
import {
  declinePasskeyOffer,
  markPasskeySavedHere,
  passkeyNameForThisPhone,
  shouldOfferPasskey,
} from './passkeyOffer'

/** Let Home paint before the sheet rises, so it reads as an offer, not a wall. */
const SETTLE_MS = 1200

type Phase = 'offer' | 'saving' | 'saved'

export function PasskeyOfferHost() {
  const { isSignedIn, user } = useAuth()
  const segments = useSegments()
  const colors = useColors()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const sheet = useRef<SheetRef>(null)
  const [phase, setPhase] = useState<Phase>('offer')
  const [error, setError] = useState<string | null>(null)
  // How the sheet closed decides what is remembered: a save, or a "not now".
  const answered = useRef(false)

  const { status } = useConnection()
  const userId = user?.id
  // Only once the app is in use: not over choosing a username, and not over
  // the splash while a first-time user is still linking a server.
  const onHome = segments[0] === '(tabs)' && status.phase === 'ready'

  useEffect(() => {
    if (!isSignedIn || !userId || !onHome) return
    let stopped = false
    const t = setTimeout(() => {
      void shouldOfferPasskey(userId).then((offer) => {
        if (stopped || !offer) return
        answered.current = false
        setPhase('offer')
        setError(null)
        sheet.current?.present()
      })
    }, SETTLE_MS)
    return () => {
      stopped = true
      clearTimeout(t)
    }
  }, [isSignedIn, userId, onHome])

  async function save() {
    if (!userId) return
    setError(null)
    setPhase('saving')
    const outcome = await registerPasskey(passkeyNameForThisPhone())
    if (outcome.status === 'ok') {
      answered.current = true
      await markPasskeySavedHere(userId)
      haptics.success()
      setPhase('saved')
      return
    }
    setPhase('offer')
    // Closing the system sheet is not a failure; leave the choice on screen.
    if (outcome.status === 'cancelled') return
    if (outcome.status === 'unsupported') {
      setError(outcome.reason)
      return
    }
    setError(outcome.message)
  }

  function notNow() {
    sheet.current?.dismiss()
  }

  function onDismiss() {
    if (!answered.current && userId) void declinePasskeyOffer(userId)
    answered.current = true
  }

  return (
    <Sheet ref={sheet} onDismiss={onDismiss}>
      {phase === 'saved' ? (
        <View style={styles.body}>
          <View style={styles.badge}>
            <MaterialIcons name="check" size={30} color={colors.accent} />
          </View>
          <AppText variant="title" style={styles.center}>
            Passkey saved
          </AppText>
          <AppText color={colors.textMuted} style={styles.center}>
            Next time, tap Sign in with a passkey and unlock the way you unlock your phone.
          </AppText>
          <PrimaryButton label="Done" onPress={() => sheet.current?.dismiss()} />
        </View>
      ) : (
        <View style={styles.body}>
          <View style={styles.badge}>
            <MaterialIcons name="fingerprint" size={32} color={colors.accent} />
          </View>
          <AppText variant="title" style={styles.center}>
            Sign in faster next time
          </AppText>
          <AppText color={colors.textMuted} style={styles.center}>
            Save a passkey on this phone. Next time you sign in, just use your fingerprint, face or
            screen lock - no email code, nothing to type.
          </AppText>
          <View style={styles.points}>
            <Point
              icon="bolt"
              text="One tap, every time. Nothing to remember."
              styles={styles}
              colors={colors}
            />
            <Point
              icon="shield"
              text="Safer than a password. It only works in HearthShelf, so a fake site can't steal it."
              styles={styles}
              colors={colors}
            />
            <Point
              icon="lock-outline"
              text="Kept by your phone's password manager. Your fingerprint or face never leaves the phone."
              styles={styles}
              colors={colors}
            />
          </View>
          {error ? (
            <View style={styles.error}>
              <MaterialIcons name="error-outline" size={18} color={colors.destructive} />
              <AppText variant="meta" style={{ flex: 1 }}>
                {error}
              </AppText>
            </View>
          ) : null}
          <PrimaryButton
            label="Save a passkey"
            icon="fingerprint"
            onPress={save}
            busy={phase === 'saving'}
            busyLabel="Saving..."
          />
          <Touchable onPress={notNow} style={styles.secondary} disabled={phase === 'saving'}>
            <AppText variant="meta" color={colors.text}>
              Not now
            </AppText>
          </Touchable>
          <AppText variant="caption" color={colors.textFaint} style={styles.center}>
            You can add one later in Settings, Sign-in & security.
          </AppText>
        </View>
      )}
    </Sheet>
  )
}

function Point({
  icon,
  text,
  styles,
  colors,
}: {
  icon: React.ComponentProps<typeof MaterialIcons>['name']
  text: string
  styles: ReturnType<typeof makeStyles>
  colors: Palette
}) {
  return (
    <View style={styles.point}>
      <MaterialIcons name={icon} size={18} color={colors.accent} />
      <AppText variant="meta" color={colors.textMuted} style={{ flex: 1 }}>
        {text}
      </AppText>
    </View>
  )
}

function makeStyles(c: Palette) {
  return StyleSheet.create({
    body: { gap: spacing.md, paddingBottom: spacing.lg },
    center: { textAlign: 'center' },
    badge: {
      alignSelf: 'center',
      width: 64,
      height: 64,
      borderRadius: 32,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: c.accentWash,
    },
    points: { gap: spacing.sm, paddingVertical: spacing.xs },
    point: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm },
    error: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      padding: spacing.md,
      borderRadius: radius.row,
      backgroundColor: c.accentWash,
    },
    secondary: {
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: spacing.md,
      borderRadius: radius.row,
      borderWidth: 1,
      borderColor: c.border,
    },
  })
}
