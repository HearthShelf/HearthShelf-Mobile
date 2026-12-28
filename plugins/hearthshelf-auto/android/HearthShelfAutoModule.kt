package com.hearthshelf.mobile

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.LifecycleEventListener
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableMap
import com.facebook.react.bridge.Arguments
import com.facebook.react.common.LifecycleState
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.facebook.react.uimanager.ViewManager
import com.google.common.util.concurrent.MoreExecutors
import org.json.JSONArray
import org.json.JSONObject

/**
 * Bridge between JS and the native phone media engine (HearthShelfPlayerService,
 * a Media3 MediaSession + ExoPlayer) plus the Android Auto session handoff.
 *
 * - setSession/clearSession: hand the ABS server URL + token to the headless
 *   Android Auto service (unchanged).
 * - load/play/pause/seekTo/setRate/setVolume/stop: JS (PlayerHost) drives the
 *   phone ExoPlayer. The service owns the MediaSession so we control the
 *   notification / lock-screen chapter progress + custom skip icons.
 * - Native -> JS events (onProgress/onState/onTogglePlay/onJump) are emitted via
 *   DeviceEventManagerModule so the JS store stays the source of truth.
 *
 * Old-arch RN module (matches the existing style); registered via
 * HearthShelfAutoPackage in MainApplication (injected by the config plugin).
 */
class HearthShelfAutoModule(private val ctx: ReactApplicationContext) :
  ReactContextBaseJavaModule(ctx), LifecycleEventListener {

  override fun getName() = "HearthShelfAuto"

  init {
    emitter = { name, params -> sendEvent(name, params) }
    // Registered once, for the module's lifetime, so a start we had to defer (see
    // ensureService) can be retried on the next foreground edge. RN fires
    // onHostResume immediately here if the host is already resumed, so this also
    // covers a module created while the app is up front.
    ctx.addLifecycleEventListener(this)
  }

  private fun prefs() =
    ctx.getSharedPreferences("hearthshelf_auto", Context.MODE_PRIVATE)

  private fun sendEvent(name: String, params: WritableMap?) {
    if (!ctx.hasActiveReactInstance()) return
    ctx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
      .emit(name, params)
  }

  // ---- Android Auto session handoff (unchanged) ----

  @ReactMethod
  fun setSession(serverUrl: String, token: String, skipBackSec: Int, skipForwardSec: Int) {
    prefs().edit()
      .putString("serverUrl", serverUrl)
      .putString("token", token)
      .putInt("skipBackSec", skipBackSec)
      .putInt("skipForwardSec", skipForwardSec)
      .apply()
  }

  /** Mirror the user's skipBack/skipForward settings into prefs so BOTH the phone
   *  notification service (HearthShelfPlayerService) and the car service honor them.
   *  setSession also writes these, but only while a car session is active; the phone
   *  notification is always live during playback, so JS pushes them here on change
   *  regardless of car mode. */
  @ReactMethod
  fun setSkipSeconds(skipBackSec: Int, skipForwardSec: Int) {
    prefs().edit()
      .putInt("skipBackSec", skipBackSec)
      .putInt("skipForwardSec", skipForwardSec)
      .apply()
  }

  /** Publish the phone's computed Discover feed for the car to browse. The car
   *  service can't run the TS taste engine, so JS hands it a ready snapshot:
   *  { shelves: [{ id, label, items: [{ id, title, author }] }] }. */
  @ReactMethod
  fun setDiscover(json: String) {
    prefs().edit().putString("discover", json).apply()
  }

  /**
   * Publish what is playing RIGHT NOW, for the home-screen widget.
   *
   * Deliberately its own key rather than a read of `offlineLibrary`, which looks
   * like it would do the job and does not: that snapshot holds only COMPLETED
   * downloads, and it is gated on car mode (cleared on the same edge). A
   * streaming-only listener, or anyone with car mode off, would get a
   * permanently blank widget.
   *
   * So this is written on every play/pause/track change regardless of car mode,
   * download state, or whether a session is open. It is the only native-readable
   * notion of "the current book" - the home hero derives from a network call,
   * which a launcher-process widget cannot make.
   *
   * Shape: { itemId, title, author, cover, position, duration, isPlaying }.
   * `cover` is a file:// uri when the book is downloaded, else "".
   */
  @ReactMethod
  fun setNowPlaying(json: String) {
    prefs().edit().putString("nowPlaying", json).apply()
    HearthShelfWidgetProvider.refresh(ctx)
  }

  /**
   * Up-next titles for the widget's tall layout.
   *
   * The queue itself is deliberately server-persisted with no local copy (see
   * queue.ts), so the widget has nothing to read unless JS hands it one. Titles
   * only - that is all the section draws, and anything more would be a second
   * snapshot to keep honest.
   */
  @ReactMethod
  fun setWidgetQueue(json: String) {
    prefs().edit().putString("widgetQueue", json).apply()
    HearthShelfWidgetProvider.refresh(ctx)
  }

  /**
   * Publish the downloaded books - local file paths, chapters, cover, saved
   * position - so the car has a browse tree and something to play with no network.
   * Everything the car surface does is otherwise a request to ABS, which is why an
   * offline car showed nothing at all. Shape:
   * { books: [{ id, title, sortKey, author, cover, duration, position, finished,
   *             addedAt, seriesId, seriesName, sequence,
   *             chapters: [{ title, start, end }],
   *             tracks: [{ uri, startOffset, duration }] }] }
   */
  @ReactMethod
  fun setOfflineLibrary(json: String) {
    prefs().edit().putString("offlineLibrary", json).apply()
  }

  /** Progress the car banked while playing downloads with no server, keyed
   *  "<itemId>@<startedAt>" (one entry per LISTEN, so a second listen of the same
   *  book doesn't overwrite the first), as { itemId, title, duration, currentTime,
   *  timeListening, startedAt, updatedAt }. JS folds these into its own
   *  pending-sync ledger. */
  @ReactMethod
  fun getOfflineProgress(promise: Promise) {
    promise.resolve(prefs().getString("offlineProgress", null) ?: "{}")
  }

  /** Drop the banked entries JS has taken ownership of. Only the keys passed in
   *  are removed, so a car listen that started after the read isn't lost. */
  @ReactMethod
  fun clearOfflineProgress(keysJson: String) {
    try {
      val raw = prefs().getString("offlineProgress", null) ?: return
      val all = JSONObject(raw)
      val keys = JSONArray(keysJson)
      for (i in 0 until keys.length()) all.remove(keys.getString(i))
      prefs().edit().putString("offlineProgress", all.toString()).apply()
    } catch (e: Exception) {
      // A corrupt ledger is not worth failing the launch over; the next car
      // session overwrites it.
    }
  }

  /** Bookmarks the car couldn't POST (offline), as
   *  [{ itemId, time, title, createdAt }]. JS pushes them on reconnect. */
  @ReactMethod
  fun getOfflineBookmarks(promise: Promise) {
    promise.resolve(prefs().getString("offlineBookmarks", null) ?: "[]")
  }

  /** Drop only the queued bookmarks JS has taken ownership of, keyed
   *  "<itemId>@<time>", so one queued mid-drain isn't lost. */
  @ReactMethod
  fun clearOfflineBookmarks(keysJson: String) {
    try {
      val raw = prefs().getString("offlineBookmarks", null) ?: return
      val taken = HashSet<String>()
      val keys = JSONArray(keysJson)
      for (i in 0 until keys.length()) taken.add(keys.getString(i))
      val kept = JSONArray()
      val arr = JSONArray(raw)
      for (i in 0 until arr.length()) {
        val b = arr.getJSONObject(i)
        if (!taken.contains("${b.optString("itemId")}@${b.optInt("time")}")) kept.put(b)
      }
      prefs().edit().putString("offlineBookmarks", kept.toString()).apply()
    } catch (e: Exception) {
      // Leave the queue alone rather than dropping bookmarks on a parse error.
    }
  }

  /**
   * Is the device in airplane mode? Sitting through a retry storm we KNOW can't
   * succeed is the worst version of a slow launch, so the app checks this first
   * and drops straight into offline mode instead.
   */
  @ReactMethod
  fun isAirplaneMode(promise: Promise) {
    promise.resolve(
      try {
        Settings.Global.getInt(ctx.contentResolver, Settings.Global.AIRPLANE_MODE_ON, 0) != 0
      } catch (e: Exception) {
        false
      }
    )
  }

  /**
   * Java heap usage and live thread count, for memory-pressure breadcrumbs.
   *
   * Exists because an OOM stack cannot name what filled the heap. HS-MOBILEAPP-1C
   * died inside a React Fabric mount with zero app frames anywhere in the trace -
   * that frame is merely where the allocation happened to fail, and reasoning
   * backwards from it identified nothing. HS-MOBILEAPP-1K was only diagnosable
   * because its thread happened to be named `pool-12252-thread-1`, which gave the
   * count away by accident.
   *
   * threads is the cheap tell for the leak class we have actually hit: a service
   * or executor that is recreated and never shut down (see the io.shutdown() in
   * HearthShelfAutoService.onDestroy). A steady heap with a climbing thread count
   * says retention; both climbing together says ordinary bloat.
   *
   * Values are MB, and `limit` is the growth limit the OOM message quotes, so a
   * breadcrumb can be compared directly against a crash.
   */
  @ReactMethod
  fun getMemoryStats(promise: Promise) {
    promise.resolve(
      try {
        val rt = Runtime.getRuntime()
        val mb = 1024.0 * 1024.0
        Arguments.createMap().apply {
          putDouble("usedMb", (rt.totalMemory() - rt.freeMemory()) / mb)
          putDouble("totalMb", rt.totalMemory() / mb)
          putDouble("limitMb", rt.maxMemory() / mb)
          putInt("threads", Thread.activeCount())
        }
      } catch (e: Exception) {
        Arguments.createMap()
      }
    )
  }

  /** Mirror the notePops master on/off into the car service's prefs. The RN
   *  settings store persists to AsyncStorage (SQLite), which the headless Auto
   *  service can't read, so JS pushes the boolean here. See
   *  HearthShelfAutoService.notePopsEnabled. */
  @ReactMethod
  fun setNotePopsEnabled(enabled: Boolean) {
    prefs().edit().putBoolean("notePopsEnabled", enabled).apply()
  }

  /** Push the shake-to-extend sleep-timer state into prefs so the phone media
   *  service can run shake detection natively (works with the screen off / app
   *  backgrounded, which a JS accelerometer listener cannot). `timerActive` is
   *  true only while a duration/clock sleep timer is live. The service reads these
   *  live to gate the accelerometer; re-evaluate so a change takes effect now. */
  @ReactMethod
  fun setSleepShake(enabled: Boolean, minutes: Int, timerActive: Boolean, hapticLevel: String) {
    prefs().edit()
      .putBoolean("sleepShakeExtend", enabled)
      .putInt("sleepShakeMinutes", minutes)
      .putBoolean("sleepTimerActive", timerActive)
      .putString("hapticLevel", hapticLevel)
      .apply()
    HearthShelfPlayerService.instance?.evaluateShake()
  }

  /** Push the warning-beep settings + the live sleep timer's remaining playback
   *  seconds into prefs so the phone media service can fire the cues natively
   *  (works screen-off / backgrounded, like shake-to-extend). `remainingSec` is
   *  -1 when no duration/clock timer is armed. The service reads the toggles live
   *  each tick; a remaining push resets its per-timer cue state so an armed or
   *  extended timer re-fires. */
  @ReactMethod
  fun setSleepBeep(
    enabled: Boolean,
    at2min: Boolean,
    at1min: Boolean,
    atFinal: Boolean,
    sound: String,
    volume: Int,
    remainingSec: Double,
  ) {
    prefs().edit()
      .putBoolean("sleepBeepEnabled", enabled)
      .putBoolean("sleepBeepAt2min", at2min)
      .putBoolean("sleepBeepAt1min", at1min)
      .putBoolean("sleepBeepFinal", atFinal)
      .putString("sleepBeepSound", sound)
      .putInt("sleepBeepVolume", volume)
      .apply()
    HearthShelfPlayerService.instance?.updateSleepBeep(if (remainingSec >= 0) remainingSec else null)
  }

  @ReactMethod
  fun clearSession() {
    // The offline library goes too: with no session handed over, the car must not
    // keep serving this user's downloads. The banked offline progress/bookmarks do
    // NOT - they are unsynced user data, drained by JS at the next launch.
    prefs().edit()
      .remove("serverUrl").remove("token")
      .remove("skipBackSec").remove("skipForwardSec")
      .remove("discover")
      .remove("offlineLibrary")
      .apply()
    Handler(Looper.getMainLooper()).post {
      controller?.release()
      controller = null
    }
  }

  // ---- phone playback commands (drive HearthShelfPlayerService) ----

  // A MediaController connected to our own MediaSessionService. Media3 only posts
  // the media notification while a controller is connected, so we keep this alive
  // for the app's lifetime. We don't issue commands through it (JS drives the
  // ExoPlayer directly); its sole job is to make the notification appear.
  @Volatile private var controller: MediaController? = null
  @Volatile private var connecting = false

  // A start we could not legally perform, to be retried on the next foreground
  // edge. The load itself is NOT held here - it is already stashed in
  // HearthShelfPlayerService.pendingLoad for onCreate to drain, so this is only a
  // "we still owe the service a start" flag.
  @Volatile private var startDeferred = false

  /**
   * Start the media service if it isn't up yet.
   *
   * Android 12+ (API 31) forbids Context.startService from the background and
   * throws BackgroundServiceStartNotAllowedException. This used to escape into RN
   * and crash the app: JS would then believe it had handed a book to native while
   * no player existed, which the user experienced as a book that loads forever and
   * never plays.
   *
   * We do NOT reach for startForegroundService as a workaround. It is only legal
   * from the background in a few narrow exemptions we cannot count on here (17
   * minutes backgrounded, no visible task), and it carries a hard contract: the
   * service must call startForeground() within a few seconds or the system kills
   * the process with a ForegroundServiceDidNotStartInTimeException. Media3's
   * MediaSessionService only promotes itself once the player is actually ready to
   * play, which for a remote ABS stream means waiting on a network round-trip, and
   * not at all when autoPlay is false. Trading this crash for a timeout crash on a
   * slow connection would be strictly worse, so we stay on startService and treat
   * "not allowed right now" as a deferral.
   */
  private fun ensureService() {
    // Ask before throwing where we can. RN tracks the host activity's state, and a
    // resumed host is the case the OS lets through, so this keeps the normal
    // foreground path on exactly the call it has always made and reserves the catch
    // below for the races RN's view of lifecycle can't cover (resumed-but-finishing,
    // or a state flip between this check and the start).
    if (ctx.lifecycleState == LifecycleState.RESUMED) {
      if (tryStartService()) return
    }
    // No legal start right now. The load is safe in pendingLoad; remember that the
    // service still owes us a start and let onHostResume do it. Nothing is lost and
    // nothing polls.
    startDeferred = true
  }

  /** Attempt the service start. Returns true when it went through. */
  private fun tryStartService(): Boolean {
    return try {
      ctx.startService(Intent(ctx, HearthShelfPlayerService::class.java))
      startDeferred = false
      connectController()
      true
    } catch (e: Exception) {
      // BackgroundServiceStartNotAllowedException on API 31+, but catch broadly:
      // this runs on RN's native-modules thread, where anything thrown becomes an
      // unhandled app crash.
      false
    }
  }

  // ---- LifecycleEventListener ----
  //
  // The retry edge for a deferred start. Coming to the foreground is exactly the
  // condition that makes startService legal again, so one attempt here is enough -
  // if it somehow fails the flag stays set for the next resume, with no loop and no
  // duplicate start (tryStartService clears the flag, and the service itself is a
  // singleton whose onCreate drains pendingLoad once).
  override fun onHostResume() {
    if (!startDeferred) return
    // Only if there is still something to start. The service may have come up by
    // another route (a car session, a later foreground load) while we were away.
    if (HearthShelfPlayerService.instance != null) {
      startDeferred = false
      return
    }
    tryStartService()
  }

  override fun onHostPause() {}

  override fun onHostDestroy() {
    startDeferred = false
  }

  private fun connectController() {
    Handler(Looper.getMainLooper()).post {
      // Guard on the main thread so overlapping calls don't build duplicates.
      if (controller != null || connecting) return@post
      connecting = true
      try {
        val token = SessionToken(ctx, ComponentName(ctx, HearthShelfPlayerService::class.java))
        val future = MediaController.Builder(ctx, token).buildAsync()
        future.addListener({
          try {
            controller = future.get()
          } catch (e: Exception) {
            // Retry on the next command if the connection couldn't be built.
          } finally {
            connecting = false
          }
        }, MoreExecutors.directExecutor())
      } catch (e: Exception) {
        connecting = false
      }
    }
  }

  /** One-file load, kept for callers that have a single url. */
  @ReactMethod
  fun load(
    url: String,
    startSec: Double,
    title: String,
    author: String,
    artworkUri: String,
    chaptersJson: String,
    autoPlay: Boolean
  ) {
    loadBook(
      listOf(HearthShelfPlayerService.Track(url, 0.0, 0.0)),
      startSec, title, author, artworkUri, chaptersJson, autoPlay,
    )
  }

  /**
   * Load a book made of one or more files. `tracksJson` is
   * [{ url, startOffset, duration }] on the book timeline (seconds); positions,
   * seeks and progress all stay in book time, so JS never needs to know which
   * file is playing. Multi-file books and huge single files the server serves
   * as small parts both come through here.
   */
  @ReactMethod
  fun loadTracks(
    tracksJson: String,
    startSec: Double,
    title: String,
    author: String,
    artworkUri: String,
    chaptersJson: String,
    autoPlay: Boolean
  ) {
    loadBook(
      HearthShelfPlayerService.parseTracks(tracksJson),
      startSec, title, author, artworkUri, chaptersJson, autoPlay,
    )
  }

  private fun loadBook(
    tracks: List<HearthShelfPlayerService.Track>,
    startSec: Double,
    title: String,
    author: String,
    artworkUri: String,
    chaptersJson: String,
    autoPlay: Boolean
  ) {
    if (tracks.isEmpty()) return
    // The car owns playback: this book belongs in the CAR player, not the phone
    // service. Loading it here anyway is what produced audio the car knew nothing
    // about - Android Auto is bound to the car session, so it showed "tap to open
    // HearthShelf" over a book that was already playing, and every later transport
    // command (which DOES route to the car, below) hit a different player than the
    // one making sound. JS holds the item id the car needs, so ask it for one
    // rather than guessing from a token-bearing url. See HS-MOBILEAPP-18.
    //
    // Ahead of the stash below on purpose: parking this in pendingLoad would just
    // defer the same wrong outcome to whenever the phone service next starts.
    if (carPlayer != null) {
      emitCarNeedsBook()
      return
    }
    // Under the same lock the service's onCreate/onDestroy use, so we either hand
    // the load to a live service or stash it for onCreate to drain - never both,
    // never a lost/stale load.
    var svc: HearthShelfPlayerService? = null
    synchronized(HearthShelfPlayerService.lock) {
      svc = HearthShelfPlayerService.instance
      if (svc == null) {
        HearthShelfPlayerService.pendingLoad =
          HearthShelfPlayerService.PendingLoad(tracks, startSec, title, author, artworkUri, chaptersJson, autoPlay)
      }
    }
    val live = svc
    if (live != null) live.loadTracks(tracks, startSec, title, author, artworkUri, chaptersJson, autoPlay)
    else ensureService()
  }

  /**
   * Re-announce car ownership to a JS runtime that missed the connect edge.
   *
   * carActive is set in JS by onCarActive, which is emitted once, from onConnect.
   * A runtime that STARTS while Android Auto is already connected therefore never
   * learns the car is there and drives the phone player instead - the split that
   * HS-MOBILEAPP-18/19 were reported from. PlayerHost calls this on mount, so the
   * answer comes from the one place that actually knows (carPlayer), not from an
   * event that may have fired hours ago.
   *
   * Does NOT emit active=false when no car is attached. JS defaults to "no car"
   * and treats a false onCarActive as a HANDBACK, which pauses and re-resolves -
   * so announcing it here would interrupt a phone that is happily playing every
   * time the host remounts.
   *
   * But silence alone left a stuck belief uncorrectable. Swapping from USB
   * Android Auto to Bluetooth earbuds can route audio away without gearhead's
   * controller disconnecting, so onDisconnected never fires and JS stays
   * car-owned forever: the phone player stands down, every pause tap forwards to
   * a car that isn't there ("shows paused but doesn't pause"), the "playing in
   * car" banner sticks, and the reclaim recovery suppresses itself with "native
   * lost the track while the car owns playback" (HS-MOBILEAPP-W/X).
   *
   * So absence is now reported as its own event, onCarAbsent, which JS applies
   * ONLY to correct a stale carActive - clearing the flag without the handback's
   * pause/re-resolve. A JS runtime that already believes there is no car ignores
   * it, which is what makes it safe to send on every foreground.
   */
  @ReactMethod fun syncCarState() {
    val car = carPlayer
    if (car == null) {
      emitCarAbsent()
      return
    }
    emitCarActive(true)
    if (car.loadedItemId() != null) car.republishLoaded()
  }

  // When Android Auto owns playback (carPlayer != null), transport commands from
  // JS (phone UI or lock screen) drive the CAR player, and load is suppressed -
  // so the phone and car never both produce audio and the phone UI's controls
  // operate the one player that's actually playing. Otherwise they drive the
  // phone service as before.
  @ReactMethod fun play() {
    val car = carPlayer
    if (car != null) {
      // The car connects with an EMPTY player, and the handoff that fills it runs
      // on the takeover edge - which is too early when the app was launched (or
      // relaunched) into an already-connected car, because nothing was loaded yet
      // for that edge to hand over. play() then set playWhenReady on a player with
      // no media: silence, a frozen scrubber, and no way forward except tapping the
      // book on the car screen. Ask JS for the book instead. See HS-MOBILEAPP-19.
      if (car.loadedItemId() == null) emitCarNeedsBook() else car.play()
      return
    }
    val svc = HearthShelfPlayerService.instance
    // A reclaimed service (or one whose ExoPlayer was cleared) accepts play() and
    // does nothing - silently, with no error event. JS still believes the book is
    // loaded, so it never reloads and the user taps a dead button forever. Tell
    // JS instead, so it can reload the track and start over.
    //
    // No instance at all: answer here, since there is nothing to hop onto.
    if (svc == null) {
      emitPlaybackLost("no-service")
      return
    }
    // Otherwise the service decides on the main thread and calls back - asking it
    // synchronously from this (RN bridge) thread would throw, because ExoPlayer
    // verifies thread affinity on reads as well as writes. See
    // HearthShelfPlayerService.playOrReportLost.
    svc.playOrReportLost { emitPlaybackLost(it) }
  }
  @ReactMethod fun pause() {
    val car = carPlayer
    if (car != null) car.pause() else HearthShelfPlayerService.instance?.pausePlayer()
  }
  @ReactMethod fun seekTo(sec: Double) {
    val car = carPlayer
    if (car != null) car.seekTo(sec) else HearthShelfPlayerService.instance?.seekToSec(sec)
  }
  @ReactMethod fun setRate(rate: Double) {
    val car = carPlayer
    if (car != null) car.setRate(rate) else HearthShelfPlayerService.instance?.setRate(rate)
  }
  @ReactMethod fun setVolume(volume: Double) {
    // Volume (the sleep-timer fade) only applies to the phone player; the car
    // controls its own hardware volume.
    if (carPlayer == null) HearthShelfPlayerService.instance?.setVolume(volume)
  }
  /** Volume boost in dB (0 = off), applied to the phone and car players. */
  @ReactMethod fun setVolumeBoost(db: Double) {
    VolumeBoost.setGainDb(db, prefs())
  }
  @ReactMethod fun stop() {
    val car = carPlayer
    if (car != null) car.stop() else HearthShelfPlayerService.instance?.stopPlayer()
  }

  /**
   * Stand the PHONE player down, whoever owns playback.
   *
   * stop() routes by carPlayer, which is right for a transport tap but wrong for
   * the takeover handoff: there the intent is specifically "the phone stops now",
   * and routing it to the car pauses the CAR while the phone service plays on.
   * Both players then hold a book, and only the audio-focus fight between them
   * kept that from being heard twice.
   */
  @ReactMethod fun stopPhonePlayer() {
    HearthShelfPlayerService.instance?.stopPlayer()
  }

  /**
   * Load the book the phone was playing into the car player, at the phone's live
   * position. Called by JS on the car-takeover edge: the car connects with an
   * empty player, and without this Android Auto auto-plays the browse tree's
   * first item (the up-next queue head) instead of resuming the current book.
   * No-op when the car isn't the active player (nothing to take over).
   */
  @ReactMethod fun loadCarBook(itemId: String, positionSec: Double, playWhenReady: Boolean) {
    carPlayer?.loadBook(itemId, positionSec, playWhenReady)
  }

  // RN NativeEventEmitter requires these no-op stubs on the module.
  @ReactMethod fun addListener(eventName: String) {}
  @ReactMethod fun removeListeners(count: Int) {}

  /** The subset of car-player controls JS transport commands route to while
   *  Android Auto owns playback. Implemented by HearthShelfAutoService. */
  interface CarPlayer {
    fun play()
    fun pause()
    fun seekTo(sec: Double)
    fun setRate(rate: Double)
    fun stop()
    /** Load a book into the car player at the given absolute position, so the car
     *  resumes what the phone was playing instead of the browse tree's first item. */
    fun loadBook(itemId: String, positionSec: Double, playWhenReady: Boolean)
    /** The book the car has resolved, or null while its player is empty. Drives
     *  the "does a transport command have anything to act on" checks above. */
    fun loadedItemId(): String?
    /** Re-emit onCarLoaded for the loaded book, so a JS runtime that started after
     *  the car did can mirror what is already playing. */
    fun republishLoaded()
  }

  companion object {
    /** Set by the module so the service can emit events back to JS. */
    @Volatile var emitter: ((String, WritableMap?) -> Unit)? = null

    /** Non-null while the Android Auto service is the active player. Set by
     *  HearthShelfAutoService when a book is loaded in the car, cleared when the
     *  car session ends. Transport commands from JS route here when set. */
    @Volatile var carPlayer: CarPlayer? = null

    /** Tell JS whether the car is the active player, so PlayerHost stops driving
     *  (and stands down) the phone service while the car owns playback. */
    fun emitCarActive(active: Boolean) {
      val map = Arguments.createMap().apply { putBoolean("active", active) }
      emitter?.invoke("onCarActive", map)
    }

    /** Tell JS which book the car just loaded, so the phone UI can mirror it
     *  (title/author/cover/chapters/duration + absolute start position). */
    fun emitCarLoaded(
      itemId: String,
      title: String,
      author: String,
      artworkUri: String,
      durationSec: Double,
      positionSec: Double,
      chaptersJson: String,
      playWhenReady: Boolean,
    ) {
      val map = Arguments.createMap().apply {
        putString("itemId", itemId)
        putString("title", title)
        putString("author", author)
        putString("artworkUri", artworkUri)
        putDouble("duration", durationSec)
        putDouble("position", positionSec)
        putString("chapters", chaptersJson)
        // The car's own play intent for this load. JS mirrors it instead of
        // assuming a load means "playing", which restarted books the driver had
        // paused whenever the car re-announced one.
        putBoolean("playWhenReady", playWhenReady)
      }
      emitter?.invoke("onCarLoaded", map)
    }

    fun emitProgress(positionSec: Double) {
      val map = Arguments.createMap().apply { putDouble("position", positionSec) }
      emitter?.invoke("onProgress", map)
    }
    fun emitState(isPlaying: Boolean) {
      val map = Arguments.createMap().apply { putBoolean("isPlaying", isPlaying) }
      emitter?.invoke("onState", map)
    }
    /** True while the engine wants to play but has run out of buffered data
     *  (ExoPlayer STATE_BUFFERING with playWhenReady). Drives the UI's
     *  buffering ring around the play button. */
    fun emitBuffering(buffering: Boolean) {
      val map = Arguments.createMap().apply { putBoolean("buffering", buffering) }
      emitter?.invoke("onBuffering", map)
    }
    fun emitTogglePlay() {
      emitter?.invoke("onTogglePlay", Arguments.createMap())
    }
    fun emitJump(deltaSec: Double) {
      val map = Arguments.createMap().apply { putDouble("delta", deltaSec) }
      emitter?.invoke("onJump", map)
    }
    /** The phone player was seeked from outside the app (the notification or
     *  lock-screen scrubber, the widget) to this absolute book position. JS
     *  records it as the listener's move so it is synced and is not mistaken for
     *  the engine losing its place. */
    fun emitSeeked(positionSec: Double) {
      val map = Arguments.createMap().apply { putDouble("position", positionSec) }
      emitter?.invoke("onSeeked", map)
    }
    /** Chapter skip requested from a Bluetooth headset / car stereo's
     *  next-or-previous-track button on the PHONE session. JS owns chapter
     *  navigation (it holds the marks and decides that "next" from the last
     *  chapter finishes the book), so this only reports the intent.
     *
     *  Reuses the existing onCarChapter event, which JS already routes to
     *  skipChapterOrFinish - the Android Auto service does this natively in-car,
     *  so nothing was emitting it until now. */
    fun emitSkipChapter(direction: Int) {
      val map = Arguments.createMap().apply { putInt("direction", direction) }
      emitter?.invoke("onCarChapter", map)
    }
    /** A shake was detected while a sleep timer is winding down. JS adds the
     *  minutes to the live timer and shows the confirmation toast. */
    fun emitShakeExtend(minutes: Int) {
      val map = Arguments.createMap().apply { putInt("minutes", minutes) }
      emitter?.invoke("onShakeExtend", map)
    }
    // The current book reached its end. JS advances the up-next queue (server
    // owns the queue; JS plays its head) rather than the service picking a next
    // track, so the phone + car share one queue.
    fun emitEnded() {
      emitter?.invoke("onEnded", Arguments.createMap())
    }

    /**
     * A transport command arrived for a service that no longer holds the track
     * (OS-reclaimed under memory pressure, or its ExoPlayer was cleared).
     *
     * This is deliberately NOT onError: nothing failed loudly, and treating it as
     * an error would just drop the playing state and leave the same dead button.
     * JS responds by reloading the current book from the live store position, so
     * the tap the user made turns into actual audio.
     */
    fun emitPlaybackLost(reason: String = "unknown", errorCodeName: String? = null, cause: String? = null) {
      // Carry WHY. JS recovers by reloading the book, which is right for a
      // dropped stream and useless for a local file that is gone or unreadable -
      // that reload reproduces the same failure instantly, four times, and the
      // listener is told "Playback stopped" with no idea the download is the
      // problem (HS-MOBILEAPP-2 / -38 / -39: four failures in 295ms on a fresh
      // launch, position frozen, downloaded book).
      //
      // errorCodeName narrows the "source" bucket, which is otherwise far too
      // broad to act on: a truncated file and a dropped connection both land in
      // it and want opposite remedies.
      val params = Arguments.createMap()
      params.putString("reason", reason)
      if (errorCodeName != null) params.putString("errorCodeName", errorCodeName)
      // The code alone hides what actually failed: an OutOfMemoryError while
      // opening a file and a reset connection are both ERROR_CODE_IO_UNSPECIFIED.
      if (cause != null) params.putString("cause", cause)
      emitter?.invoke("onPlaybackLost", params)
    }

    /**
     * The car owns playback but has no book to act on, and something (a load, a
     * play) just asked it to. Only JS knows which book the listener is on and
     * where they are in it, so it answers with loadCarBook.
     *
     * Sibling of emitPlaybackLost, and deliberately shaped the same way: neither
     * is an error, both are "the player you are talking to is empty - rebuild it
     * from the store" so the tap the listener made turns into audio.
     */
    fun emitCarNeedsBook() {
      emitter?.invoke("onCarNeedsBook", Arguments.createMap())
    }

    /** No car is attached right now. Sent in answer to syncCarState only, so JS
     *  can correct a carActive that got stuck true (see syncCarState). This is
     *  deliberately NOT onCarActive(false): that means "the car handed back" and
     *  carries a pause + re-resolve, which is wrong for a runtime that simply
     *  believed the wrong thing. */
    fun emitCarAbsent() {
      emitter?.invoke("onCarAbsent", Arguments.createMap())
    }

    /** The book JS handed over could not be resolved (no session, dead network,
     *  not downloaded), so the car player is still empty and JS's "the car has
     *  this" marker is wrong. */
    fun emitCarLoadFailed() {
      emitter?.invoke("onCarLoadFailed", Arguments.createMap())
    }

    /**
     * One line of the car player's own story for the JS trail: who connected,
     * which hardware button arrived, and WHY the player started or stopped
     * (a tap, lost audio focus, the route going away). Those decisions are made
     * inside the service, so a report of "the car switched to the radio" could
     * not say whether anything reached us at all (HS-MOBILEAPP-42/43).
     * Never carries anything but names and numbers.
     */
    fun emitCarTrace(message: String) {
      val map = Arguments.createMap().apply { putString("message", message) }
      emitter?.invoke("onCarTrace", map)
    }

    /**
     * The phone player is waiting for the server to finish preparing the part
     * of the book it needs (see partFailureOf). Not a failure: JS keeps the play
     * intent, shows the wait, and leaves recovery alone while it lasts.
     */
    fun emitPartWait(waiting: Boolean, retryAfterSec: Long) {
      val map = Arguments.createMap().apply {
        putBoolean("waiting", waiting)
        putDouble("retryAfterSec", retryAfterSec.toDouble())
      }
      emitter?.invoke("onPartWait", map)
    }

    /**
     * What the service actually saw when it built a browse node.
     *
     * "Android Auto says no items" is decided entirely inside the service, out of
     * reach of the JS breadcrumb trail that ships with a feedback report - so the
     * one question that matters (did the car have a session, and how many items
     * did it produce) could only be answered from Logcat, which a driver cannot
     * capture. This puts it in the trail. Booleans and counts only, never the
     * token.
     */
    fun emitCarBrowse(parentId: String, count: Int, hasServer: Boolean, hasToken: Boolean, offline: Boolean, downloads: Int) {
      val map = Arguments.createMap()
      map.putString("parentId", parentId)
      map.putInt("count", count)
      map.putBoolean("hasServer", hasServer)
      map.putBoolean("hasToken", hasToken)
      map.putBoolean("offline", offline)
      map.putInt("downloads", downloads)
      emitter?.invoke("onCarBrowse", map)
    }
  }
}

/**
 * Whether a playback failure is worth retrying by reloading the track.
 *
 * True for transport-level faults: the bytes stopped arriving, but the media
 * itself is fine, so re-preparing from the current position generally works.
 * That covers the common real-world cause - a streamed book whose connection
 * died mid-chapter (server restart, expired token, tunnel/dead-zone) - which
 * otherwise just stops the audio for good.
 *
 * False for content faults (malformed container, unsupported codec, bad
 * manifest). Those are deterministic: a reload reproduces them exactly, so
 * retrying only spins.
 *
 * Shared by both services so the phone and the car agree on what is worth
 * retrying.
 */
fun isRecoverableSourceError(error: androidx.media3.common.PlaybackException): Boolean =
  when (error.errorCode) {
    androidx.media3.common.PlaybackException.ERROR_CODE_IO_UNSPECIFIED,
    androidx.media3.common.PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED,
    androidx.media3.common.PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT,
    androidx.media3.common.PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS,
    androidx.media3.common.PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE,
    androidx.media3.common.PlaybackException.ERROR_CODE_IO_NO_PERMISSION,
    androidx.media3.common.PlaybackException.ERROR_CODE_IO_CLEARTEXT_NOT_PERMITTED,
    androidx.media3.common.PlaybackException.ERROR_CODE_TIMEOUT -> true
    else -> false
  }

/** The phone lost its connection, or could not reach the server, mid-stream. */
fun isNetworkDrop(error: androidx.media3.common.PlaybackException): Boolean =
  error.errorCode == androidx.media3.common.PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED ||
    error.errorCode == androidx.media3.common.PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT

/** The innermost cause, as `ClassName: message`, cut to 200 characters. */
fun rootCauseOf(error: Throwable): String {
  var cause: Throwable = error
  while (cause.cause != null && cause.cause !== cause) cause = cause.cause!!
  return "${cause.javaClass.simpleName}: ${cause.message ?: ""}".take(200)
}

/** Whether opening the media ran the app out of memory somewhere down the chain. */
fun ranOutOfMemory(error: Throwable): Boolean {
  var cause: Throwable? = error
  while (cause != null) {
    if (cause is OutOfMemoryError) return true
    cause = if (cause.cause === cause) null else cause.cause
  }
  return false
}

/**
 * A local file that is gone, unreadable, or not what the index claims.
 *
 * Deliberately NOT part of isRecoverableSourceError: reloading cannot conjure
 * the file back, and the reload path proves it by failing again in milliseconds.
 * But it must still reach JS, because the remedy is specific and only JS can
 * offer it - drop the broken download and stream (or re-download) instead.
 */
fun isMissingLocalFile(error: androidx.media3.common.PlaybackException): Boolean =
  when (error.errorCode) {
    androidx.media3.common.PlaybackException.ERROR_CODE_IO_FILE_NOT_FOUND,
    androidx.media3.common.PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED,
    androidx.media3.common.PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED -> true
    else -> false
  }

// ---- HearthShelf server parts (shared by the phone and car players) ----
//
// A huge single-file book is served by the HearthShelf server as small .m4a
// parts (/hs/parts/<itemId>/<index>). A part that is not cached yet is cut on
// demand, and the server holds the request open until it is ready - for a
// four-hour part that is a 41 MB index read plus ~210 MB copied, far past
// Media3's 8 second read timeout. So part urls get a long read timeout, a part
// still being prepared (503 part_not_ready, or a read that timed out waiting)
// is waited out rather than treated as a failure, and a part the server cannot
// make at all sends the player back to the book's own file.

/** Whether a uri is a HearthShelf server part. */
fun isPartUri(uri: android.net.Uri?): Boolean = uri?.path?.contains("/hs/parts/") == true

/** How long to wait for a part being prepared before giving up on it (ms). The
 *  server itself gives up after 15 minutes. */
const val PART_READ_TIMEOUT_MS = 120_000

/**
 * What went wrong fetching a server part, when a playback error was that.
 *  - notReady: still being prepared; retry after `retryAfterSec`.
 *  - failed: the server cannot provide it (409 parts_not_needed, 404, 5xx other
 *    than 503); play the book's own file instead.
 */
data class PartFailure(val notReady: Boolean, val status: Int, val retryAfterSec: Long)

fun partFailureOf(error: Throwable): PartFailure? {
  var c: Throwable? = error
  while (c != null) {
    if (c is androidx.media3.datasource.HttpDataSource.HttpDataSourceException && isPartUri(c.dataSpec.uri)) {
      if (c is androidx.media3.datasource.HttpDataSource.InvalidResponseCodeException) {
        val code = c.responseCode
        return when {
          code == 503 -> PartFailure(true, code, retryAfterOf(c.headerFields))
          // An expired token is not a parts problem; the normal reload fetches a
          // fresh one.
          code == 401 || code == 403 -> null
          else -> PartFailure(false, code, 0)
        }
      }
      // No status at all: the read timed out while the server was still making
      // the part.
      if (c.cause is java.net.SocketTimeoutException) return PartFailure(true, -1, 5)
      return null
    }
    c = if (c.cause === c) null else c.cause
  }
  return null
}

private fun retryAfterOf(headers: Map<String, List<String>>): Long {
  val raw = headers.entries.firstOrNull { it.key.equals("Retry-After", ignoreCase = true) }
    ?.value?.firstOrNull()
  return raw?.trim()?.toLongOrNull()?.coerceIn(1, 300) ?: 30
}

/**
 * Media source factory for both players: the stock one, except that server
 * part urls use a long read timeout (see PART_READ_TIMEOUT_MS). Everything else
 * keeps Media3's defaults, so a dead connection on an ordinary stream is still
 * noticed quickly.
 */
fun partsAwareMediaSourceFactory(context: Context): androidx.media3.exoplayer.source.MediaSource.Factory {
  val normal = androidx.media3.datasource.DefaultHttpDataSource.Factory()
  val slow = androidx.media3.datasource.DefaultHttpDataSource.Factory()
    .setReadTimeoutMs(PART_READ_TIMEOUT_MS)
  val http = androidx.media3.datasource.DataSource.Factory {
    PartsAwareHttpDataSource(normal.createDataSource(), slow.createDataSource())
  }
  return androidx.media3.exoplayer.source.DefaultMediaSourceFactory(
    androidx.media3.datasource.DefaultDataSource.Factory(context, http)
  )
}

/** An http data source that picks the long-timeout one for part urls. */
class PartsAwareHttpDataSource(
  private val normal: androidx.media3.datasource.DataSource,
  private val slow: androidx.media3.datasource.DataSource,
) : androidx.media3.datasource.DataSource {
  private var current: androidx.media3.datasource.DataSource? = null

  override fun addTransferListener(transferListener: androidx.media3.datasource.TransferListener) {
    normal.addTransferListener(transferListener)
    slow.addTransferListener(transferListener)
  }

  override fun open(dataSpec: androidx.media3.datasource.DataSpec): Long {
    val ds = if (isPartUri(dataSpec.uri)) slow else normal
    current = ds
    return ds.open(dataSpec)
  }

  override fun read(buffer: ByteArray, offset: Int, length: Int): Int =
    (current ?: throw java.io.IOException("read before open")).read(buffer, offset, length)

  override fun getUri(): android.net.Uri? = current?.uri

  override fun getResponseHeaders(): Map<String, List<String>> =
    current?.responseHeaders ?: emptyMap()

  override fun close() {
    try {
      current?.close()
    } finally {
      current = null
    }
  }
}

@Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
class HearthShelfAutoPackage : ReactPackage {
  override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> =
    listOf(HearthShelfAutoModule(reactContext))

  override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> =
    emptyList()
}
