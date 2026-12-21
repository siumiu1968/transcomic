import sharp from 'sharp'
import type { TranslationRegion, TranslationResult } from './types.js'
import { noteFor } from './local-vision.js'
import { colouredBubble, type ColouredBubble } from './coloured-bubble.js'
import type { OcrWord } from './ocr.js'

// Preserve the source when type is part of an illustration or when a verified
// line cannot be cleaned safely. The reader places the gloss outside the image.
export function annotate(result: TranslationResult, ids: Iterable<number>) {
  const move = new Set(ids)
  const notes = result.notes ?? []
  result.regions = result.regions.filter(r => {
    if (!move.has(r.id)) return true
    if (r.translation.trim()) notes.push(noteFor(r.source,r.translation,r.safe))
    return false
  })
  if (notes.length) result.notes = notes
}

export async function protectArtwork(original: Buffer, result: TranslationResult, words: OcrWord[] = []) {
  const colours = new Map<number, ColouredBubble>()
  if (!result.regions.length) return colours
  const {data,info:{width,height}} = await sharp(original).rotate().flatten({background:'#fff'}).toColourspace('srgb')
    .removeAlpha().raw().toBuffer({resolveWithObject:true})
  const risky = (region:TranslationRegion) => {
    if (region.kind==='sfx') return true
    const b=region.safe
    const x0=Math.max(0,Math.floor(b.x*width/1000)), x1=Math.min(width,Math.ceil((b.x+b.width)*width/1000))
    const y0=Math.max(0,Math.floor(b.y*height/1000)), y1=Math.min(height,Math.ceil((b.y+b.height)*height/1000))
    let total=0, paper=0, color=0
    for(let y=y0;y<y1;y++) for(let x=x0;x<x1;x++) {
      const i=(y*width+x)*3, r=data[i], g=data[i+1], blue=data[i+2]
      total++
      const least=Math.min(r,g,blue)
      if (least>=219) paper++
      if (Math.max(r,g,blue)-least>30) color++
    }
    // A very short coloured word can occupy only a small part of a large
    // white OCR row. It still needs the same exact-row and clear-rim checks.
    const smallInk = color >= 30 && words.some(w => w.line.startsWith('rapidocr:bubble:') && w.text === region.source)
    if (total && (color/total > .12 || smallInk) && words.length) {
      const style = colouredBubble(data,width,height,region,words)
      if (style) {
        colours.set(region.id,style)
        return false
      }
      if (smallInk) return true
    }
    return !total || paper/total < .51 || color/total > .12
  }
  annotate(result,result.regions.filter(risky).map(r=>r.id))
  return colours
}
