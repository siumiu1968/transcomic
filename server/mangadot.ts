import type { BookPage, Discover, SearchPage } from './catalog.js'
import type { ComicSource, SourceImage, SourceImageRequest } from './comix.js'
import type { Store } from './db.js'
import { parseFilters, ratingsFor, type Filters, type Term, type TermType } from './filters.js'
import type { SourceChapter, SourcePage, SourceSeries } from './types.js'
import {
  isMangaDotChapter, isMangaDotCover, isMangaDotHid, mangaDotChapterLink, mangaDotPageLink,
  mangaDotSorts, mangaDotTitleId,
} from './mangadot-links.js'
import { mangaDotDocument } from './mangadot-document.js'
import { MangaDotNetwork } from './mangadot-network.js'

type Title = {
  id: number; title: string; title_native?: string; title_romanized?: string; alt_titles?: string[]
  country_of_origin: string; photo?: string; status?: string; year?: number; description?: string
  avg_rating?: number; genres?: string[]; authors?: string | string[]; latest_chapter_number?: number
  is_adult: boolean; content_rating: string; chapter_count: number
}
type Results = {
  manga_list: Title[]
  pagination: { current_page: number; per_page: number; total_results: number }
}
type Release = {
  id: number; language: string; source: string; page_count: number; chapter_number: number
  chapter_title?: string; volume_number?: number; group_name?: string; scanlator_name?: string
  groups?: { name: string }[]; locked?: boolean; external_url?: string
}
type Reader = {
  source: string; isVolume: boolean
  chapter: {
    source: string; manga: { id: number }
    chapter: Release & { manga_id: number; type: string; status: string }
    images: { url: string; w: number; h: number }[]
  }
}
type Registered = { raw: number; hid: string; pages: number; number: number; manga: number }
const origin = 'https://mangadot.net'
const pageSize = 28
const sorts: Record<string, string> = {
  chapter_updated_at: 'latest', title: 'alphabetical', views_total: 'views', score: 'rating',
}
const statuses: Record<string, string> = {
  ongoing: 'releasing', completed: 'finished', hiatus: 'on_hiatus', canceled: 'discontinued', cancelled: 'discontinued',
}
const languages: Record<string, [string, string]> = {
  JP: ['manga', 'ja'], KR: ['manhwa', 'ko'], CN: ['manhua', 'zh'], TW: ['manhua', 'zh'], HK: ['manhua', 'zh'],
}
const positive = (value: number) => Number.isSafeInteger(value) && value > 0 && value < 100_000_000_000
const chapterNumber = /^\d{1,6}(?:\.\d{1,4})?$/
const clean = (v: unknown, max = 240) => typeof v === 'string' ? v.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, max) : ''
const names = (v: unknown) => Array.isArray(v) ? [...new Set(v.slice(0, 70).map(x => clean(x)).filter(Boolean))] : []
const invalid = () => Error('MangaDot 的作品或章節資料不完整。')
const adult = (rating: string) => rating === 'erotica' || rating === 'pornographic'

function authors(value: Title['authors']) {
  if (typeof value !== 'string') return names(value)
  if (!value.startsWith('[')) return names([value])
  try { return names(JSON.parse(value)) } catch { return [] }
}

export class MangaDot implements ComicSource {
  private network: MangaDotNetwork

  constructor(private store: Store, request: typeof fetch = fetch) {
    this.network = new MangaDotNetwork(request)
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS dot_titles(raw INTEGER PRIMARY KEY, hid TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS dot_releases(
        id INTEGER PRIMARY KEY, raw INTEGER NOT NULL, hid TEXT NOT NULL REFERENCES dot_titles(hid),
        url TEXT NOT NULL UNIQUE, number REAL NOT NULL, pages INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS dot_releases_hid ON dot_releases(hid);
      CREATE TABLE IF NOT EXISTS dot_covers(
        url TEXT NOT NULL, hid TEXT NOT NULL REFERENCES dot_titles(hid), PRIMARY KEY(url,hid)
      );
      CREATE TABLE IF NOT EXISTS dot_pages(
        url TEXT PRIMARY KEY, chapter INTEGER NOT NULL REFERENCES dot_releases(id),
        position INTEGER NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL, UNIQUE(chapter,position)
      );
    `)
  }

  private transaction<T>(work: () => T): T {
    const db = this.store.db
    db.exec('BEGIN IMMEDIATE')
    try {
      const value = work()
      db.exec('COMMIT')
      return value
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  private register(raw: number) {
    const db = this.store.db
    const hid = 'dot' + String(raw).padStart(20, '0')
    if (db.prepare('SELECT 1 FROM dot_titles WHERE raw=? AND hid=?').get(raw, hid)) return hid
    if (this.store.getSeries(hid)) throw invalid()
    db.prepare('INSERT INTO dot_titles(raw,hid) VALUES(?,?)').run(raw,hid)
    return hid
  }

  titleUrl(hid: string) {
    if (!isMangaDotHid(hid)) return
    const id = this.store.db.prepare('SELECT raw FROM dot_titles WHERE hid=?').get(hid)?.raw
    if (id) return origin + '/manga/' + id
  }

  validChapter(url: string, id: number, hid: string) {
    const link = mangaDotChapterLink.exec(url)
    return !!link && isMangaDotChapter(id) && isMangaDotHid(hid) &&
      !!this.store.db.prepare('SELECT 1 FROM dot_releases WHERE id=? AND raw=? AND hid=? AND url=? AND pages>0')
        .get(id, Number(link[1]), hid, url)
  }

  acceptsCover(url: string) {
    return isMangaDotCover(url) && !!this.store.db.prepare('SELECT 1 FROM dot_covers WHERE url=?').get(url)
  }

  dimensions(url: string) {
    return this.store.db.prepare('SELECT width,height FROM dot_pages WHERE url=?')
      .get(url) as { width: number; height: number } | undefined
  }

  private series(row: Title, ratings: string[]): SourceSeries | undefined {
    const title = clean(row?.title, 400)
    const contentRating = clean(row?.content_rating).toLowerCase()
    // A source can label a work "safe" and also mark it adult. Never lower
    // the rating of such a work, including on direct title links.
    if (!title || !positive(row.id) || !positive(row.chapter_count) || !ratings.includes(contentRating) ||
      typeof row.is_adult !== 'boolean' || (row.is_adult && !adult(contentRating))) return
    const hid = this.register(row.id)
    const url = origin + row.photo
    const cover = isMangaDotCover(url) ? url : undefined
    if (cover) this.store.db.prepare('INSERT OR IGNORE INTO dot_covers(url,hid) VALUES(?,?)').run(cover,hid)
    const country = clean(row.country_of_origin).toUpperCase()
    const [type, originalLanguage] = Object.hasOwn(languages, country) ? languages[country] : ['other', '']
    const status = clean(row.status).toLowerCase()
    return {
      hid, url: origin + '/manga/' + row.id, title, type, originalLanguage, contentRating,
      altTitles: names([row.title_native, row.title_romanized, ...names(row.alt_titles)]).filter(v => v !== title),
      authors: authors(row.authors), synopsis: clean(row.description, 3500), genres: names(row.genres),
      poster: { medium: cover, large: cover }, status: Object.hasOwn(statuses, status) ? statuses[status] : '',
      year: Number.isInteger(row.year) ? row.year : undefined, rating: Number.isFinite(row.avg_rating) ? row.avg_rating : undefined,
      latestChapter: Number.isFinite(row.latest_chapter_number) ? row.latest_chapter_number! : 0,
    }
  }

  private async detail(id: number, ratings: string[]) {
    const html = await this.network.html(origin + '/manga/' + id)
    const { mangaData } = mangaDotDocument<{ mangaData: { manga: Title } }>(html, 'MangaDetailPage')
    if (mangaData?.manga?.id !== id) throw invalid()
    return this.series(mangaData.manga, ratings)
  }

  async search(query: string, page = 1, filters: Filters = {}): Promise<SearchPage> {
    const selected = parseFilters(filters)
    const ratings = ratingsFor(selected)
    const sort = selected.sort ?? (query.trim() ? 'relevance:desc' : 'chapter_updated_at:desc')
    if (!mangaDotSorts.some(value => value === sort) ||
      Object.keys(selected).some(key => !['sort', 'content_rating'].includes(key))) throw Error('MangaDot 不支援這組篩選條件。')
    if (!Number.isInteger(page) || page < 1 || page > 1000) throw invalid()
    const id = mangaDotTitleId(query)
    if (id || /^(?:https?:\/\/|(?:www\.)?mangadot\.net\/)/i.test(query.trim())) {
      const hit = id && page === 1 && await this.detail(Number(id), ratings)
      return { items: hit ? [hit] : [], meta: { page, total: hit ? 1 : 0, lastPage: 1, hasNext: false } }
    }
    const text = clean(query,100)
    const [field, sortOrder] = sort.split(':')
    const params = new URLSearchParams({
      lang: 'en', page: String(page), limit: String(pageSize),
      adult: ratings.every(adult) ? '1' : ratings.some(adult) ? 'both' : '0',
      content_rating: ratings.join(','),
      ...(text && { search: text }),
      ...(sorts[field] && { sortBy: sorts[field], sortOrder }),
    })
    const { manga_list: rows, pagination: p } = await this.network.json<Results>(origin + '/api/search?' + params)
    if (!Array.isArray(rows) || rows.length > pageSize || p?.current_page !== page || p.per_page !== pageSize ||
      !Number.isSafeInteger(p.total_results) || p.total_results < 0 || p.total_results > 10_000_000) throw invalid()
    const items = this.transaction(() => {
      const unique = new Map<string, SourceSeries>()
      for (const row of rows) {
        const item = this.series(row, ratings)
        if (item) unique.set(item.hid, item)
      }
      return [...unique.values()]
    })
    const total = p.total_results
    return { items, meta: { page, total, lastPage: Math.max(1, Math.ceil(total / pageSize)), hasNext: total > page * pageSize } }
  }

  async suggest(_type: TermType, _text: string): Promise<Term[]> { return [] }

  async discover(filters: Filters = {}): Promise<Discover> {
    // The recently-added feed lacks per-title ratings. Use rated search
    // results for all three shelves and label the final shelf accordingly.
    const [trending, updates, newTitles] = await Promise.all(
      ['views_total:desc', 'chapter_updated_at:desc', 'score:desc'].map(sort => this.search('', 1, { ...filters, sort })),
    )
    return { trending: trending.items, updates: updates.items, newTitles: newTitles.items }
  }

  private releases(hid: string, rows: Release[]) {
    if (!Array.isArray(rows) || rows.length > 20_000) throw invalid()
    const db = this.store.db
    const registered = new Map(db.prepare('SELECT id,pages,url,number FROM dot_releases WHERE hid=?').all(hid)
      .map(row => [Number(row.id),row]))
    const insert = db.prepare(`INSERT INTO dot_releases(id,raw,hid,url,number,pages)
      SELECT ?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM chapters WHERE id=?)`)
    const clear = db.prepare('DELETE FROM dot_pages WHERE chapter=?')
    const resize = db.prepare('UPDATE dot_releases SET pages=? WHERE id=?')
    const chapters = new Map<number, SourceChapter>()
    for (const row of rows) {
      if (!positive(row?.id)) throw invalid()
      if (row.language !== 'en' || row.locked || row.external_url || !['user','manga','chapter','official'].includes(row.source) ||
          !positive(row.page_count) || row.page_count > 1000 || !Number.isFinite(row.chapter_number) ||
          !chapterNumber.test(String(row.chapter_number))) continue
      // The public reader distinguishes user uploads from catalogue chapters
      // by the source parameter. Their numeric upstream identifiers overlap.
      const user = row.source === 'user'
      const url = origin + '/chapter/' + row.id + (user ? '?source=user' : '')
      const id = 60_000_000_000_000 + row.id * 2 + Number(user)
      const old = registered.get(id)
      if (chapters.has(id)) throw invalid()
      if (old) {
        if (old.url !== url || old.number !== row.chapter_number) throw invalid()
        if (old.pages !== row.page_count) {
          clear.run(id)
          resize.run(row.page_count, id)
        }
      } else if (!insert.run(id, row.id, hid, url, row.chapter_number, row.page_count, id).changes) throw invalid()
      const groups = names(Array.isArray(row.groups) ? row.groups.map(g => g?.name) : [])
      chapters.set(id, {
        id, mangaId: 0, number: row.chapter_number, language: 'en', url,
        name: clean(row.chapter_title), volume: Number.isFinite(row.volume_number) ? row.volume_number! : 0,
        group: clean(groups.join(' / ') || row.group_name || row.scanlator_name, 160) || '未署名',
      })
    }
    for (const [id, old] of registered) {
      if (old.pages && !chapters.has(id)) {
        clear.run(id)
        resize.run(0, id)
      }
    }
    return [...chapters.values()].sort((a,b) => b.number - a.number || b.id - a.id)
  }

  async book(hid: string, page = 1, query = '', filters: Filters = {}): Promise<BookPage> {
    if (page !== 1 || (query && !chapterNumber.test(query))) throw invalid()
    const id = mangaDotTitleId(this.titleUrl(hid) ?? '')
    if (!id) throw Error('找不到 MangaDot 作品，請重新搜尋。')
    const series = await this.detail(Number(id), ratingsFor(parseFilters(filters)))
    if (!series || series.hid !== hid) throw Error('作品不符合所選分級或目前無法閱讀。')
    const rows = await this.network.json<Release[]>(origin + '/api/manga/' + id + '/chapters/list?lang=en')
    const all = this.transaction(() => this.releases(hid, rows))
    if (all.length) {
      series.latestChapter = all[0].number
      series.latestChapterUrl = all[0].url
      series.firstChapterUrl = all.at(-1)!.url
    }
    const chapters = query ? all.filter(ch => ch.number === Number(query)) : all
    return { series, chapters, page, lastPage: 1, sourceCount: chapters.length, complete: true }
  }

  async getChapterPages(chapter: Pick<SourceChapter,'id'|'url'>): Promise<SourcePage[]> {
    const db = this.store.db
    const record = db.prepare(`SELECT r.*,t.raw AS manga FROM dot_releases r JOIN dot_titles t ON t.hid=r.hid
      WHERE r.id=? AND r.pages>0`).get(chapter.id) as Registered | undefined
    if (!record || !this.validChapter(chapter.url,chapter.id,record.hid)) throw invalid()
    const html = await this.network.html(chapter.url)
    const data = mangaDotDocument<Reader>(html, 'ChapterReaderPage')
    const reader = data.chapter
    const item = reader?.chapter
    const user = chapter.url.endsWith('?source=user')
    if (!reader || data.isVolume !== false || (data.source === 'user') !== user || (reader.source === 'user') !== user ||
      item?.id !== record.raw || reader.manga?.id !== record.manga || item.manga_id !== record.manga ||
      item.status !== 'approved' || item.type !== 'chapter' || item.language !== 'en' || item.locked || item.external_url ||
      item.chapter_number !== record.number || item.page_count !== record.pages || !Array.isArray(reader.images) ||
      reader.images.length !== record.pages) throw invalid()
    let folder: string | undefined
    const pages = reader.images.map((image,i) => {
      const url = origin + image?.url
      const link = mangaDotPageLink.exec(url)
      if (!link || Number(link[1]) !== record.manga || (folder && link[2] !== folder) || Number(link[3]) !== i + 1 ||
          !positive(image.w) || !positive(image.h) || image.w * image.h > 80_000_000) throw invalid()
      folder = link[2]
      return { url, width: image.w, height: image.h, scramble: false }
    })
    this.transaction(() => {
      if (db.prepare('SELECT pages FROM dot_releases WHERE id=?').get(chapter.id)?.pages !== record.pages) throw invalid()
      db.prepare('DELETE FROM dot_pages WHERE chapter=?').run(chapter.id)
      const insert = db.prepare('INSERT INTO dot_pages(url,chapter,position,width,height) VALUES(?,?,?,?,?)')
      pages.forEach((p,i) => insert.run(p.url,chapter.id,i + 1,p.width,p.height))
    })
    return pages
  }

  async downloadSource(url: string, request: SourceImageRequest = {}): Promise<SourceImage> {
    if (!request.chapterUrl && !request.pagePosition && this.acceptsCover(url)) return this.network.image(url)
    const link = mangaDotPageLink.exec(url)
    const chapter = mangaDotChapterLink.exec(request.chapterUrl ?? '')
    if (!link || !chapter || Number(link[3]) !== request.pagePosition ||
      !this.store.db.prepare(`SELECT 1 FROM dot_pages p JOIN dot_releases r ON p.chapter=r.id JOIN dot_titles t ON t.hid=r.hid
        WHERE p.url=? AND p.position=? AND r.url=? AND t.raw=? AND r.pages>=p.position`)
        .get(url, request.pagePosition, request.chapterUrl!, Number(link[1]))) throw Error('MangaDot 圖片來源無效。')
    return this.network.image(url)
  }

  async close() { this.network.close() }
}
