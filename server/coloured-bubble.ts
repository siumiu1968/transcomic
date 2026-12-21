import type { OcrWord } from './ocr.js'
import type { TranslationBox, TranslationRegion } from './types.js'

export interface ColouredBubble extends TranslationBox {
  ink: string
  glow: boolean
}

const letters = (text: string) => text.normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '').toUpperCase()

// Pixel coordinates are derived from the actual detector, never from a model's
// suggested colour or an enlarged speech box. Only plain white paper qualifies.
export function colouredBubble(data: Buffer, width: number, height: number, region: TranslationRegion, words: OcrWord[]): ColouredBubble | undefined {
  if (region.kind !== 'speech' || !region.lines?.length || region.lines.length > 9 || data.length !== width*height*3) return
  const rows: OcrWord[] = []
  for (const line of region.lines) {
    const candidates = words.filter(w => w.engine === 'rapidocr' && w.confidence >= 85 &&
      Math.abs(w.x - line.x * width / 1000) <= 2 && Math.abs(w.y - line.y * height / 1000) <= 2 &&
      Math.abs(w.width - line.width * width / 1000) <= 2 && Math.abs(w.height - line.height * height / 1000) <= 2)
    if (candidates.length !== 1 || rows.includes(candidates[0])) return
    rows.push(candidates[0])
  }
  rows.sort((a, b) => a.y - b.y || a.x - b.x)
  const text = letters(rows.map(row => row.text).join(''))
  if (text.length < 2 || text !== letters(region.source)) return
  const left = Math.floor(Math.min(...rows.map(r => r.x)))
  const top = Math.floor(rows[0].y)
  const right = Math.ceil(Math.max(...rows.map(r => r.x + r.width)))
  const bottom = Math.ceil(Math.max(...rows.map(r => r.y + r.height)))
  const lineHeight = Math.min(...rows.map(r => r.height))
  if (rows.some((row,i) => i && (row.y - rows[i-1].y < .45 * lineHeight ||
      row.y > rows[i-1].y + rows[i-1].height + lineHeight * .7))) return
  if (right-left < 12 || lineHeight < 12 || (right - left) * (bottom - top) > Math.min(500_000,width * height * .09)) return
  const b = region.safe
  if (left < b.x * width / 1000 - 2 || top < b.y * height / 1000 - 2 ||
      right > (b.x + b.width) * width / 1000 + 2 || bottom > (b.y + b.height) * height / 1000 + 2) return
  const halo = Math.min(24, Math.round(lineHeight * .62))
  const rowInk = rows.map(() => 0)
  let hueMask = 0
  const rowBounds = (x:number, y:number, extra:number) => rows.findIndex(t =>
    x >= t.x - extra && x <= t.x + t.width + extra && y >= t.y - extra && y <= t.y + t.height + extra)
  let red = 0, green = 0, blue = 0, coloured = 0, white = 0, neutral = 0, fade = 0
  let margin = 0
  // Locate a continuous three-pixel white rim. Reject a border, another colour
  // or an illustration crossing any row, even if the average looks like paper.
  for (let pad = 0; pad <= halo; pad++) {
    const x0 = left - pad, y0 = top - pad, x1 = right + pad, y1 = bottom + pad
    if (x0 < 0 || y0 < 0 || x1 > width || y1 > height) return
    let clear = pad > 0
    for (let y = y0; y < y1; y++) {
      const step = pad && y > y0 && y < y1 - 1 ? x1-x0-1 : 1
      let solidRun = 0
      for (let x = x0; x < x1; x += step) {
        const i = (y * width + x) * 3
        const r = data[i], g = data[i+1], b = data[i+2]
        const low = Math.min(r,g,b), high = Math.max(r,g,b)
        if (low < 235) clear = false
        // A solid rule or filled illustration inside the text row is not a glyph.
        const start = i - 3 * solidRun
        const flat = Math.abs(data[start]-r) + Math.abs(data[start+1]-g) + Math.abs(data[start+2]-b) < 18
        solidRun = high < 178 && (low < 50 || high-low < 24) && (high < 50 || flat) ? solidRun + 1 : 0
        if (solidRun > Math.max(12,lineHeight * 1.35)) return
        if (low >= 228) { if (!pad) white++; continue }
        // An illustration can have light margins too. Reject contrasting
        // colour families, even if one only occupies an antialiased edge.
        if (high-low > 48) {
          hueMask |= (r-g > 48 ? 1 : 0) | (g-b > 48 ? 2 : 0) | (b-r > 48 ? 4 : 0)
          hueMask |= (g-r > 48 ? 8 : 0) | (b-g > 48 ? 16 : 0) | (r-b > 48 ? 32 : 0)
          if (hueMask & (hueMask >> 3)) return
        }
        const row = pad ? -1 : rowBounds(x,y,2)
        if (row < 0) {
          // A pale, same-hue fringe can extend a few pixels beyond a stroke.
          // A dark line or a disconnected patch outside the OCR row cannot.
          if (low < 92 || (high-low < 12 && low < 210) || rowBounds(x,y,halo) < 0) return
          fade++
          continue
        }
        if (low > 184) continue
        rowInk[row]++
        if (high - low < 30) { neutral++; continue }
        coloured++
        red += r; green += g; blue += b
      }
    }
    margin = clear ? margin + 1 : 0
    if (margin < 3) continue
    const area = (right-left) * (bottom-top)
    if (fade > area * .6) return
    if (coloured < 30 || white < area * .21 || coloured < area * .035 || neutral > coloured * .9 ||
        rows.some((r,i) => rowInk[i] < r.width * r.height * .025 || rowInk[i] > r.width * r.height * .85)) return
    // A white halo cannot establish that a second inscription belongs to this
    // dialogue. Retain it if another detected row is inside the cleared area.
    if (words.some(w => w.engine === 'rapidocr' && !rows.includes(w) && w.confidence >= 60 &&
      w.x + w.width / 2 >= x0 && w.x + w.width / 2 < x1 && w.y + w.height / 2 >= y0 && w.y + w.height / 2 < y1)) return
    const scale = Math.min(1, 115 * coloured / (.213 * red + .715 * green + .072 * blue))
    const ink = '#' + [red,green,blue].map(v => Math.round(v / coloured * scale).toString(16).padStart(2,'0')).join('')
    return { x: x0, y: y0, width: x1-x0, height: y1-y0, ink, glow: fade > area * .035 }
  }
}
