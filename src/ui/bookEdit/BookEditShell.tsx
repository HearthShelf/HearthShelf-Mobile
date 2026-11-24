/**
 * The frame every "fix this book" screen shares: a back button and title, the
 * book loaded fresh from the server, and the states for no connection, no
 * permission and a failed load.
 *
 * These screens only read and write live server data, so offline they show the
 * app's full-screen "needs a connection" state rather than a form that cannot
 * save. The access check reads /api/me on open: the menu entry is a shortcut,
 * this is what keeps a deep link or a since-demoted account out.
 */
import { useCallback, useEffect, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { useRouter } from 'expo-router'
import type { ABSLibraryItemDetail } from '@hearthshelf/core'
import { ABSRequestError, getItemDetail, getMe } from '@/api/abs'
import { editAccessFrom, type EditAccess } from '@/api/itemEdit'
import { useIsOffline } from '@/api/useIsOffline'
import { isOfflineMode } from '@/player/syncState'
import { OfflineSplash } from '@/ui/OfflineSplash'
import { AppText, IconButton, Loading, Screen, icons } from '@/ui/primitives'
import { EmptyState, ErrorState } from '@/ui/states'
import { useColors } from '@/ui/ThemeProvider'
import { spacing } from '@/ui/theme'

type Load =
  | { phase: 'loading' }
  | { phase: 'failed'; missing: boolean }
  | { phase: 'ready'; detail: ABSLibraryItemDetail; access: EditAccess }

export function BookEditShell({
  itemId,
  title,
  allowed,
  children,
}: {
  itemId: string
  title: string
  /** Which permission this screen needs. */
  allowed: (access: EditAccess) => boolean
  children: (ctx: {
    detail: ABSLibraryItemDetail
    access: EditAccess
    /** Load the book again, after a change the form should reflect. */
    reload: () => Promise<void>
  }) => React.ReactNode
}) {
  const router = useRouter()
  const colors = useColors()
  const offline = useIsOffline()
  const [load, setLoad] = useState<Load>({ phase: 'loading' })

  const fetchAll = useCallback(async () => {
    try {
      const [detail, me] = await Promise.all([getItemDetail(itemId), getMe()])
      setLoad({ phase: 'ready', detail, access: editAccessFrom(me) })
    } catch (e) {
      setLoad({ phase: 'failed', missing: e instanceof ABSRequestError && e.status === 404 })
    }
  }, [itemId])

  useEffect(() => {
    if (offline || isOfflineMode()) return
    setLoad({ phase: 'loading' })
    void fetchAll()
  }, [fetchAll, offline])

  const back = () => router.back()

  if (offline) {
    return (
      <OfflineSplash
        body="Changing a book needs a connection to your server. Your downloaded books still play."
        onBack={back}
      />
    )
  }

  let body: React.ReactNode
  if (load.phase === 'loading') {
    body = <Loading label="Loading the book" />
  } else if (load.phase === 'failed') {
    body = load.missing ? (
      <ErrorState
        title="Book not found"
        message="This book isn't on your server anymore."
        retryLabel="Go back"
        onRetry={back}
      />
    ) : (
      <ErrorState message="Check your connection and try again." onRetry={() => void fetchAll()} />
    )
  } else if (!allowed(load.access)) {
    body = (
      <EmptyState
        icon={icons.lock}
        title="Not allowed on this server"
        body="Your account can't change books here. A server admin can give you permission."
      />
    )
  } else {
    body = children({ detail: load.detail, access: load.access, reload: fetchAll })
  }

  return (
    <Screen edges={['top']}>
      <View style={styles.header}>
        <IconButton
          name={icons.back}
          onPress={back}
          accessibilityLabel="Back"
          style={[styles.headerBtn, { backgroundColor: colors.fill }]}
        />
        <View style={{ flex: 1 }}>
          <AppText variant="title" numberOfLines={1}>
            {title}
          </AppText>
          {load.phase === 'ready' ? (
            <AppText variant="meta" color={colors.textMuted} numberOfLines={1}>
              {load.detail.media.metadata.title || 'Untitled'}
            </AppText>
          ) : null}
        </View>
      </View>
      <View style={{ flex: 1 }}>{body}</View>
    </Screen>
  )
}

const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  headerBtn: {
    width: 42,
    height: 42,
    borderRadius: 21,
    alignItems: 'center',
    justifyContent: 'center',
  },
})
