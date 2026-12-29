import { type PagePlan } from './page-plan.js'

export const imageLimits = { maxEdge: 3840, maxPixels: 8_294_400, minPixels: 655_360, maxRatio: 3, multiple: 16 } as const

export function validImageSize(width: number, height: number): boolean {
  return Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0
    && width % 16 === 0 && height % 16 === 0 && Math.max(width, height) <= imageLimits.maxEdge
    && Math.max(width / height, height / width) <= 3 && width * height >= imageLimits.minPixels && width * height <= imageLimits.maxPixels
}

interface Size { width: number; height: number }
interface Page extends PagePlan { position: number }
interface Layout extends Size { rects: (Size & { left: number; top: number })[]; continuous: boolean }

// GPT Image at high quality. This is an estimate of output only, never
// a balance or an invoice. The official calculator rounds ties to even.
// https://developers.openai.com/api/docs/guides/image-generation#calculating-costs
export function outputEstimate({width, height}: Size): number {
  if (!validImageSize(width, height)) throw new RangeError('Unsupported image size')
  const short = 48 * Math.min(width, height) / Math.max(width, height)
  const nearest = Math.round(short)
  const cells = short % 1 === 0.5 && nearest % 2 ? nearest - 1 : nearest
  return Math.ceil(48 * cells * (2_000_000 + width * height) / 4_000_000)
}

// Pad up to a supported canvas. Never shrink the text to fit an arbitrary preset.
function canvas(minWidth: number, minHeight: number): Size | undefined {
  let best: Size | undefined
  for (let width = Math.ceil(minWidth / 16) * 16; width <= imageLimits.maxEdge; width += 16) {
    const height = Math.ceil(Math.max(minHeight, width / 3, imageLimits.minPixels / width) / 16) * 16
    if (validImageSize(width, height) && (!best || width * height < best.width * best.height)) best = { width, height }
    if (best && width * minHeight >= best.width * best.height) break
  }
  return best
}

export function separateEstimate(pages: Page[]) {
  if (pages.length !== 2) return
  const together = bestLayout(pages)
  const [a, b] = pages.map(p => bestLayout([p]))
  if (!together || together.continuous || !a || !b) return
  const combined = outputEstimate(together)
  const separate = outputEstimate(a) + outputEstimate(b)
  if (combined > separate) return { combined, separate }
}

export function bestLayout(pages: Page[], separate = false): Layout | undefined {
  if (!pages.length || pages.length > 2 || pages.some(p => !p.fragments.length)) return
  const sizes = pages.map(p => ({ width: p.fragments[0].width, height: p.fragments.reduce((n, f) => n + f.height, 0) }))
  const [a,b] = pages
  // A short end slice or a cut through a tall scrolling strip can be a continuation.
  // Only join consecutive, same-width edges when the crop is aligned and no gap was removed there.
  const bottom = a.fragments.at(-1)!
  const aligned = !!b && b.position === a.position + 1 && a.width === b.width &&
    a.fragments[0].x === b.fragments[0].x && sizes[0].width === sizes[1].width &&
    bottom.y + bottom.height === a.height && b.fragments[0].y === 0
  const strip = aligned && (Math.max(a.height, b.height) > a.width * 1.65 || Math.min(a.height, b.height) < a.width / 2)
  let best: Layout | undefined
  for (const vertical of b ? [true, false] : [true]) {
    const continuous = vertical && strip && !separate
    const gap = b && !continuous ? 32 : 0
    const sum = (k: keyof Size) => sizes.reduce((n, s) => n + s[k], gap)
    const max = (k: keyof Size) => Math.max(...sizes.map(s => s[k]))
    const size = canvas(vertical ? max('width') : sum('width'), vertical ? sum('height') : max('height'))
    if (!size) continue
    if (best) {
      // Keep continuous strips connected, never add white space just to change
      // the aspect ratio. Compare the two naturally packed orientations only.
      const delta = outputEstimate(size) - outputEstimate(best)
      if (best.continuous || delta > 0 || (delta === 0 && size.width * size.height >= best.width * best.height)) continue
    }
    let offset = 0
    const rects = sizes.map(s => {
      const left = vertical ? Math.floor((size.width - s.width) / 2) : offset
      const top = vertical ? offset : Math.floor((size.height - s.height) / 2)
      offset += (vertical ? s.height : s.width) + gap
      return { ...s, left, top }
    })
    best = { ...size, rects, continuous }
  }
  return best
}
