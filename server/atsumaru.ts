import { createHash } from 'node:crypto'
import type { BookPage, Discover, SearchPage } from './catalog.js'
import type { ComicSource, SourceImage, SourceImageRequest } from './comix.js'
import type { Store } from './db.js'
import { parseFilters, ratingsFor, type Filters, type Term, type TermType } from './filters.js'
import type { SourceChapter, SourcePage, SourceSeries } from './types.js'
import {
  atsumaruChapterLink, atsumaruId, atsumaruPageLink, atsumaruSorts, atsumaruTitleId,
  isAtsumaruCover, isAtsumaruHid, validAtsumaruChapter,
} from './atsumaru-links.js'
import { AtsumaruNetwork } from './atsumaru-network.js'

export * from './atsumaru-links.js'

type Entry = { id: string; medium: string; isAdult: boolean }
type Title = Entry & {
  hidden: boolean; mbContentRating: string; chapterCount: number; title: string; otherNames?: string[]
  authors?: string[]; tags?: string[]; synopsis?: string; type: string; status: string; releaseYear?: number
  mbRating?: number; posterMedium?: string; poster?: string
}
type Results = { hits: { document: Title }[]; found: number; page: number }
type Details = Entry & {
  lockedChapters: (string | { id: string })[]; scanlators: { id: string; name: string }[]
  mbContentRating?: string; hidden?: boolean; synopsis?: string
  poster?: { largeImage: string }; genres?: { name: string }[]
}
type Release = {
  id: string; title?: string; number: number; pageCount: number; scanlationMangaId?: string
  official?: boolean; language?: string; lang?: string; translatedLanguage?: string
  locked?: boolean; isLocked?: boolean; externalUrl?: string; createdAt?: number
}
type Chapter = { id: string; pages: { image: string; number: number; width: number; height: number }[] }
type RegisteredRelease = { raw: string; id: number; hid: string; pages: number }
const base = 'https://atsu.moe'
const cdn = 'https://cdn.atsu.moe'
const pageSize = 28
const ratingNames: Record<string, string> = {
  safe: 'Safe', suggestive: 'Suggestive', erotica: 'Erotica', pornographic: 'Pornographic',
}
const restricted = (rating: string) => rating === 'erotica' || rating === 'pornographic'
const languages: Record<string, string> = { manga: 'ja', manhwa: 'ko', manhua: 'zh' }
const statuses: Record<string, string> = {
  ongoing: 'releasing', completed: 'finished', hiatus: 'on_hiatus', canceled: 'discontinued', cancelled: 'discontinued',
}
const sortNames: Record<string, string> = {
  created_at: 'dateAdded', title: 'title', year: 'releaseDate', score: 'mbRating', views_total: 'views',
}
const numberPattern = /^\d{1,6}(?:\.\d{1,4})?$/
const digest = (input: string) => createHash('sha256').update(input).digest('hex')
const invalid = () => Error('Atsumaru 的作品或章節資料不完整。')
const clean = (value: unknown, max = 240) =>
  typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, max) : ''
const names = (values?: string[]) => Array.isArray(values) ? [...new Set(values.map(v => clean(v)).filter(Boolean))].slice(0, 70) : []
const eligible = (row: Entry, allowAdult: boolean) => typeof row?.id === 'string' && atsumaruId.test(row.id) &&
  row.medium === 'Comic' && (row.isAdult === false || (allowAdult && row.isAdult === true))

export class Atsumaru implements ComicSource {
  private network: AtsumaruNetwork

  constructor(private store: Store, request: typeof fetch = fetch) {
    this.network = new AtsumaruNetwork(request)
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS ats_titles (raw TEXT PRIMARY KEY, hid TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS ats_releases (
        raw TEXT PRIMARY KEY, id INTEGER NOT NULL UNIQUE, hid TEXT NOT NULL REFERENCES ats_titles(hid), pages INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ats_releases_hid ON ats_releases(hid);
      CREATE TABLE IF NOT EXISTS ats_covers (
        url TEXT NOT NULL, hid TEXT NOT NULL REFERENCES ats_titles(hid), PRIMARY KEY(url,hid)
      );
      CREATE TABLE IF NOT EXISTS ats_pages (
        url TEXT PRIMARY KEY, chapter INTEGER NOT NULL REFERENCES ats_releases(id),
        position INTEGER NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL, UNIQUE(chapter,position)
      );
    `)
  }

  // Reserve stable local IDs without ever reassigning a legacy library row.
  private registerTitle(raw: string) {
    const db = this.store.db
    const found = db.prepare('SELECT hid FROM ats_titles WHERE raw=?').get(raw)
    if (found) return String(found.hid)
    const insert = db.prepare('INSERT OR IGNORE INTO ats_titles(raw,hid) SELECT ?,? WHERE NOT EXISTS (SELECT 1 FROM series WHERE hid=?)')
    for (let attempt = 0; attempt < 16; attempt++) {
      const hid = 'ats' + digest('atsumaru:title:' + raw + ':' + attempt).slice(0, 20)
      if (insert.run(raw, hid, hid).changes) return hid
    }
    throw Error('Atsumaru 作品識別碼衝突。')
  }

  private registerRelease(raw: string, hid: string, pages: number) {
    const db = this.store.db
    const found = db.prepare('SELECT * FROM ats_releases WHERE raw=?').get(raw) as RegisteredRelease | undefined
    if (found) {
      if (found.hid !== hid) throw Error('Atsumaru 章節與作品不符。')
      if (found.pages !== pages) {
        db.prepare('UPDATE ats_releases SET pages=? WHERE raw=?').run(pages, raw)
        db.prepare('DELETE FROM ats_pages WHERE chapter=?').run(found.id)
      }
      return found.id
    }
    const insert = db.prepare('INSERT OR IGNORE INTO ats_releases(raw,id,hid,pages) SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM chapters WHERE id=?)')
    for (let attempt = 0; attempt < 16; attempt++) {
      const key = digest('atsumaru:chapter:' + raw + ':' + attempt)
      const id = 70_000_000_000_000 + Number(BigInt('0x' + key.slice(0, 16)) % 10_000_000_000_000n)
      if (insert.run(raw, id, hid, pages, id).changes) return id
    }
    throw Error('Atsumaru 章節識別碼衝突。')
  }

  resolveTitle(url: string) {
    const raw = atsumaruTitleId(url)
    return raw ? this.registerTitle(raw) : undefined
  }

  titleUrl(hid: string) {
    const raw = this.store.db.prepare('SELECT raw FROM ats_titles WHERE hid=?').get(hid)?.raw
    return raw ? base + '/manga/' + raw : undefined
  }

  validChapter(url: string, id: number, hid: string) {
    if (!validAtsumaruChapter(url, id, hid)) return false
    const [, manga, chapter] = atsumaruChapterLink.exec(url)!
    return !!this.store.db.prepare(`SELECT 1 FROM ats_releases r JOIN ats_titles t ON t.hid=r.hid
      WHERE t.raw=? AND r.raw=? AND r.id=? AND r.hid=? AND r.pages>0`).get(manga, chapter, id, hid)
  }

  acceptsCover(url: string) {
    return isAtsumaruCover(url) && !!this.store.db.prepare('SELECT 1 FROM ats_covers WHERE url=?').get(url)
  }

  dimensions(url: string) {
    return this.store.db.prepare('SELECT width,height FROM ats_pages WHERE url=?')
      .get(url) as { width: number; height: number } | undefined
  }

  private cover(hid: string, path?: string) {
    if (typeof path !== 'string') return
    const url = cdn + (path.startsWith('/') ? path : '/static/' + path)
    if (!isAtsumaruCover(url)) return
    this.store.db.prepare('INSERT OR IGNORE INTO ats_covers(url,hid) VALUES(?,?)').run(url, hid)
    return url
  }

  private series(row: Title, ratings: string[]): SourceSeries | undefined {
    const contentRating = clean(row?.mbContentRating).toLowerCase()
    if (!ratings.includes(contentRating) || !eligible(row, restricted(contentRating)) || row.hidden !== false ||
      !Number.isInteger(row.chapterCount) || row.chapterCount < 1) return
    const title = clean(row.title, 400)
    if (!title) return
    const hid = this.registerTitle(row.id)
    const type = clean(row.type).toLowerCase()
    const status = clean(row.status).toLowerCase()
    const cover = this.cover(hid, row.posterMedium) ?? this.cover(hid, row.poster)
    return {
      hid, url: base + '/manga/' + row.id, title, contentRating,
      altTitles: names(row.otherNames).filter(other => other !== title), synopsis: clean(row.synopsis, 3500),
      type: Object.hasOwn(languages, type) ? type : 'other', originalLanguage: Object.hasOwn(languages, type) ? languages[type] : '',
      status: Object.hasOwn(statuses, status) ? statuses[status] : '', poster: { medium: cover, large: cover },
      year: Number.isInteger(row.releaseYear) ? row.releaseYear : undefined, latestChapter: 0,
      rating: Number.isFinite(row.mbRating) ? row.mbRating : undefined, authors: names(row.authors), genres: names(row.tags),
    }
  }

  private async lookup(query: string, page: number, sort: string, ratings: string[], ids?: string[]): Promise<SearchPage> {
    if (!Number.isSafeInteger(page) || page < 1 || (page - 1) * pageSize >= 10_000) throw invalid()
    const allowed = ratings.map(value => '`' + ratingNames[value] + '`')
    const filter = ['medium:=`Comic`']
    // isAdult is a separate source flag, not a substitute for the selected MangaBaka ratings.
    if (!ratings.some(restricted)) filter.push('isAdult:=false')
    filter.push('mbContentRating:=[' + allowed + ']', 'hidden:!=true', 'chapterCount:>0')
    if (ids) filter.unshift('id:=[' + ids.map(id => '`' + id + '`') + ']')
    const params: Record<string, string> = {
      q: query || '*', page: String(page), per_page: String(pageSize), filter_by: filter.join(' && '),
      query_by: 'title,englishTitle,otherNames,authors,acronyms', query_by_weights: '4,3,2,2,1',
      num_typos: '4,3,2,1,0', prefix: 'true,true,true,true,false', infix: 'off,off,fallback,off,off',
      include_fields: 'id,title,otherNames,medium,hidden,isAdult,mbContentRating,chapterCount,type,status,releaseYear,mbRating,authors,tags,synopsis,posterMedium,poster',
    }
    if (sort) params.sort_by = sort
    const result = await this.network.json<Results>('/collections/manga/documents/search', params)
    if (result.page !== page || !Number.isSafeInteger(result.found) || result.found < 0 ||
      !Array.isArray(result.hits) || result.hits.length > pageSize) throw invalid()
    const items = new Map<string, SourceSeries>()
    for (const hit of result.hits) {
      const row = hit?.document
      if (ids && !ids.includes(row?.id)) continue
      const series = this.series(row, ratings)
      if (series) items.set(row.id, series)
    }
    const total = ids ? items.size : Math.min(10_000, result.found)
    return {
      items: ids ? ids.flatMap(id => items.get(id) ?? []) : [...items.values()],
      meta: { page, total, lastPage: Math.max(1, Math.ceil(total / pageSize)), hasNext: page * pageSize < total },
    }
  }

  async search(query: string, page = 1, filters: Filters = {}): Promise<SearchPage> {
    const selected = parseFilters(filters)
    const sort = selected.sort ?? (query.trim() ? 'relevance:desc' : 'created_at:desc')
    const ratings = ratingsFor(selected)
    if (!atsumaruSorts.some(value => value === sort) ||
      Object.keys(selected).some(key => !['sort', 'content_rating'].includes(key))) throw Error('Atsumaru 不支援這組篩選條件。')
    const id = atsumaruTitleId(query)
    if (id) return this.lookup('', page, '', ratings, [id])
    if (/^(?:https?:\/\/|(?:www\.)?atsu\.moe\/)/i.test(query.trim())) {
      return { items: [], meta: { page, total: 0, lastPage: 1, hasNext: false } }
    }
    const [field, direction] = sort.split(':')
    return this.lookup(clean(query, 100), page, sortNames[field] ? sortNames[field] + ':' + direction : '', ratings)
  }

  async suggest(_type: TermType, _text: string): Promise<Term[]> { return [] }

  private async updateIds(adult: boolean) {
    const feed = await this.network.json<{ items: Entry[] }>('/api/home2/recentlyUpdated',
      { offset: '0', limit: String(pageSize), mediums: 'Comic', ...(adult && { adult: '1' }) })
    if (!Array.isArray(feed.items) || feed.items.length > pageSize) throw invalid()
    return feed.items.filter(row => eligible(row, adult) && row.isAdult === adult).map(row => row.id)
  }

  private async updates(ratings: string[]) {
    // Recently updated has separate feeds and no detailed ratings. Interleave the
    // selected feeds and confirm every entry in a single bounded catalogue lookup.
    const feeds = await Promise.all([...new Set(ratings.map(restricted))].map(adult => this.updateIds(adult)))
    const selected = new Set<string>()
    for (let i = 0; i < pageSize; i++) {
      for (const feed of feeds) if (feed[i]) selected.add(feed[i])
    }
    const ids = [...selected].slice(0, pageSize)
    return ids.length ? (await this.lookup('', 1, '', ratings, ids)).items : []
  }

  async discover(filters: Filters = {}): Promise<Discover> {
    const ratings = ratingsFor(parseFilters(filters))
    const [trending, updates, newTitles] = await Promise.all([
      this.lookup('', 1, 'trending:desc', ratings), this.updates(ratings), this.lookup('', 1, 'dateAdded:desc', ratings),
    ])
    return { trending: trending.items, updates, newTitles: newTitles.items }
  }

  private transaction<T>(work: () => T) {
    const db = this.store.db
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  private revokeTitle(hid: string, ratings: string[]): never {
    const unavailable = Error('這套 Atsumaru 作品不在可閱讀範圍內。')
    // A narrower search does not invalidate a different reader's registered
    // edition. Recheck here in case its details changed during the request.
    this.transaction(() => {
      const db = this.store.db
      const known = db.prepare("SELECT json_extract(details, '$.contentRating') AS rating FROM book_state WHERE hid=?").get(hid)
      if (typeof known?.rating === 'string' && !ratings.includes(known.rating)) return
      db.prepare('DELETE FROM ats_covers WHERE hid=?').run(hid)
      db.prepare('DELETE FROM ats_pages WHERE chapter IN (SELECT id FROM ats_releases WHERE hid=?)').run(hid)
      db.prepare('UPDATE ats_releases SET pages=0 WHERE hid=?').run(hid)
    })
    throw unavailable
  }

  private releases(hid: string, detail: Details, rows: Release[]) {
    if (!Array.isArray(rows) || rows.length > 10_000 || !Array.isArray(detail.lockedChapters) ||
        !Array.isArray(detail.scanlators)) throw invalid()
    const locked = new Set(detail.lockedChapters.map(item => {
      const id = typeof item === 'string' ? item : item?.id
      if (typeof id !== 'string' || !atsumaruId.test(id)) throw invalid()
      return id
    }))
    const groups = new Map(detail.scanlators.map(group => [group?.id, clean(group?.name, 160)]))
    const chapters = new Map<string, SourceChapter>()
    for (const row of rows) {
      if (typeof row?.id !== 'string' || !atsumaruId.test(row.id)) throw invalid()
      // The public catalogue is English by default. Never treat an explicitly
      // different language or a locked/external release as an English edition.
      const lang = row.translatedLanguage ?? row.language ?? row.lang
      if (locked.has(row.id) || row.locked || row.isLocked || row.externalUrl ||
        (lang != null && !/^(?:en|english)$/i.test(lang)) || (row.createdAt != null && !(row.createdAt <= Date.now())) ||
        !Number.isInteger(row.pageCount) || row.pageCount < 1 || row.pageCount > 1000 ||
        !Number.isFinite(row.number) || !numberPattern.test(String(row.number))) continue
      if (chapters.has(row.id)) throw invalid()
      chapters.set(row.id, {
        id: this.registerRelease(row.id, hid, row.pageCount), mangaId: 0, volume: 0, number: row.number,
        name: clean(row.title), group: groups.get(row.scanlationMangaId ?? '') || '未署名',
        isOfficial: row.official === true, language: 'en', url: base + '/read/' + detail.id + '/' + row.id,
      })
    }
    // Keep the identity reserved if an edition is withdrawn or gets locked,
    // but revoke its old manifest and no longer accept new requests for it.
    const db = this.store.db
    for (const old of db.prepare('SELECT raw,id FROM ats_releases WHERE hid=? AND pages>0').all(hid)) {
      if (!chapters.has(String(old.raw))) {
        db.prepare('UPDATE ats_releases SET pages=0 WHERE id=?').run(old.id)
        db.prepare('DELETE FROM ats_pages WHERE chapter=?').run(old.id)
      }
    }
    return [...chapters.values()].sort((a, b) => b.number - a.number)
  }

  async book(hid: string, page = 1, query = '', filters: Filters = {}): Promise<BookPage> {
    if (!isAtsumaruHid(hid) || page !== 1 || (query && !numberPattern.test(query))) throw invalid()
    const id = atsumaruTitleId(this.titleUrl(hid) ?? '')
    if (!id) throw Error('找不到 Atsumaru 作品，請重新搜尋。')
    // A pasted title URL must pass the same content rating checks as a search.
    const ratings = ratingsFor(parseFilters(filters))
    const [series] = (await this.lookup('', 1, '', ratings, [id])).items
    if (!series || series.hid !== hid || !series.contentRating) this.revokeTitle(hid, ratings)
    const { mangaPage } = await this.network.json<{ mangaPage: Details }>('/api/manga/page', { id })
    if (mangaPage?.id !== id) throw invalid()
    if (!eligible(mangaPage, restricted(series.contentRating)) || mangaPage.hidden ||
        (mangaPage.mbContentRating !== undefined && clean(mangaPage.mbContentRating).toLowerCase() !== series.contentRating)) {
      this.revokeTitle(hid, ratings)
    }
    series.synopsis = series.synopsis || clean(mangaPage.synopsis, 3500)
    series.poster.large = this.cover(hid, mangaPage.poster?.largeImage) ?? series.poster.large
    if (Array.isArray(mangaPage.genres)) series.genres = names(mangaPage.genres.map(row => row?.name))
    const response = await this.network.json<{ chapters: Release[] }>('/api/manga/allChapters', { mangaId: id })
    const all = this.transaction(() => this.releases(hid, mangaPage, response.chapters))
    if (all.length) {
      series.latestChapter = all[0].number
      series.latestChapterUrl = all[0].url
      series.firstChapterUrl = all.at(-1)!.url
    }
    const chapters = query ? all.filter(row => row.number === Number(query)) : all
    return { series, chapters, page, lastPage: 1, sourceCount: chapters.length, complete: true }
  }

  async getChapterPages(chapter: Pick<SourceChapter, 'id' | 'url'>): Promise<SourcePage[]> {
    const db = this.store.db
    const record = db.prepare('SELECT * FROM ats_releases WHERE id=?').get(chapter.id) as RegisteredRelease | undefined
    if (!record || !this.validChapter(chapter.url, chapter.id, record.hid)) throw invalid()
    const [, mangaId, chapterId] = atsumaruChapterLink.exec(chapter.url)!
    const { readChapter } = await this.network.json<{ readChapter: Chapter }>('/api/read/chapter', { mangaId, chapterId })
    if (!Array.isArray(readChapter?.pages)) throw invalid()
    if (readChapter.pages.some(page => typeof page?.image === 'string' && page.image.startsWith('/static/promo/'))) {
      this.network.pause('Atsumaru 暫時限制閱讀，請稍後再試。', Date.now() + 300_000)
    }
    if (readChapter.id !== chapterId || readChapter.pages.length !== record.pages) throw invalid()
    const pages = readChapter.pages.map((page, index) => {
      const url = cdn + page?.image
      const match = atsumaruPageLink.exec(url)
      if (!match || match[1] !== mangaId || match[2] !== chapterId || Number(match[3]) !== index ||
        page.number !== index || !Number.isSafeInteger(page.width) || !Number.isSafeInteger(page.height) ||
        page.width <= 0 || page.height <= 0 || page.width * page.height > 80_000_000) throw invalid()
      return { url, width: page.width, height: page.height, scramble: false }
    })
    this.transaction(() => {
      if (db.prepare('SELECT pages FROM ats_releases WHERE id=?').get(chapter.id)?.pages !== record.pages) throw invalid()
      db.prepare('DELETE FROM ats_pages WHERE chapter=?').run(chapter.id)
      const insert = db.prepare('INSERT INTO ats_pages(url,chapter,position,width,height) VALUES(?,?,?,?,?)')
      pages.forEach((page, i) => insert.run(page.url, chapter.id, i + 1, page.width, page.height))
    })
    return pages
  }

  async downloadSource(url: string, request: SourceImageRequest = {}): Promise<SourceImage> {
    if (!request.chapterUrl && !request.pagePosition && this.acceptsCover(url)) return this.network.image(url)
    const link = atsumaruChapterLink.exec(request.chapterUrl ?? '')
    const page = atsumaruPageLink.exec(url)
    if (!link || !page || link[1] !== page[1] || link[2] !== page[2] || Number(page[3]) + 1 !== request.pagePosition ||
      !this.store.db.prepare(`SELECT 1 FROM ats_pages p JOIN ats_releases r ON p.chapter=r.id JOIN ats_titles t ON t.hid=r.hid
        WHERE p.url=? AND p.position=? AND r.raw=? AND t.raw=? AND r.pages>=p.position`)
        .get(url, request.pagePosition, link[2], link[1])) throw Error('Atsumaru 圖片來源無效。')
    return this.network.image(url)
  }

  async close() {
    this.network.close()
  }
}
