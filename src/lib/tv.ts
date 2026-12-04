/**
 * Whether this is a TV (Android TV / Google TV: SHIELD, Chromecast).
 *
 * React Native reads the Android UI mode, so this is true on every leanback
 * device and false on phones and tablets, including ones plugged into a screen.
 * Read once: a device does not change into a TV while running.
 */
import { Platform } from 'react-native'

export const IS_TV: boolean = Platform.isTV === true
