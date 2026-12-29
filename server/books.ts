import { allRatings, baseRatings, parseFilters, ratingsFor, type Filters } from './filters.js'
import { atsumaruTitleId } from './atsumaru-links.js'
import { type Store } from './db.js'
import { type BookPage, type Discover, type SearchPage, parseChapter, preferredChapters, validChapter, validHid } from './catalog.js'
import { SourcePause, type ComicSource } from './comix.js'
import { type ChapterRow, type SourceSeries } from './types.js'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

interface Progress { imported?:boolean; groups?:Record<number,string>; pages: number[]; chapterPages?: Record<number,number[]>; lastPage: number; sourceCount: number; refreshed: number; official: Record<string, boolean> }
export type Catalogue = 'comix' | 'mangadex' | 'atsumaru' | 'mangadot'
interface BookScope {
  name: Catalogue
  titleUrl(hid: string): string | undefined
  validate(series: SourceSeries[]): void
  validChapter(url: string, id: number, hid: string): boolean
}
type Entry = { saved: number; catalogue: string; details: string }
type CacheStatus = { cached?: boolean; retryAfter?: number }
export type Shelf = Discover & CacheStatus & { updated: number }
export type Search = SearchPage & CacheStatus & { updated?: number }
const MAX_WAIT = 15 * 60_000
// The HTTP response still succeeds when a saved list is available. Only a
// known temporary failure may ask the client to try again (in seconds).
function fallback(error:unknown):CacheStatus {
  const saved={cached:true}
  if(!(error instanceof Error)||/驗證|拒絕|已暫停|權限|未獲授權|401|403|captcha|forbidden|challenge/i.test(error.message))return saved
  if(error instanceof SourcePause){
    const seconds=Math.ceil((error.until-Date.now())/1000)
    return Number.isSafeInteger(seconds)&&seconds>0?{...saved,retryAfter:seconds}:saved
  }
  const temporary='status' in error ? [408,500,502,503,504].includes(Number(error.status)) :
    error.name==='TimeoutError'||/\b(?:timeout|timed out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|HTTP (?:408|500|502|503|504))\b/i.test(error.message)||
    /^Comix (?:暫時未能完成載入，請稍後再試|連接器暫時離線，只可閱讀已儲存的頁面。|連接器繁忙，請稍後再試。)$/.test(error.message)
  return temporary?{...saved,retryAfter:5}:saved
}
// Keep legacy safe/suggestive filenames when that selection is explicit.
function cacheFilters(filters: Filters) {
  const values = parseFilters(filters)
  if (values.content_rating === baseRatings) delete values.content_rating
  return values
}
const shelfKey = (filters: Filters) => {
  const rating = cacheFilters(filters).content_rating
  return rating ? 'discover-' + rating : 'discover'
}
const ratingsOnly = (filters: Filters) => Object.keys(parseFilters(filters)).every(key => key === 'content_rating')
const searchKey = (query: string, page: number, filters:Filters) => {
  const term = atsumaruTitleId(query) ? query : query.toLowerCase()
  const key=new URLSearchParams(cacheFilters(filters)).toString()
  return 'search-' + createHash('sha256').update(term + '\n' + page + (key?'\n'+key:'')).digest('hex')
}
const fold = (str: string) => str.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, '')
const statusRank = (row: ChapterRow) => Number(row.translated_pages > 0) * 4 + Number(['queued','translating'].includes(row.status)) * 2 + Number(row.page_count > 0)

function dedupRows(rows: ChapterRow[], priority: Record<string, boolean>) {
  const chosen = new Map<number, ChapterRow>()
  for (const row of rows) {
    const other = chosen.get(row.number)
    const rank = (c: ChapterRow) => statusRank(c) * 2 + Number(!!priority[c.id])
    if (!other || rank(row) > rank(other)) chosen.set(row.number, row)
  }
  return [...chosen.values()]
}

export class Books {
  private active = new Map<string, Promise<unknown>>()
  private readonly cacheRoot: string
  readonly catalogue: Catalogue
  constructor(readonly store: Store, readonly source: ComicSource, root: string, private readonly scope?: BookScope) {
    this.catalogue = scope?.name ?? 'comix'
    // Existing Comix snapshots keep their original filenames. No source ever
    // shares an in-flight promise, cache entry or eviction limit with another.
    this.cacheRoot = path.join(root, 'catalog-v2', this.catalogue === 'comix' ? '' : this.catalogue)
    fs.mkdirSync(this.cacheRoot, { recursive: true, mode: 0o700 })
  }

  private async once<T>(key: string, work: () => Promise<T>): Promise<T> {
    const active = this.active.get(key) as Promise<T> | undefined
    if (active) return active
    const task = work()
    this.active.set(key, task)
    try { return await task } finally { this.active.delete(key) }
  }

  private owns(hid: string) {
    return validHid(hid) && (!this.scope || !!this.scope.titleUrl(hid))
  }
  private validate(data: Shelf | Search, filters: Filters) {
    const items = 'items' in data ? data.items : [...data.trending, ...data.updates, ...data.newTitles]
    const ratings = ratingsFor(filters)
    if (items.some(item => item.contentRating ? !ratings.includes(item.contentRating) : this.catalogue !== 'comix')) {
      throw new Error('作品不符合所選分級。')
    }
    this.scope?.validate(items)
  }
  private read<T extends Shelf | Search>(key: string, filters: Filters): T | undefined {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(this.cacheRoot, key + '.json'), 'utf8')) as T
      if (key.startsWith('search-') !== ('items' in data)) return
      this.validate(data, filters)
      return data
    } catch { return }
  }
  private save(key: string, data: Shelf | Search, filters: Filters) {
    this.validate(data, filters)
    const file = path.join(this.cacheRoot, key + '.json')
    fs.writeFileSync(file + '.tmp', JSON.stringify(data), { mode: 0o600 })
    fs.renameSync(file + '.tmp', file)
  }

  // A standard shelf is a partial preview of all ratings, never a match for
  // a narrower filter or a replacement for the full shelf's own refresh.
  private standardPreview(filters: Filters) {
    if (filters.content_rating !== allRatings) return
    const saved = this.read<Shelf>('discover', {})
    if (saved?.updated && (saved.trending.length || saved.updates.length || saved.newTitles.length)) return saved
  }

  // Serve an existing list before a slow refresh, even while a different
  // reader is already updating it. The follow-up request joins that work.
  snapshot(key: 'discover' | { query: string; page: number; filters?:Filters }, filters: Filters = {}) {
    const selected = key === 'discover' ? filters : key.filters ?? filters
    const result = key === 'discover' ? this.read<Shelf>(shelfKey(selected), selected) :
      this.read<Search>(searchKey(key.query,key.page,selected), selected)
    if (!result && key === 'discover') {
      const preview = this.standardPreview(selected)
      return preview && { ...preview, stale: true }
    }
    if (!result?.updated || Date.now()-result.updated < MAX_WAIT) return
    if ('items' in result && !result.items?.length) return
    return { ...result, stale: true }
  }

  discover(fresh = false, filters: Filters = {}): Promise<Shelf> {
    const key = shelfKey(filters)
    return this.once(key, async () => {
      const old = this.read<Shelf>(key, filters)
      if (old && !fresh && Date.now() - old.updated < MAX_WAIT) return old
      try {
        const result = { ...await this.source.discover(filters), updated: Date.now() }
        this.save(key, result, filters)
        return result
      } catch (error) {
        const saved = old ?? this.standardPreview(filters)
        if (!saved) throw error
        return { ...saved, ...fallback(error) }
      }
    })
  }

  // The detail page may load before the chapter endpoint is available.
  // Reuse only the two source pages behind the requested result grid. A
  // search card is not a recorded book and must never invent a chapter.
  preview(hid:string,query:string,page:number,filters:Filters) {
    if(!this.owns(hid)||!Number.isInteger(page)||page<1||page>1000)return
    const offset=(page-1)*24
    const first=Math.floor(offset/28)+1,last=Math.floor((offset+23)/28)+1
    for(let n=first;n<=last;n++){
      const results=this.read<Search>(searchKey(query,n,filters),filters)
      const start=offset-(n-1)*28
      const found=results?.items.slice(Math.max(0,start),start+24).find(b=>b.hid===hid)
      if(found)return found
    }
    if(!query&&page===1&&ratingsOnly(filters)){
      const shelf=this.read<Shelf>(shelfKey(filters),filters) ?? this.standardPreview(filters)
      return shelf&&[...shelf.trending,...shelf.updates,...shelf.newTitles].find(b=>b.hid===hid)
    }
  }

  // A source search page holds 28 titles. Preserve absolute offsets, including
  // direct links, without fetching every page between the first and the target.
  async results(query:string, page:number, fresh=false, snapshot=false, filters:Filters={}) {
    const offset=(page-1)*24, first=Math.floor(offset/28)+1, start=offset%28
    const get=async(n:number)=>{
      const old=snapshot&&!fresh?this.snapshot({query,page:n,filters}):undefined
      return old&&'items' in old?old:this.search(query,n,fresh,filters)
    }
    const left=await get(first)
    const total=left.meta.total || (!left.meta.hasNext && (left.meta.lastPage??first)<=first
      ? (first-1)*28+left.items.length : (left.meta.lastPage??first+1)*28)
    const tail=start+24>28 && offset+24>first*28 && total>first*28
    const right=tail?await get(first+1):undefined
    const items=left.items.slice(start,Math.min(28,start+24))
    if(right)items.push(...right.items.slice(0,start+24-28))
    const lastPage=Math.max(1,Math.ceil(total/24))
    // One grid can span two upstream pages. A refusal on either page wins.
    const retryAfter=left.cached&&!left.retryAfter||right?.cached&&!right.retryAfter
      ? undefined : Math.max(left.retryAfter??0,right?.retryAfter??0)||undefined
    return {items:[...new Map(items.map(b=>[b.hid,b])).values()],labels:left.labels??right?.labels,
      meta:{page,total,lastPage,hasNext:page<lastPage},
      updated:Math.min(left.updated??Infinity,right?.updated??Infinity),
      cached:left.cached||right?.cached,retryAfter,stale:'stale' in left||!!right&&'stale' in right}
  }

  // Walk the source pages, including the four titles beyond the first
  // 24-card screen. search() shares both cached and in-flight user requests.
  async *searchPages(query:string,total:number,filters:Filters={}) {
    // Broad fuzzy matches can return the entire site. Never let one search
    // evict the visible results and generate hundreds of background requests.
    if(total>28*60)return
    let last=Math.min(60,Math.ceil(total/28))
    for(let n=1;n<=last;n++){
      let page:Search
      try { page=await this.search(query,n,false,filters) }
      catch(error){
        if(error instanceof Error&&/拒絕|已達上限|暫停|離線|驗證|403|429/.test(error.message))return
        continue
      }
      yield page.items
      if(page.cached)return
      if(page.meta.total || page.meta.lastPage || page.meta.hasNext){
        last=Math.min(60,Math.max(Math.ceil((page.meta.total??0)/28),page.meta.lastPage??0,n+Number(!!page.meta.hasNext)))
      }
    }
  }

  search(query: string, page: number, fresh = false, filters:Filters={}): Promise<Search> {
    const key = searchKey(query,page,filters)
    return this.once(key, async () => {
      const old = this.read<Search>(key, filters)
      if (!fresh && old?.updated && Date.now() - old.updated < MAX_WAIT) return old
      try {
        const result = { ...await this.source.search(query, page, filters), updated: Date.now() }
        this.save(key, result, filters)
        const entries = fs.readdirSync(this.cacheRoot).filter(k => /^search-[\da-f]{64}\.json$/.test(k))
        if (entries.length > 75) {
          const ordered = entries.map(k => ({ k, stamp: fs.statSync(path.join(this.cacheRoot, k)).mtimeMs })).sort((a,b) => a.stamp-b.stamp)
          for (const {k} of ordered.slice(0, -60)) fs.rmSync(path.join(this.cacheRoot, k), {force: true})
        }
        return result
      } catch (error) {
        if (old) return { ...old, ...fallback(error) }
        // A title-only fallback cannot honour genre exclusions, sort or ranges.
        const needle = fold(query)
        if (!ratingsOnly(filters) || !needle || page !== 1) throw error
        const shelf = this.read<Shelf>(shelfKey(filters), filters)
        const catalogue = this.store.db.prepare(`SELECT s.*, json_extract(b.details,'$.contentRating') AS contentRating
          FROM series s LEFT JOIN book_state b ON b.hid=s.hid
          WHERE COALESCE(json_extract(b.details,'$.contentRating'),?) IN (SELECT value FROM json_each(?))
          ORDER BY s.updated_at DESC`).all(this.catalogue === 'comix' ? 'safe' : null, JSON.stringify(ratingsFor(filters))) as unknown as
          (ReturnType<Store['listSeries']>[number] & {contentRating:string|null})[]
        const library: SourceSeries[] = catalogue.filter(s => this.owns(s.hid)).map(s => ({
          hid: s.hid, title:s.title, contentRating:s.contentRating??undefined, altTitles:JSON.parse(s.alt_titles), originalLanguage:s.source_language, poster:{medium:s.poster_url},
          url:this.scope?.titleUrl(s.hid) ?? '/title/'+s.hid, status:s.status, type:'', synopsis:s.synopsis, latestChapter:this.store.listChapters(s.hid)[0]?.number ?? 0,
        }))
        const choices = [...library, ...(shelf ? [...shelf.trending, ...shelf.updates, ...shelf.newTitles] : [])]
        const items = [...new Map(choices.filter(s => [s.title, ...s.altTitles].some(n => fold(n).includes(needle))).map(s => [s.hid,s])).values()]
        if (!items.length) throw error
        return { items, meta: { page: 1, lastPage: 1, hasNext:false }, ...fallback(error), updated: shelf?.updated }
      }
    })
  }

  private state(hid: string) {
    const entry = this.store.db.prepare('SELECT saved, catalogue, details FROM book_state WHERE hid=?').get(hid) as Entry | undefined
    const progress: Progress = { pages: [], lastPage: 0, sourceCount: 0, refreshed: 0, official: {}, ...JSON.parse(entry?.catalogue || '{}') }
    // Legacy partial lists mixed edge links and individual lookups with real
    // pages. Re-index them on demand without dropping stored chapters or pages.
    if(!progress.chapterPages&&progress.pages.length<progress.lastPage){
      progress.pages=[]
      progress.refreshed=0
    }
    return { progress, saved: entry ? !!entry.saved : !!this.store.getSeries(hid), details: JSON.parse(entry?.details || '{}') as Partial<SourceSeries> }
  }

  // Read only catalogues for visible jobs, once per series. Historical
  // releases need their own ID, even when the chapter numbers match.
  withJobDetails<T extends {series_hid:string;chapter_id:number}>(jobs:T[]) {
    if(!jobs.length)return []
    const ids=[...new Set(jobs.map(j=>j.series_hid))]
    const rows=this.store.db.prepare(`SELECT hid, poster_url, json_extract(catalogue,'$.groups') AS groups,
      json_extract(details,'$.poster.medium') AS medium
      FROM series LEFT JOIN book_state USING(hid) WHERE hid IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(ids)) as {hid:string;poster_url:string;medium:string|null;groups:string|null}[]
    const books=new Map(rows.map(r=>[r.hid,{...r,groups:JSON.parse(r.groups||'{}') as Progress['groups']}]))
    return jobs.map(j=>{
      const book=books.get(j.series_hid)
      return {...j,group:book?.groups?.[j.chapter_id],poster_url:book?.poster_url,poster_medium:book?.medium??undefined}
    })
  }

  private canRead(details: Partial<SourceSeries>, filters: Filters) {
    const rating = details.contentRating
    if (this.catalogue === 'comix' && (!rating || rating === 'unknown')) return true
    return ratingsFor(filters).includes(rating ?? '')
  }

  // Check a deep link before fetching its manifest, without loading every
  // translation group's chapter list on every reader poll.
  allowsChapter(hid: string, filters: Filters) {
    if (!this.owns(hid)) return false
    const row = this.store.db.prepare("SELECT json_extract(details,'$.contentRating') AS rating FROM book_state WHERE hid=?")
      .get(hid) as { rating?: string } | undefined
    return this.canRead({ contentRating: row?.rating }, filters)
  }

  info(hid: string, filters?: Filters) {
    if (!this.owns(hid)) return
    const row = this.store.getSeries(hid)
    if (!row) return
    const { progress, details, saved } = this.state(hid)
    if (filters && !this.canRead(details, filters)) return
    // Keep all releases addressable. Existing readers and whole-book jobs still get one per number.
    const editions = this.store.listChapters(hid)
      .filter(c => !this.scope || this.scope.validChapter(c.source_url, c.id, hid))
      .map(c=>({...c,group:progress.groups?.[c.id]}))
    const chapters = dedupRows(editions, progress.official)
    const series = { ...row, chapter_count: chapters.length, translated_count: chapters.filter(c => c.status === 'completed').length }
    const { pages, lastPage, refreshed } = progress
    const complete = lastPage > 0 && pages.length === lastPage && pages.every((page,i) => page === i+1)
    const chapterPages=complete?undefined:progress.chapterPages??{}
    return { series, chapters, editions, chapterPages, details, saved, imported:!!progress.imported, complete, lastPage, loadedPages: pages.length, nextPage: complete ? null : pages.findIndex((n,i) => n !== i+1) === -1 ? pages.length+1 : pages.findIndex((n,i) => n !== i+1)+1, refreshed }
  }

  record(data: BookPage, query = '', imported = false) {
    const { series, page, lastPage, sourceCount } = data
    const hid = series.hid
    const accepts = (url: string, id: number) => this.scope ? this.scope.validChapter(url, id, hid) : validChapter(url, id, hid)
    if (!this.owns(hid) || (imported && this.catalogue !== 'comix') || data.chapters.some(c => !accepts(c.url, c.id))) {
      throw new Error('章節連結不屬於此作品。')
    }
    this.scope?.validate([series])
    const { saved, progress } = this.state(hid)
    const chapters = preferredChapters(data.chapters)
    if (!query) {
      if (progress.sourceCount !== sourceCount || progress.lastPage !== lastPage ||
          !progress.groups && data.chapters.some(c=>c.group) && progress.pages.length ||
          page===1 && progress.chapterPages?.[1] && progress.chapterPages[1][0]!==chapters[0]?.number) {
        progress.pages = []
        progress.chapterPages = {}
        progress.refreshed = 0
      }
      progress.chapterPages??={}
      progress.chapterPages[page]=chapters.map(c=>c.number)
      progress.sourceCount = sourceCount
      progress.lastPage = lastPage
      progress.pages = [...new Set([...progress.pages, page])].sort((a,b) => a-b)
      if (page === 1) {
        progress.imported = imported
        progress.refreshed = Date.now()
        // Keep the Start reading shortcut available without claiming the
        // source's first chapter was part of the newest page.
        if (this.catalogue === 'comix') for(const href of [series.firstChapterUrl,series.latestChapterUrl]){
          const edge=href&&parseChapter(hid,{href})
          if(edge&&accepts(edge.url,edge.id)&&!chapters.some(c=>c.number===edge.number))chapters.push(edge)
        }
      }
    }
    const releases=[...new Map([...chapters,...data.chapters].map(c=>[c.id,c])).values()]
    for (const c of releases) {
      if(c.group)(progress.groups??={})[c.id]=c.group
      if (c.isOfficial) progress.official[c.id] = true
      const stored = this.store.getChapter(c.id)
      if (stored && stored.series_hid !== hid) throw new Error('章節與書庫資料不一致。')
      if (stored && !c.name) c.name = stored.name
    }
    this.store.upsertSeries(series)
    this.store.upsertChapters(hid, releases, false)
    this.store.db.prepare(`INSERT INTO book_state(hid,saved,details,catalogue) VALUES(?,?,?,?)
      ON CONFLICT(hid) DO UPDATE SET details=excluded.details,catalogue=excluded.catalogue`).run(hid,Number(saved),JSON.stringify(series),JSON.stringify(progress))
    return this.info(hid)!
  }

  async load(hid: string, page = 1, query = '', refresh = false, filters: Filters = {}) {
    if (!this.owns(hid)) throw new Error('作品編號無效')
    const existing = this.info(hid)
    // Do not mistake a reader's narrower selection for a source revocation.
    // Entries without a rating need a fresh lookup before we can use them.
    const allowed = existing && this.canRead(existing.details, filters)
    if (!allowed && existing?.details.contentRating) throw new Error('作品不符合所選分級。')
    if (allowed && !query && !refresh && existing.refreshed && Date.now()-existing.refreshed<MAX_WAIT &&
        (existing.complete&&page<=existing.lastPage || existing.chapterPages?.[page])) return existing
    const key = 'book-' + shelfKey(filters) + '-' + hid + '-' + page + '-' + query
    const result = await this.once(key, () => this.source.book(hid, page, query, filters))
    if (result.series.hid !== hid || result.page !== page) throw new Error('漫畫來源傳回不同作品或目錄頁。')
    if (!this.canRead(result.series, filters)) throw new Error('作品不符合所選分級。')
    if (query && !result.chapters.length) throw new Error('找不到指定章節。')
    return this.record(result, query)
  }
}
