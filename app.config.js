// Single source of truth for Expo config (app.json was folded in here).
//
// Using app.config.js lets us:
//  - enable tsconfig "paths" (@/* -> ./src/*) resolution in Metro,
//  - surface public build-time config into expo-constants `extra` so
//    src/lib/config.ts can read it from both process.env (EXPO_PUBLIC_*)
//    and Constants.expoConfig.extra,
//  - stamp the CI run number as the Android versionCode.
//
// New Architecture is the only architecture on SDK 57, so there is no
// `newArchEnabled` field - it is always on.

const fs = require('fs')
const path = require('path')

// All values here are PUBLIC by design (see .env.example). The Google client
// SECRET is never here - it lives only in the Clerk dashboard.
// EAS project id for the HearthShelf org project. Public identifier (safe to
// commit); an env var overrides it if you ever point at a different project.
const EAS_PROJECT_ID =
  process.env.EXPO_PUBLIC_EAS_PROJECT_ID || '90f5f764-46e9-4caa-aa2a-dc5b78be191c'

// Public client identifiers, committed as defaults so EVERY build path bakes
// them - local deploy.ps1, the APK workflow, and the release workflow. None of
// these reach CI via .env (it's gitignored), and they are PUBLIC by design: an
// OAuth *client ID* and a Clerk *publishable* key are meant to ship in the app
// bundle. The Google client SECRET is never here - it lives only in the Clerk
// dashboard. An env var still overrides each one (e.g. to point a dev build at a
// different Clerk instance). Without these baked in, NATIVE_GOOGLE_ENABLED was
// false in every shipped build, so all users fell back to browser-tab Google.
const CONTROL_PLANE_URL = process.env.EXPO_PUBLIC_CONTROL_PLANE_URL || 'https://api.hearthshelf.com'
const CLERK_PUBLISHABLE_KEY =
  process.env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY || 'pk_live_Y2xlcmsuaGVhcnRoc2hlbGYuY29tJA'
const GOOGLE_WEB_CLIENT_ID =
  process.env.EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID ||
  '177026646968-b8rc4r5gf2u4tc9vde7tpjiii8gbdpfs.apps.googleusercontent.com'
const GOOGLE_ANDROID_CLIENT_ID =
  process.env.EXPO_PUBLIC_CLERK_GOOGLE_ANDROID_CLIENT_ID ||
  '177026646968-r13c46b7ia9dgvsbjoq8c7aom9137ust.apps.googleusercontent.com'
const GOOGLE_IOS_CLIENT_ID =
  process.env.EXPO_PUBLIC_CLERK_GOOGLE_IOS_CLIENT_ID ||
  '177026646968-rprkhf1i7dbdcfqgf717dgp0d7g06f4l.apps.googleusercontent.com'
const GOOGLE_IOS_URL_SCHEME =
  process.env.EXPO_PUBLIC_CLERK_GOOGLE_IOS_URL_SCHEME ||
  'com.googleusercontent.apps.177026646968-rprkhf1i7dbdcfqgf717dgp0d7g06f4l'

// Android FCM credentials (google-services.json), needed for Expo push tokens to
// mint at all. Unlike the public ids above this file is NOT committed - it is
// gitignored - so it cannot simply be baked as a default. It has to reach a
// build one of two ways:
//   1. GOOGLE_SERVICES_JSON - a path, or (on EAS) a file-type environment
//      variable, which EAS materializes on disk and exposes as that path. This
//      is how CI and every release build must get it.
//   2. ./google-services.json sitting in the repo root - the local dev case.
// Anything else means the build ships with no FCM sender, no push token ever
// mints, and every push-delivered notification is dropped in silence while the
// in-app tray and email keep working. That combination is precisely what hid
// this for a full release cycle, so a missing file WARNS here rather than
// failing quietly at runtime. See docs/push-setup.md.
function resolveGoogleServices() {
  const fromEnv = process.env.GOOGLE_SERVICES_JSON
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv
  if (fromEnv) {
    console.warn(
      `[hearthshelf] GOOGLE_SERVICES_JSON is set to "${fromEnv}" but no file is there. Android push is DISABLED for this build.`,
    )
  }
  const local = path.join(__dirname, 'google-services.json')
  if (fs.existsSync(local)) return local
  console.warn(
    '[hearthshelf] No google-services.json (checked GOOGLE_SERVICES_JSON and the repo root). Android push notifications are DISABLED for this build: no FCM sender means no push token mints, so replies, reactions and mentions will never reach the phone. See docs/push-setup.md.',
  )
  return null
}
const GOOGLE_SERVICES_FILE = resolveGoogleServices()

// Sentry DSN. PUBLIC by design (it only permits writing events, and ships in
// every client bundle) - so it's a committed default like the keys above, NOT an
// .env value. A DSN that reaches only local builds is the same trap the Google
// client IDs fell into: CI has no .env, so every shipped build would silently
// report nothing. The auth token used to UPLOAD source maps is the real secret
// and stays out of the repo (.env.local locally, CI secret in Actions + EAS).
//
// HEARTHSHELF_DISABLE_SENTRY bakes an EMPTY DSN, which turns Sentry off entirely
// in the built app (see src/lib/config.ts). It exists for the iOS Launch Check
// workflow: that throwaway RELEASE simulator build boots on a cold CI simulator,
// self-reports its slow cold start as an "App Hang", and - because its symbols
// are never uploaded (SENTRY_DISABLE_AUTO_UPLOAD) - lands in production Sentry as
// an unsymbolicated, mislabeled noise event. Setting an empty EXPO_PUBLIC_SENTRY_DSN
// can't do this alone: the `||` below would fall back to the baked default.
const SENTRY_DSN = process.env.HEARTHSHELF_DISABLE_SENTRY
  ? ''
  : process.env.EXPO_PUBLIC_SENTRY_DSN ||
    'https://de02a3cd2a5b81852eaabf7bf0a34459@o4511760230907904.ingest.us.sentry.io/4511924430110720'

const extra = {
  EXPO_PUBLIC_CONTROL_PLANE_URL: CONTROL_PLANE_URL,
  EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: CLERK_PUBLISHABLE_KEY,
  EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID: GOOGLE_WEB_CLIENT_ID,
  EXPO_PUBLIC_CLERK_GOOGLE_ANDROID_CLIENT_ID: GOOGLE_ANDROID_CLIENT_ID,
  EXPO_PUBLIC_CLERK_GOOGLE_IOS_CLIENT_ID: GOOGLE_IOS_CLIENT_ID,
  EXPO_PUBLIC_CLERK_GOOGLE_IOS_URL_SCHEME: GOOGLE_IOS_URL_SCHEME,
  // Expo push (release notifications). The EAS project id is PUBLIC (not a
  // secret), so it's hardcoded here per Expo's dynamic-config guidance - that
  // also lets the `eas` CLI resolve it without trying (and failing) to write to
  // this dynamic config. An env var can still override it for a different
  // project. Delivery additionally needs FCM credentials on the build (see
  // docs/PUSH_SETUP.md); without them push just stays off and the in-app
  // countdown still works.
  EXPO_PUBLIC_EAS_PROJECT_ID: EAS_PROJECT_ID,
  EXPO_PUBLIC_SENTRY_DSN: SENTRY_DSN,
  eas: { projectId: EAS_PROJECT_ID },
}

// The release tag is the single source of version truth. The tag-driven CD
// workflow exports EXPO_PUBLIC_APP_VERSION from the pushed tag (leading "v"
// stripped and the pre-release label normalized, e.g. v0.1.0-beta.1 ->
// 0.1.0-Beta1). runtimeVersion.policy is `appVersion`, so this value keys OTA
// compatibility: it MUST change on every native/store release, which a distinct
// release tag guarantees. Locally / off-tag it falls back to the static value
// below so `expo start` and debug builds keep working with no manual bump.
// 0.0.2: EAS previously published 0.0.1 up to build 12. The GitHub iOS pipeline
// stamps its run_number as the iOS buildNumber, which would collide with those
// EAS builds under 0.0.1 once run_number passes 12 (App Store Connect rejects a
// duplicate version+build). Bumping the fallback version gives the GitHub pipeline
// a clean build-number namespace. A release tag still overrides this.
const appVersion = process.env.EXPO_PUBLIC_APP_VERSION || '0.0.2'

// iOS CFBundleShortVersionString must be a plain dotted number (max 3 integers,
// no letters/suffix) or App Store Connect rejects the upload. A pre-release tag
// like v0.1.0-beta.1 normalizes to `0.1.0-Beta1` for the changelog/Play channel,
// but iOS needs just `0.1.0`. Strip any pre-release tail for the iOS marketing
// version; the "beta-ness" is expressed by the TestFlight track, not the string.
// (Android versionName and the OTA runtimeVersion keep the full appVersion.)
const iosMarketingVersion = appVersion.replace(/-.*$/, '')

// The full tag version (with any pre-release tail, e.g. 0.0.2-R2) for display in
// the app's More menu. It CANNOT be read back from Constants.expoConfig.version
// at runtime: on iOS that returns CFBundleShortVersionString, which is the plain
// iosMarketingVersion (Apple rejects a lettered marketing string), so the "-R2"
// is gone. Baking it into `extra` surfaces the true tag version on both platforms.
extra.fullVersion = appVersion

// CI stamps the run number as the Android versionCode (EXPO_ANDROID_VERSION_CODE)
// so every build is distinguishable on-device and strictly monotonic (Play's
// hard requirement). It is deliberately decoupled from the semver `version` -
// Play only needs versionCode to increase, not to encode the version.
//
// The offset clears versionCodes from earlier manual Android Studio uploads
// (the first internal release was code 6). Without it, a fresh workflow whose
// run_number is <= that would produce a code Play rejects with "existing users
// cannot upgrade". run_number + 10 stays strictly increasing and always wins.
// Locally / when unset, fall back to the static value below.
const VERSION_CODE_OFFSET = 10
const versionCode = process.env.EXPO_ANDROID_VERSION_CODE
  ? Number(process.env.EXPO_ANDROID_VERSION_CODE) + VERSION_CODE_OFFSET
  : 1

// iOS build numbers are strings in Expo/Apple tooling. GitHub Actions can stamp
// this with its run number; local builds fall back to the static value.
const iosBuildNumber = process.env.EXPO_IOS_BUILD_NUMBER || '1'

module.exports = {
  name: 'HearthShelf',
  slug: 'hearthshelf',
  owner: 'hearthshelf',
  version: appVersion,
  // Deliberate, not an oversight: there is no landscape layout yet, so locking
  // portrait is better than shipping a broken one. A foldable revamp is queued
  // ahead of landscape; until one of those lands, this stays. Note the knock-on:
  // a portrait-locked iOS app is ineligible for iPad Split View / Slide Over
  // regardless of supportsTablet below.
  orientation: 'portrait',
  icon: './assets/icon.png',
  scheme: 'hearthshelf',
  userInterfaceStyle: 'automatic',
  // EAS Update: JS/asset-only changes ship over-the-air (no build slot, no CI
  // minutes). runtimeVersion is tied to the app version - it MUST change on any
  // native change (new native dep, config-plugin/native config edit) so an OTA
  // bundle never lands on an incompatible binary. Bump `version` for those.
  runtimeVersion: { policy: 'appVersion' },
  updates: {
    url: 'https://u.expo.dev/90f5f764-46e9-4caa-aa2a-dc5b78be191c',
  },
  ios: {
    supportsTablet: true,
    bundleIdentifier: 'com.hearthshelf.mobile',
    // Plain dotted marketing version (pre-release tail stripped) - see
    // iosMarketingVersion above. App Store Connect rejects a suffixed
    // CFBundleShortVersionString.
    version: iosMarketingVersion,
    buildNumber: iosBuildNumber,
    // Universal Links: lets https://app.hearthshelf.com/invite open the app
    // directly (verified against the apple-app-site-association file hosted at
    // that domain's /.well-known/). Team ID HCU6KVPTDC + this bundle id make the
    // appID in that file. Invite links resolve in-app instead of the browser.
    //
    // `webcredentials` is what lets iOS offer and create THIS app's passkeys for
    // the domain, and it is a separate grant from applinks - having one says
    // nothing about the other. It must name the passkey Relying Party ID, which
    // is the apex `hearthshelf.com` (see PASSKEY_RP_ID in the auth service): a
    // passkey is bound to its RP ID for life, and iOS fetches the association
    // file from that exact domain, not from the app subdomain.
    associatedDomains: ['applinks:app.hearthshelf.com', 'webcredentials:hearthshelf.com'],
    // Adds the "Sign in with Apple" entitlement. Apple's native sheet refuses to
    // present without it, so native Apple sign-in silently falls back to the
    // browser flow when this is missing.
    usesAppleSignIn: true,
    infoPlist: {
      ITSAppUsesNonExemptEncryption: false,
      // audio: background playback; processing: offline-progress background flush
      // (expo-background-task also adds this during prebuild).
      UIBackgroundModes: ['audio', 'processing'],
      // Reversed-client-ID URL scheme for native Google sign-in on iOS. The
      // native flow redirects back to the app via this scheme; without it
      // registered here the redirect has nowhere to land and native Google
      // can't complete on iOS. (Android uses Credential Manager, no scheme
      // needed.) The google-signin config plugin writes this too - kept here
      // explicitly so the requirement is visible where the rest of iOS is.
      CFBundleURLTypes: [{ CFBundleURLSchemes: [GOOGLE_IOS_URL_SCHEME] }],
    },
  },
  android: {
    package: 'com.hearthshelf.mobile',
    versionCode,
    // FCM credentials for Expo push. Without a google-services.json the build
    // has no FCM sender, so no push token ever mints and EVERY push-delivered
    // notification is silently dropped - the in-app tray and email still work,
    // which is exactly what made this hard to spot. resolveGoogleServices()
    // warns loudly when that is about to happen.
    ...(GOOGLE_SERVICES_FILE ? { googleServicesFile: GOOGLE_SERVICES_FILE } : {}),
    adaptiveIcon: {
      backgroundColor: '#1B1A18',
      foregroundImage: './assets/android-icon-foreground.png',
      backgroundImage: './assets/android-icon-background.png',
      monochromeImage: './assets/android-icon-monochrome.png',
    },
    // App Links: verified https://app.hearthshelf.com/invite deep links open the
    // app directly. autoVerify makes Android check the assetlinks.json hosted at
    // that domain against this package's signing cert. Until the real signing
    // SHA-256 is in that file (see public/.well-known/assetlinks.json), the OS
    // still opens the link via the app chooser; verification just makes it
    // automatic and removes the "open with" prompt.
    intentFilters: [
      {
        action: 'VIEW',
        autoVerify: true,
        data: [
          { scheme: 'https', host: 'app.hearthshelf.com', pathPrefix: '/invite' },
          // A TV or browser's "sign in with your phone" QR code points here, so
          // scanning it with the system camera opens the approve screen in-app.
          { scheme: 'https', host: 'app.hearthshelf.com', pathPrefix: '/link' },
          // A shared book link. Tapping one in a message opens it in the app,
          // which is the point - the app can check the listener's OWN library and
          // jump straight into their copy, which the web page cannot do for a
          // self-hosted server it has no credentials for. Someone WITHOUT the app
          // installed is unaffected: the same URL stays a real web page, which is
          // what most recipients of a share link will see.
          { scheme: 'https', host: 'app.hearthshelf.com', pathPrefix: '/share' },
        ],
        category: ['BROWSABLE', 'DEFAULT'],
      },
    ],
    permissions: ['FOREGROUND_SERVICE', 'FOREGROUND_SERVICE_MEDIA_PLAYBACK', 'WAKE_LOCK'],
    // expo-sensors ships ACTIVITY_RECOGNITION for its Pedometer module, which we
    // don't use (only DeviceMotion for shake-to-extend). Play flags it under the
    // Health apps policy, so strip it from the merged manifest.
    blockedPermissions: ['android.permission.ACTIVITY_RECOGNITION'],
    predictiveBackGestureEnabled: false,
    // No Android backup. The app's storage holds live server credentials (the
    // ABS token the car/notification services read, cached sessions), and a
    // device or cloud backup would copy them off the phone. Everything here can
    // be restored by signing in again.
    allowBackup: false,
  },
  web: {
    favicon: './assets/favicon.png',
  },
  plugins: [
    [
      'expo-splash-screen',
      {
        image: './assets/splash-icon.png',
        backgroundColor: '#1B1A18',
        imageWidth: 200,
        dark: {
          image: './assets/splash-icon.png',
          backgroundColor: '#1B1A18',
        },
      },
    ],
    '@react-native-community/datetimepicker',
    [
      // Native Google sign-in (the OS account picker instead of a browser tab).
      // Android gets Credential Manager; iOS needs the reversed-client-ID URL
      // scheme registered, which is what this option writes.
      '@react-native-google-signin/google-signin',
      { iosUrlScheme: GOOGLE_IOS_URL_SCHEME },
    ],
    // Native "Sign in with Apple" sheet. Pairs with ios.usesAppleSignIn above.
    'expo-apple-authentication',
    [
      // Screenshot attachments on the feedback form. The plugin's job here is
      // the iOS usage string - the default copy is generic ("access your
      // photos"), and this states the actual, narrow reason. On Android 13+ the
      // system Photo Picker handles selection with no runtime permission at all.
      'expo-image-picker',
      {
        photosPermission:
          'HearthShelf uses this only to attach a screenshot you pick to a feedback report.',
      },
    ],
    [
      // Embed static font faces at build time with weight/style metadata so
      // fontWeight resolves natively on iOS and Android. Variable fonts crash
      // iOS CoreText at registration (expo-font FontUtils), so we ship static
      // Regular/Bold faces per family. Family names match src/ui/theme.ts.
      'expo-font',
      {
        // expo-font v57 takes different shapes per platform: iOS wants flat
        // string paths (it resolves fontWeight from each file's embedded weight
        // metadata), Android wants family objects that build the weight->file
        // XML mapping. Family names match src/ui/theme.ts.
        ios: {
          fonts: [
            './assets/fonts/Inter-Regular.ttf',
            './assets/fonts/Inter-Bold.ttf',
            './assets/fonts/GeistMono-Regular.ttf',
            './assets/fonts/GeistMono-Bold.ttf',
            './assets/fonts/LibreBaskerville-Regular.ttf',
            './assets/fonts/LibreBaskerville-Bold.ttf',
            './assets/fonts/LibreBaskerville-Italic.ttf',
          ],
        },
        android: {
          fonts: [
            {
              fontFamily: 'Inter 18pt',
              fontDefinitions: [
                { path: './assets/fonts/Inter-Regular.ttf', weight: 400 },
                { path: './assets/fonts/Inter-Bold.ttf', weight: 700 },
              ],
            },
            {
              fontFamily: 'Geist Mono',
              fontDefinitions: [
                { path: './assets/fonts/GeistMono-Regular.ttf', weight: 400 },
                { path: './assets/fonts/GeistMono-Bold.ttf', weight: 700 },
              ],
            },
            {
              fontFamily: 'Libre Baskerville',
              fontDefinitions: [
                { path: './assets/fonts/LibreBaskerville-Regular.ttf', weight: 400 },
                { path: './assets/fonts/LibreBaskerville-Bold.ttf', weight: 700 },
                {
                  path: './assets/fonts/LibreBaskerville-Italic.ttf',
                  weight: 400,
                  style: 'italic',
                },
              ],
            },
          ],
        },
      },
    ],
    'expo-notifications',
    'expo-secure-store',
    'expo-router',
    'expo-background-task',
    'expo-sqlite',
    // Plays the sleep-timer warning beeps on iOS (the Android beep runs natively
    // in the media service). Configured to mix so the cue never ducks the book.
    'expo-audio',
    [
      'react-native-video',
      {
        enableBackgroundAudio: true,
        enableNotificationControls: false,
      },
    ],
    [
      'expo-build-properties',
      {
        android: {
          minSdkVersion: 26,
          // R8/ProGuard: shrinks + obfuscates the release build so Play Console
          // gets a real mapping.txt (crashReporter stack traces stay readable)
          // instead of "no deobfuscation file" on every upload. Shrink resources
          // rides along with it (requires minify, see expo-build-properties docs).
          enableMinifyInReleaseBuilds: true,
          enableShrinkResourcesInReleaseBuilds: true,
          // Everything else here (RN/Expo/Clerk native SDK/media3-exoplayer/etc.)
          // ships its own consumer proguard rules, auto-applied by AGP - these
          // three are the only gaps found in a full dependency audit:
          //  - media3-session 1.10.1 ships NO proguard.txt at all (unlike
          //    media3-exoplayer/common, which do). Defensive keep for the
          //    documented R8/MediaSessionStub interaction, androidx/media#1407.
          //  - expo-secure-store ships no consumer rules either; an unconfirmed
          //    but plausible community report (expo/expo discussion #43567) ties
          //    R8 to a "cannot be cast to SecureStoreOptions" crash. Auth-critical
          //    (stores the Clerk JWT), so keep it defensively - cheap insurance.
          //  - reanimated's own bundled rules (already auto-applied) additionally
          //    keep com.facebook.react.fabric.**; duplicated here so this app's
          //    own file is self-documenting for New Architecture/Fabric.
          extraProguardRules: [
            '-keep class androidx.media3.session.** { *; }',
            '-keep class expo.modules.securestore.** { *; }',
            '-keep class com.facebook.react.fabric.** { *; }',
            // Confirmed on-device: AndroidManifest.xml carries the headless-JS
            // app loader as a <meta-data> STRING
            // ("expo.modules.adapters.react.apploader.RNHeadlessAppLoader"),
            // resolved via Class.forName() at runtime by expo-modules-core. R8
            // has no static reference to trace, so it stripped the whole
            // apploader package and every headless task (expo-background-task /
            // expo-notifications background handling) threw
            // ClassNotFoundException on launch. Neither expo-modules-core's nor
            // expo's own bundled proguard rules cover this package - real gap,
            // not a defensive guess.
            '-keep class expo.modules.adapters.react.apploader.** { *; }',
            '-keep class expo.modules.apploader.** { *; }',
            // Dependency-version skew: kotlinx-io 0.9.0 (pulled in transitively)
            // is compiled against Kotlin 2.2's stdlib, which added the
            // @MustUseReturnValues annotation class. Other transitive deps still
            // pull older kotlin-stdlib (down to 1.9.0), so R8 sees a reference to
            // an annotation class that isn't on this build's classpath. It's a
            // compile-time-only marker (never read at runtime) - safe to silence
            // rather than keep.
            '-dontwarn kotlin.MustUseReturnValues',
          ].join('\n'),
        },
        ios: {
          // react-native-passkeys needs iOS 15+ for the platform public-key
          // credential provider APIs; this SDK's own floor is already higher
          // (expo-build-properties refuses anything below 16.4), so match that
          // rather than setting a number the toolchain will reject.
          deploymentTarget: '16.4',
        },
      },
    ],
    [
      // Uploads JS source maps and native debug symbols at build time, so a
      // crash arrives with readable frames instead of minified bundle offsets.
      // Needs SENTRY_AUTH_TOKEN in the build env: .env.local locally, and a
      // repo/EAS secret in CI. Without the token the upload step fails and
      // reports stay minified - the app itself still runs and still reports.
      '@sentry/react-native/expo',
      {
        organization: 'nyxservices',
        project: 'hs-mobileapp',
        // Applies the Sentry Android Gradle plugin, which uploads the R8/ProGuard
        // MAPPING FILE for release builds. Without this block the plugin is never
        // applied at all (withSentry.js gates it on
        // `experimental_android.enableAndroidGradlePlugin`), so native Android
        // crashes and ANRs arrive with obfuscated frames like
        // `HearthShelfAutoService.onCreate(r8-map-id-<hash>:31)` - where the line
        // number is from the minified map, not the source, making them
        // unactionable. JS source maps were already uploading; this is the native
        // half. Uploads are gated on SENTRY_AUTH_TOKEN, so a token-less build
        // still succeeds (Android tolerates a missing token; iOS does not).
        experimental_android: {
          enableAndroidGradlePlugin: true,
        },
      },
    ],
    [
      // The "Sign in another device" QR scanner. Photos only; no video, so no
      // microphone permission. The iOS string states the one narrow reason.
      'expo-camera',
      {
        cameraPermission:
          'HearthShelf uses the camera only to scan a sign-in code shown on another screen.',
        microphonePermission: false,
        recordAudioAndroid: false,
        barcodeScannerEnabled: true,
      },
    ],
    './plugins/hearthshelf-auto/index.js',
    // Android TV / Google TV: leanback launcher, banner, landscape on TV.
    './plugins/hearthshelf-tv/index.js',
    './plugins/hearthshelf-carplay/index.js',
    './plugins/standalone-js/index.js',
    './plugins/hearthshelf-signing/index.js',
  ],
  extra,
  experiments: {
    tsconfigPaths: true,
  },
}
