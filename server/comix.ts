import { chromium, type Browser, type BrowserContext, type Page, type Response } from 'patchright'
import { config } from './config.js'
import { COMIX, allowedCover, browsePath, discoverFrom, parseChapter, parseSeries, parseShelf, preferredChapters, validChapter, validHid, type BookPage, type Discover, type SearchPage } from './catalog.js'
import type { SourceChapter, SourcePage, SourceSeries } from './types.js'

export interface SourceImageRequest { chapterUrl?: string; pagePosition?: number; scramble?: boolean }
export interface SourceImage { body: Buffer; contentType: string }
export interface ComicSource {
  discover(): Promise<Discover>
  search(query: string, page?: number): Promise<SearchPage>
  book(hid: string, page?: number, query?: string): Promise<BookPage>
  getChapterPages(chapter: Pick<SourceChapter, 'id' | 'url'>): Promise<SourcePage[]>
  downloadSource(rawUrl: string, request?: SourceImageRequest): Promise<SourceImage>
  close(): Promise<void>
}

let pauseUntil = 0
let pauseReason = ''
export function getComixStatus(): { blocked: boolean; message?: string } {
  const message = process.env.COMIX_ACCESS_BLOCKED === '1'
    ? '已暫停來源存取，仍可閱讀已儲存的頁面。'
    : Date.now() < pauseUntil ? pauseReason : undefined
  return message ? { blocked: true, message } : { blocked: false }
}
function checkAccess() {
  const { blocked, message } = getComixStatus()
  if (blocked) throw new Error(message)
}
function denied(status: number) {
  pauseUntil = Date.now() + 5 * 60_000
  pauseReason = status === 429 ? 'Comix 請求次數已達上限，請稍後再試。' : 'Comix 暫時拒絕連線（403），請稍後再試或在原站確認存取權限'
  return new Error(pauseReason)
}

export function isAllowedSourceUrl(raw: string): boolean {
  if (allowedCover(raw)) return true
  try {
    const u = new URL(raw)
    if (u.protocol !== 'https:' || u.port || u.username || u.password) return false
    // For legacy, already registered images only. No public URL proxying.
    return /^(?:[a-z0-9-]+\.)*(?:comix\.to|flux-data-hub-3\.site|wowpic\d*\.store)$/.test(u.hostname)
  } catch { return false }
}

export function imageType(value: string): string {
  const type = value.split(';')[0]!.toLowerCase().trim()
  if (type === 'image/jpg') return 'image/jpeg'
  if (!/^image\/(?:webp|png|jpeg|avif|gif)$/.test(type)) throw new Error('Comix 圖片格式無效')
  return type
}

type Tab = { page: Page; images: Map<string, Promise<SourceImage | undefined>> }
const readError = 'Comix 暫時未能完成載入，請稍後再試'
function sourceError(error: unknown) {
  return error instanceof Error && /^(?:Comix |已暫停|章節|圖片|作品)/.test(error.message) && error.message.length < 130 ? error : new Error(readError)
}

export class ComixClient implements ComicSource {
  private browser?: Browser
  private context?: BrowserContext
  private launch?: Promise<BrowserContext>
  private tabs = new Map<string, Tab>()
  private tails = new Map<string, Promise<void>>()
  private generation = 0
  private series = new Map<string, SourceSeries>()
  private lastSearch = ''
  private async ready(): Promise<BrowserContext> {
    if (this.browser?.isConnected() && this.context) return this.context
    if (this.launch) return this.launch
    const generation = this.generation
    if (this.browser) await this.browser.close().catch(() => undefined)
    this.launch = (async () => {
      const browser = await chromium.launch({
        headless: config.browserHeadless, executablePath: config.browserExecutablePath,
        proxy: config.comixProxyUrl ? { server: config.comixProxyUrl } : undefined,
        args: ['--disable-dev-shm-usage'],
      })
      try {
        const context = await browser.newContext({ locale: 'zh-HK', viewport: { width: 1365, height: 900 }, serviceWorkers: 'block' })
        if (generation !== this.generation) throw new Error('Comix 連線已關閉，請重試')
        this.browser = browser
        this.context = context
        this.tabs.clear()
        return context
      } catch (error) {
        await browser.close().catch(() => undefined)
        throw error
      }
    })()
    try { return await this.launch } finally { this.launch = undefined }
  }

  private async newTab(name: string): Promise<Tab> {
    const ctx = await this.ready()
    if (name === 'search') this.lastSearch = ''
    const page = await ctx.newPage()
    const images: Tab['images'] = new Map()
    page.on('popup', child => void child.close().catch(() => undefined))
    page.on('dialog', dialog => void dialog.dismiss().catch(() => undefined))
    if (name === 'reader') {
      page.on('response', response => {
        const uri = response.url()
        if (!response.ok() || !uri.startsWith('https://') || response.request().resourceType() !== 'image' || !response.headers()['content-type']?.startsWith('image/')) return
        if (images.size >= 12) images.delete(images.keys().next().value!)
        images.set(uri, (async () => {
          const contentType = imageType(response.headers()['content-type']!)
          if (Number(response.headers()['content-length']) > 24 * 1024 * 1024) return
          const body = await response.body()
          if (body.length && body.length <= 24 * 1024 * 1024) return { body, contentType }
        })().catch(() => undefined))
      })
    }
    const tab = { page, images }
    this.tabs.set(name, tab)
    return tab
  }

  private withTab<T>(name: string, task: (tab: Tab) => Promise<T>): Promise<T> {
    const generation = this.generation
    const started = Date.now()
    const run = async (retry: boolean): Promise<T> => {
      if (generation !== this.generation) throw new Error('Comix 連線已關閉，請重試')
      checkAccess()
      let tab = this.tabs.get(name)
      try {
        if (!tab || tab.page.isClosed() || !this.browser?.isConnected()) tab = await this.newTab(name)
        return await task(tab)
      } catch (error) {
        if (tab && this.tabs.get(name) === tab) {
          this.tabs.delete(name)
          await tab.page.close().catch(() => undefined)
          if (this.tabs.size === 0 && this.browser) {
            const old = this.browser
            this.browser = this.context = undefined
            await old.close().catch(() => undefined)
          }
        }
        // Only a failed catalogue connection can be retried. A challenge, a
        // refusal, a rate limit or an invalid result must go straight to the UI.
        if (retry && Date.now()-started < 50_000 && error instanceof Error &&
            (error.name === 'TimeoutError' || /net::ERR_(?:CONNECTION_(?:RESET|CLOSED|TIMED_OUT)|TIMED_OUT|NETWORK_CHANGED)\b/.test(error.message))) {
          return run(false)
        }
        throw sourceError(error)
      }
    }
    const result = (this.tails.get(name) ?? Promise.resolve()).then(() => run(name === 'catalog' || name === 'search'))
    this.tails.set(name, result.then(() => {}, () => {}))
    return result
  }

  private async navigate(page: Page, path: string) {
    checkAccess()
    const response = await page.goto(COMIX + path, { waitUntil: 'commit', timeout: 35_000 })
    const status = response?.status()
    if (status === 403 || status === 429) throw denied(status)
    if (!response?.ok() || new URL(page.url()).origin !== COMIX) throw new Error('Comix 暫時無法提供此內容。')
    await page.waitForSelector('body', { state: 'attached', timeout: 24_000 })
    const text = (await page.locator('body').innerText({ timeout: 4_000 }).catch(() => '')).slice(0, 280)
    if (/you (?:have been blocked|are unable to access)/i.test(text)) throw denied(403)
    if (/verify (that )?you are human|enable javascript and cookies|performing security verification/i.test(text)) throw new Error('Comix 暫時需要存取驗證，請稍後再試。')
    return response
  }

  private async initial(page: Page, path: string) {
    const response = await this.navigate(page, path)
    const markup = await response.text()
    const raw = /<script\b[^>]*\bid="initial-data"[^>]*>([\s\S]*?)<\/script>/i.exec(markup)?.[1]
    if (!raw || raw.length > 8_000_000) throw new Error('Comix 未有提供書目資料。')
    return JSON.parse(raw).queries as Record<string, unknown>
  }

  async discover(): Promise<Discover> {
    return this.withTab('catalog', async ({ page }) => {
      return discoverFrom(await this.initial(page, '/'))
    })
  }

  async search(query: string, current = 1): Promise<SearchPage> {
    return this.withTab('search', async ({ page }) => {
      // Read only the result of the public browse screen. The site's own page
      // constructs its requests, and authentication challenges are terminal.
      const payload = page.waitForResponse(r => {
        const url = new URL(r.url())
        return url.origin === COMIX && url.pathname === '/api/v1/manga' && r.request().method() === 'GET'
      }, { timeout: 45_000 }).then(async r => {
        if (r.status() === 403 || r.status() === 429) throw denied(r.status())
        const data = await r.json()
        if (!r.ok() || !Array.isArray(data?.result?.items)) throw new Error(readError)
        return data.result
      }).catch((e: unknown) => e instanceof Error && e.name === 'TimeoutError' ? e : sourceError(e))
      const paging = this.lastSearch === query && page.url().startsWith(COMIX + '/browse') ? page.locator('nav[aria-label="Pagination"]').first().getByRole('button', { name: String(current), exact: true }) : undefined
      if (paging && await paging.count() && !await paging.getAttribute('aria-current')) await paging.press('Enter')
      else await this.navigate(page, browsePath(query, current))
      const data = await payload
      if (data instanceof Error) throw data
      this.lastSearch = query
      const meta = data.meta ?? {}
      if (Number(meta.page) !== current) throw new Error('Comix 搜尋頁碼不符，請重試。')
      return { items: parseShelf(data.items), meta: {
        page: current, total: Number(meta.total) || 0, lastPage: Number(meta.lastPage) || current, hasNext: !!meta.hasNext,
      } }
    })
  }

  async book(hid: string, requested = 1, query = ''): Promise<BookPage> {
    if (!validHid(hid) || !Number.isInteger(requested) || requested < 1 || requested > 1000 || (query && !/^\d{1,6}(?:\.\d{1,4})?$/.test(query))) throw new Error('作品或章節編號無效')
    return this.withTab('book', async ({ page }) => {
      // The detail HTML can succeed while its chapter request is refused.
      // Stop the pending DOM wait and let the existing cooldown apply.
      let refuse!: (error:Error) => void
      const rejection = new Promise<never>((_,reject) => { refuse=reject })
      const check = (response:Response) => {
        const status=response.status()
        if(status!==403&&status!==429)return
        const url=new URL(response.url())
        if(url.origin===COMIX&&url.pathname==='/api/v1/manga/'+hid+'/chapters')refuse(denied(status))
      }
      page.on('response',check)
      try { return await Promise.race([rejection,this.readBook(page,hid,requested,query)]) }
      finally { page.off('response',check) }
    })
  }

  private async readBook(page:Page,hid:string,requested:number,query:string):Promise<BookPage>{
      let series = this.series.get(hid)
      const path = new URL(page.url()).pathname
      const chapterRoot = page.locator('.mpage__chapters')
      if ((!query && requested === 1) || !series || !path.match(new RegExp('^/title/' + hid + '(?:-|$)')) || !(await chapterRoot.count())) {
        const queries = await this.initial(page, '/title/' + hid)
        const key = JSON.stringify(['manga', 'detail', hid])
        series = parseSeries(queries[key]) ?? undefined
        if (!series || series.hid !== hid) throw new Error('Comix 暫時未有可閱讀的作品資料。')
        if (this.series.size > 32) this.series.clear()
        this.series.set(hid, series)
        if (!series.firstChapterUrl && !series.latestChapterUrl) return { series, chapters: [], page: 1, lastPage: 1, sourceCount: 0, complete: true }
        await chapterRoot.locator('.mchap-item').first().waitFor({ state: 'attached', timeout: 40_000 })
      }
      const search = chapterRoot.locator('input[inputmode="numeric"]').first()
      const queryChanged = await search.count() && await search.inputValue() !== query
      if (queryChanged) {
        const change = page.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/manga/' + hid + '/chapters', { timeout: 16_000 }).catch(() => null)
        await search.fill(query)
        const result = await change
        if (result && !result.ok()) throw new Error(readError)
        await page.waitForFunction(q => {
          const area = document.querySelector('.mpage__chapters')
          const active = area?.querySelector('[aria-current="page"]')
          const labels = Array.from(area?.querySelectorAll('.mchap-row__ch') ?? [])
          if (active && Number(active.textContent) !== 1) return false
          return q ? labels.some(e => e.textContent?.includes(q)) || /no chapters|no results|not found/i.test(area?.textContent ?? '') : labels.length > 0
        }, query, { timeout: 12_000 }).catch(() => { throw new Error('Comix 暫時未能找出指定章節。') })
      }
      let current = await chapterRoot.evaluate(root => Number(root.querySelector('[aria-current="page"]')?.textContent) || 1)
      // After a reconnect the requested page may be outside the current window.
      // Move using the site's visible pagination buttons, including first/last.
      const until = Date.now() + 70_000
      while (requested !== current) {
        if (Date.now() >= until) throw new Error('Comix 目錄仍在載入，請重試。')
        const nav = chapterRoot.locator('nav[aria-label="Pagination"]')
        const numbers = (await nav.locator('button').allTextContents()).map(Number).filter(n=>n>0)
        const count = await chapterRoot.evaluate(el => Number(el.textContent?.match(/of\s+([\d,]+)\s+items?/i)?.[1].replace(/,/g, '')) || 0)
        const last = Math.ceil(count/20)
        if (!numbers.length || (last && requested>last)) throw new Error('Comix 未提供此章節分頁。')
        const choices = [...numbers]
        if (await nav.getByRole('button',{name:'First page'}).count()) choices.push(1)
        if (last && await nav.getByRole('button',{name:'Last page'}).count()) choices.push(last)
        const next = choices.sort((a,b)=>Math.abs(a-requested)-Math.abs(b-requested))[0]!
        if(Math.abs(next-requested)>=Math.abs(current-requested)) throw new Error('Comix 未提供此章節分頁。')
        const name = numbers.includes(next) ? String(next) : next===1 ? 'First page' : 'Last page'
        const control = nav.getByRole('button', { name, exact: true })
        const previous = await chapterRoot.locator('.mchap-row__primary').first().getAttribute('href')
        await control.press('Enter', {timeout:5_000})
        await page.waitForFunction(({n,previous}) => {
          const root = document.querySelector('.mpage__chapters')
          const first = Number(root?.textContent?.match(/Showing\s+([\d,]+)/i)?.[1].replace(/,/g,''))
          const href = root?.querySelector('.mchap-row__primary')?.getAttribute('href')
          return Number(root?.querySelector('[aria-current="page"]')?.textContent) === n &&
            first === (n-1)*20+1 && !!href && href!==previous
        }, {n:next,previous}, { timeout: 22_000 })
        current = next
      }
      const result = await chapterRoot.evaluate(root => ({
        total: root.textContent?.match(/of\s+([\d,]+)\s+items?/i)?.[1].replace(/,/g, ''),
        hasNext: !!root.querySelector('[aria-label="Next page"]:not(:disabled)'),
        links: Array.from(root.querySelectorAll('.mchap-item')).map(item => {
          const primary = item.querySelector('.mchap-row__primary')
          return { href: primary?.getAttribute('href') || '', label: primary?.querySelector('.mchap-row__ch')?.textContent || '',
            name: primary?.querySelector('.mchap-row__name, .mchap-row__title')?.textContent || '',
            volume: item.querySelector('.mchap-row__vol')?.textContent || '', official: !!item.querySelector('.is-official') }
        }),
      }))
      if (!result.links.length && !query) throw new Error(readError)
      const chapters = result.links.flatMap((row) => parseChapter(hid, row) ?? [])
      if (query && !chapters.some(c => c.number === Number(query))) return { series, chapters: [], page: 1, lastPage: 1, sourceCount: 0, complete: false }
      if (chapters.length !== result.links.length) throw new Error('Comix 章節資料不完整，請重新載入。')
      const sourceCount = Number(result.total) || result.links.length
      const lastPage = Math.max(Math.ceil(sourceCount / 20), requested + Number(result.hasNext))
      if (!query && (result.hasNext && !result.total || result.links.length !== Math.min(20,sourceCount-(requested-1)*20))) throw new Error('Comix 目錄頁未載入完整，請重試。')
      return { series, chapters: preferredChapters(chapters), page: requested, lastPage, sourceCount, complete: !query && lastPage === 1 && !result.hasNext }
  }

  private async openReader(tab: Tab, path: string, id?: number) {
    if (!validChapter(path, id)) throw new Error('章節來源路徑無效')
    const { page, images } = tab
    if (new URL(page.url()).pathname !== path || !await page.locator('.rpage-page').count()) {
      images.clear()
      await this.navigate(page, path)
    }
    await page.locator('.rpage-page[data-page]').first().waitFor({ state: 'attached', timeout: 38_000 })
    if (new URL(page.url()).pathname.split('/').at(-1)?.split('-')[0] !== path.split('/').at(-1)?.split('-')[0]) throw new Error('章節連結已變更，請更新目錄。')
  }

  getChapterPages(chapter: Pick<SourceChapter, 'id' | 'url'>): Promise<SourcePage[]> {
    return this.withTab('reader', async tab => {
      await this.openReader(tab, chapter.url, chapter.id)
      const rows = await tab.page.locator('.rpage-page[data-page]').evaluateAll(nodes => nodes.map(item => {
        const [width, height] = (item as HTMLElement).style.aspectRatio.split('/').map(Number)
        return { position: Number(item.getAttribute('data-page')), width, height }
      }))
      if (!rows.length || rows.length > 1000 || rows.some((row, i) => i + 1 !== row.position || !(row.width > 0 && row.height > 0))) throw new Error('章節頁數或尺寸不完整，請重試。')
      return rows.map(row => ({ width: row.width!, height: row.height!, url: COMIX + chapter.url + '#page=' + row.position, scramble: false }))
    })
  }

  async downloadSource(rawUrl: string, request: SourceImageRequest = {}): Promise<SourceImage> {
    checkAccess()
    if (request.chapterUrl) {
      const pos = request.pagePosition ?? 0
      if (!Number.isSafeInteger(pos) || pos < 1 || pos > 1000 || !validChapter(request.chapterUrl)) throw new Error('章節頁碼無效')
      return this.withTab('reader', async tab => {
        await this.openReader(tab, request.chapterUrl!)
        const container = tab.page.locator('.rpage-page[data-page="' + pos + '"]')
        await container.scrollIntoViewIfNeeded({ timeout: 5500 })
        await tab.page.waitForFunction(position => {
          const root = document.querySelector('.rpage-page[data-page="' + position + '"]')
          const img = root?.querySelector('img')
          const canvas = root?.querySelector('canvas')
          return (img && img.complete && img.naturalWidth > 0) || (canvas && canvas.width > 0 && canvas.height > 0)
        }, pos, { timeout: 50_000 })
        const src = await container.evaluate(item => item.querySelector('img')?.currentSrc ?? '')
        if (src) {
          const loaded = await tab.images.get(src)
          if (loaded) return loaded
          // Use the URL of the rendered page only. Never accept a caller-supplied CDN location.
          const u = new URL(src)
          if (u.protocol !== 'https:' || u.username || u.password || u.port || !/^lov\.[a-z0-9-]+\.site$/.test(u.hostname) || !/^\/hi\/[a-zA-Z0-9_%-]+$/.test(u.pathname)) throw new Error('圖片來源未能確認')
          return this.readImage(u.href)
        }
        const png = await container.locator('canvas').evaluate(c => (c as HTMLCanvasElement).toDataURL('image/png'))
        if (png.length > 34_000_000 || !png.startsWith('data:image/png;base64,')) throw new Error('圖片資料無效')
        return { body: Buffer.from(png.slice(22), 'base64'), contentType: 'image/png' }
      })
    }
    if (!isAllowedSourceUrl(rawUrl)) throw new Error('圖片來源網域不受信任')
    return this.readImage(rawUrl).catch(e => { throw sourceError(e) })
  }

  private async readImage(url: string): Promise<SourceImage> {
    const ctx = await this.ready()
    const response = await ctx.request.get(url, { timeout: 35_000, maxRedirects: 0 })
    try {
      if (!response.ok() || Number(response.headers()['content-length']) > 24 * 1024 * 1024) throw new Error('圖片暫時未能載入')
      const contentType = imageType(response.headers()['content-type'] ?? '')
      const body = await response.body()
      if (!body.byteLength || body.length > 24 * 1024 * 1024) throw new Error('圖片資料大小無效')
      return { body, contentType }
    } finally { await response.dispose() }
  }

  async close() {
    this.generation++
    const browser = this.browser
    this.browser = undefined
    this.context = undefined
    this.tabs.clear()
    this.lastSearch = ''
    await browser?.close()
  }
}
