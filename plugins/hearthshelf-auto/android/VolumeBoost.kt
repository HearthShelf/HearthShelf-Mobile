package com.hearthshelf.mobile

import android.content.SharedPreferences
import android.media.audiofx.LoudnessEnhancer
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.media3.common.C
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer

/**
 * Volume boost for quietly mastered audiobooks: a LoudnessEnhancer on each
 * player's audio session, shared by the phone player and the car player.
 *
 * The gain is set from JS (the "Volume boost" setting) and saved, so the car
 * service, which can start with no JS running, still plays at the listener's
 * boost. All enhancer work happens on the main thread, where the players live.
 */
object VolumeBoost {
  private const val TAG = "HSVolumeBoost"
  const val PREF_KEY = "volume_boost_mb"
  /** Highest gain offered, in millibels (+15 dB). Above this speech distorts. */
  private const val MAX_MB = 1500

  private val main = Handler(Looper.getMainLooper())

  @Volatile private var gainMb = 0
  @Volatile private var loaded = false

  private class Attached(val player: ExoPlayer, var sessionId: Int, var fx: LoudnessEnhancer?)
  private val attached = mutableListOf<Attached>()

  /** Set the boost in dB (0 = off) and save it for the car service. */
  fun setGainDb(db: Double, prefs: SharedPreferences?) {
    val mb = (db * 100).toInt().coerceIn(0, MAX_MB)
    gainMb = mb
    loaded = true
    prefs?.edit()?.putInt(PREF_KEY, mb)?.apply()
    main.post { attached.forEach { apply(it) } }
  }

  /** Read the saved gain. Call off the main thread (first prefs read hits disk). */
  fun loadFrom(prefs: SharedPreferences) {
    if (loaded) return
    gainMb = prefs.getInt(PREF_KEY, 0).coerceIn(0, MAX_MB)
    loaded = true
    main.post { attached.forEach { apply(it) } }
  }

  /** Start boosting [player]. Call on the main thread right after building it. */
  fun attach(player: ExoPlayer) {
    val entry = Attached(player, player.audioSessionId, null)
    attached.add(entry)
    player.addListener(object : Player.Listener {
      override fun onAudioSessionIdChanged(audioSessionId: Int) {
        entry.sessionId = audioSessionId
        entry.fx?.release()
        entry.fx = null
        apply(entry)
      }
    })
    apply(entry)
  }

  /** Stop boosting [player]. Call before releasing it. */
  fun detach(player: ExoPlayer) {
    val it = attached.iterator()
    while (it.hasNext()) {
      val e = it.next()
      if (e.player === player) {
        e.fx?.release()
        it.remove()
      }
    }
  }

  private fun apply(e: Attached) {
    val mb = gainMb
    if (mb <= 0) {
      e.fx?.enabled = false
      return
    }
    if (e.sessionId == C.AUDIO_SESSION_ID_UNSET) return
    try {
      val fx = e.fx ?: LoudnessEnhancer(e.sessionId).also { e.fx = it }
      fx.setTargetGain(mb)
      fx.enabled = true
    } catch (t: Throwable) {
      // Some devices refuse audio effects (or the session went away). Playing
      // unboosted is the right fallback.
      Log.w(TAG, "loudness enhancer unavailable: ${t.message}")
      e.fx = null
    }
  }
}
