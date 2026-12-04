/**
 * Expo config plugin: makes the Android build installable and launchable on
 * Android TV / Google TV (NVIDIA SHIELD, Chromecast with Google TV) without a
 * separate TV build.
 *
 * It:
 *  1. marks every hardware feature a TV lacks as NOT required. Play filters an
 *     app out of a TV's store when any implied feature is required - and several
 *     are implied silently: a touchscreen (always), the camera (by the CAMERA
 *     permission the QR scanner adds), and portrait screens (by the app's
 *     portrait lock). One missing line here and the app simply does not show up.
 *  2. adds LEANBACK_LAUNCHER to the main activity, so the app appears in the TV
 *     launcher's app row at all, plus the 320x180 banner the launcher shows.
 *  3. turns the portrait lock into landscape on a TV, at runtime. TVs are
 *     landscape-only; a portrait-locked activity there is drawn in a letterboxed
 *     sliver or rotated sideways. Phones keep the portrait lock exactly as
 *     before (app.config.js `orientation: 'portrait'`), because the orientation
 *     is only overridden when the UI mode says television.
 *
 * Sign-in on a TV is the QR code flow (src/auth/PhoneSignInPanel.tsx): Google's
 * account picker and the browser tab social sign-in relies on are usually absent
 * on TVs, and typing an email with a remote is miserable.
 */
const {
  withAndroidManifest,
  withDangerousMod,
  withMainActivity,
  AndroidConfig,
} = require('expo/config-plugins')
const fs = require('fs')
const path = require('path')

const NOT_REQUIRED = [
  'android.software.leanback',
  'android.hardware.touchscreen',
  'android.hardware.faketouch',
  'android.hardware.camera',
  'android.hardware.camera.autofocus',
  'android.hardware.screen.portrait',
  'android.hardware.microphone',
  'android.hardware.sensor.accelerometer',
  'android.hardware.location',
  'android.hardware.location.gps',
  'android.hardware.location.network',
  'android.hardware.wifi',
  'android.hardware.telephony',
]

function withTvManifest(config) {
  return withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults.manifest
    manifest['uses-feature'] = manifest['uses-feature'] || []
    for (const name of NOT_REQUIRED) {
      const existing = manifest['uses-feature'].find((f) => f.$ && f.$['android:name'] === name)
      if (existing) existing.$['android:required'] = 'false'
      else
        manifest['uses-feature'].push({ $: { 'android:name': name, 'android:required': 'false' } })
    }

    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(cfg.modResults)
    app.$['android:banner'] = '@drawable/tv_banner'

    const main = AndroidConfig.Manifest.getMainActivityOrThrow(cfg.modResults)
    const launcher = (main['intent-filter'] || []).find((f) =>
      (f.category || []).some((c) => c.$['android:name'] === 'android.intent.category.LAUNCHER'),
    )
    if (launcher) {
      const has = launcher.category.some(
        (c) => c.$['android:name'] === 'android.intent.category.LEANBACK_LAUNCHER',
      )
      if (!has) {
        launcher.category.push({
          $: { 'android:name': 'android.intent.category.LEANBACK_LAUNCHER' },
        })
      }
    }
    return cfg
  })
}

function withTvBanner(config) {
  return withDangerousMod(config, [
    'android',
    async (cfg) => {
      const res = path.join(cfg.modRequest.platformProjectRoot, 'app', 'src', 'main', 'res')
      for (const density of ['xhdpi', 'xxxhdpi']) {
        const dir = path.join(res, `drawable-${density}`)
        fs.mkdirSync(dir, { recursive: true })
        fs.copyFileSync(
          path.join(__dirname, `tv_banner_${density}.png`),
          path.join(dir, 'tv_banner.png'),
        )
      }
      return cfg
    },
  ])
}

const MARKER = '// hearthshelf-tv: landscape on TV'
const ORIENTATION_KOTLIN = `${MARKER}
    val uiMode = getSystemService(android.content.Context.UI_MODE_SERVICE) as android.app.UiModeManager
    if (uiMode.currentModeType == android.content.res.Configuration.UI_MODE_TYPE_TELEVISION) {
      requestedOrientation = android.content.pm.ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
    }
    `

function withTvOrientation(config) {
  return withMainActivity(config, (cfg) => {
    let src = cfg.modResults.contents
    if (cfg.modResults.language !== 'kt') {
      throw new Error('hearthshelf-tv: expected a Kotlin MainActivity')
    }
    if (!src.includes(MARKER)) {
      // Before super.onCreate, so the activity is created landscape rather than
      // created portrait and then recreated.
      const at = src.indexOf('super.onCreate(')
      if (at < 0) throw new Error('hearthshelf-tv: MainActivity has no super.onCreate call')
      src = src.slice(0, at) + ORIENTATION_KOTLIN + src.slice(at)
    }
    cfg.modResults.contents = src
    return cfg
  })
}

module.exports = function withHearthShelfTv(config) {
  config = withTvManifest(config)
  config = withTvBanner(config)
  config = withTvOrientation(config)
  return config
}
