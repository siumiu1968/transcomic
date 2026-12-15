import type { SourceChapter, SourceSeries } from './types.js'

export const COMIX = 'https://comix.ws'
export const validHid = (id: string) => /^[a-z0-9]{2,24}$/.test(id)
export const validChapter = (link: string, chapterId?: number, hid?: string) => {
  const match = /^\/title\/([a-z0-9]{2,24})(?:-[\p{L}\p{N}_%.~-]+)?\/(\d+)(?:-chapter-[\d.-]+)?$/u.exec(link)
  return !!match && (!chapterId || Number(match[2]) === chapterId) && (!hid || match[1] === hid)
}

// Old library rows used this exact CDN path. These URLs are never accepted
// from a new catalogue entry and require an existing series record.
export const legacyCover = (raw: string) =>
  /^https:\/\/static\.comix\.to\/\d{1,8}\/i\/[a-f0-9]\/[a-f0-9]{2}\/[a-f0-9]{12,40}\.(?:jpg|jpeg|webp|png)$/.test(raw)

export function allowedCover(raw: string): boolean {
  try {
    const u = new URL(raw)
    return u.origin === COMIX && !u.username && !u.password && !u.search && !u.hash &&
      /^\/images\/covers\/[a-f0-9]{2}\/[a-f0-9]{2}\/[a-f0-9]{16,80}(?:@\d{2,4})?\.(?:jpe?g|webp|png|avif)$/i.test(u.pathname)
  } catch { return false }
}

const string = (value: unknown, max = 240) => typeof value === 'string' ? value.trim().slice(0, max) : ''
const list = (value: unknown) => Array.isArray(value) ? value.map(v => string(v?.title ?? v)).filter(Boolean).slice(0, 70) : []
function cover(value: unknown) {
  if (typeof value !== 'string') return undefined
  try {
    const url = new URL(value, COMIX).href
    if (allowedCover(url)) return url
  } catch { /* No usable cover. */ }
  return undefined
}

export function parseSeries(input: unknown): SourceSeries | null {
  if (!input || typeof input !== 'object') return null
  const data = input as Record<string, unknown>
  const hid = string(data.hid)
  const title = string(data.title, 400)
  if (!validHid(hid) || !title || !['safe', 'suggestive'].includes(string(data.contentRating))) return null
  const poster = data.poster as Record<string, unknown> | undefined
  const url = string(data.url)
  const first = string(data.firstChapterUrl), last = string(data.latestChapterUrl)
  return {
    hid, title, url: url.startsWith('/title/' + hid + '-') && !/[?#\\]/.test(url) ? url : '/title/' + hid,
    altTitles: list(data.altTitles), synopsis: string(data.synopsis, 3500),
    status: string(data.status), type: string(data.type), originalLanguage: string(data.originalLanguage, 12),
    poster: { medium: cover(poster?.medium), large: cover(poster?.large) },
    year: Number(data.year) || undefined, rating: Number(data.ratedAvg) || undefined,
    authors: list(data.authors), genres: list(data.genres),
    latestChapter: Number(data.latestChapter) || 0,
    firstChapterUrl: validChapter(first, undefined, hid) ? first : undefined,
    latestChapterUrl: validChapter(last, undefined, hid) ? last : undefined,
  }
}

export function parseShelf(value: unknown): SourceSeries[] {
  if (!Array.isArray(value)) throw new Error('Comix 暫時未能提供作品清單')
  const items = new Map<string, SourceSeries>()
  for (const row of value) {
    const item = parseSeries(row)
    if (item && !items.has(item.hid)) items.set(item.hid, item)
  }
  return [...items.values()]
}

export interface ChapterLink { href: string; label?: string; name?: string; official?: boolean; volume?: string }
export function parseChapter(hid: string, row: ChapterLink): SourceChapter | undefined {
  if (!validChapter(row.href, undefined, hid)) return
  const id = Number(row.href.split('/').at(-1)?.split('-')[0])
  const num = row.label?.match(/(?:Ch\.?\s*|^)(\d+(?:\.\d+)?)/i)?.[1] ?? row.href.split('-chapter-')[1]
  const number = Number(num)
  if (!Number.isSafeInteger(id) || id < 1 || !Number.isFinite(number) || number < 0) return
  return { id, number, volume: Number(row.volume?.match(/\d+/)?.[0]) || 0, mangaId: 0,
    name: string(row.name, 240), language: 'en', url: row.href, isOfficial: !!row.official }
}

export function preferredChapters(chapters: SourceChapter[]): SourceChapter[] {
  const byNumber = new Map<number, SourceChapter>()
  for (const chapter of chapters) {
    const old = byNumber.get(chapter.number)
    if (!old || (!!chapter.isOfficial && !old.isOfficial) ||
      (!!chapter.isOfficial === !!old.isOfficial && chapter.id > old.id)) byNumber.set(chapter.number, chapter)
  }
  return [...byNumber.values()].sort((a, b) => b.number - a.number)
}

export interface BookPage {
  series: SourceSeries
  chapters: SourceChapter[]
  page: number
  lastPage: number
  sourceCount: number
  complete: boolean
}
export interface Discover { trending: SourceSeries[]; updates: SourceSeries[]; newTitles: SourceSeries[] }
export interface SearchPage {
  items: SourceSeries[]
  meta: { page?: number; lastPage?: number; total?: number; hasNext?: boolean }
}

export function discoverFrom(queries: Record<string, unknown>): Discover {
  const result: Discover = { trending: [], updates: [], newTitles: [] }
  for (const [key, value] of Object.entries(queries)) {
    if (!key.startsWith('["manga",')) continue
    const dest = key.includes('"trending"') ? 'trending' : key.includes('"chapter_updated_at"') ? 'updates' : key.includes('"created_at"') ? 'newTitles' : null
    if (!dest) continue
    const entries = Array.isArray(value) ? value : (value as {items?: unknown})?.items
    if (entries) result[dest] = parseShelf(entries).slice(0, 36)
  }
  if (!Object.values(result).some(items => items.length)) throw new Error('Comix 暫時未能提供熱門作品')
  return result
}

export function browsePath(query: string, page: number) {
  const params = new URLSearchParams({ q: query.trim(), sort: 'relevance:desc', page: String(page) })
  return '/browse?' + params.toString()
}
