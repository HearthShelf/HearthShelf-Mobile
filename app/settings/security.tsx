/**
 * Sign-in & security: every way this account can be signed into, in one place.
 *
 * WHY THIS IS A SCREEN OF ITS OWN. Account was a read-only card plus a sign-out
 * button, because when it was written the previous identity provider owned all
 * of this in its own hosted UI. Nothing hosts it now, so a phone-only user had
 * no way to add a passkey, set a password, turn on two-factor, see what else was
 * signed in, or delete their account - they had to find a desktop.
 *
 * THE LAST-METHOD GUARD IS THE SERVER'S. The service refuses to unlink an
 * account's only remaining credential, so a user cannot lock themselves out even
 * if this UI is wrong. The button is disabled to match, but the server is the
 * authority - the UI is a courtesy, not the enforcement.
 *
 * Mirrors the web app's ProfilePanel + SignInMethods + ActiveSessions, so the
 * two platforms stay one feature rather than drifting into two.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Linking, Pressable, StyleSheet, TextInput, View } from 'react-native'
import { useRouter } from 'expo-router'
import { authClient } from '@/auth/client'
import { passkeysSupported, registerPasskey } from '@/auth/passkeys'
import { markPasskeySavedHere, passkeyNameForThisPhone } from '@/auth/passkeyOffer'
import { AUTH_FETCH, authErrorText, reachAuth } from '@/auth/net'
import { useAuth } from '@/auth/useAuth'
import { AppText } from '@/ui/primitives'
import { SettingsPanel, SettingsGroup, SettingsLabel, SettingsRow } from '@/ui/settingsControls'
import { spacing, type Palette } from '@/ui/theme'
import { useColors } from '@/ui/ThemeProvider'
import { confirm } from '@/ui/confirm'
import { showToast } from '@/ui/Toast'

/** `providerId` is the social provider, or 'credential' for a password. */
interface LinkedAccount {
  id: string
  providerId: string
  accountId?: string
}

interface PasskeyRow {
  id: string
  name?: string | null
  createdAt?: string | Date | null
}

interface SessionRow {
  id: string
  token: string
  createdAt?: string | Date | null
  userAgent?: string | null
}

const PROVIDERS = [
  { id: 'google', label: 'Google' },
  { id: 'apple', label: 'Apple' },
  { id: 'discord', label: 'Discord' },
] as const

/** The app's own scheme, so a provider hand-off returns to the app not the web. */
const RETURN_TO_APP = 'hearthshelf://'

function fmtDay(d: string | Date | null | undefined): string {
  if (!d) return ''
  const date = typeof d === 'string' ? new Date(d) : d
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}

export default function SecurityScreen() {
  const { user } = useAuth()
  const router = useRouter()
  const colors = useColors()
  const styles = useMemo(() => makeStyles(colors), [colors])

  const [accounts, setAccounts] = useState<LinkedAccount[] | null>(null)
  const [passkeys, setPasskeys] = useState<PasskeyRow[] | null>(null)
  const [sessions, setSessions] = useState<SessionRow[] | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  // A list that could not load stays null and this flips on. Showing an empty
  // list instead read as "no passkeys / nothing linked", which is false, and an
  // empty accounts list also made every provider look disconnected.
  const [loadFailed, setLoadFailed] = useState(false)

  // Password. Setting one when none exists and changing an existing one are the
  // same endpoint; `currentPassword` is what differs.
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')

  // Two-factor. `totpUri` is only held between enabling and verifying.
  const [twoFactorPassword, setTwoFactorPassword] = useState('')
  const [totpUri, setTotpUri] = useState<string | null>(null)
  const [totpCode, setTotpCode] = useState('')
  const [backupCodes, setBackupCodes] = useState<string[]>([])

  const twoFactorEnabled = user?.twoFactorEnabled === true

  const loadAccounts = useCallback(async () => {
    const res = await reachAuth(authClient.listAccounts({ fetchOptions: AUTH_FETCH }))
    if (res?.error) throw new Error(res.error.message)
    setAccounts((res?.data as LinkedAccount[] | undefined) ?? [])
  }, [])

  const loadPasskeys = useCallback(async () => {
    const res = await reachAuth(authClient.passkey.listUserPasskeys({ fetchOptions: AUTH_FETCH }))
    if (res?.error) throw new Error(res.error.message)
    setPasskeys((res?.data as PasskeyRow[] | undefined) ?? [])
  }, [])

  const loadSessions = useCallback(async () => {
    const res = await reachAuth(authClient.listSessions({ fetchOptions: AUTH_FETCH }))
    if (res?.error) throw new Error(res.error.message)
    setSessions((res?.data as SessionRow[] | undefined) ?? [])
  }, [])

  const loadAll = useCallback(() => {
    setLoadFailed(false)
    const failed = () => setLoadFailed(true)
    void loadAccounts().catch(failed)
    void loadPasskeys().catch(failed)
    void loadSessions().catch(failed)
  }, [loadAccounts, loadPasskeys, loadSessions])

  useEffect(() => {
    loadAll()
  }, [loadAll])

  // After an action lands, a failed refresh must not undo its success toast.
  const refresh = (load: () => Promise<void>) => load().catch(() => setLoadFailed(true))

  const linked = accounts ?? []
  const hasPassword = linked.some((a) => a.providerId === 'credential')
  const social = linked.filter((a) => a.providerId !== 'credential')
  // What the server counts when it refuses the last unlink.
  const onlyOneMethod = linked.length <= 1

  async function link(provider: string) {
    setBusy(provider)
    try {
      const res = await reachAuth(
        authClient.linkSocial({ provider, callbackURL: RETURN_TO_APP, fetchOptions: AUTH_FETCH }),
      )
      if (res?.error) showToast(res.error.message || `Could not connect ${provider}`)
    } catch (e) {
      showToast(authErrorText(e, `Could not connect ${provider}`))
    } finally {
      setBusy(null)
    }
  }

  async function unlink(account: LinkedAccount, label: string) {
    if (
      !(await confirm({
        title: `Disconnect ${label}?`,
        message: `You will no longer be able to sign in with ${label}.`,
        confirmLabel: 'Disconnect',
      }))
    )
      return
    setBusy(account.id)
    try {
      const res = await reachAuth(
        authClient.unlinkAccount({ accountId: account.id, fetchOptions: AUTH_FETCH }),
      )
      if (res?.error) {
        showToast(res.error.message || 'Could not disconnect that account')
        return
      }
      showToast('Disconnected')
      await refresh(loadAccounts)
    } catch (e) {
      showToast(authErrorText(e, 'Could not disconnect that account'))
    } finally {
      setBusy(null)
    }
  }

  async function savePassword() {
    if (!newPassword) return
    setBusy('password')
    try {
      const res = await reachAuth(
        authClient.changePassword({
          newPassword,
          currentPassword,
          // Other devices keep their sessions: changing a password here is routine
          // account hygiene, not a "someone got in" response. A user who wants
          // everything signed out can do that below.
          revokeOtherSessions: false,
          fetchOptions: AUTH_FETCH,
        }),
      )
      if (res?.error) {
        showToast(res.error.message || 'Could not change your password')
        return
      }
      setCurrentPassword('')
      setNewPassword('')
      showToast(hasPassword ? 'Password changed' : 'Password set')
      await refresh(loadAccounts)
    } catch (e) {
      showToast(authErrorText(e, 'Could not change your password'))
    } finally {
      setBusy(null)
    }
  }

  async function addPasskey() {
    setBusy('passkey')
    try {
      // Named after the device so two passkeys are tellable apart in the list;
      // the phone knows what it is, so there is nothing to ask.
      const outcome = await registerPasskey(passkeyNameForThisPhone())
      if (outcome.status === 'ok') {
        // So the after-sign-in offer never asks for one this phone already has.
        if (user?.id) void markPasskeySavedHere(user.id)
        showToast('Passkey added')
        await refresh(loadPasskeys)
        return
      }
      // A dismissed sheet is not a failure and must not be reported as one.
      if (outcome.status === 'cancelled') return
      showToast(outcome.status === 'unsupported' ? outcome.reason : outcome.message)
    } finally {
      setBusy(null)
    }
  }

  async function removePasskey(row: PasskeyRow) {
    if (
      !(await confirm({
        title: 'Remove passkey?',
        message: 'This device will no longer be able to sign in with a passkey.',
        confirmLabel: 'Remove',
      }))
    )
      return
    setBusy(row.id)
    try {
      const res = await reachAuth(
        authClient.passkey.deletePasskey({ id: row.id, fetchOptions: AUTH_FETCH }),
      )
      if (res?.error) {
        showToast(res.error.message || 'Could not remove that passkey')
        return
      }
      showToast('Passkey removed')
      await refresh(loadPasskeys)
    } catch (e) {
      showToast(authErrorText(e, 'Could not remove that passkey'))
    } finally {
      setBusy(null)
    }
  }

  async function startTwoFactor() {
    setBusy('2fa')
    try {
      const res = await reachAuth(
        authClient.twoFactor.enable({ password: twoFactorPassword, fetchOptions: AUTH_FETCH }),
      )
      if (res?.error) {
        showToast(res.error.message || 'Could not turn on two-factor')
        return
      }
      const data = res?.data as { totpURI?: string; backupCodes?: string[] } | undefined
      setTotpUri(data?.totpURI ?? null)
      setBackupCodes(data?.backupCodes ?? [])
      setTwoFactorPassword('')
    } catch (e) {
      showToast(authErrorText(e, 'Could not turn on two-factor'))
    } finally {
      setBusy(null)
    }
  }

  async function confirmTwoFactor() {
    setBusy('2fa')
    try {
      const res = await reachAuth(
        authClient.twoFactor.verifyTotp({ code: totpCode.trim(), fetchOptions: AUTH_FETCH }),
      )
      if (res?.error) {
        showToast(res.error.message || 'That code did not match')
        return
      }
      setTotpUri(null)
      setTotpCode('')
      showToast('Two-factor is on')
    } catch (e) {
      showToast(authErrorText(e, 'Could not check that code'))
    } finally {
      setBusy(null)
    }
  }

  async function disableTwoFactor() {
    setBusy('2fa')
    try {
      const res = await reachAuth(
        authClient.twoFactor.disable({ password: twoFactorPassword, fetchOptions: AUTH_FETCH }),
      )
      if (res?.error) {
        showToast(res.error.message || 'Could not turn off two-factor')
        return
      }
      setTwoFactorPassword('')
      showToast('Two-factor is off')
    } catch (e) {
      showToast(authErrorText(e, 'Could not turn off two-factor'))
    } finally {
      setBusy(null)
    }
  }

  async function revokeSession(row: SessionRow) {
    if (
      !(await confirm({
        title: 'Sign out that device?',
        message: 'It will need to sign in again.',
        confirmLabel: 'Sign out',
      }))
    )
      return
    setBusy(row.id)
    try {
      const res = await reachAuth(
        authClient.revokeSession({ token: row.token, fetchOptions: AUTH_FETCH }),
      )
      if (res?.error) {
        showToast(res.error.message || 'Could not sign that device out')
        return
      }
      await refresh(loadSessions)
    } catch (e) {
      showToast(authErrorText(e, 'Could not sign that device out'))
    } finally {
      setBusy(null)
    }
  }

  async function revokeOthers() {
    if (
      !(await confirm({
        title: 'Sign out everywhere else?',
        message: 'Every other device will need to sign in again. This one stays signed in.',
        confirmLabel: 'Sign out others',
      }))
    )
      return
    setBusy('others')
    try {
      const res = await reachAuth(authClient.revokeOtherSessions({ fetchOptions: AUTH_FETCH }))
      if (res?.error) {
        showToast(res.error.message || 'Could not sign the other devices out')
        return
      }
      showToast('Other devices signed out')
      await refresh(loadSessions)
    } catch (e) {
      showToast(authErrorText(e, 'Could not sign the other devices out'))
    } finally {
      setBusy(null)
    }
  }

  async function deleteAccount() {
    // Two confirmations, because this is irreversible and the second one names
    // what actually goes. The service then emails a link that does the deed, so
    // an unlocked phone alone is never enough.
    if (
      !(await confirm({
        title: 'Delete your account?',
        message:
          'This permanently deletes your HearthShelf account: your sign-in, your linked servers, and your remembered devices. It does not touch the books on your own server.',
        confirmLabel: 'Continue',
      }))
    )
      return
    if (
      !(await confirm({
        title: 'This cannot be undone',
        message: 'We will email you a link to finish deleting your account.',
        confirmLabel: 'Email me the link',
      }))
    )
      return
    setBusy('delete')
    try {
      const res = await reachAuth(
        authClient.deleteUser({ callbackURL: RETURN_TO_APP, fetchOptions: AUTH_FETCH }),
      )
      if (res?.error) {
        showToast(res.error.message || 'Could not start deleting your account')
        return
      }
      showToast('Check your email to finish deleting your account')
    } catch (e) {
      showToast(authErrorText(e, 'Could not start deleting your account'))
    } finally {
      setBusy(null)
    }
  }

  if (!user) return null

  return (
    <SettingsPanel>
      {loadFailed ? (
        <SettingsGroup>
          <SettingsRow
            icon="cloud-off"
            title="Some of this did not load"
            desc="Check your connection, then tap to try again."
            onPress={loadAll}
            last
          />
        </SettingsGroup>
      ) : null}

      <SettingsLabel>Other devices</SettingsLabel>
      <SettingsGroup>
        <SettingsRow
          icon="qr-code-scanner"
          title="Sign in another device"
          desc="Scan the code on a TV, car or computer to sign it in to this account"
          onPress={() => router.push('/link?scan=1')}
          last
        />
      </SettingsGroup>

      <SettingsLabel>Sign-in methods</SettingsLabel>
      <SettingsGroup>
        {PROVIDERS.map((p, i) => {
          const existing = social.find((a) => a.providerId === p.id)
          return (
            <SettingsRow
              key={p.id}
              title={p.label}
              // Muted grey reads identically linked or not - the one thing this
              // row exists to tell you. Green carries it at a glance, as on web.
              desc={
                accounts === null
                  ? loadFailed
                    ? 'Could not check'
                    : 'Checking...'
                  : existing
                    ? 'Connected'
                    : 'Not connected'
              }
              descColor={existing ? colors.success : undefined}
              last={i === PROVIDERS.length - 1}
              control={
                <Pressable
                  onPress={() => (existing ? void unlink(existing, p.label) : void link(p.id))}
                  disabled={busy !== null || accounts === null || (!!existing && onlyOneMethod)}
                  style={styles.action}
                >
                  <AppText
                    variant="caption"
                    color={existing && !onlyOneMethod ? colors.destructive : colors.accent}
                  >
                    {existing ? 'Disconnect' : 'Connect'}
                  </AppText>
                </Pressable>
              }
            />
          )
        })}
      </SettingsGroup>

      <SettingsLabel>{hasPassword ? 'Password' : 'Add a password'}</SettingsLabel>
      <SettingsGroup>
        <SettingsRow
          title={hasPassword ? 'Change your password' : 'Set a password'}
          desc={
            hasPassword
              ? 'You can sign in with this as well as your other methods.'
              : 'Optional if you prefer passkeys or email codes.'
          }
          stacked
          last
        >
          <View style={styles.stack}>
            {hasPassword ? (
              <TextInput
                style={styles.input}
                secureTextEntry
                autoComplete="current-password"
                placeholder="Current password"
                placeholderTextColor={colors.textMuted}
                value={currentPassword}
                onChangeText={setCurrentPassword}
              />
            ) : null}
            <TextInput
              style={styles.input}
              secureTextEntry
              autoComplete="new-password"
              placeholder={hasPassword ? 'New password' : 'Password'}
              placeholderTextColor={colors.textMuted}
              value={newPassword}
              onChangeText={setNewPassword}
            />
            <Pressable
              onPress={() => void savePassword()}
              disabled={busy !== null || !newPassword || (hasPassword && !currentPassword)}
              style={styles.button}
            >
              <AppText variant="body" color={colors.accent}>
                {hasPassword ? 'Change password' : 'Set password'}
              </AppText>
            </Pressable>
          </View>
        </SettingsRow>
      </SettingsGroup>

      <SettingsLabel>Passkeys</SettingsLabel>
      <SettingsGroup>
        {(passkeys ?? []).map((row) => (
          <SettingsRow
            key={row.id}
            title={row.name || 'Passkey'}
            desc={fmtDay(row.createdAt) ? `Added ${fmtDay(row.createdAt)}` : undefined}
            control={
              <Pressable
                onPress={() => void removePasskey(row)}
                disabled={busy !== null}
                style={styles.action}
              >
                <AppText variant="caption" color={colors.destructive}>
                  Remove
                </AppText>
              </Pressable>
            }
          />
        ))}
        <SettingsRow
          title="Add a passkey"
          desc={
            passkeysSupported()
              ? 'Sign in with your face, fingerprint, or screen lock - no password to remember.'
              : 'This device cannot use passkeys. Add a screen lock to turn them on.'
          }
          onPress={() => void addPasskey()}
          last
        />
      </SettingsGroup>

      <SettingsLabel>Two-factor</SettingsLabel>
      <SettingsGroup>
        {totpUri ? (
          <SettingsRow
            title="Finish turning it on"
            desc="Add this to your authenticator app, then enter the 6-digit code it shows."
            stacked
            last
          >
            <View style={styles.stack}>
              <Pressable onPress={() => void Linking.openURL(totpUri)} style={styles.button}>
                <AppText variant="body" color={colors.accent}>
                  Open in my authenticator app
                </AppText>
              </Pressable>
              {backupCodes.length > 0 ? (
                <View style={styles.codeBox}>
                  <AppText variant="caption" color={colors.textMuted}>
                    Backup codes - save these somewhere safe. Each one works once if you lose your
                    phone.
                  </AppText>
                  <AppText variant="body" style={{ marginTop: spacing.xs }}>
                    {backupCodes.join('  ')}
                  </AppText>
                </View>
              ) : null}
              <TextInput
                style={styles.input}
                keyboardType="number-pad"
                maxLength={6}
                placeholder="000000"
                placeholderTextColor={colors.textMuted}
                value={totpCode}
                onChangeText={setTotpCode}
              />
              <Pressable
                onPress={() => void confirmTwoFactor()}
                disabled={busy !== null || totpCode.trim().length < 6}
                style={styles.button}
              >
                <AppText variant="body" color={colors.accent}>
                  Verify and turn on
                </AppText>
              </Pressable>
            </View>
          </SettingsRow>
        ) : (
          <SettingsRow
            title={twoFactorEnabled ? 'Two-factor is on' : 'Turn on two-factor'}
            desc={
              twoFactorEnabled
                ? 'You enter a code from your authenticator app when you sign in.'
                : 'Ask for a code from your authenticator app as well as your password.'
            }
            stacked
            last
          >
            <View style={styles.stack}>
              <TextInput
                style={styles.input}
                secureTextEntry
                autoComplete="current-password"
                placeholder="Your password"
                placeholderTextColor={colors.textMuted}
                value={twoFactorPassword}
                onChangeText={setTwoFactorPassword}
              />
              <Pressable
                onPress={() => (twoFactorEnabled ? void disableTwoFactor() : void startTwoFactor())}
                disabled={busy !== null || !twoFactorPassword}
                style={styles.button}
              >
                <AppText
                  variant="body"
                  color={twoFactorEnabled ? colors.destructive : colors.accent}
                >
                  {twoFactorEnabled ? 'Turn off two-factor' : 'Turn on two-factor'}
                </AppText>
              </Pressable>
            </View>
          </SettingsRow>
        )}
      </SettingsGroup>

      <SettingsLabel>Where you are signed in</SettingsLabel>
      <SettingsGroup>
        {(sessions ?? []).map((row) => (
          <SettingsRow
            key={row.id}
            title={row.userAgent || 'A device'}
            desc={fmtDay(row.createdAt) ? `Signed in ${fmtDay(row.createdAt)}` : undefined}
            control={
              <Pressable
                onPress={() => void revokeSession(row)}
                disabled={busy !== null}
                style={styles.action}
              >
                <AppText variant="caption" color={colors.destructive}>
                  Sign out
                </AppText>
              </Pressable>
            }
          />
        ))}
        <SettingsRow
          title="Sign out everywhere else"
          desc="This device stays signed in."
          danger
          onPress={() => void revokeOthers()}
          last
        />
      </SettingsGroup>

      <SettingsLabel>Danger zone</SettingsLabel>
      <SettingsGroup>
        <SettingsRow
          icon="delete"
          title="Delete my account"
          desc="Permanently deletes your HearthShelf account. Does not touch your own server."
          danger
          onPress={() => void deleteAccount()}
          last
        />
      </SettingsGroup>
    </SettingsPanel>
  )
}

function makeStyles(colors: Palette) {
  return StyleSheet.create({
    stack: { gap: spacing.sm, marginTop: spacing.sm },
    input: {
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      borderRadius: 10,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      color: colors.text,
      backgroundColor: colors.fill,
      fontSize: 16,
    },
    button: { paddingVertical: spacing.sm },
    action: { paddingVertical: spacing.xs, paddingHorizontal: spacing.sm },
    codeBox: {
      borderRadius: 10,
      padding: spacing.md,
      backgroundColor: colors.fill,
    },
  })
}
