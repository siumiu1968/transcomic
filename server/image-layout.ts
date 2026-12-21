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

export function bestLayout(pages: Page[]): Layout | undefined {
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
    const continuous = vertical && strip
    const gap = b && !continuous ? 32 : 0
    const sum = (k: keyof Size) => sizes.reduce((n, s) => n + s[k], gap)
    const max = (k: keyof Size) => Math.max(...sizes.map(s => s[k]))
    const size = canvas(vertical ? max('width') : sum('width'), vertical ? sum('height') : max('height'))
    if (!size || best && size.width * size.height >= best.width * best.height) continue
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
