// Draws a listening recap (week / month / year) as a 1080x1350 PNG with Skia,
// matching the web apps' share card (HearthShelf src/lib/recapCard.ts).

import {
  Skia,
  TileMode,
  ClipOp,
  type SkCanvas,
  type SkFont,
  type SkImage,
  type SkTypeface,
} from '@shopify/react-native-skia'
import { Asset } from 'expo-asset'
import { File, Paths } from 'expo-file-system'
import { recapHeadline, type ListeningRecap } from '@hearthshelf/core'
import { coverUrl } from '@/api/abs'

export const RECAP_WIDTH = 1080
export const RECAP_HEIGHT = 1350

const EMBER = '#e0894a'
const TEXT = '#f4f1ea'
const MUTED = 'rgba(244, 241, 234, 0.62)'
const PANEL = 'rgba(244, 241, 234, 0.07)'

const KIND_TITLE: Record<ListeningRecap['period']['kind'], string> = {
  year: 'MY YEAR IN LISTENING',
  month: 'MY MONTH IN LISTENING',
  week: 'MY WEEK IN LISTENING',
}

type Face = SkTypeface | null
let faces: Promise<{ serif: Face; sans: Face; sansRegular: Face }> | null = null

async function loadFace(mod: number) {
  const asset = Asset.fromModule(mod)
  await asset.downloadAsync()
  const data = await Skia.Data.fromURI(asset.localUri ?? asset.uri)
  return Skia.Typeface.MakeFreeTypeFaceFromData(data)
}

function typefaces() {
  if (!faces) {
    faces = Promise.all([
      loadFace(require('../../assets/fonts/LibreBaskerville-Bold.ttf')),
      loadFace(require('../../assets/fonts/Inter-Bold.ttf')),
      loadFace(require('../../assets/fonts/Inter-Regular.ttf')),
    ]).then(([serif, sans, sansRegular]) => ({ serif, sans, sansRegular }))
    faces.catch(() => {
      faces = null
    })
  }
  return faces
}

function paint(color: string) {
  const p = Skia.Paint()
  p.setAntiAlias(true)
  p.setColor(Skia.Color(color))
  return p
}

function text(canvas: SkCanvas, str: string, x: number, y: number, font: SkFont, color: string) {
  canvas.drawText(str, x, y, paint(color), font)
}

function dayLabel(key: string): string {
  const [y, m, d] = key.split('-').map(Number)
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

function hm(seconds: number): string {
  const h = Math.floor(seconds / 3600)
  const m = Math.round((seconds % 3600) / 60)
  return h ? `${h}h ${m}m` : `${m}m`
}

async function loadCover(itemId: string): Promise<SkImage | null> {
  const url = coverUrl(itemId, 400)
  if (!url) return null
  try {
    const data = await Skia.Data.fromURI(url)
    return Skia.Image.MakeImageFromEncoded(data)
  } catch {
    return null
  }
}

function tiles(recap: ListeningRecap): Array<{ label: string; value: string }> {
  const out = [
    { label: 'Books finished', value: String(recap.booksFinished) },
    { label: 'Days listened', value: String(recap.activeDays) },
    {
      label: 'Longest streak',
      value: `${recap.longestStreak} ${recap.longestStreak === 1 ? 'day' : 'days'}`,
    },
  ]
  if (recap.busiestMonth) out.push({ label: 'Busiest month', value: recap.busiestMonth })
  else out.push({ label: 'Favourite day', value: recap.favouriteWeekday ?? '-' })
  return out
}

/** Renders the card. Returns the PNG as base64 (for a preview) plus a file in the
 *  cache folder ready for the share sheet. */
export async function renderRecapCard(
  recap: ListeningRecap,
): Promise<{ base64: string; uri: string }> {
  const { serif, sans, sansRegular } = await typefaces()
  if (!serif || !sans || !sansRegular) throw new Error('Could not load fonts')
  const surface = Skia.Surface.MakeOffscreen(RECAP_WIDTH, RECAP_HEIGHT)
  if (!surface) throw new Error('Could not create an image')
  const canvas = surface.getCanvas()
  const font = (face: SkTypeface, size: number) => Skia.Font(face, size)

  const bg = Skia.Paint()
  bg.setShader(
    Skia.Shader.MakeLinearGradient(
      { x: 0, y: 0 },
      { x: 0, y: RECAP_HEIGHT },
      [Skia.Color('#2a2520'), Skia.Color('#14110e')],
      null,
      TileMode.Clamp,
    ),
  )
  canvas.drawRect(Skia.XYWHRect(0, 0, RECAP_WIDTH, RECAP_HEIGHT), bg)
  const glow = Skia.Paint()
  glow.setShader(
    Skia.Shader.MakeRadialGradient(
      { x: RECAP_WIDTH * 0.85, y: 120 },
      620,
      [Skia.Color('rgba(224, 137, 74, 0.28)'), Skia.Color('rgba(224, 137, 74, 0)')],
      null,
      TileMode.Clamp,
    ),
  )
  canvas.drawRect(Skia.XYWHRect(0, 0, RECAP_WIDTH, RECAP_HEIGHT), glow)

  const pad = 84
  text(canvas, KIND_TITLE[recap.period.kind], pad, 150, font(sans, 30), EMBER)
  text(canvas, recap.period.label, pad, 260, font(serif, 92), TEXT)

  const head = recapHeadline(recap.seconds)
  const big = font(serif, 210)
  text(canvas, head.value, pad, 500, big, TEXT)
  const valueWidth = big.measureText(head.value).width
  text(canvas, `${head.unit} listened`, pad + valueWidth + 28, 500, font(sansRegular, 54), MUTED)

  const gap = 24
  const tileW = (RECAP_WIDTH - pad * 2 - gap) / 2
  const tileH = 150
  tiles(recap).forEach((t, i) => {
    const x = pad + (i % 2) * (tileW + gap)
    const y = 570 + Math.floor(i / 2) * (tileH + gap)
    canvas.drawRRect(Skia.RRectXY(Skia.XYWHRect(x, y, tileW, tileH), 26, 26), paint(PANEL))
    text(canvas, t.label, x + 32, y + 52, font(sansRegular, 28), MUTED)
    text(canvas, t.value, x + 32, y + 118, font(serif, 54), TEXT)
  })

  let y = 570 + 2 * (tileH + gap) + 40
  if (recap.biggestDay) {
    text(
      canvas,
      `Biggest day: ${dayLabel(recap.biggestDay.date)}, ${hm(recap.biggestDay.seconds)}`,
      pad,
      y,
      font(sansRegular, 30),
      MUTED,
    )
    y += 40
  }

  const ids = recap.finishedItemIds.slice(0, 5)
  if (ids.length) {
    y += 24
    text(
      canvas,
      recap.period.kind === 'week' ? 'Finished this week' : 'Recently finished',
      pad,
      y,
      font(sans, 30),
      TEXT,
    )
    y += 28
    const size = (RECAP_WIDTH - pad * 2 - gap * 4) / 5
    const covers = await Promise.all(ids.map(loadCover))
    covers.forEach((img, i) => {
      const x = pad + i * (size + gap)
      const rect = Skia.XYWHRect(x, y, size, size)
      canvas.save()
      canvas.clipRRect(Skia.RRectXY(rect, 16, 16), ClipOp.Intersect, true)
      if (img) {
        canvas.drawImageRect(
          img,
          Skia.XYWHRect(0, 0, img.width(), img.height()),
          rect,
          paint('#ffffff'),
        )
      } else {
        canvas.drawRect(rect, paint(PANEL))
      }
      canvas.restore()
    })
  }

  text(canvas, 'HearthShelf', pad, RECAP_HEIGHT - 70, font(sansRegular, 28), MUTED)
  canvas.drawCircle(RECAP_WIDTH - pad - 10, RECAP_HEIGHT - 80, 10, paint(EMBER))

  surface.flush()
  const image = surface.makeImageSnapshot()
  const bytes = image.encodeToBytes()
  const base64 = image.encodeToBase64()
  const name = `hearthshelf-${recap.period.kind}-${recap.period.label.replace(/\s+/g, '-').toLowerCase()}.png`
  const file = new File(Paths.cache, name)
  if (file.exists) file.delete()
  file.create()
  file.write(bytes)
  return { base64, uri: file.uri }
}
