/**
 * Contact links: handles like a Discord name that other listeners can tap on
 * your profile. One list for the whole HearthShelf account, and a switch per
 * server - a server you haven't switched on never sees them. Stored on the
 * control plane (see HearthShelf-WebApp control-plane/migrations/0021).
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, TextInput, View } from 'react-native'
import {
  CONTACT_KINDS,
  CONTACT_LABELS,
  CONTACT_PLACEHOLDERS,
  MAX_CONTACT_LINKS,
  normalizeContactLink,
  type ContactKind,
  type HSContactLink,
  type HSContactSettings,
} from '@hearthshelf/core'
import { getSessionToken } from '@/auth/token'
import { fetchContactSettings, saveContactLinks, setContactShare } from '@/api/controlPlane'
import {
  SettingsGroup,
  SettingsLabel,
  SettingsPanel,
  SettingsRow,
  SettingsToggle,
} from '@/ui/settingsControls'
import { AppText } from '@/ui/primitives'
import { Icon } from '@/ui/icons'
import { showToast } from '@/ui/Toast'
import { radius, spacing } from '@/ui/theme'
import { useColors } from '@/ui/ThemeProvider'
import { ContactLinks } from '@/social/ContactLinks'

interface Draft {
  kind: ContactKind
  value: string
  discordId: string
}

const toDraft = (l: HSContactLink): Draft => ({
  kind: l.kind,
  value: l.value,
  discordId: l.discordId ?? '',
})

function errorFor(d: Draft): string {
  if (d.kind === 'goodreads') return 'Paste the link to your Goodreads profile page.'
  if (d.kind === 'discord' && d.discordId && !/^\d{17,20}$/.test(d.discordId)) {
    return 'A Discord user ID is a long number, like 123456789012345678.'
  }
  const noun = d.kind === 'email' ? 'address' : d.kind === 'website' ? 'link' : 'handle'
  return `That doesn't look like a ${CONTACT_LABELS[d.kind]} ${noun}.`
}

export default function ContactLinksPanel() {
  const colors = useColors()
  const tokenFn = useCallback(getSessionToken, [])
  const [data, setData] = useState<HSContactSettings | null>(null)
  const [loadError, setLoadError] = useState(false)
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let cancelled = false
    fetchContactSettings(tokenFn)
      .then((d) => {
        if (cancelled) return
        setData(d)
        setDrafts(d.links.map(toDraft))
      })
      .catch(() => !cancelled && setLoadError(true))
    return () => {
      cancelled = true
    }
  }, [tokenFn])

  const cleaned = useMemo(
    () =>
      drafts.map((d) =>
        d.value.trim()
          ? normalizeContactLink({ kind: d.kind, value: d.value, discordId: d.discordId })
          : null,
      ),
    [drafts],
  )
  const invalid = drafts.some((d, i) => d.value.trim() && !cleaned[i])
  const dirty =
    JSON.stringify(
      drafts.filter((d) => d.value.trim()).map((d) => [d.kind, d.value, d.discordId]),
    ) !== JSON.stringify((data?.links ?? []).map((l) => [l.kind, l.value, l.discordId ?? '']))
  const preview = cleaned.filter((l): l is HSContactLink => Boolean(l))

  const update = (i: number, patch: Partial<Draft>) =>
    setDrafts((ds) => ds.map((d, j) => (j === i ? { ...d, ...patch } : d)))

  async function save() {
    setSaving(true)
    try {
      const next = await saveContactLinks(tokenFn, preview)
      setData(next)
      setDrafts(next.links.map(toDraft))
      showToast('Contact links saved')
    } catch {
      showToast("Couldn't save your contact links")
    } finally {
      setSaving(false)
    }
  }

  async function toggleServer(serverId: string, shared: boolean) {
    const prev = data
    if (prev) {
      setData({
        ...prev,
        servers: prev.servers.map((s) => (s.serverId === serverId ? { ...s, shared } : s)),
      })
    }
    try {
      const next = await setContactShare(tokenFn, serverId, shared)
      // Only the switches changed; keep unsaved text in the editor.
      setData((cur) => (cur ? { ...cur, servers: next.servers } : next))
    } catch {
      setData(prev)
      showToast("Couldn't change that server")
    }
  }

  const inputStyle = {
    color: colors.text,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
  }

  if (loadError) {
    return (
      <SettingsPanel>
        <AppText variant="body" color={colors.textMuted}>
          Couldn't load your contact links. Check your connection and try again.
        </AppText>
      </SettingsPanel>
    )
  }
  if (!data) {
    return (
      <SettingsPanel>
        <ActivityIndicator color={colors.accent} />
      </SettingsPanel>
    )
  }

  return (
    <SettingsPanel>
      <AppText variant="caption" color={colors.textMuted}>
        Add where people can find you, like your Discord name. Listeners on servers you turn on
        below see them on your profile and can tap to reach you.
      </AppText>

      <SettingsLabel>Your links</SettingsLabel>
      <SettingsGroup style={{ padding: spacing.md, gap: spacing.md }}>
        {drafts.length === 0 && (
          <AppText variant="caption" color={colors.textMuted}>
            No contact links yet. Add one below.
          </AppText>
        )}
        {drafts.map((d, i) => {
          const bad = d.value.trim() !== '' && !cleaned[i]
          return (
            <View key={i} style={{ gap: spacing.xs }}>
              <View style={styles.rowHead}>
                <AppText variant="meta" color={colors.textMuted}>
                  {CONTACT_LABELS[d.kind]}
                </AppText>
                <Pressable
                  hitSlop={10}
                  accessibilityRole="button"
                  accessibilityLabel={`Remove ${CONTACT_LABELS[d.kind]}`}
                  onPress={() => setDrafts((ds) => ds.filter((_, j) => j !== i))}
                >
                  <Icon name="close" size={18} color={colors.textMuted} />
                </Pressable>
              </View>
              <TextInput
                value={d.value}
                onChangeText={(v) => update(i, { value: v })}
                placeholder={CONTACT_PLACEHOLDERS[d.kind]}
                placeholderTextColor={colors.textFaint}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType={
                  d.kind === 'email'
                    ? 'email-address'
                    : d.kind === 'website' || d.kind === 'goodreads'
                      ? 'url'
                      : 'default'
                }
                accessibilityLabel={`${CONTACT_LABELS[d.kind]} handle`}
                style={[inputStyle, bad && { borderColor: colors.destructive }]}
              />
              {d.kind === 'discord' && (
                <TextInput
                  value={d.discordId}
                  onChangeText={(v) => update(i, { discordId: v.trim() })}
                  placeholder="User ID (optional, lets a tap open your profile)"
                  placeholderTextColor={colors.textFaint}
                  keyboardType="number-pad"
                  accessibilityLabel="Discord user ID"
                  style={inputStyle}
                />
              )}
              {bad && (
                <AppText variant="caption" color={colors.destructive}>
                  {errorFor(d)}
                </AppText>
              )}
            </View>
          )
        })}

        {drafts.length < MAX_CONTACT_LINKS && (
          <View style={styles.addRow}>
            {CONTACT_KINDS.map((k) => (
              <Pressable
                key={k}
                accessibilityRole="button"
                accessibilityLabel={`Add ${CONTACT_LABELS[k]}`}
                onPress={() => setDrafts((ds) => [...ds, { kind: k, value: '', discordId: '' }])}
                style={({ pressed }) => [
                  styles.addChip,
                  { borderColor: colors.border },
                  pressed && { opacity: 0.7 },
                ]}
              >
                <Icon name="add" size={14} color={colors.accent} />
                <AppText variant="caption">{CONTACT_LABELS[k]}</AppText>
              </Pressable>
            ))}
          </View>
        )}

        <Pressable
          accessibilityRole="button"
          disabled={!dirty || invalid || saving}
          onPress={save}
          style={({ pressed }) => [
            styles.saveBtn,
            { backgroundColor: colors.accent },
            (!dirty || invalid || saving) && { opacity: 0.4 },
            pressed && { opacity: 0.8 },
          ]}
        >
          <AppText variant="body" color={colors.onAccent} style={{ fontWeight: '700' }}>
            {saving ? 'Saving...' : 'Save'}
          </AppText>
        </Pressable>

        {drafts.some((d) => d.kind === 'discord') && (
          <AppText variant="caption" color={colors.textMuted}>
            Discord can't open a profile from a username, so without your user ID a tap copies your
            name and opens Discord. To get the ID: in Discord open Settings, then Advanced, and turn
            on Developer Mode. Then long-press your name and choose Copy User ID.
          </AppText>
        )}
      </SettingsGroup>

      {preview.length > 0 && (
        <>
          <SettingsLabel>How it looks on your profile</SettingsLabel>
          <SettingsGroup style={{ paddingHorizontal: spacing.md, paddingBottom: spacing.md }}>
            <ContactLinks links={preview} />
          </SettingsGroup>
        </>
      )}

      <SettingsLabel>Show them on</SettingsLabel>
      <SettingsGroup>
        {data.servers.length === 0 ? (
          <SettingsRow
            title="No servers yet"
            desc="Link a server first, then choose whether to show them there."
            last
          />
        ) : (
          data.servers.map((s, i) => (
            <SettingsRow
              key={s.serverId}
              icon="dns"
              title={s.name}
              desc={s.shared ? 'Listeners here can see your links.' : 'Hidden on this server.'}
              last={i === data.servers.length - 1}
              control={
                <SettingsToggle on={s.shared} onChange={(v) => toggleServer(s.serverId, v)} />
              }
            />
          ))
        )}
      </SettingsGroup>
      <AppText variant="caption" color={colors.textMuted}>
        Off until you turn a server on. Turning one off hides your links there right away.
      </AppText>
    </SettingsPanel>
  )
}

const styles = StyleSheet.create({
  rowHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  addRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  addChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingVertical: 6,
    paddingHorizontal: 10,
    borderWidth: 1,
    borderRadius: radius.pill,
  },
  saveBtn: {
    alignItems: 'center',
    paddingVertical: spacing.sm + 2,
    borderRadius: radius.row,
  },
})
