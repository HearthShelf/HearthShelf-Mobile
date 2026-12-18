/**
 * Bottom sheets for the full-screen player: Chapters, Speed, Sleep timer. Each
 * forwards a handle so the player can call `.present()`. They read/drive the
 * shared player store directly. Speed and Sleep are ported from the WebApp's
 * PlayerPopovers.tsx (the real, fleshed-out mobile behavior) rather than the
 * design-system mock, which never got past a bare tap-to-cycle speed control.
 */
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { Dimensions, Platform, StyleSheet, Text, View } from 'react-native'
import DateTimePicker, { type DateTimePickerEvent } from '@react-native-community/datetimepicker'
import {
  BottomSheetScrollView,
  BottomSheetFlatList,
  BottomSheetTextInput,
  type BottomSheetFlatListMethods,
} from '@gorhom/bottom-sheet'
import { formatTimestamp } from '@hearthshelf/core'
import type { ABSBookmark } from '@hearthshelf/core'
import {
  getState,
  subscribe,
  seekToChapter,
  currentChapter,
  setRate,
  setPlaying,
  requestSeek,
  setSleepTimer,
  CHAPTER_END_GUARD_SEC,
  cancelSleepTimer,
  addSleepMinutes,
  type ChapterMark,
} from './store'
import { getSettingsState, subscribeSettings } from '@/store/settings'
import { AppText, Sheet, type SheetRef, Touchable } from '@/ui/primitives'
import { AppSlider } from '@/ui/AppSlider'
import { numberChapters } from './chapterNumbering'
import { libraryForItem, setLibrarySpeed } from './librarySpeed'
import { SpringPressable } from '@/ui/motion'
import { haptics } from '@/ui/haptics'
import { showToast } from '@/ui/Toast'
import { Icon, icons } from '@/ui/icons'
import { radius, spacing, type Palette, type buildShadow } from '@/ui/theme'
import { useTheme } from '@/ui/ThemeProvider'
import { uses12HourClock, formatClock } from '@/lib/timeFormat'

export interface SheetHandle {
  present: () => void
  dismiss: () => void
}

function useSheetHandle(ref: React.Ref<SheetHandle>) {
  const sheetRef = useRef<SheetRef>(null)
  useImperativeHandle(ref, () => ({
    present: () => sheetRef.current?.present(),
    dismiss: () => sheetRef.current?.dismiss(),
  }))
  return sheetRef
}

// ---- Chapters ----

// Above this many chapters, the sheet grows a search field.
const CHAPTER_SEARCH_THRESHOLD = 50

export const ChaptersSheet = forwardRef<SheetHandle>(function ChaptersSheet(_props, ref) {
  const innerRef = useRef<SheetRef>(null)
  const listRef = useRef<BottomSheetFlatListMethods>(null)
  const [query, setQuery] = useState('')
  const { colors, shadow } = useTheme()
  const styles = useMemo(() => makeStyles(colors, shadow), [colors, shadow])
  const { nowPlaying, position } = useSyncExternalStore(subscribe, getState)
  const active = currentChapter()
  const chapters = nowPlaying?.chapters ?? []
  const activeIndex = active ? chapters.indexOf(active) : -1
  // Smart display labels: adds a chapter number only when the book doesn't
  // already number its chapters, and skips front matter (intro, credits, ...).
  const labels = useMemo(() => numberChapters(chapters.map((c) => c.title)), [chapters])

  // Auto-scroll to the current chapter (centered) when the sheet opens.
  useImperativeHandle(ref, () => ({
    present: () => {
      setQuery('')
      innerRef.current?.present()
      if (activeIndex > 0) {
        // Land the current chapter a few rows down from the top, so ~4 chapters
        // of lead-in are visible above it (not centered) - you see where you are
        // plus the recent context.
        const target = Math.max(0, activeIndex - 4)
        // Defer past the sheet's open animation so the list is laid out.
        setTimeout(() => {
          listRef.current?.scrollToIndex({
            index: target,
            viewPosition: 0,
            animated: false,
          })
        }, 260)
      }
    },
    dismiss: () => innerRef.current?.dismiss(),
  }))

  const needle = query.trim().toLowerCase()
  const filtered = needle
    ? chapters.map((c, i) => ({ c, i })).filter(({ c }) => c.title.toLowerCase().includes(needle))
    : chapters.map((c, i) => ({ c, i }))

  const showSearch = chapters.length >= CHAPTER_SEARCH_THRESHOLD

  return (
    <Sheet ref={innerRef} kicker="Chapters" snapPoints={['70%']}>
      {showSearch ? (
        <View style={styles.chapterSearch}>
          <Icon name={icons.search} size={18} color={colors.textMuted} />
          <BottomSheetTextInput
            value={query}
            onChangeText={setQuery}
            placeholder="Find a chapter"
            placeholderTextColor={colors.textFaint}
            style={styles.chapterSearchInput}
            autoCorrect={false}
          />
        </View>
      ) : null}
      <BottomSheetFlatList
        ref={listRef}
        data={filtered}
        keyExtractor={({ i }) => String(i)}
        onScrollToIndexFailed={({ index }) => {
          setTimeout(
            () => listRef.current?.scrollToIndex({ index, viewPosition: 0, animated: false }),
            120,
          )
        }}
        renderItem={({ item: { c, i } }) => {
          const isActive = active === c
          // Completed once we've listened past its end (not merely "before the
          // active chapter", which broke when nothing was active).
          const isDone = !isActive && position >= c.end
          return (
            <Touchable
              style={[styles.row, isActive && styles.rowActive]}
              onPress={() => {
                seekToChapter(c)
                innerRef.current?.dismiss()
              }}
            >
              {isActive ? (
                <Icon name={icons.nowPlaying} size={18} color={colors.accent} />
              ) : isDone ? (
                <Icon name={icons.checkCircle} size={18} color={colors.success} />
              ) : (
                <View style={{ width: 18, alignItems: 'center' }}>
                  <Icon name={icons.play} size={16} color={colors.textFaint} />
                </View>
              )}
              <View style={{ flex: 1, minWidth: 0 }}>
                <AppText
                  variant="meta"
                  color={isActive ? colors.accent : isDone ? colors.textMuted : colors.text}
                  numberOfLines={1}
                >
                  {labels[i] ?? c.title}
                </AppText>
                {isActive ? (
                  <AppText variant="caption" color={colors.textMuted} style={{ marginTop: 2 }}>
                    Now playing · {formatTimestamp(Math.max(0, position - c.start))} of{' '}
                    {formatTimestamp(c.end - c.start)}
                  </AppText>
                ) : null}
              </View>
              <AppText variant="caption" color={colors.textMuted}>
                {formatTimestamp(c.end - c.start)}
              </AppText>
            </Touchable>
          )
        }}
      />
    </Sheet>
  )
})

// ---- Bookmarks ----

/** Show a search box once a book has this many bookmarks. */
const BOOKMARK_SEARCH_THRESHOLD = 6

export const BookmarksSheet = forwardRef<
  SheetHandle,
  {
    bookmarks: readonly ABSBookmark[]
    onSeek: (sec: number) => void
    onRemove: (time: number) => Promise<void>
    onMove: (fromTime: number, toTime: number, title: string) => Promise<void>
  }
>(function BookmarksSheet({ bookmarks, onSeek, onRemove, onMove }, ref) {
  const sheetRef = useSheetHandle(ref)
  const { colors, shadow } = useTheme()
  const styles = useMemo(() => makeStyles(colors, shadow), [colors, shadow])
  const editRef = useRef<SheetRef>(null)
  const [editing, setEditing] = useState<ABSBookmark | null>(null)
  const [query, setQuery] = useState('')
  // Match the title or the timestamp as shown ("1:02:13").
  const needle = query.trim().toLowerCase()
  const shown = needle
    ? bookmarks.filter(
        (b) =>
          (b.title || '').toLowerCase().includes(needle) ||
          formatTimestamp(b.time).includes(needle),
      )
    : bookmarks

  return (
    <Sheet ref={sheetRef} kicker="Bookmarks" snapPoints={['60%']}>
      {bookmarks.length >= BOOKMARK_SEARCH_THRESHOLD ? (
        <View style={styles.chapterSearch}>
          <Icon name={icons.search} size={18} color={colors.textMuted} />
          <BottomSheetTextInput
            value={query}
            onChangeText={setQuery}
            placeholder="Find a bookmark"
            placeholderTextColor={colors.textFaint}
            style={styles.chapterSearchInput}
            autoCorrect={false}
          />
        </View>
      ) : null}
      {bookmarks.length === 0 ? (
        <AppText
          variant="meta"
          color={colors.textMuted}
          style={{ textAlign: 'center', paddingVertical: spacing.xl }}
        >
          No bookmarks yet. Tap the ribbon on the cover to save your spot.
        </AppText>
      ) : (
        <BottomSheetScrollView>
          {/* Long-press is invisible otherwise, and the edit is the whole point
              for a bookmark dropped a few seconds late in the car. */}
          <AppText variant="caption" color={colors.textFaint} style={styles.bookmarkHint}>
            Tap to jump · press and hold to edit
          </AppText>
          {needle && shown.length === 0 ? (
            <AppText
              variant="meta"
              color={colors.textMuted}
              style={{ textAlign: 'center', paddingVertical: spacing.lg }}
            >
              No bookmarks match.
            </AppText>
          ) : null}
          {shown.map((b) => (
            <Touchable
              key={`${b.time}-${b.createdAt ?? ''}`}
              style={styles.bookmarkRow}
              onPress={() => {
                onSeek(b.time)
                sheetRef.current?.dismiss()
              }}
              // A bookmark set while driving is always a few seconds late;
              // long-press opens the editor to nudge it into place.
              onLongPress={() => {
                haptics.warn()
                setEditing(b)
                editRef.current?.present()
              }}
            >
              <Icon name={icons.bookmarkFilled} size={18} color={colors.accent} />
              <View style={{ flex: 1 }}>
                <AppText variant="meta" numberOfLines={1}>
                  {b.title || formatTimestamp(b.time)}
                </AppText>
                <AppText variant="mono" color={colors.textMuted}>
                  {formatTimestamp(b.time)}
                </AppText>
              </View>
              <Touchable hitSlop={8} onPress={() => onRemove(b.time)}>
                <Icon name={icons.close} size={18} color={colors.textMuted} />
              </Touchable>
            </Touchable>
          ))}
        </BottomSheetScrollView>
      )}
      <BookmarkEditSheet ref={editRef} bookmark={editing} onSave={onMove} />
    </Sheet>
  )
})

/** Nudge steps offered either side of a bookmark's timestamp. */
const NUDGE_STEPS = [-10, -5, 5, 10]

/**
 * Fix up one bookmark: nudge the timestamp, retitle it, and listen to the spot
 * before committing.
 *
 * The preview drives the LIVE player (seek + play) rather than a second engine -
 * two players would fight for audio focus, and the book is already loaded. So
 * closing the sheet has to put playback back exactly as it was found: same
 * position, same play/pause state.
 */
const BookmarkEditSheet = forwardRef<
  SheetRef,
  {
    bookmark: ABSBookmark | null
    onSave: (fromTime: number, toTime: number, title: string) => Promise<void>
  }
>(function BookmarkEditSheet({ bookmark, onSave }, ref) {
  const { colors, shadow } = useTheme()
  const styles = useMemo(() => makeStyles(colors, shadow), [colors, shadow])
  const [time, setTime] = useState(0)
  const [title, setTitle] = useState('')
  const [saving, setSaving] = useState(false)
  // Playback state as we found it, restored when the sheet closes.
  const restoreRef = useRef<{ position: number; wasPlaying: boolean } | null>(null)

  // Re-seed whenever a different bookmark is opened.
  useEffect(() => {
    if (!bookmark) return
    setTime(bookmark.time)
    setTitle(bookmark.title ?? '')
    setSaving(false)
    restoreRef.current = null
  }, [bookmark])

  const restorePlayback = useCallback(() => {
    const snap = restoreRef.current
    restoreRef.current = null
    if (!snap) return
    // Seeking while paused suppresses the auto-rewind (see store.requestSeek),
    // which is what we want on both legs here: a preview should start exactly
    // where the user pointed, and a restore should land exactly where they were
    // - neither is "resuming after a break".
    requestSeek(snap.position)
    setPlaying(snap.wasPlaying)
  }, [])

  if (!bookmark) return null

  const moved = Math.round(time) !== Math.round(bookmark.time)
  const retitled = title !== (bookmark.title ?? '')
  const changed = moved || retitled

  const preview = () => {
    // Snapshot once per sheet visit, so repeated previews all restore to the
    // spot the user was actually at - not to the previous preview.
    if (!restoreRef.current) {
      const s = getState()
      restoreRef.current = { position: s.position, wasPlaying: s.isPlaying }
    }
    haptics.transport()
    requestSeek(Math.max(0, time))
    setPlaying(true)
  }

  const save = async () => {
    setSaving(true)
    restorePlayback()
    await onSave(bookmark.time, Math.max(0, time), title)
    setSaving(false)
    ;(ref as React.RefObject<SheetRef | null>).current?.dismiss()
  }

  return (
    <Sheet
      ref={ref}
      kicker="Edit bookmark"
      title={formatTimestamp(Math.max(0, time))}
      stackBehavior="push"
      // Closing by swipe/backdrop must leave playback as we found it too, not
      // just the Save/Cancel buttons.
      onDismiss={restorePlayback}
    >
      <View style={styles.bookmarkEditBody}>
        <BottomSheetTextInput
          value={title}
          onChangeText={setTitle}
          placeholder="Bookmark name"
          placeholderTextColor={colors.textFaint}
          style={styles.bookmarkTitleInput}
          maxLength={120}
        />

        <View style={styles.nudgeRow}>
          {NUDGE_STEPS.map((step) => (
            <Touchable
              key={step}
              style={styles.nudgeBtn}
              hitSlop={6}
              onPress={() => {
                haptics.select()
                setTime((t) => Math.max(0, t + step))
              }}
            >
              <AppText variant="meta" color={colors.text}>
                {step > 0 ? `+${step}s` : `${step}s`}
              </AppText>
            </Touchable>
          ))}
        </View>

        <Touchable style={styles.previewBtn} onPress={preview}>
          <Icon name={icons.play} size={18} color={colors.accent} />
          <AppText variant="meta" color={colors.accent}>
            Listen from here
          </AppText>
        </Touchable>

        <Touchable
          style={[styles.bookmarkSaveBtn, !changed && styles.bookmarkSaveBtnOff]}
          onPress={changed && !saving ? save : undefined}
        >
          <AppText variant="label" color={changed ? colors.onAccent : colors.textFaint}>
            {saving ? 'Saving…' : 'Save'}
          </AppText>
        </Touchable>
      </View>
    </Sheet>
  )
})

// ---- Speed ----

// The handful of speeds people actually reach for (surveys put the median at
// 1.5x, with 1x and 2x the top single picks). The slider fills in everything
// between.
const SPEED_PRESETS = [0.75, 1, 1.5, 2]

function speedLabel(s: number): string {
  return s.toFixed(2).replace(/\.?0+$/, '') + 'x'
}

export const SpeedSheet = forwardRef<SheetHandle>(function SpeedSheet(_props, ref) {
  const sheetRef = useSheetHandle(ref)
  const { colors, shadow } = useTheme()
  const styles = useMemo(() => makeStyles(colors, shadow), [colors, shadow])
  const { rate, nowPlaying } = useSyncExternalStore(subscribe, getState)
  const { librarySpeeds } = useSyncExternalStore(subscribeSettings, getSettingsState)
  const libraryId = nowPlaying?.libraryId ?? libraryForItem(nowPlaying?.itemId)
  const libraryRate = libraryId ? librarySpeeds[libraryId] : undefined
  const isLibraryRate = libraryRate != null && Math.abs(libraryRate - rate) < 0.025

  return (
    <Sheet ref={sheetRef} kicker="Playback speed">
      <View style={{ alignItems: 'center', marginBottom: spacing.md }}>
        <AppText variant="hero" style={{ fontFamily: undefined }}>
          {speedLabel(rate)}
        </AppText>
      </View>
      <AppSlider
        min={0.5}
        max={3}
        step={0.25}
        value={rate}
        onChange={setRate}
        ticks={[0.5, 1, 1.5, 2, 3]}
        formatTick={speedLabel}
      />
      <View style={[styles.grid, { marginTop: spacing.lg }]}>
        {SPEED_PRESETS.map((s) => {
          // The slider steps by 0.25, so an exact-ish match highlights the preset.
          const on = Math.abs(s - rate) < 0.125
          return (
            <Touchable
              key={s}
              style={[styles.speed, on && styles.speedOn]}
              onPress={() => setRate(s)}
            >
              <AppText variant="label" color={on ? colors.onAccent : colors.text}>
                {speedLabel(s)}
              </AppText>
            </Touchable>
          )
        })}
      </View>
      {/* Quick return to normal speed; only shown when the rate is off 1x. */}
      {Math.abs(rate - 1) >= 0.025 ? (
        <Touchable style={styles.resetSpeed} onPress={() => setRate(1)}>
          <Icon name={icons.retry} size={16} color={colors.textMuted} />
          <AppText variant="label" color={colors.textMuted}>
            Reset 1x
          </AppText>
        </Touchable>
      ) : null}
      {/* Per-library starting speed: new books in this library start here. */}
      {libraryId ? (
        <Touchable
          style={styles.resetSpeed}
          onPress={() => {
            haptics.select()
            if (isLibraryRate) {
              setLibrarySpeed(libraryId, null)
              showToast('Books in this library start at your default speed again')
            } else {
              setLibrarySpeed(libraryId, rate)
              showToast(`Books in this library will start at ${speedLabel(rate)}`)
            }
          }}
        >
          <Icon
            name={isLibraryRate ? icons.check : icons.library}
            size={16}
            color={isLibraryRate ? colors.accent : colors.textMuted}
          />
          <AppText variant="label" color={isLibraryRate ? colors.accent : colors.textMuted}>
            {isLibraryRate
              ? `Starting speed for this library (tap to clear)`
              : `Start every book in this library at ${speedLabel(rate)}`}
          </AppText>
        </Touchable>
      ) : null}
    </Sheet>
  )
})

// ---- Sleep timer ----

type SleepTab = 'duration' | 'chapter' | 'time'

// Preset durations (minutes) for the setup grid. Match the auto-duration presets
// in app/settings/sleep.tsx.
const SLEEP_DURATIONS = [10, 15, 20, 30, 40, 60]
// Add-time buttons shown while a timer is running.
const ADD_MINUTES = [5, 10, 15, 30]

function fmtRewind(sec: number): string {
  if (sec < 60) return `${sec}s`
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return s ? `${m}m ${s}s` : `${m}m`
}

const clockLabel = (ms: number) =>
  new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })

/**
 * The running-timer takeover. When a sleep timer is armed the sheet drops the
 * setup UI entirely and shows this: the remaining time large and prominent, the
 * clock time it ends at beneath, quick add-time buttons, and cancel.
 */
function ActiveSleep({
  onDismiss,
  onEditBehavior,
}: {
  onDismiss: () => void
  onEditBehavior: () => void
}) {
  const { colors, shadow } = useTheme()
  const styles = useMemo(() => makeStyles(colors, shadow), [colors, shadow])
  const { sleepTimer, sleepBehavior, nowPlaying, position } = useSyncExternalStore(
    subscribe,
    getState,
  )
  const settings = useSyncExternalStore(subscribeSettings, getSettingsState)
  const beepOn =
    settings.sleepChime &&
    (settings.sleepBeepAt2min || settings.sleepBeepAt1min || settings.sleepBeepFinal)
  const chapters = nowPlaying?.chapters ?? []

  // Seconds left + the wall-clock time it ends, resolved for every kind.
  const eocSecondsLeft = (() => {
    if (sleepTimer?.kind !== 'endOfChapter') return null
    const target = chapters[sleepTimer.chapterIndex]
    if (!target) return null
    // Mirror the tick's own stop point (end boundaries fire a guard band early,
    // see CHAPTER_END_GUARD_SEC) so the countdown hits 0 when playback actually
    // stops rather than a couple of seconds after.
    const boundary = sleepTimer.at === 'start' ? target.start : target.end - CHAPTER_END_GUARD_SEC
    return Math.max(0, Math.round(boundary - position))
  })()
  const secondsLeft =
    sleepTimer?.kind === 'duration' || sleepTimer?.kind === 'clock'
      ? sleepTimer.remainingSec
      : (eocSecondsLeft ?? 0)
  const endsAtMs = sleepTimer?.kind === 'clock' ? sleepTimer.atMs : Date.now() + secondsLeft * 1000
  const canAdd = sleepTimer?.kind === 'duration' || sleepTimer?.kind === 'clock'

  const kindLabel =
    sleepTimer?.kind === 'endOfChapter'
      ? `Stops at the ${sleepTimer.at} of this chapter`
      : sleepTimer?.kind === 'clock'
        ? 'Stops at the set time'
        : 'Counting down'

  return (
    <View style={styles.activeWrap}>
      <View style={styles.activeHead}>
        <Icon name={icons.sleep} size={16} color={colors.accent} />
        <AppText variant="caption" color={colors.textMuted}>
          {kindLabel}
        </AppText>
      </View>

      <Text style={styles.bigRemaining} allowFontScaling={false}>
        {formatTimestamp(Math.max(0, Math.round(secondsLeft)))}
      </Text>
      <View style={styles.endsAtRow}>
        <Icon name={icons.schedule} size={15} color={colors.textMuted} />
        <AppText variant="meta" color={colors.textMuted}>
          Ends at{' '}
          <AppText variant="meta" color={colors.text} style={{ fontWeight: '700' }}>
            {clockLabel(endsAtMs)}
          </AppText>
        </AppText>
      </View>

      {canAdd && (
        <>
          <AppText
            variant="caption"
            color={colors.textMuted}
            style={{ marginTop: spacing.xl, marginBottom: spacing.sm }}
          >
            Add more time
          </AppText>
          <View style={[styles.grid, { alignSelf: 'stretch' }]}>
            {ADD_MINUTES.map((m) => (
              <SpringPressable
                key={m}
                style={styles.addBtn}
                scaleTo={0.92}
                onPress={() => {
                  haptics.select()
                  addSleepMinutes(m)
                }}
              >
                <AppText variant="label" color={colors.text}>
                  +{m}m
                </AppText>
              </SpringPressable>
            ))}
          </View>
        </>
      )}

      <Touchable style={[styles.behaviorNote, { alignSelf: 'stretch' }]} onPress={onEditBehavior}>
        <Icon name={icons.tune} size={16} color={colors.textMuted} />
        <AppText variant="caption" color={colors.textMuted} style={{ flex: 1 }}>
          {sleepBehavior.rewindSec > 0
            ? `Rewinds ${fmtRewind(sleepBehavior.rewindSec)}`
            : 'No rewind'}
          {sleepBehavior.fade ? ` · fades over ${sleepBehavior.fadeLen}s` : ' · no fade'}
          {beepOn ? ' · beeps before ending' : ''}
        </AppText>
        <AppText variant="caption" color={colors.accent}>
          Edit
        </AppText>
      </Touchable>

      <Touchable
        style={styles.cancelSleep}
        onPress={() => {
          cancelSleepTimer()
          onDismiss()
        }}
      >
        <Icon name={icons.close} size={18} color={colors.text} />
        <AppText variant="label" color={colors.text}>
          Cancel timer
        </AppText>
      </Touchable>
    </View>
  )
}

/** The setup UI shown when no timer is armed: pick a duration / chapter / clock
 *  time, then press Start. Nothing arms until Start is pressed. */
function SleepSetup({
  onDismiss,
  onEditBehavior,
}: {
  onDismiss: () => void
  onEditBehavior: () => void
}) {
  const { colors, shadow } = useTheme()
  const styles = useMemo(() => makeStyles(colors, shadow), [colors, shadow])
  const { sleepBehavior, nowPlaying, position } = useSyncExternalStore(subscribe, getState)
  const chapters = nowPlaying?.chapters ?? []
  const hasChapters = chapters.length > 0

  const [tab, setTab] = useState<SleepTab>('duration')
  // Staged (not yet armed) selections per tab.
  const [durationMin, setDurationMin] = useState(30)
  const [chapAt, setChapAt] = useState<'start' | 'end'>('end')
  const [chapIdx, setChapIdx] = useState<number | null>(null)
  const [clock, setClock] = useState(() => {
    const d = new Date(Date.now() + 30 * 60000)
    d.setMinutes(Math.round(d.getMinutes() / 5) * 5, 0, 0)
    return { h: d.getHours(), m: d.getMinutes() }
  })

  // Only chapter boundaries ahead of the current position are valid stop points;
  // arming one already behind us would fire instantly.
  const isFuture = (idx: number, at: 'start' | 'end') => {
    const c = chapters[idx]
    if (!c) return false
    return (at === 'start' ? c.start : c.end) > position
  }
  const effectiveChapIdx =
    chapIdx != null && isFuture(chapIdx, chapAt)
      ? chapIdx
      : chapters.findIndex((_, i) => isFuture(i, chapAt))

  // Arm a preset duration immediately (the sheet flips to running mode via the
  // store), with a confirming toast + success haptic. Start stays for the
  // slider's custom value.
  const armDuration = (m: number) => {
    haptics.success()
    setSleepTimer({ kind: 'duration', remainingSec: m * 60, totalSec: m * 60 })
    showToast(`Sleeping in ${m} min`)
  }
  const armEndOfChapter = () => {
    const idx = chapters.findIndex((_, i) => isFuture(i, 'end'))
    if (idx < 0) return
    haptics.success()
    setSleepTimer({ kind: 'endOfChapter', chapterIndex: idx, at: 'end' })
    showToast('Sleeping at the end of this chapter')
  }

  const start = () => {
    if (tab === 'duration') {
      setSleepTimer({
        kind: 'duration',
        remainingSec: durationMin * 60,
        totalSec: durationMin * 60,
      })
    } else if (tab === 'chapter') {
      if (effectiveChapIdx < 0) return
      setSleepTimer({ kind: 'endOfChapter', chapterIndex: effectiveChapIdx, at: chapAt })
    } else {
      const now = new Date()
      const target = new Date()
      target.setHours(clock.h, clock.m, 0, 0)
      if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1)
      const remainingSec = Math.round((target.getTime() - now.getTime()) / 1000)
      setSleepTimer({
        kind: 'clock',
        remainingSec,
        totalSec: remainingSec,
        atMs: target.getTime(),
      })
    }
    onDismiss()
  }

  const startDisabled = tab === 'chapter' && effectiveChapIdx < 0
  const startLabel =
    tab === 'duration'
      ? `Start ${durationMin} min timer`
      : tab === 'time'
        ? `Stop at ${clockLabel(clockPreviewMs(clock))}`
        : effectiveChapIdx >= 0
          ? `Stop at chapter ${chapAt}`
          : 'No chapter ahead'

  const tabs: SleepTab[] = hasChapters ? ['duration', 'chapter', 'time'] : ['duration', 'time']

  return (
    // Keyed by tab so switching modes remounts the body: gorhom's dynamic sizing
    // grows to fit new content but won't shrink on its own, so a fresh onLayout
    // (from the remount) is what lets the sheet shrink back to a shorter tab's
    // natural height (Duration/Time after Chapter).
    <View key={tab} style={{ paddingBottom: spacing.md }}>
      <View style={styles.segFull}>
        {tabs.map((t) => (
          <Touchable
            key={t}
            style={[styles.seg, tab === t && styles.segOn]}
            onPress={() => setTab(t)}
          >
            <AppText
              variant="label"
              color={tab === t ? colors.accent : colors.textMuted}
              style={{ textTransform: 'capitalize' }}
            >
              {t}
            </AppText>
          </Touchable>
        ))}
      </View>

      {tab === 'duration' && (
        <View>
          <View style={{ alignItems: 'center', marginBottom: spacing.md }}>
            <Text style={styles.bigDuration} allowFontScaling={false}>
              {durationMin} min
            </Text>
          </View>
          <AppSlider
            min={1}
            max={120}
            step={1}
            value={durationMin}
            onChange={setDurationMin}
            ticks={[1, 30, 60, 90, 120]}
            formatTick={(v) => `${v}m`}
          />
          {/* Tapping a preset ARMS the timer immediately (no Start needed); the
              Start button below is for the slider's custom value. */}
          <View style={[styles.grid, { marginTop: spacing.lg }]}>
            {SLEEP_DURATIONS.map((m) => (
              <SpringPressable
                key={m}
                style={styles.speed}
                scaleTo={0.92}
                onPress={() => armDuration(m)}
              >
                <AppText variant="label" color={colors.text}>
                  {m}m
                </AppText>
              </SpringPressable>
            ))}
            {hasChapters ? (
              <SpringPressable style={styles.speed} scaleTo={0.92} onPress={armEndOfChapter}>
                <AppText variant="label" color={colors.text}>
                  End of chapter
                </AppText>
              </SpringPressable>
            ) : null}
          </View>
        </View>
      )}

      {tab === 'chapter' && hasChapters && (
        <View>
          <View style={styles.segFull}>
            {(['start', 'end'] as const).map((at) => (
              <Touchable
                key={at}
                style={[styles.seg, chapAt === at && styles.segOn]}
                onPress={() => {
                  setChapAt(at)
                  setChapIdx(null)
                }}
              >
                <AppText variant="label" color={chapAt === at ? colors.accent : colors.textMuted}>
                  Chapter {at}
                </AppText>
              </Touchable>
            ))}
          </View>
          <AppText variant="caption" color={colors.textMuted} style={{ marginBottom: spacing.sm }}>
            Stop at the {chapAt} of
          </AppText>
          {/* Capped internal scroll: bounds the dynamic-sizing measurement so a
              long chapter list scrolls here instead of stretching the sheet. */}
          <BottomSheetScrollView style={styles.chapterList} showsVerticalScrollIndicator={false}>
            {chapters.map((c, i) =>
              isFuture(i, chapAt) ? (
                <Touchable key={i} style={styles.chapterRow} onPress={() => setChapIdx(i)}>
                  <Icon
                    name={effectiveChapIdx === i ? icons.checkCircle : icons.sleep}
                    size={18}
                    color={effectiveChapIdx === i ? colors.accent : colors.textFaint}
                  />
                  <AppText
                    variant="meta"
                    color={effectiveChapIdx === i ? colors.accent : colors.text}
                    numberOfLines={1}
                    style={{ flex: 1 }}
                  >
                    {c.title}
                  </AppText>
                  <AppText variant="caption" color={colors.textMuted}>
                    {formatTimestamp(chapAt === 'start' ? c.start : c.end)}
                  </AppText>
                </Touchable>
              ) : null,
            )}
          </BottomSheetScrollView>
        </View>
      )}

      {tab === 'time' && <ClockPicker clock={clock} onChange={setClock} />}

      <Touchable style={styles.behaviorNote} onPress={onEditBehavior}>
        <Icon name={icons.tune} size={16} color={colors.textMuted} />
        <AppText variant="caption" color={colors.textMuted} style={{ flex: 1 }}>
          {sleepBehavior.rewindSec > 0
            ? `Rewinds ${fmtRewind(sleepBehavior.rewindSec)}`
            : 'No rewind'}
          {sleepBehavior.fade ? ` · fades over ${sleepBehavior.fadeLen}s` : ' · no fade'}
        </AppText>
        <AppText variant="caption" color={colors.accent}>
          Edit
        </AppText>
      </Touchable>

      <Touchable
        style={[styles.startBtn, startDisabled && { opacity: 0.4 }]}
        onPress={startDisabled ? undefined : start}
        disabled={startDisabled}
      >
        <Icon name={icons.sleep} size={18} color={colors.onAccent} />
        <AppText variant="label" color={colors.onAccent}>
          {startLabel}
        </AppText>
      </Touchable>
    </View>
  )
}

/** The "time" tab's clock control: a tappable pill showing the staged stop time
 *  that opens the OS time picker, matching the settings sleep panel. */
function ClockPicker({
  clock,
  onChange,
}: {
  clock: { h: number; m: number }
  onChange: (c: { h: number; m: number }) => void
}) {
  const { colors } = useTheme()
  const [open, setOpen] = useState(false)
  const date = new Date()
  date.setHours(clock.h, clock.m, 0, 0)

  const onPicked = (e: DateTimePickerEvent, picked?: Date) => {
    // Android fires 'dismissed' on cancel; only commit a real 'set'.
    setOpen(false)
    if (e.type === 'set' && picked) onChange({ h: picked.getHours(), m: picked.getMinutes() })
  }

  return (
    <View style={{ alignItems: 'center' }}>
      <Touchable
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: spacing.sm,
          paddingVertical: spacing.md,
          paddingHorizontal: spacing.xl,
          borderRadius: radius.card,
          backgroundColor: colors.fill,
          borderWidth: 1,
          borderColor: colors.border,
        }}
        onPress={() => setOpen(true)}
      >
        <Icon name={icons.schedule} size={20} color={colors.textMuted} />
        <Text style={{ fontSize: 32, fontWeight: '800', color: colors.accent }}>
          {formatClock(clock.h, clock.m)}
        </Text>
      </Touchable>
      {open && (
        <DateTimePicker
          value={date}
          mode="time"
          is24Hour={!uses12HourClock()}
          display={Platform.OS === 'ios' ? 'spinner' : 'clock'}
          onChange={onPicked}
        />
      )}
    </View>
  )
}

// Preview the wall-clock ms for a picked {h, m}, rolling to tomorrow if past.
function clockPreviewMs(clock: { h: number; m: number }): number {
  const now = new Date()
  const target = new Date()
  target.setHours(clock.h, clock.m, 0, 0)
  if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1)
  return target.getTime()
}

export const SleepSheet = forwardRef<SheetHandle, { onEditBehavior: () => void }>(
  function SleepSheet({ onEditBehavior }, ref) {
    const sheetRef = useSheetHandle(ref)
    const { sleepTimer } = useSyncExternalStore(subscribe, getState)
    const active = sleepTimer !== null

    return (
      // Dynamic sizing so each mode gets its own natural height (Duration and
      // Time are compact; Chapter is taller). The chapter list is the one thing
      // that could grow unbounded, so it lives in a maxHeight-capped internal
      // scroll (see SleepSetup) - that keeps the dynamic measurement bounded and
      // the tray closable without stretching Duration/Time into a huge sheet.
      <Sheet
        ref={sheetRef}
        kicker={active ? 'Sleep timer' : 'Set a sleep timer'}
        // Cap dynamic height so the Chapter tab's list scrolls inside its own
        // maxHeight instead of stretching the tray to fill the screen. The
        // BottomSheetScrollView's maxHeight alone can't bound the measured
        // content in a dynamic-sizing sheet, so cap the sheet itself.
        maxDynamicContentSize={Dimensions.get('window').height * 0.8}
      >
        {active ? (
          <ActiveSleep
            onDismiss={() => sheetRef.current?.dismiss()}
            onEditBehavior={onEditBehavior}
          />
        ) : (
          <SleepSetup
            onDismiss={() => sheetRef.current?.dismiss()}
            onEditBehavior={onEditBehavior}
          />
        )}
      </Sheet>
    )
  },
)

const makeStyles = (colors: Palette, shadow: ReturnType<typeof buildShadow>) =>
  StyleSheet.create({
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.md,
      paddingVertical: spacing.md,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.hairline,
    },
    // The current chapter reads as active: accent wash, rounded, no divider.
    rowActive: {
      backgroundColor: colors.accentWash,
      borderRadius: radius.card,
      paddingHorizontal: spacing.md,
      borderBottomWidth: 0,
      marginVertical: spacing.xs,
    },
    grid: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
    speed: {
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
      borderRadius: radius.pill,
      backgroundColor: colors.fill,
      minWidth: 64,
      alignItems: 'center',
    },
    speedOn: { backgroundColor: colors.accent },
    resetSpeed: {
      flexDirection: 'row',
      alignSelf: 'center',
      alignItems: 'center',
      gap: 6,
      marginTop: spacing.lg,
      paddingVertical: spacing.sm,
      paddingHorizontal: spacing.lg,
    },
    segFull: {
      flexDirection: 'row',
      gap: 4,
      backgroundColor: colors.fill,
      borderRadius: radius.card,
      padding: 4,
      marginBottom: spacing.lg,
    },
    seg: {
      flex: 1,
      alignItems: 'center',
      paddingVertical: spacing.sm + 2,
      borderRadius: radius.row,
    },
    segOn: { backgroundColor: colors.accentWash },
    chapterSearch: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.md,
      marginBottom: spacing.sm,
      borderRadius: radius.pill,
      backgroundColor: colors.fill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.hairline,
    },
    chapterSearchInput: {
      flex: 1,
      paddingVertical: spacing.sm + 2,
      color: colors.text,
      fontSize: 15,
    },
    // Caps the chapter list so it scrolls internally rather than stretching the
    // dynamically-sized sheet to fit all chapters.
    chapterList: { maxHeight: 280 },
    chapterRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      paddingVertical: spacing.md,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.hairline,
    },
    bookmarkRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      paddingVertical: spacing.md,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.hairline,
    },
    bookmarkHint: {
      paddingBottom: spacing.sm,
    },
    // --- bookmark editor ---
    bookmarkEditBody: {
      gap: spacing.lg,
      paddingBottom: spacing.xxl,
    },
    bookmarkTitleInput: {
      backgroundColor: colors.card,
      borderRadius: radius.row,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.md,
      color: colors.text,
      fontSize: 15,
    },
    nudgeRow: {
      flexDirection: 'row',
      gap: spacing.sm,
    },
    // Deliberately tall: this gets used in the car and in bed, where a small
    // target is the difference between fixing the bookmark and giving up.
    nudgeBtn: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: spacing.md + 2,
      borderRadius: radius.row,
      backgroundColor: colors.card,
    },
    previewBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.sm,
      paddingVertical: spacing.md + 2,
      borderRadius: radius.row,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.accent,
    },
    bookmarkSaveBtn: {
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: spacing.md + 2,
      borderRadius: radius.row,
      backgroundColor: colors.accent,
    },
    bookmarkSaveBtnOff: {
      backgroundColor: colors.card,
    },
    behaviorNote: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      marginTop: spacing.md,
      paddingVertical: spacing.md,
      paddingHorizontal: spacing.md,
      borderRadius: radius.row,
      backgroundColor: colors.fill,
    },
    // The accent Start button that arms a staged timer (idle setup).
    startBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.sm,
      marginTop: spacing.lg,
      paddingVertical: spacing.md + 2,
      borderRadius: radius.card,
      backgroundColor: colors.accent,
      ...shadow.accentGlow,
    },
    // The staged duration, shown large above the slider in the setup UI.
    bigDuration: {
      fontSize: 40,
      fontWeight: '800',
      color: colors.accent,
      fontVariant: ['tabular-nums'],
    },
    // ---- Running-timer takeover ----
    activeWrap: { paddingBottom: spacing.md, alignItems: 'center' },
    activeHead: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      marginBottom: spacing.md,
    },
    bigRemaining: {
      fontSize: 68,
      fontWeight: '800',
      color: colors.accent,
      fontVariant: ['tabular-nums'],
      letterSpacing: -1,
    },
    endsAtRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      marginTop: spacing.xs,
    },
    addBtn: {
      flex: 1,
      alignItems: 'center',
      paddingVertical: spacing.md,
      borderRadius: radius.pill,
      backgroundColor: colors.fill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
    },
    // Full-width subtle cancel across the bottom when a timer is running.
    cancelSleep: {
      flexDirection: 'row',
      alignSelf: 'stretch',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.sm,
      marginTop: spacing.lg,
      paddingVertical: spacing.md + 2,
      borderRadius: radius.card,
      backgroundColor: colors.fill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
    },
  })
