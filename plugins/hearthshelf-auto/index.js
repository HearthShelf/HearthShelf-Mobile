/**
 * Expo config plugin: wires the native Android Auto (MediaLibraryService) car
 * surface into the generated android/ project so it survives `expo prebuild`.
 *
 * It:
 *  1. copies the Kotlin service + bridge module into the app package,
 *  2. declares the MediaLibraryService in AndroidManifest with category.MEDIA
 *     (so Android Auto lists HearthShelf as a media app),
 *  3. adds the media3 + guava deps the service needs,
 *  4. registers the Expo native module package.
 */
const {
  withAndroidManifest,
  withAppBuildGradle,
  withMainApplication,
  withDangerousMod,
  AndroidConfig,
} = require('expo/config-plugins')
const fs = require('fs')
const path = require('path')

const PKG = 'com.hearthshelf.mobile'
const SERVICE = `${PKG}.HearthShelfAutoService`
const PLAYER_SERVICE = `${PKG}.HearthShelfPlayerService`

function copyKotlin(config) {
  return withDangerousMod(config, [
    'android',
    async (cfg) => {
      const src = path.join(cfg.modRequest.projectRoot, 'plugins', 'hearthshelf-auto', 'android')
      const dest = path.join(
        cfg.modRequest.platformProjectRoot,
        'app',
        'src',
        'main',
        'java',
        ...PKG.split('.'),
      )
      fs.mkdirSync(dest, { recursive: true })
      for (const f of [
        'HearthShelfAutoService.kt',
        'HearthShelfAutoModule.kt',
        'HearthShelfPlayerService.kt',
        // Handles club note-pop voice/text replies (Phase 7).
        'NoteReplyReceiver.kt',
        // Home-screen widget: resume the current book from the launcher.
        'HearthShelfWidgetProvider.kt',
        // Loudness boost shared by the phone and car players.
        'VolumeBoost.kt',
      ]) {
        fs.copyFileSync(path.join(src, f), path.join(dest, f))
      }
      // The automotive_app_desc declares HearthShelf to Android Auto as MEDIA.
      const resXml = path.join(
        cfg.modRequest.platformProjectRoot,
        'app',
        'src',
        'main',
        'res',
        'xml',
      )
      fs.mkdirSync(resXml, { recursive: true })
      fs.copyFileSync(
        path.join(src, 'automotive_app_desc.xml'),
        path.join(resXml, 'automotive_app_desc.xml'),
      )
      // Declares the widget's sizing, resize modes and initial layout.
      fs.copyFileSync(path.join(src, 'hs_widget_info.xml'), path.join(resXml, 'hs_widget_info.xml'))

      // Widget layouts. RemoteViews needs real XML layouts - there is no React in
      // the launcher process - so these ship as resources like the drawables.
      const layoutSrc = path.join(src, 'res', 'layout')
      const layoutDest = path.join(
        cfg.modRequest.platformProjectRoot,
        'app',
        'src',
        'main',
        'res',
        'layout',
      )
      fs.mkdirSync(layoutDest, { recursive: true })
      for (const f of fs.readdirSync(layoutSrc)) {
        fs.copyFileSync(path.join(layoutSrc, f), path.join(layoutDest, f))
      }

      // Custom media-control vector icons (circular skip / chapter / play /
      // pause) referenced by the MediaSession command layout.
      const drawSrc = path.join(src, 'res', 'drawable')
      const drawDest = path.join(
        cfg.modRequest.platformProjectRoot,
        'app',
        'src',
        'main',
        'res',
        'drawable',
      )
      fs.mkdirSync(drawDest, { recursive: true })
      for (const f of fs.readdirSync(drawSrc)) {
        fs.copyFileSync(path.join(drawSrc, f), path.join(drawDest, f))
      }

      // Sleep-timer warning beeps (raw WAV) the player service plays via SoundPool
      // on the media stream so they mix over the book without ducking it.
      const rawSrc = path.join(src, 'res', 'raw')
      const rawDest = path.join(
        cfg.modRequest.platformProjectRoot,
        'app',
        'src',
        'main',
        'res',
        'raw',
      )
      fs.mkdirSync(rawDest, { recursive: true })
      for (const f of fs.readdirSync(rawSrc)) {
        fs.copyFileSync(path.join(rawSrc, f), path.join(rawDest, f))
      }
      return cfg
    },
  ])
}

function addManifestService(config) {
  return withAndroidManifest(config, (cfg) => {
    // Foreground media-playback permissions for our own MediaSessionService
    // (self-sufficient - we no longer rely on react-native-video's notification).
    const manifest = cfg.modResults.manifest
    manifest['uses-permission'] = manifest['uses-permission'] || []
    for (const perm of [
      'android.permission.FOREGROUND_SERVICE',
      'android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK',
      // Android 13+ requires this to post the media notification at all.
      'android.permission.POST_NOTIFICATIONS',
      // The car service checks for a validated network before it fires off browse
      // requests, so an offline car goes straight to the downloaded books instead
      // of sitting through a connect timeout per request.
      'android.permission.ACCESS_NETWORK_STATE',
    ]) {
      const has = manifest['uses-permission'].find((p) => p.$ && p.$['android:name'] === perm)
      if (!has) manifest['uses-permission'].push({ $: { 'android:name': perm } })
    }

    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(cfg.modResults)
    // Media3 reads an MP4's whole sample table into memory before playing:
    // about 24 bytes per AAC frame, so roughly 3.7 MB per hour of audio. A
    // 70-hour single-file .m4b needs ~260 MB for that table alone, past the
    // standard 256 MB app heap, and failed to open with an OutOfMemoryError
    // in BoxParser.parseStbl that Media3 surfaces as ERROR_CODE_IO_UNSPECIFIED
    // (HS-MOBILEAPP-44 / -4). largeHeap raises the ceiling (512 MB on a Pixel
    // 10 Pro XL), the same choice the official audiobookshelf-app makes.
    app.$['android:largeHeap'] = 'true'
    app.service = app.service || []
    const already = app.service.find((s) => s.$ && s.$['android:name'] === SERVICE)
    if (!already) {
      app.service.push({
        $: {
          'android:name': SERVICE,
          'android:exported': 'true',
          'android:foregroundServiceType': 'mediaPlayback',
        },
        'intent-filter': [
          {
            action: [
              { $: { 'android:name': 'androidx.media3.session.MediaLibraryService' } },
              { $: { 'android:name': 'androidx.media3.session.MediaSessionService' } },
              { $: { 'android:name': 'android.media.browse.MediaBrowserService' } },
            ],
          },
        ],
      })
    }

    // The phone media engine: a MediaSessionService that owns the ExoPlayer +
    // notification (chapter-relative progress + custom skip icons).
    const hasPlayer = app.service.find((s) => s.$ && s.$['android:name'] === PLAYER_SERVICE)
    if (!hasPlayer) {
      app.service.push({
        $: {
          'android:name': PLAYER_SERVICE,
          'android:exported': 'true',
          'android:foregroundServiceType': 'mediaPlayback',
        },
        'intent-filter': [
          {
            action: [{ $: { 'android:name': 'androidx.media3.session.MediaSessionService' } }],
          },
        ],
      })
    }

    // Club note-pop reply receiver (Phase 7): the RemoteInput reply PendingIntent
    // targets this. Not exported - only our own notification action fires it.
    const RECEIVER = `${PKG}.NoteReplyReceiver`
    app.receiver = app.receiver || []
    const hasReceiver = app.receiver.find((r) => r.$ && r.$['android:name'] === RECEIVER)
    if (!hasReceiver) {
      app.receiver.push({
        $: {
          'android:name': RECEIVER,
          'android:exported': 'false',
        },
        'intent-filter': [
          {
            action: [{ $: { 'android:name': 'com.hearthshelf.NOTE_REPLY' } }],
          },
        ],
      })
    }

    // The home-screen widget. Exported because the LAUNCHER binds it, and its
    // APPWIDGET_UPDATE filter is what makes it appear in the widget picker at
    // all. The provider meta-data points at the sizing descriptor.
    const WIDGET = `${PKG}.HearthShelfWidgetProvider`
    const hasWidget = app.receiver.find((r) => r.$ && r.$['android:name'] === WIDGET)
    if (!hasWidget) {
      app.receiver.push({
        $: {
          'android:name': WIDGET,
          'android:exported': 'true',
        },
        'intent-filter': [
          {
            action: [
              { $: { 'android:name': 'android.appwidget.action.APPWIDGET_UPDATE' } },
              // Our own transport taps come back through the same receiver.
              { $: { 'android:name': 'com.hearthshelf.WIDGET_PLAY_PAUSE' } },
              { $: { 'android:name': 'com.hearthshelf.WIDGET_BACK' } },
              { $: { 'android:name': 'com.hearthshelf.WIDGET_FORWARD' } },
            ],
          },
        ],
        'meta-data': [
          {
            $: {
              'android:name': 'android.appwidget.provider',
              'android:resource': '@xml/hs_widget_info',
            },
          },
        ],
      })
    }

    // The car.application meta-data + automotive_app_desc is what makes Android
    // Auto actually LIST the app (a discoverable MediaBrowserService alone is not
    // enough). Without it the app never appears in the AA launcher.
    app['meta-data'] = app['meta-data'] || []
    const hasCarMeta = app['meta-data'].find(
      (m) => m.$ && m.$['android:name'] === 'com.google.android.gms.car.application',
    )
    if (!hasCarMeta) {
      app['meta-data'].push({
        $: {
          'android:name': 'com.google.android.gms.car.application',
          'android:resource': '@xml/automotive_app_desc',
        },
      })
    }
    return cfg
  })
}

function addGradleDeps(config) {
  return withAppBuildGradle(config, (cfg) => {
    if (cfg.modResults.contents.includes('androidx.media3:media3-session')) return cfg
    const dep = `
dependencies {
    implementation "androidx.media3:media3-session:1.10.1"
    implementation "androidx.media3:media3-exoplayer:1.10.1"
    implementation "com.google.guava:guava:33.3.1-android"
    // NotificationCompat.MessagingStyle + RemoteInput + Person for club note-pop
    // notifications (Phase 7); media3 pulls core transitively but pin it explicitly.
    implementation "androidx.core:core-ktx:1.13.1"
}
// Force a single media3 across the app + react-native-video, so the car custom
// layout slot API (media3 1.5+) is available and there's no classpath split.
configurations.all {
    resolutionStrategy {
        eachDependency { details ->
            if (details.requested.group == 'androidx.media3') {
                details.useVersion '1.10.1'
            }
        }
    }
}
`
    cfg.modResults.contents += dep
    return cfg
  })
}

function registerPackage(config) {
  return withMainApplication(config, (cfg) => {
    let src = cfg.modResults.contents
    if (src.includes('HearthShelfAutoPackage()')) return cfg
    // Inject into the `packages.apply { ... }` block where the template leaves
    // a hint comment for custom packages.
    src = src.replace(
      /(PackageList\(this\)\.packages\.apply\s*\{)/,
      `$1\n          add(HearthShelfAutoPackage())`,
    )
    cfg.modResults.contents = src
    return cfg
  })
}

module.exports = function withHearthShelfAuto(config) {
  config = copyKotlin(config)
  config = addManifestService(config)
  config = addGradleDeps(config)
  config = registerPackage(config)
  return config
}
