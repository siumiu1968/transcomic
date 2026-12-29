import { createHash } from 'node:crypto'
import type { BookPage, Discover, SearchPage } from './catalog.js'
import type { ComicSource, SourceImage, SourceImageRequest } from './comix.js'
import type { Store } from './db.js'
import { parseFilters, ratingsFor, type Filters, type Term, type TermType } from './filters.js'
import type { SourceChapter, SourcePage, SourceSeries } from './types.js'
import {
  isMangaDexCover, isMangaDexHid, mangaDexChapterLink, mangaDexPageLink, mangaDexSorts,
  mangaDexTitleId, mangaDexUuid, validMangaDexChapter,
} from './mangadex-links.js'
import { MangaDexNetwork, validDeliveryBase, validPageFile, type MangaDexFetch } from './mangadex-network.js'

export * from './mangadex-links.js'

type Labels = Record<string, string>
type Relation = { id: string; type: string; attributes?: { fileName?: string; name?: string } }
type Resource<T> = { id: string; type: string; attributes: T; relationships: Relation[] }
type Title = Resource<{
  contentRating: string; title: Labels; altTitles: Labels[]; description: Labels; originalLanguage: string
  status: string; year?: number; tags: { attributes: { name: Labels } }[]
}>
type Release = Resource<{
  chapter: string | null; volume: string | null; title: string | null; pages: number; translatedLanguage: string
  isUnavailable?: boolean; externalUrl?: string | null; publishAt?: string; readableAt?: string
}>
type ChapterRecord = { id: number; hid: string; uuid: string; pages: number }
type Manifest = { base: string; hash: string; files: string[]; revision: string }
type Collection<T> = { data: T[]; total: number; offset: number; limit: number }
const types: Labels = { ja: 'manga', ko: 'manhwa', zh: 'manhua', 'zh-hk': 'manhua' }
const statuses: Labels = { ongoing: 'releasing', completed: 'finished', hiatus: 'on_hiatus', cancelled: 'cancelled' }
const sortNames: Labels = { relevance: 'relevance', chapter_updated_at: 'latestUploadedChapter', created_at: 'createdAt',
  title: 'title', year: 'year', score: 'rating', follows_total: 'followedCount' }
const digest = (input: string) => createHash('sha256').update(input).digest('hex')
const numberPattern = /^\d{1,6}(?:\.\d{1,4})?$/
const clean = (value: unknown, max = 240) =>
  typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, max) : ''
const labels = (obj?: Labels) => obj && typeof obj === 'object' ?
  [obj.en, obj['zh-hk'], obj.zh, obj.ja, ...Object.values(obj)].filter(v => typeof v === 'string' && v.trim()) : []
const includes = () => new URLSearchParams([['includes[]', 'author'], ['includes[]', 'cover_art']])
const invalid = () => Error('MangaDex 的作品或章節資料不完整。')

function pagination(page: number, size: number) {
  const offset = (page - 1) * size
  if (!Number.isSafeInteger(page) || page < 1 || offset >= 10_000) throw Error('超過 MangaDex 可瀏覽的目錄範圍。')
  return { offset: String(offset), limit: String(Math.min(size, 10_000 - offset)) }
}

function totalFor<T>(response: Collection<T>, params: URLSearchParams) {
  if (!Array.isArray(response.data) || !Number.isSafeInteger(response.total) || response.total < 0 ||
    response.offset !== Number(params.get('offset')) || response.limit !== Number(params.get('limit')) ||
    response.data.length > response.limit) throw invalid()
  return Math.min(10_000, response.total)
}

export class MangaDex implements ComicSource {
  private network: MangaDexNetwork
  private manifests = new Map<string, { expires: number; request: Promise<Manifest> }>()

  constructor(private store: Store, send?: MangaDexFetch) {
    this.network = new MangaDexNetwork(send)
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS mdx_titles (
        uuid TEXT PRIMARY KEY, hid TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS mdx_releases (
        uuid TEXT PRIMARY KEY, id INTEGER NOT NULL UNIQUE,
        hid TEXT NOT NULL REFERENCES mdx_titles(hid), pages INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mdx_covers (url TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS mdx_sizes (url TEXT PRIMARY KEY, width INTEGER NOT NULL, height INTEGER NOT NULL);
    `)
  }

  // Never rewrite an existing ID to make room for a different title or release.
  // SQLite arbitrates collisions against both this registry and legacy content.
  private registerTitle(uuid: string): string {
    if (!mangaDexUuid.test(uuid)) throw invalid()
    const db = this.store.db
    const found = db.prepare('SELECT hid FROM mdx_titles WHERE uuid=?').get(uuid)
    if (found) return String(found.hid)
    const insert = db.prepare('INSERT OR IGNORE INTO mdx_titles(uuid,hid) SELECT ?,? WHERE NOT EXISTS (SELECT 1 FROM series WHERE hid=?)')
    for (let attempt = 0; attempt < 16; attempt++) {
      const hid = 'mdx' + digest('mangadex:title:' + uuid + ':' + attempt).slice(0, 20)
      if (insert.run(uuid, hid, hid).changes) return hid
    }
    throw Error('MangaDex 作品識別碼衝突。')
  }

  private registerChapter(uuid: string, hid: string, pages: number) {
    const db = this.store.db
    const found = db.prepare('SELECT * FROM mdx_releases WHERE uuid=?').get(uuid) as ChapterRecord | undefined
    if (found) {
      if (found.hid !== hid) throw Error('MangaDex 章節與作品不符。')
      if (found.pages !== pages) {
        db.prepare('UPDATE mdx_releases SET pages=? WHERE uuid=?').run(pages, uuid)
        this.manifests.delete(uuid)
      }
      return found.id
    }
    const insert = db.prepare('INSERT OR IGNORE INTO mdx_releases(uuid,id,hid,pages) SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM chapters WHERE id=?)')
    for (let attempt = 0; attempt < 16; attempt++) {
      const key = digest('mangadex:chapter:' + uuid + ':' + attempt)
      const id = 80_000_000_000_000 + Number(BigInt('0x' + key.slice(0, 16)) % 10_000_000_000_000n)
      if (insert.run(uuid, id, hid, pages, id).changes) return id
    }
    throw Error('MangaDex 章節識別碼衝突。')
  }

  resolveTitle(url: string) {
    const uuid = mangaDexTitleId(url)
    return uuid ? this.registerTitle(uuid) : undefined
  }

  titleUrl(hid: string) {
    const uuid = this.store.db.prepare('SELECT uuid FROM mdx_titles WHERE hid=?').get(hid)?.uuid
    return uuid ? 'https://mangadex.org/title/' + uuid : undefined
  }

  validChapter(url: string, id: number, hid: string) {
    return validMangaDexChapter(url, id, hid) && !!this.store.db.prepare(
      'SELECT 1 FROM mdx_releases WHERE uuid=? AND id=? AND hid=?'
    ).get(mangaDexChapterLink.exec(url)![1], id, hid)
  }

  acceptsCover(url: string) {
    return isMangaDexCover(url) && !!this.store.db.prepare('SELECT 1 FROM mdx_covers WHERE url=?').get(url)
  }

  dimensions(pageUrl: string) {
    return this.store.db.prepare('SELECT width,height FROM mdx_sizes WHERE url=?')
      .get(pageUrl) as { width: number; height: number } | undefined
  }

  private series(row: Title, ratings: string[]): SourceSeries | undefined {
    const a = row?.attributes
    if (!a || row.type !== 'manga' || !mangaDexUuid.test(row.id) || !Array.isArray(row.relationships) ||
      !ratings.includes(a.contentRating)) return
    const title = clean(labels(a.title)[0], 400)
    if (!title) return
    const hid = this.registerTitle(row.id)
    const alt = [a.title, ...(Array.isArray(a.altTitles) ? a.altTitles : [])]
      .flatMap(labels).map(v => clean(v, 400)).filter(v => v && v !== title)
    const file = row.relationships.find(r => r.type === 'cover_art')?.attributes?.fileName
    const url = 'https://uploads.mangadex.org/covers/' + row.id + '/' + file + '.512.jpg'
    const poster: SourceSeries['poster'] = {}
    if (isMangaDexCover(url)) {
      poster.medium = url
      poster.large = url
      this.store.db.prepare('INSERT OR IGNORE INTO mdx_covers(url) VALUES(?)').run(url)
    }
    const originalLanguage = clean(a.originalLanguage, 12)
    return {
      hid, title, url: 'https://mangadex.org/title/' + row.id,
      altTitles: [...new Set(alt)].slice(0, 70), contentRating: a.contentRating,
      synopsis: clean(labels(a.description)[0], 3500), poster, originalLanguage,
      type: types[originalLanguage] ?? 'other', status: statuses[a.status] ?? '', latestChapter: 0,
      year: Number.isInteger(a.year) ? a.year : undefined,
      authors: row.relationships.filter(r => r.type === 'author').map(r => clean(r.attributes?.name)).filter(Boolean).slice(0, 30),
      genres: Array.isArray(a.tags) ? a.tags.map(t => clean(labels(t.attributes?.name)[0])).filter(Boolean).slice(0, 50) : [],
    }
  }

  async discover(filters: Filters = {}): Promise<Discover> {
    const { content_rating } = parseFilters(filters)
    const [trending, updates, newTitles] = await Promise.all([
      this.search('', 1, { sort: 'follows_total:desc', content_rating }),
      this.search('', 1, { sort: 'chapter_updated_at:desc', content_rating }),
      this.search('', 1, { sort: 'created_at:desc', content_rating }),
    ])
    return { trending: trending.items, updates: updates.items, newTitles: newTitles.items }
  }

  async suggest(_type: TermType, _text: string): Promise<Term[]> { return [] }

  async search(query: string, page = 1, filters: Filters = {}): Promise<SearchPage> {
    const selected = parseFilters(filters)
    const sort = selected.sort ?? (query.trim() ? 'relevance:desc' : 'chapter_updated_at:desc')
    const ratings = ratingsFor(selected)
    if (!mangaDexSorts.some(sortName => sortName === sort) || Object.keys(selected).some(k => !['sort', 'content_rating'].includes(k))) {
      throw Error('MangaDex 不支援這組篩選條件。')
    }
    const [field, order] = sort.split(':')
    const params = includes()
    for (const [key, value] of Object.entries(pagination(page, 28))) params.set(key, value)
    const uuid = mangaDexTitleId(query)
    if (uuid) params.set('ids[]', uuid)
    else if (/^(?:https?:\/\/|(?:www\.)?mangadex\.org\/)/i.test(query.trim())) {
      return { items: [], meta: { page, total: 0, lastPage: 1, hasNext: false } }
    } else if (query.trim()) params.set('title', query.trim().slice(0, 100))
    params.set('availableTranslatedLanguage[]', 'en')
    params.set('hasAvailableChapters', 'true')
    params.set('order[' + sortNames[field] + ']', order)
    for (const rating of ratings) params.append('contentRating[]', rating)
    const response: Collection<Title> = await this.network.json('/manga', params)
    const available = totalFor(response, params)
    const rows = uuid ? response.data.filter(row => row?.id === uuid).slice(0, 1) : response.data
    const items = rows.flatMap(row => this.series(row, ratings) ?? [])
    const total = uuid ? items.length : available
    return { items, meta: { page, total, lastPage: Math.max(1, Math.ceil(total / 28)), hasNext: page * 28 < total } }
  }

  private release(row: Release, uuid: string, hid: string, query: string): SourceChapter | undefined {
    const a = row?.attributes
    if (!a || row.type !== 'chapter' || !mangaDexUuid.test(row.id) || !Array.isArray(row.relationships) ||
      row.relationships.find(r => r.type === 'manga')?.id !== uuid) throw invalid()
    // External publisher links, future releases and inaccessible chapters do
    // not have readable pages here. Never attempt to fetch externalUrl.
    if (a.translatedLanguage !== 'en' || a.externalUrl || a.isUnavailable ||
      !Number.isInteger(a.pages) || a.pages < 1 || a.pages > 1000 ||
      [a.publishAt, a.readableAt].some(date => date && !(Date.parse(date) <= Date.now()))) return
    const chapter = a.chapter ?? '0'
    if (!numberPattern.test(chapter) || (query && Number(chapter) !== Number(query))) return
    const groups = row.relationships.filter(r => r.type === 'scanlation_group')
      .map(r => clean(r.attributes?.name, 160)).filter(Boolean)
    const volume = a.volume && numberPattern.test(a.volume) ? Number(a.volume) : 0
    return {
      id: this.registerChapter(row.id, hid, a.pages), mangaId: 0, number: Number(chapter), volume,
      name: clean(a.title) || (a.chapter == null ? '單篇' : ''), language: 'en',
      group: [...new Set(groups)].join(' / ') || '未署名', url: 'https://mangadex.org/chapter/' + row.id,
    }
  }

  async book(hid: string, page = 1, query = '', filters: Filters = {}): Promise<BookPage> {
    if (!isMangaDexHid(hid) || (query && !numberPattern.test(query))) throw invalid()
    const uuid = this.store.db.prepare('SELECT uuid FROM mdx_titles WHERE hid=?').get(hid)?.uuid
    if (typeof uuid !== 'string' || !mangaDexUuid.test(uuid)) throw Error('找不到 MangaDex 作品，請重新搜尋。')
    const params = new URLSearchParams({
      ...pagination(page, 20), manga: uuid, 'translatedLanguage[]': 'en', 'includes[]': 'scanlation_group',
      'order[chapter]': 'desc', 'order[volume]': 'desc', includeEmptyPages: '0', includeFutureUpdates: '0',
      includeFuturePublishAt: '0', includeExternalUrl: '0', includeUnavailable: '0',
    })
    const ratings = ratingsFor(parseFilters(filters))
    for (const rating of ratings) params.append('contentRating[]', rating)
    if (query) params.set('chapter', query)
    const detail = await this.network.json('/manga/' + uuid, includes())
    if (detail.data?.id !== uuid) throw invalid()
    const series = this.series(detail.data, ratings)
    if (!series || series.hid !== hid) throw Error('這套 MangaDex 作品不在可閱讀範圍內。')
    const response: Collection<Release> = await this.network.json('/chapter', params)
    const sourceCount = totalFor(response, params)
    const chapters = response.data.flatMap(row => this.release(row, uuid, hid, query) ?? [])
    const lastPage = Math.max(1, Math.ceil(sourceCount / 20))
    if (!query && page === 1 && chapters.length) {
      series.latestChapter = chapters[0].number
      series.latestChapterUrl = chapters[0].url
    }
    if (!query && page === lastPage && chapters.length) series.firstChapterUrl = chapters.at(-1)!.url
    return { series, chapters, page, lastPage, sourceCount, complete: lastPage === 1 }
  }

  private async delivery(record: ChapterRecord): Promise<Manifest> {
    const { baseUrl, chapter } = await this.network.json('/at-home/server/' + record.uuid, new URLSearchParams({ forcePort443: 'true' }))
    const files: string[] = chapter?.data
    if (!validDeliveryBase(baseUrl) || !/^[a-f0-9]{32}$/.test(chapter?.hash) || !Array.isArray(files) ||
      files.length !== record.pages || !files.every(validPageFile)) {
      throw Error('MangaDex 頁面資料已變更或無效，請更新目錄。')
    }
    // The same delivery hash and a reordered file list must never make an
    // old translation appear on a different page.
    const revision = digest(JSON.stringify([chapter.hash, files])).slice(0, 32)
    return { base: baseUrl, hash: chapter.hash, files, revision }
  }

  // Cache only delivery instructions, in memory, for less than the documented
  // 15 minutes. No temporary hostname or token goes into storage or page keys.
  private manifest(record: ChapterRecord) {
    const { uuid } = record
    const known = this.manifests.get(uuid)
    if (known && known.expires > Date.now()) return known.request
    if (this.manifests.size >= 32) this.manifests.delete(this.manifests.keys().next().value!)
    const request = this.delivery(record).catch(error => {
      if (this.manifests.get(uuid)?.request === request) this.manifests.delete(uuid)
      throw error
    })
    this.manifests.set(uuid, { request, expires: Date.now() + 14 * 60_000 })
    return request
  }

  async getChapterPages(chapter: Pick<SourceChapter, 'id' | 'url'>): Promise<SourcePage[]> {
    const record = this.store.db.prepare('SELECT * FROM mdx_releases WHERE id=?').get(chapter.id) as ChapterRecord | undefined
    if (!record || !this.validChapter(chapter.url, chapter.id, record.hid)) throw invalid()
    const { revision, files } = await this.manifest(record)
    // @Home does not provide dimensions. The reader already supports missing
    // sizes. Keep translation identities stable and learn real sizes lazily.
    return files.map((_, i) => ({
      width: 0, height: 0, scramble: false, url: `mdx-media://chapter/${record.uuid}/${revision}/${i + 1}`,
    }))
  }

  async downloadSource(url: string, request: SourceImageRequest = {}): Promise<SourceImage> {
    if (!request.chapterUrl && !request.pagePosition && this.acceptsCover(url)) return this.network.image(url)
    const match = mangaDexPageLink.exec(url)
    if (!match || match[1] !== mangaDexChapterLink.exec(request.chapterUrl || '')?.[1] ||
      Number(match[3]) !== request.pagePosition) throw Error('MangaDex 圖片來源無效。')
    const [, uuid, revision, position] = match
    const record = this.store.db.prepare('SELECT * FROM mdx_releases WHERE uuid=?').get(uuid) as ChapterRecord | undefined
    if (!record || Number(position) > record.pages) throw invalid()
    const current = this.manifest(record)
    const manifest = await current
    if (manifest.revision !== revision) throw Error('MangaDex 已更換這一話的原圖，請更新目錄。')
    const imageUrl = manifest.base + '/data/' + manifest.hash + '/' + manifest.files[Number(position) - 1]
    const image = await this.network.image(imageUrl).catch(error => {
      if (this.manifests.get(uuid)?.request === current) this.manifests.delete(uuid)
      throw error
    })
    this.store.db.prepare('INSERT OR IGNORE INTO mdx_sizes(url,width,height) VALUES(?,?,?)').run(url, image.width, image.height)
    return { body: image.body, contentType: image.contentType }
  }

  async close() {
    this.manifests.clear()
    await this.network.close()
  }
}
