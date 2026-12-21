import type { SeriesMemoryEntry } from './types.js'
import type { TranslationContext } from './translator.js'

// OCR often inserts spaces after a line-end hyphen. Keep names intact and
// match whole words, so a name such as "Ann" never matches "cannon".
function normalize(s: string): string {
  return s.normalize('NFKC').toLowerCase().replace(/(\p{L})-\s*(?=\p{L})/gu,'$1')
    .replace(/[^\p{L}\p{N}]+/gu,' ').trim()
}

export function containsTerm(text: string, term: string): boolean {
  const key = normalize(term)
  return key.length >= 2 && (' ' + normalize(text) + ' ').includes(' ' + key + ' ')
}

export function matchingTerms(lines: string[], memory: SeriesMemoryEntry[] = []): [string, string][] {
  const pairs = new Map<string, string>()
  for (const { source, translation, category } of memory) {
    if (category === 'voice' || !translation.trim() || source.length > 60 || translation.length > 60 ||
        /[\r\n<>]/u.test(source + translation) || !lines.some(line => containsTerm(line, source))) continue
    if (!pairs.has(source)) pairs.set(source, translation)
    if (pairs.size >= 16) break
  }
  return [...pairs]
}

export function pageContext(context: TranslationContext, lines: string[]) {
  const previousDialogue = context.previousRegions.slice(-6).map(r => r.source.slice(0,150))
  const voices = context.seriesMemory.filter(e => e.category === 'voice' && e.note &&
    lines.some(line => containsTerm(line,e.source))).slice(0,3).map(e => [e.source.slice(0,60),e.note.slice(0,100)])
  return {
    series: context.seriesTitle.slice(0,100),
    previousDialogue,
    seriesMemory: matchingTerms(lines, context.seriesMemory),
    ...(voices.length && { voices }),
  }
}
