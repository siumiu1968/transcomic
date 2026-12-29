import { Atsumaru, atsumaruChapterLink, atsumaruPageLink, isAtsumaruChapter, isAtsumaruCover, isAtsumaruHid, isAtsumaruPage } from './atsumaru.js'
import { MangaDex, isMangaDexChapter, isMangaDexCover, isMangaDexHid, isMangaDexPage, mangaDexChapterLink, mangaDexPageLink } from './mangadex.js'
import { MangaDot } from './mangadot.js'
import { isMangaDotChapter, isMangaDotCover, isMangaDotHid, isMangaDotPage } from './mangadot-links.js'
import { Books, type Catalogue } from './books.js'
import { menus } from './filters.js'
import { allowedCover, comixOrigins, legacyCover, validChapter, validHid } from './catalog.js'
import { isAllowedSourceUrl, type ComicSource } from './comix.js'
import type { Store } from './db.js'
import type { ChapterRow, PageRow, SourceSeries } from './types.js'

type Adapters = { mangadex: MangaDex; atsumaru: Atsumaru; mangadot: MangaDot }
type Chapter = Pick<ChapterRow, 'id' | 'series_hid' | 'source_url'>
type Page = Pick<PageRow, 'chapter_id' | 'position' | 'source_url'>
const byTitle = (hid: string): Catalogue => isMangaDexHid(hid) ? 'mangadex' :
  isAtsumaruHid(hid) ? 'atsumaru' : isMangaDotHid(hid) ? 'mangadot' : 'comix'
const invalidSource = () => Object.assign(Error('漫畫來源無效。'), { status: 400 })

// A browser may choose a catalogue for browsing only. All subsequent requests
// derive their source from the server's title, release and page registrations.
export class Catalogues {
  readonly comix: Books
  readonly mangadex: Books
  readonly atsumaru: Books
  readonly mangadot: Books
  private readonly adapters: Adapters
  private readonly repairs = new Map<number, { until: number; work: Promise<void> }>()

  constructor(private store: Store, comix: ComicSource, root: string, adapters: Partial<Adapters> = {}) {
    this.adapters = {
      mangadex: adapters.mangadex ?? new MangaDex(store),
      atsumaru: adapters.atsumaru ?? new Atsumaru(store),
      mangadot: adapters.mangadot ?? new MangaDot(store),
    }
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS comix_covers(url TEXT PRIMARY KEY, hid TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS mdx_manifests(chapter INTEGER PRIMARY KEY, revision TEXT NOT NULL, pages INTEGER NOT NULL);
    `)
    const books = (name: Catalogue, source: ComicSource) => new Books(store, source, root, {
      name,
      titleUrl: hid => this.titleUrl(name, hid),
      validate: items => this.validate(name, items),
      validChapter: (url, id, hid) => this.matches(name, url, id, hid),
    })
    this.comix = books('comix', comix)
    this.mangadex = books('mangadex', this.adapters.mangadex)
    this.atsumaru = books('atsumaru', this.adapters.atsumaru)
    this.mangadot = books('mangadot', this.adapters.mangadot)
  }

  forSource(name: unknown = 'comix') {
    if (name !== 'comix' && name !== 'mangadex' && name !== 'atsumaru' && name !== 'mangadot') throw invalidSource()
    return this[name]
  }

  forBook(hid: string) {
    if (typeof hid !== 'string' || !validHid(hid)) throw invalidSource()
    return this[byTitle(hid)]
  }

  private titleUrl(name: Catalogue, hid: string) {
    if (typeof hid !== 'string' || !validHid(hid) || byTitle(hid) !== name) return
    return name === 'comix' ? '/title/' + hid : this.adapters[name].titleUrl(hid)
  }

  private validate(name: Catalogue, items: SourceSeries[]) {
    const covers = new Map<string, string>()
    for (const series of items) {
      const title = this.titleUrl(name, series.hid)
      if (!title || (series.url !== title && !(name === 'comix' && series.url.startsWith(title + '-') &&
        !/[?#\\]/.test(series.url) && !series.url.slice(title.length).includes('/')))) throw invalidSource()
      if (name !== 'comix' && (typeof series.contentRating !== 'string' || !Object.hasOwn(menus.content_rating, series.contentRating))) {
        throw invalidSource()
      }
      for (const url of [series.poster?.medium, series.poster?.large]) {
        if (!url) continue
        if (name === 'comix') {
          if (allowedCover(url)) covers.set(url, series.hid)
          else if (!legacyCover(url) || this.store.getSeries(series.hid)?.poster_url !== url) throw invalidSource()
        } else {
          if (!this.adapters[name].acceptsCover(url)) throw invalidSource()
          if (name === 'mangadex') {
            if (!url.startsWith('https://uploads.mangadex.org/covers/' + title.split('/').at(-1) + '/')) throw invalidSource()
          } else {
            const query = name === 'atsumaru' ? 'SELECT 1 FROM ats_covers WHERE url=? AND hid=?' :
              'SELECT 1 FROM dot_covers WHERE url=? AND hid=?'
            if (!this.store.db.prepare(query).get(url, series.hid)) throw invalidSource()
          }
        }
      }
    }
    // Search/discovery covers are legitimate before a reader opens a book.
    if (covers.size) {
      this.store.db.prepare(`INSERT OR IGNORE INTO comix_covers(url,hid)
        SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?)`).run(JSON.stringify([...covers]))
    }
  }

  private matches(name: Catalogue, url: string, id: number, hid: string) {
    if (typeof hid !== 'string' || !validHid(hid) || byTitle(hid) !== name || !Number.isSafeInteger(id) || id <= 0) return false
    if (name !== 'comix') return this.adapters[name].validChapter(url, id, hid)
    return !isMangaDexChapter(id) && !isAtsumaruChapter(id) && !isMangaDotChapter(id) && validChapter(url, id, hid)
  }

  validChapter(chapter: Chapter) {
    const { id, source_url: url, series_hid: hid } = chapter
    return this.matches(byTitle(hid), url, id, hid) &&
      !!this.store.db.prepare('SELECT 1 FROM chapters WHERE id=? AND series_hid=? AND source_url=?').get(id, hid, url)
  }

  private matchesPage(chapter: Chapter, url: string, position: number, revision?: string) {
    if (!Number.isSafeInteger(position) || position < 1 || position > 1000) return false
    switch (byTitle(chapter.series_hid)) {
      case 'mangadex': {
        const page = mangaDexPageLink.exec(url)
        if (!page || page[1] !== mangaDexChapterLink.exec(chapter.source_url)?.[1] || Number(page[3]) !== position) return false
        if (revision) return page[2] === revision
        return !!this.store.db.prepare(`SELECT 1 FROM mdx_manifests m JOIN mdx_releases r ON r.id=m.chapter
          WHERE m.chapter=? AND m.revision=? AND m.pages=r.pages AND m.pages>=?`).get(chapter.id, page[2], position)
      }
      case 'atsumaru': {
        const page = atsumaruPageLink.exec(url)
        const release = atsumaruChapterLink.exec(chapter.source_url)
        return !!page && !!release && page[1] === release[1] && page[2] === release[2] && Number(page[3]) + 1 === position &&
          !!this.store.db.prepare('SELECT 1 FROM ats_pages WHERE chapter=? AND position=? AND url=?').get(chapter.id, position, url)
      }
      case 'mangadot':
        return isMangaDotPage(url) &&
          !!this.store.db.prepare('SELECT 1 FROM dot_pages WHERE chapter=? AND position=? AND url=?').get(chapter.id, position, url)
      case 'comix': {
        // Slugs and official mirror hosts can change without changing an edition.
        const host = comixOrigins.find(origin => url.startsWith(origin + '/title/'))
        const suffix = '#page=' + position
        return !!host && url.endsWith(suffix) &&
          validChapter(url.slice(host.length, -suffix.length), chapter.id, chapter.series_hid)
      }
    }
  }

  validPage(chapter: Chapter, page: Page) {
    const { id, series_hid: hid, source_url: url } = chapter
    const name = byTitle(hid)
    if (id !== page.chapter_id || !this.matches(name, url, id, hid) ||
      !this.store.db.prepare(`SELECT 1 FROM pages p JOIN chapters c ON c.id=p.chapter_id
        WHERE c.id=? AND c.series_hid=? AND c.source_url=? AND p.position=? AND p.source_url=?`)
        .get(id, hid, url, page.position, page.source_url)) return false
    if (this.matchesPage(chapter, page.source_url, page.position)) return true
    // Preserve already registered legacy Comix CDN pages, never new CDN input.
    return name === 'comix' && !allowedCover(page.source_url) && !legacyCover(page.source_url) && isAllowedSourceUrl(page.source_url)
  }

  async getChapterPages(chapter: Chapter) {
    if (!this.validChapter(chapter)) throw invalidSource()
    const source = this.forBook(chapter.series_hid).source
    const pages = await source.getChapterPages({ id: chapter.id, url: chapter.source_url })
    const mdx = isMangaDexHid(chapter.series_hid)
    const revision = mdx && pages.length ? mangaDexPageLink.exec(pages[0].url)?.[2] : undefined
    if (!this.validChapter(chapter) || !pages.length || pages.length > 1000 || (mdx && !revision) ||
      pages.some((p, i) => !this.matchesPage(chapter, p.url, i + 1, revision))) throw invalidSource()
    if (revision) {
      const current = this.store.db.prepare('SELECT pages FROM mdx_releases WHERE id=?').get(chapter.id)
      if (current?.pages !== pages.length) throw invalidSource()
      this.store.db.prepare('INSERT OR REPLACE INTO mdx_manifests(chapter,revision,pages) VALUES(?,?,?)')
        .run(chapter.id, revision, pages.length)
    }
    return pages
  }

  // A replacement upload can change every image URL without changing the
  // edition or its page count. Share one manifest lookup across prefetches.
  async repairMissingPage(chapter: Chapter, page: Page) {
    if (!isMangaDotHid(chapter.series_hid) || !this.validChapter(chapter)) return false
    const changed = () => {
      const latest = this.store.getPage(chapter.id, page.position)
      return !!latest && latest.source_url !== page.source_url && this.validPage(chapter, latest)
    }
    if (changed()) return true
    if (!this.validPage(chapter, page)) return false
    const now = Date.now()
    for (const [id, repair] of this.repairs) if (repair.until <= now) this.repairs.delete(id)
    let repair = this.repairs.get(chapter.id)
    if (!repair) {
      if (this.repairs.size >= 128) return false
      const work = this.getChapterPages(chapter).then(pages => {
        if (this.validChapter(chapter) && pages[page.position - 1]?.url !== page.source_url)
          this.store.upsertPages(chapter.id, pages)
      })
      repair = { until: now + 60_000, work }
      this.repairs.set(chapter.id, repair)
    }
    await repair.work
    return changed()
  }

  coverSource(url: string): ComicSource | undefined {
    if (isMangaDexCover(url)) return this.adapters.mangadex.acceptsCover(url) ? this.adapters.mangadex : undefined
    if (isAtsumaruCover(url)) return this.adapters.atsumaru.acceptsCover(url) ? this.adapters.atsumaru : undefined
    if (isMangaDotCover(url)) return this.adapters.mangadot.acceptsCover(url) ? this.adapters.mangadot : undefined
    const db = this.store.db
    if (allowedCover(url)) {
      if (db.prepare('SELECT 1 FROM comix_covers WHERE url=?').get(url)) return this.comix.source
    } else {
      if (!legacyCover(url)) return
      const registered = db.prepare('SELECT hid FROM series WHERE poster_url=?').all(url)
      return registered.some(row => byTitle(String(row.hid)) === 'comix') ? this.comix.source : undefined
    }
    const stored = db.prepare(`SELECT s.hid FROM series s LEFT JOIN book_state b ON b.hid=s.hid
      WHERE s.poster_url=? OR json_extract(b.details,'$.poster.medium')=? OR json_extract(b.details,'$.poster.large')=?`).all(url, url, url)
    if (stored.some(row => byTitle(String(row.hid)) === 'comix')) return this.comix.source
  }

  acceptsCover(url: string) { return !!this.coverSource(url) }

  dimensions(url: string) {
    if (isMangaDexPage(url)) return this.adapters.mangadex.dimensions(url)
    if (isAtsumaruPage(url)) return this.adapters.atsumaru.dimensions(url)
    if (isMangaDotPage(url)) return this.adapters.mangadot.dimensions(url)
  }

  async close() {
    await Promise.all([this.comix.source.close(), ...Object.values(this.adapters).map(adapter => adapter.close())])
  }
}
