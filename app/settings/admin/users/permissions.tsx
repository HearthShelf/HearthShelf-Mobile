/** Edit an account's type, enabled state and permissions. Your own account and root
 *  keep their type and stay enabled, so an edit here can't lock anyone out. */
import { useEffect, useState } from 'react'
import { View } from 'react-native'
import { router } from 'expo-router'
import { AdminButton } from '@/admin/AdminButton'
import { AdminGate } from '@/admin/AdminGate'
import { useAdminWrite } from '@/admin/useAdminWrite'
import { UserAccessForm, type UserAccess } from '@/admin/UserAccessForm'
import { UserEditLoader } from '@/admin/UserEditLoader'
import type { UserGuards } from '@/admin/UserGuards'
import { useAdminResource } from '@/admin/useAdminResource'
import { formUserType, updateUser, type AdminUserDetail, type UserPatch } from '@/api/admin/users'
import { getHsPermissions, setHsPermission, type HsPermissions } from '@/api/hsDuplicates'
import { confirm } from '@/ui/confirm'
import {
  SettingsGroup,
  SettingsLabel,
  SettingsPanel,
  SettingsRow,
  SettingsToggle,
} from '@/ui/settingsControls'

export default function EditPermissionsScreen() {
  return (
    <AdminGate>
      <UserEditLoader>
        {(detail, guards, reload) => (
          <PermissionsForm detail={detail} guards={guards} reload={reload} />
        )}
      </UserEditLoader>
    </AdminGate>
  )
}

const TYPE_RANK: Record<string, number> = { guest: 0, user: 1, admin: 2 }

function PermissionsForm({
  detail,
  guards,
  reload,
}: {
  detail: AdminUserDetail
  guards: UserGuards
  reload: () => void
}) {
  const { user } = detail
  const { run, busy } = useAdminWrite()
  const [access, setAccess] = useState<UserAccess>({
    type: formUserType(user.type),
    isActive: user.isActive,
    permissions: detail.permissions,
  })
  // HearthShelf's own permissions, beside ABS's. Null when the server has none (older
  // servers answer 404) or has not answered yet.
  const hsPerms = useAdminResource(getHsPermissions)
  const savedHs = hsPerms.data?.grants?.[user.id]
  const [hsGranted, setHsGranted] = useState<string[] | null>(null)
  useEffect(() => {
    // Seed once from the server; later reloads must not undo unsaved toggles.
    if (hsPerms.data && hsGranted === null) setHsGranted(savedHs ?? [])
  }, [hsPerms.data, savedHs, hsGranted])
  const hsAlwaysOn = guards.isRoot || access.type === 'admin'
  const lockReason = guards.isRoot
    ? "A root account can't change this."
    : "You can't change this on your own account."

  async function save() {
    const losses: string[] = []
    if (guards.canRemove && user.isActive && !access.isActive) {
      losses.push("be disabled and won't be able to sign in")
    }
    if (guards.canChangeType && TYPE_RANK[access.type] < (TYPE_RANK[user.type] ?? 0)) {
      losses.push(`go from ${user.type} to ${access.type}`)
    }
    if (losses.length > 0) {
      const ok = await confirm({
        title: 'Save changes',
        message: `${user.username} will ${losses.join(' and ')}. Save anyway?`,
        confirmLabel: 'Save changes',
      })
      if (!ok) return
    }
    const patch: UserPatch = { permissions: access.permissions }
    if (guards.canChangeType) patch.type = access.type
    if (guards.canRemove) patch.isActive = access.isActive
    const before = savedHs ?? []
    const hsChanges =
      hsGranted === null || hsAlwaysOn
        ? []
        : Object.keys(hsPerms.data?.catalog ?? {})
            .map((key) => ({ key, granted: hsGranted.includes(key) }))
            .filter((c) => c.granted !== before.includes(c.key))
    const ok = await run(
      async () => {
        await updateUser(user.id, patch)
        for (const c of hsChanges) await setHsPermission(user.id, c.key, c.granted)
      },
      {
        done: 'Permissions saved',
        failed: "Couldn't save the permissions.",
        reload,
      },
    )
    if (ok) router.back()
  }

  return (
    <SettingsPanel>
      <UserAccessForm
        value={access}
        onChange={setAccess}
        typeLocked={guards.canChangeType ? undefined : `${user.type}. ${lockReason}`}
        enabledLocked={guards.canRemove ? undefined : lockReason}
      />
      {hsPerms.data ? (
        <HearthShelfPermissions
          perms={hsPerms.data}
          granted={hsGranted ?? []}
          alwaysOn={hsAlwaysOn}
          onChange={setHsGranted}
        />
      ) : null}
      <AdminButton label="Save changes" icon="save" busy={busy} onPress={() => void save()} />
    </SettingsPanel>
  )
}

/** Jobs HearthShelf itself can trust a person with, narrower than any ABS
 *  permission (cleaning up duplicate books without the power to delete books). */
function HearthShelfPermissions({
  perms,
  granted,
  alwaysOn,
  onChange,
}: {
  perms: HsPermissions
  granted: string[]
  alwaysOn: boolean
  onChange: (next: string[]) => void
}) {
  const entries = Object.entries(perms.catalog)
  if (entries.length === 0) return null
  return (
    <View>
      <SettingsLabel>HearthShelf</SettingsLabel>
      <SettingsGroup>
        {entries.map(([key, info], i) => (
          <SettingsRow
            key={key}
            title={info.label}
            desc={alwaysOn ? `${info.description} Admins can always do this.` : info.description}
            control={
              alwaysOn ? undefined : (
                <SettingsToggle
                  on={granted.includes(key)}
                  onChange={(on) =>
                    onChange(on ? [...granted, key] : granted.filter((k) => k !== key))
                  }
                />
              )
            }
            last={i === entries.length - 1}
          />
        ))}
      </SettingsGroup>
    </View>
  )
}
