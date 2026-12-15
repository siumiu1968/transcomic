import type { Mark, Route, Series } from './types'
const base = '/transcomic/api'

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(base + path, {
    ...init, credentials: 'same-origin',
    headers: { Accept: 'application/json', ...(init?.body ? { 'Content-Type': 'application/json' } : {}), ...init?.headers },
  })
  if (response.status === 401 || response.status === 403 || response.redirected) {
    window.dispatchEvent(new Event('aulama:check-session'))
    throw new Error('請用有漫畫權限的 Aulama 帳戶登入。')
  }
  if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('未能連接漫畫服務，請稍後再試。')
  const body = await response.json() as { error?: string }
  if (!response.ok) throw new Error(body.error ?? '未能完成操作，請再試。')
  return body as T
}

export const sourceImage = (url?: string) => url && url.startsWith('https://comix.ws/images/covers/') ? base + '/source-image?url=' + encodeURIComponent(url) : ''
export function parseRoute(): Route {
  const p = new URL(location.href).searchParams
  const area = p.get('view')
  return {
    area: area === 'library' || area === 'jobs' ? area : 'explore',
    q: p.get('q')?.slice(0, 100).trim() || undefined,
    page: Math.max(1, Math.min(100, Number(p.get('page')) || 1)),
    book: /^[a-z0-9]{2,24}$/.test(p.get('book') || '') ? p.get('book')! : undefined,
    read: /^\d{1,14}$/.test(p.get('read') || '') ? Number(p.get('read')) : undefined,
    shelf: p.get('shelf') || undefined,
  }
}
export function hrefFor(route: Route) {
  const url = new URL(location.href)
  url.search = ''
  const p = url.searchParams
  if (route.area !== 'explore') p.set('view',route.area)
  if (route.q) p.set('q',route.q)
  if (route.page && route.page > 1) p.set('page',String(route.page))
  if (route.book) p.set('book',route.book)
  if (route.read) p.set('read',String(route.read))
  if (route.shelf) p.set('shelf',route.shelf)
  return url.pathname + url.search
}
export const errorText = (error: unknown) => error instanceof Error && !/fetch failed|Failed to fetch|networkerror|Load failed/i.test(error.message) ? error.message : '暫時連不上漫畫服務，請檢查網絡後再試。'
export function readLocal<T>(key: string, fallback: T): T {
  try { return JSON.parse(localStorage.getItem('transcomic:' + key) ?? 'null') ?? fallback } catch { return fallback }
}
export function writeLocal(key: string, value: unknown) {
  try { localStorage.setItem('transcomic:' + key, JSON.stringify(value)) } catch { /* Private browsing can disable storage. */ }
}
export function readingMarks() {
  const marks = readLocal<Mark[]>('marks', [])
  return Array.isArray(marks) ? marks.filter(m => m?.id && m?.hid && m?.page > 0) : []
}
// Old Translate tabs recorded a chapter, never an exact page. Keep the original data intact.
type SavedTitle = Pick<Series,'hid'|'title'|'poster_url'>
export function withLegacyMarks(marks: Mark[], library: SavedTitle[], legacy: unknown): Mark[] {
  if (!legacy || typeof legacy !== 'object') return marks
  const entries = legacy as Record<string, Pick<Mark,'hid'|'id'|'number'> & {at:number}>
  const previous: Mark[] = []
  for(const book of library) {
    const old = entries[book.hid]
    if (!old || old.hid !== book.hid || !Number.isSafeInteger(old.id) || old.id <= 0 ||
        !Number.isFinite(old.at) || !Number.isFinite(old.number) || marks.some(m=>m.hid===old.hid)) continue
    previous.push({hid:book.hid,id:old.id,number:old.number,page:1,total:0,time:old.at,title:book.title,cover:book.poster_url})
  }
  return [...marks,...previous].sort((a,b)=>b.time-a.time)
}
export function resumeMarks(library: SavedTitle[]) {
  return withLegacyMarks(readingMarks(),library,readLocal('last-read',{}))
}
export function saveMark(mark: Mark) {
  writeLocal('marks', [mark,...readingMarks().filter(m => m.hid !== mark.hid)].slice(0, 80))
}
