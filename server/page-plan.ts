import sharp from 'sharp'

export interface Fragment {
  x: number; y: number; width: number; height: number; top: number
}

export interface PagePlan {
  width: number; height: number; fragments: Fragment[]
}

// Only a genuinely solid bitmap is safe to skip without language recognition.
// Check every pixel including the edges, even for very short webtoon slices.
export async function solidPage(image: Buffer): Promise<boolean> {
  const { data, info } = await sharp(image, { limitInputPixels: 40_000_000 })
    .flatten({ background: '#fff' }).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  return solid(data, info.channels)
}

function solid(pixels: Buffer, channels: number): boolean {
  for (let i = channels; i < pixels.length; i++) if (pixels[i] !== pixels[i - channels]) return false
  return true
}

// Only remove full, uninterrupted white bands. A gutter keeps text and panel
// borders away from the new edges. Restore all omitted pixels from the source.
export async function pagePlan(image: Buffer): Promise<PagePlan> {
  const { data, info } = await sharp(image, { limitInputPixels: 40_000_000 })
    .rotate().flatten({ background: '#fff' }).toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true })
  const { width, height } = info
  if (solid(data, info.channels)) return { width, height, fragments: [] }
  const margin = 32
  const rows: number[] = []
  let left = width, right = -1
  for (let y = 0; y < height; y++) {
    let hasInk = false
    for (let x = 0, i = y * width * 3; x < width; x++, i += 3) {
      if (data[i] === 255 && data[i+1] === 255 && data[i+2] === 255) continue
      hasInk = true
      left = Math.min(left, x)
      right = Math.max(right, x)
    }
    if (hasInk) rows.push(y)
  }
  if (!rows.length) return { width, height, fragments: [{ x: 0, y: 0, width, height, top: 0 }] }
  const x = Math.max(0, left - margin)
  const cropWidth = Math.min(width, right + margin + 1) - x
  const fragments: Fragment[] = []
  let start = Math.max(0, rows[0] - margin), top = 0
  for (let i = 0; i < rows.length; i++) {
    if (i + 1 < rows.length && rows[i + 1] - rows[i] <= 160) continue
    const end = Math.min(height, rows[i] + margin + 1)
    fragments.push({ x, y: start, width: cropWidth, height: end - start, top })
    top += end - start
    if (i + 1 < rows.length) start = rows[i + 1] - margin
  }
  return { width, height, fragments }
}
