import { useMemo } from 'react'
import Svg, { Path, Rect } from 'react-native-svg'
// The core encoder only: the package's main entry pulls in canvas/terminal
// renderers that have no business in a React Native bundle.
const QRCore = require('qrcode/lib/core/qrcode') as {
  create(
    text: string,
    opts: { errorCorrectionLevel: string },
  ): {
    modules: { size: number; data: Uint8Array | boolean[] }
  }
}

/**
 * A QR code drawn as one SVG path (one rect per dark module would be hundreds
 * of nodes). Dark on cream with a quiet zone, which every phone camera reads.
 */
export function QrCode({
  value,
  size,
  dark = '#1b1a18',
  light = '#fffaf6',
}: {
  value: string
  size: number
  dark?: string
  light?: string
}) {
  const { d, count } = useMemo(() => {
    const { modules } = QRCore.create(value, { errorCorrectionLevel: 'M' })
    const n = modules.size
    let path = ''
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        if (modules.data[y * n + x]) path += `M${x + 2} ${y + 2}h1v1h-1z`
      }
    }
    return { d: path, count: n + 4 }
  }, [value])

  return (
    <Svg width={size} height={size} viewBox={`0 0 ${count} ${count}`}>
      <Rect x={0} y={0} width={count} height={count} fill={light} />
      <Path d={d} fill={dark} />
    </Svg>
  )
}
