/**
 * Every Player setting, as one reusable block of rows.
 *
 * There are two surfaces onto these settings - the full screen at
 * app/settings/playback.tsx and the in-player More > Player settings sheet
 * (PlayerSettingsSheet) - and they must offer exactly the same controls. They
 * used to be two hand-maintained copies of the same JSX, which drifted: the
 * sheet was missing the player-button editor, mini player, car mode, finishing
 * and queue rows, while the screen was missing "Pick up where you left off".
 * Both now render THIS component, so a row added here shows up in both places
 * and cannot drift again.
 *
 * The only difference between the two is the scroll container, which each
 * caller owns (the screen's SettingsPanel vs. the sheet's BottomSheetScrollView).
 * Navigation rows take an `onNavigate` so the sheet can dismiss itself first.
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { Platform, Pressable, StyleSheet, View } from 'react-native'
import { AppText } from '@/ui/primitives'
import { radius, spacing, type Palette } from '@/ui/theme'
import { useColors } from '@/ui/ThemeProvider'
import {
  SettingsGroup,
  SettingsLabel,
  SettingsRow,
  Seg,
  SettingsToggle,
  ChipRow,
  SettingsSlider,
} from '@/ui/settingsControls'
import {
  getSettingsState,
  subscribeSettings,
  setSetting,
  setQueueMode,
  resetSettings,
  restoreSettings,
  playerCoverOpacityFraction,
} from '@/store/settings'
import { showToast } from '@/ui/Toast'
import { haptics } from '@/ui/haptics'
import { getLibraries, getLibraryPlaylists } from '@/api/abs'
import type { ABSPlaylist } from '@hearthshelf/core'
import { QUEUE_MODES, QUEUE_MODE_SUB } from '@/player/queue'
import { getQueueState, setQueuePlaylistId, subscribeQueue } from '@/player/queue'

const SPEED_OPTIONS = [0.75, 1, 1.5, 2] as const

export function PlayerSettingsContent({ onNavigate }: { onNavigate: (href: string) => void }) {
  const colors = useColors()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const s = useSyncExternalStore(subscribeSettings, getSettingsState)
  const q = useSyncExternalStore(subscribeQueue, getQueueState)

  const resetSection = (label: string, keys: Parameters<typeof resetSettings>[0]) => {
    const prev = resetSettings(keys)
    haptics.select()
    if (Object.keys(prev).length === 0) {
      showToast(`${label} already at defaults`)
      return
    }
    showToast(`${label} reset`, {
      action: { label: 'Undo', onPress: () => restoreSettings(prev) },
    })
  }

  // Show the opacity the player is ACTUALLY using, which is not always the
  // stored value: with a hearth background and no choice of the user's own, the
  // cover resolves to 60%. Reading it through the same helper the player uses
  // keeps the slider honest, so the first drag starts from what's on screen
  // rather than jumping up from 60 to 100.
  const coverOpacityShown = useMemo(
    () => Math.round(playerCoverOpacityFraction() * 100),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [s.playerBg, s.playerCoverOpacity],
  )

  const [playlists, setPlaylists] = useState<ABSPlaylist[]>([])
  const [playlistLoading, setPlaylistLoading] = useState(false)

  useEffect(() => {
    let cancelled = false
    if (s.queueMode !== 'playlist') return
    setPlaylistLoading(true)
    getLibraries()
      .then((libs) => {
        const libraryId = libs.find((l) => l.mediaType === 'book')?.id ?? libs[0]?.id
        return libraryId ? getLibraryPlaylists(libraryId) : []
      })
      .then((rows) => {
        if (!cancelled) setPlaylists(rows)
      })
      .catch(() => {
        if (!cancelled) setPlaylists([])
      })
      .finally(() => {
        if (!cancelled) setPlaylistLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [s.queueMode])

  return (
    <>
      <SettingsLabel
        onReset={() =>
          resetSection('Transport', [
            'defaultSpeed',
            'autoRewind',
            'skipForward',
            'skipForwardCustom',
            'skipBack',
            'skipBackCustom',
            'scrubber',
            'playerBg',
            'playerCover',
            'playerCoverOpacity',
            'carouselPlayer',
            'tapArtworkTogglesPlay',
            'skipHotspots',
            'hideMiniPlayer',
            'carMode',
            'keepScreenOn',
            'volumeBoost',
          ])
        }
      >
        Transport
      </SettingsLabel>
      <SettingsGroup>
        <SettingsRow title="Default speed" desc="The rate a fresh book starts at." stacked>
          <ChipRow
            value={s.defaultSpeed as (typeof SPEED_OPTIONS)[number]}
            options={[...SPEED_OPTIONS]}
            onChange={(v) => setSetting('defaultSpeed', v)}
            unit="x"
          />
        </SettingsRow>
        <SettingsRow
          title="Pick up where you left off"
          desc="Rewind a few seconds when you press play, so a call or a night's sleep doesn't drop you mid-sentence. Longer breaks rewind further."
          control={
            <SettingsToggle on={s.autoRewind} onChange={(v) => setSetting('autoRewind', v)} />
          }
        />
        <SettingsRow title="Skip forward" desc="How far the forward button jumps." stacked>
          <SettingsSlider
            value={s.skipForward}
            min={5}
            max={300}
            step={5}
            ticks={[15, 30, 60]}
            onChange={(v) => {
              setSetting('skipForwardCustom', v)
              setSetting('skipForward', v)
            }}
            formatLabel={(v) => `${v}s`}
          />
        </SettingsRow>
        <SettingsRow title="Skip back" desc="How far the back button jumps." stacked>
          <SettingsSlider
            value={s.skipBack}
            min={5}
            max={300}
            step={5}
            ticks={[15, 30, 60]}
            onChange={(v) => {
              setSetting('skipBackCustom', v)
              setSetting('skipBack', v)
            }}
            formatLabel={(v) => `${v}s`}
          />
        </SettingsRow>
        <SettingsRow
          title="Progress bar"
          desc="Scrub against the current chapter, or the whole book."
          control={
            <Seg
              value={s.scrubber}
              onChange={(v) => setSetting('scrubber', v)}
              options={[
                { value: 'chapter', label: 'Chapter' },
                { value: 'book', label: 'Book' },
              ]}
            />
          }
        />
        <SettingsRow
          title="Player background"
          desc="Behind the full-screen player: blurred cover art, a breathing glow in the book's colors, or the hearth artwork."
          stacked
        >
          <Seg
            value={s.playerBg}
            onChange={(v) => setSetting('playerBg', v)}
            fill
            options={[
              { value: 'blurred', label: 'Blurred' },
              { value: 'gradient', label: 'Glow' },
              { value: 'hearth', label: 'Hearth' },
            ]}
          />
        </SettingsRow>
        <SettingsRow
          title="Show the cover"
          desc="The book's artwork on the player. Off leaves the space empty, so the buttons stay where they are."
          control={
            <SettingsToggle on={s.playerCover} onChange={(v) => setSetting('playerCover', v)} />
          }
        />
        {s.playerCover && (
          <SettingsRow
            title="Cover fade"
            desc="How solid the artwork looks. Lower lets the background show through it."
            stacked
          >
            <SettingsSlider
              value={coverOpacityShown}
              min={10}
              max={100}
              step={5}
              ticks={[25, 60, 100]}
              onChange={(v) => setSetting('playerCoverOpacity', v)}
              formatLabel={(v) => `${v}%`}
            />
          </SettingsRow>
        )}
        <SettingsRow
          title="Swipe between books"
          desc="Swipe the player artwork to peek at what's up next. Off shows just the book you're listening to."
          control={
            <SettingsToggle
              on={s.carouselPlayer}
              onChange={(v) => setSetting('carouselPlayer', v)}
            />
          }
        />
        <SettingsRow
          title="Tap artwork to play"
          desc="Tap the cover on the full-screen player to play or pause. Holding the cover always fast-forwards."
          control={
            <SettingsToggle
              on={s.tapArtworkTogglesPlay}
              onChange={(v) => setSetting('tapArtworkTogglesPlay', v)}
            />
          }
        />
        <SettingsRow
          title="Skip hotspots"
          desc="Double-tap the sides of the artwork to jump back or forward."
          control={
            <SettingsToggle on={s.skipHotspots} onChange={(v) => setSetting('skipHotspots', v)} />
          }
        />
        {s.skipHotspots && s.carouselPlayer ? (
          <View style={styles.conflict}>
            <AppText variant="caption" color={colors.textMuted} style={{ flex: 1 }}>
              Heads up: the player also swipes sideways to change books, so a stray double-tap near
              the edge can land on a swipe. Turn this off if it fights your swipes.
            </AppText>
            <Pressable
              onPress={() => setSetting('skipHotspots', false)}
              hitSlop={6}
              style={({ pressed }) => [styles.conflictBtn, pressed && { opacity: 0.7 }]}
            >
              <AppText variant="caption" color={colors.accent}>
                Turn off
              </AppText>
            </Pressable>
          </View>
        ) : null}
        <SettingsRow
          title="Player buttons"
          desc="Choose which action buttons show on the player, tuck into More, or hide."
          onPress={() => onNavigate('/settings/player-buttons')}
        />
        <SettingsRow
          title="Hide mini player"
          desc="Turn off the little bar above the tabs that shows what's playing. Open the full player from the Now tab or a book's Play button."
          control={
            <SettingsToggle
              on={s.hideMiniPlayer}
              onChange={(v) => setSetting('hideMiniPlayer', v)}
            />
          }
        />
        {Platform.OS === 'android' && (
          <SettingsRow
            title="Volume boost"
            desc="Makes quietly recorded books louder. Too much boost can make some books sound harsh."
            stacked
          >
            <Seg
              value={String(s.volumeBoost)}
              onChange={(v) => setSetting('volumeBoost', Number(v))}
              fill
              options={[
                { value: '0', label: 'Off' },
                { value: '4', label: 'Low' },
                { value: '8', label: 'Medium' },
                { value: '12', label: 'High' },
              ]}
            />
          </SettingsRow>
        )}
        <SettingsRow
          title="Keep screen on"
          desc="Stops the phone from going to sleep while a book plays on the player screen, or only in Focus view."
          stacked
        >
          <Seg
            value={s.keepScreenOn}
            onChange={(v) => setSetting('keepScreenOn', v)}
            fill
            options={[
              { value: 'off', label: 'Off' },
              { value: 'player', label: 'Player' },
              { value: 'focus', label: 'Focus view' },
            ]}
          />
        </SettingsRow>
        <SettingsRow
          title="Car mode"
          desc="Controls whether the native Android Auto / CarPlay surface is available automatically, forced on, or disabled."
          last
          stacked
        >
          <Seg
            value={s.carMode}
            onChange={(v) => setSetting('carMode', v)}
            fill
            options={[
              { value: 'auto', label: 'Auto' },
              { value: 'on', label: 'On' },
              { value: 'off', label: 'Off' },
            ]}
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsLabel
        onReset={() => resetSection('Finishing', ['finishBufferSec', 'finishSkipEndMatter'])}
      >
        Finishing
      </SettingsLabel>
      <SettingsGroup>
        <SettingsRow
          title="Count as finished near the end"
          desc="Most books end with credits or an outro nobody listens to. Move on with less than this left and the book counts as finished instead of sitting just short."
          stacked
        >
          <SettingsSlider
            value={s.finishBufferSec}
            min={0}
            max={300}
            step={5}
            ticks={[0, 60, 120]}
            onChange={(v) => setSetting('finishBufferSec', v)}
            formatLabel={(v) => (v === 0 ? 'Off' : v < 60 ? `${v}s` : `${Math.round(v / 60)} min`)}
          />
        </SettingsRow>
        <SettingsRow
          title="Skip end credits and bloopers"
          desc="Treats the last chapter as the ending, however long it runs. Turn this off if you listen to bloopers and author interviews."
          control={
            <SettingsToggle
              on={s.finishSkipEndMatter}
              onChange={(v) => setSetting('finishSkipEndMatter', v)}
            />
          }
        />
      </SettingsGroup>

      <SettingsLabel>Queue</SettingsLabel>
      <SettingsGroup>
        <SettingsRow
          title="When a book ends"
          desc={QUEUE_MODE_SUB[s.queueMode]}
          stacked
          last={s.queueMode === 'off'}
        >
          <Seg
            value={s.queueMode}
            onChange={setQueueMode}
            fill
            options={QUEUE_MODES.map((m) => ({ value: m.v, label: m.label }))}
          />
        </SettingsRow>
        {(s.queueMode === 'manual' || s.queueMode === 'auto') && (
          <SettingsRow
            title={s.queueMode === 'auto' ? 'Auto rules & your queue' : 'Manage your queue'}
            desc={
              s.queueMode === 'auto'
                ? 'Order the auto rules and edit the books you queued by hand.'
                : 'Reorder or remove the books in your queue.'
            }
            onPress={() => onNavigate('/settings/queue')}
          />
        )}
        {s.queueMode === 'playlist' && (
          <View
            style={{ paddingHorizontal: spacing.lg, paddingBottom: spacing.md, gap: spacing.sm }}
          >
            <AppText variant="caption" color={colors.textMuted}>
              Playlist to follow
            </AppText>
            {playlistLoading ? (
              <AppText variant="caption" color={colors.textMuted}>
                Loading playlists...
              </AppText>
            ) : playlists.length === 0 ? (
              <AppText variant="caption" color={colors.textMuted}>
                No playlists found in this server's first book library.
              </AppText>
            ) : (
              playlists.map((p, i) => (
                <SettingsRow
                  key={p.id}
                  title={p.name}
                  desc={q.playlistId === p.id ? 'Selected for playlist mode.' : undefined}
                  last={i === playlists.length - 1}
                  control={
                    <SettingsToggle
                      on={q.playlistId === p.id}
                      onChange={() => setQueuePlaylistId(q.playlistId === p.id ? null : p.id)}
                    />
                  }
                />
              ))
            )}
          </View>
        )}
      </SettingsGroup>
    </>
  )
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    conflict: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      marginHorizontal: spacing.lg,
      marginBottom: spacing.md,
      padding: spacing.md,
      borderRadius: radius.card,
      backgroundColor: colors.accentWash,
    },
    conflictBtn: {
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
      borderRadius: radius.pill,
      backgroundColor: colors.fill,
    },
  })
