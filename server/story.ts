import type { OcrDetection, OcrHint } from './ocr.js'

// Diffuse line art often looks like fragments of letters to one detector.
// A failed recognizer or a single short interjection must not count as proof.
const stamp = /^(?:read\s+early\s+on[.!]?\s*)?(?:https?:\/\/)?(?:www\.)?[\w-]+(?:\s*\.\s*(?:org|net|com|io|to|ws|cc|me|xyz|app))+(?:\/\S*)?[.!]?$/iu
export function attribution(text: string) {
  return stamp.test(text.trim())
}

export function noStoryText(detection: OcrDetection): boolean {
  if (!detection.successfulEngines.includes('rapidocr') || !detection.successfulEngines.includes('tesseract')) return false
  const marks = detection.words.filter(w => w.engine === 'rapidocr' && attribution(w.text))
  return !detection.words.some(w => {
    if (!w.engine) return /[\p{L}\p{N}]/u.test(w.text)
    const text = w.text.trim()
    if (!/[\p{L}\p{N}]/u.test(text) || attribution(text)) return false
    if (w.engine === 'tesseract' && marks.some(m => w.x + w.width/2 >= m.x && w.x + w.width/2 <= m.x + m.width &&
      w.y + w.height/2 >= m.y && w.y + w.height/2 <= m.y + m.height)) return false
    const long = /\p{L}{3}|[\p{L}\p{N}]+\s+[\p{L}\p{N}]+/u.test(text)
    return w.confidence >= (w.engine === 'rapidocr' ? (long ? 43 : 54) : (long ? 70 : 82))
  })
}

// Keep isolated cries, numbers and foreign writing. Drop only standalone site
// stamps or overlapping duplicates, never an entire line that includes a URL.
export function distinctRows(hints: OcrHint[]) {
  const credits=hints.some(h=>/original novel|all rights reserved|translated by|lettering\b|published under license|作画|原作/iu.test(h.text))
  const promo=hints.some(h=>/join our discord|discord\.gg\/|recruitment processes/iu.test(h.text))
  const legal=hints.some(h=>/all rights reserved|published under license/iu.test(h.text))
  const rows = hints.filter(h => (h.confidence ?? 100) >= (h.engine === 'tesseract' ? 82 : h.text.length===1?70:52)
    && /[\p{L}\p{N}]/u.test(h.text))
  // Speed lines on a cut balloon sometimes produce a single lowercase
  // consonant in Tesseract alone. Never drop a lone cry or a corroborated line.
  const shortBubble=rows.some(h=>h.inBubble)
  return rows.filter(h => !attribution(h.text) &&
    !(shortBubble && h.engine==='tesseract' && !h.engines?.includes('rapidocr') &&
      (h.confidence??100)<95 && (h.box.y<60 || h.box.y+h.box.height>940) && /^[b-df-hj-np-tv-z]$/u.test(h.text)) &&
    !(promo && /(?:chapter error reports|your favorite series|entertainment activities|miss any updates|our discord|recruitment|discord\.gg)/iu.test(h.text)) &&
    !(legal && /^(?:partners|studio\w*|all rights reserved.*|translation and localization.*|published under license.*|tappytoon|alive)$/iu.test(h.text.trim())) &&
    !/^(?:read early on[.!]?|https?:\/\/\S+|join our discord.+|.*recruitment processes.*|(?:translation and localization|studioalive)\b.*)$/iu.test(h.text.trim()) &&
    !(credits && /^(?:(?:[^\s]+\s+){0,3}studio\b|studio\s|comic .+studio\b|original novel\b|作画|原作|.*all rights reserved|.*translation:\s+.*lettering:|^by\s*[a-z]+\s+[a-z]+$)/iu.test(h.text)) &&
    !(h.engine==='tesseract' && h.box.height<7 && h.text.length<=2) && !rows.some(other => {
    if (other === h || other.engine !== 'rapidocr' || h.engine === 'rapidocr') return false
    const a = h.box, b = other.box
    const overlap = Math.max(0, Math.min(a.x+a.width,b.x+b.width)-Math.max(a.x,b.x))
      * Math.max(0, Math.min(a.y+a.height,b.y+b.height)-Math.max(a.y,b.y))
    return overlap > a.width*a.height*.43 || overlap > b.width*b.height*.64
  }))
}
