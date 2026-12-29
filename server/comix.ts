import { chromium, type Browser, type BrowserContext, type Page, type Response } from 'playwright-core'
import { filterKey, menus, parseFilters, parseTerms, ratingsFor, selectedTerms, termTypes, validTerm, isTermType, type TermLabels, type Filters, type Term, type TermType } from './filters.js'
import { config } from './config.js'
import { COMIX, comixOrigin, comixOrigins, allowedCover, browsePath, discoverFrom, parseChapter, parseSeries, parseShelf, validChapter, validHid, type BookPage, type Discover, type SearchPage } from './catalog.js'
import type { SourceChapter, SourcePage, SourceSeries } from './types.js'

export interface SourceImageRequest { chapterUrl?: string; pagePosition?: number; scramble?: boolean }
export interface SourceImage { body: Buffer; contentType: string }
export const verificationMessage='Comix 需要人機驗證。'
export interface VerificationState { pending:boolean; completed?:boolean }
export interface ComicSource {
  current?():string|undefined
  verificationState?(focus:boolean):Promise<VerificationState>
  discover(filters?:Filters): Promise<Discover>
  search(query: string, page?: number, filters?:Filters): Promise<SearchPage>
  suggest(type:TermType, text:string):Promise<Term[]>
  book(hid: string, page?: number, query?: string, filters?:Filters): Promise<BookPage>
  getChapterPages(chapter: Pick<SourceChapter, 'id' | 'url'>): Promise<SourcePage[]>
  downloadSource(rawUrl: string, request?: SourceImageRequest): Promise<SourceImage>
  close(): Promise<void>
}

let pauseUntil = 0
let pauseReason = ''
export class SourcePause extends Error {
  constructor(message:string,readonly until:number){super(message)}
}
export function getComixStatus(): { blocked: boolean; message?: string } {
  const message = process.env.COMIX_ACCESS_BLOCKED === '1'
    ? '已暫停來源存取，仍可閱讀已儲存的頁面。'
    : Date.now() < pauseUntil ? pauseReason : undefined
  return message ? { blocked: true, message } : { blocked: false }
}
const pauses = new Map<string,{until:number;message:string}>()
function titleId(path:string) { return /^\/title\/([a-z0-9]{2,24})(?:-|\/|$)/.exec(path)?.[1] }
export function checkAccess(hid?:string) {
  const { blocked, message } = getComixStatus()
  if (blocked) throw new SourcePause(message!,process.env.COMIX_ACCESS_BLOCKED==='1'?0:pauseUntil)
  const pause=hid&&pauses.get(hid)
  if(pause&&pause.until>Date.now())throw new SourcePause(pause.message,pause.until)
}
function denied(status: number, hid?:string, headers:Record<string,string>={}) {
  const now=Date.now(), retry=headers['retry-after']??''
  const retryAt=/^\d+$/.test(retry)?now+Number(retry)*1000:Date.parse(retry)
  const until=Math.max(now+5*60_000,Number.isFinite(retryAt)?retryAt:0)
  if(status===403&&hid&&headers['cf-mitigated']!=='challenge'&&!retry){
    const message=hid.startsWith('image:')?'Comix 暫時拒絕提供此頁圖片（403）。':'Comix 拒絕存取這套作品（403），請稍後再試或在原站確認存取權限。'
    for(const [id,entry] of pauses)if(entry.until<=now)pauses.delete(id)
    pauses.set(hid,{until,message})
    return new SourcePause(message,until)
  }
  pauseUntil = Math.max(pauseUntil,until)
  pauseReason = status === 429 ? 'Comix 請求次數已達上限，請稍後再試。' :
    headers['cf-mitigated']==='challenge' ? 'Comix 需要在原站完成驗證（403）。' : 'Comix 暫時拒絕連線（403），請稍後再試或在原站確認存取權限'
  return new SourcePause(pauseReason,pauseUntil)
}

// Only transport failures and unavailable servers can use another official
// origin. Never follow a refusal, challenge or rate limit to another domain.
const offline = (e:unknown) => e instanceof Error && (e.name==='TimeoutError' ||
  /(?:net::ERR_(?:NAME_NOT_RESOLVED|CONNECTION_(?:REFUSED|RESET|CLOSED|TIMED_OUT)|TIMED_OUT|NETWORK_CHANGED)|\b(?:ETIMEDOUT|ENOTFOUND|ECONNRESET|ECONNREFUSED|EAI_AGAIN)\b|Timeout \d+ms exceeded)/i.test(e.message))
type EndpointResponse={status:()=>number;headers:()=>Record<string,string>;dispose?:()=>Promise<void>}
export async function fromComix<T extends EndpointResponse>(path:string,request:(url:string)=>Promise<T|null>) {
  const hid=titleId(path)
  for(const origin of comixOrigins){
    checkAccess(hid)
    let response:T|null
    try{response=await request(origin+path)}
    catch(error){if(offline(error))continue;throw error}
    if(!response)throw new Error(readError)
    const status=response.status(),headers=response.headers?.()??{}
    if(status===403||status===429||headers['cf-mitigated']==='challenge'){
      await response.dispose?.()
      throw denied(status===429?429:403,hid,headers)
    }
    if([500,502,503,504,520,521,522,523,524].includes(status)&&!headers['retry-after']){
      await response.dispose?.()
      continue
    }
    return response
  }
  throw new Error(readError)
}
const browsePage=(raw:string)=>comixOrigins.some(origin=>raw.startsWith(origin+'/browse'))

// Some interstitials finish with a normal document navigation. Observe only
// that tab, without interacting with the challenge or making another request.
async function openDocument(page:Page,url:string,hold?:(target:URL)=>Error){
  const first=await page.goto(url,{waitUntil:'commit',timeout:12_000})
  if(!first||first.status()!==403)return first
  const headers=first.headers?.()??{}
  if(headers['cf-mitigated']!=='challenge'||headers['retry-after']||!headers['content-type']?.startsWith('text/html'))return first
  const target=new URL(first.url())
  const requested=new URL(url).pathname
  if(!comixOrigin(target.origin)||!(target.pathname===requested||
    (/^\/title\/[a-z0-9]+$/.test(requested)&&target.pathname.startsWith(requested+'-')&&!target.pathname.slice(requested.length).includes('/'))))return first
  const sameDocument=(raw:string)=>{
    const next=new URL(raw)
    return next.origin===target.origin&&next.pathname===target.pathname
  }
  let document:Response|undefined
  const observe=(response:Response)=>{
    if(!response.request().isNavigationRequest()||response.frame()!==page.mainFrame())return
    document=response
  }
  page.on('response',observe)
  try{
    // The interstitial may update history in-place; it is still the same
    // document until a new top-level HTTP response has actually arrived.
    const frame=await page.waitForEvent('framenavigated',{predicate:f=>!!document&&f===page.mainFrame(),timeout:10_000}).catch(()=>null)
    if(!document&&hold&&!page.isClosed()&&sameDocument(page.url()))throw hold(target)
    if(!document||!sameDocument(document.url()))return first
    const next=document.headers()
    if(document.status()===429||next['retry-after'])throw denied(document.status()===429?429:403,undefined,next)
    if(!frame||!sameDocument(frame.url())||!document.ok()||next['cf-mitigated']==='challenge'||!next['content-type']?.startsWith('text/html'))return first
    return document
  }finally{page.off('response',observe)}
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

type Tab = {
  page: Page
  images: Map<string, Promise<SourceImage | undefined>>
  refusals: Map<string,{status:number;headers:Record<string,string>}>
  failedPages:Set<number>
}
class PageUnavailable extends Error {}

// Looking backwards or jumping in a long chapter can evict the response
// from our small buffer while Chromium still has the rendered image.
async function renderedImage(page:Page,src:string):Promise<SourceImage|undefined>{
  if(!/^https:\/\/(?:(?:lov|wyr)\.[a-z0-9-]+\.site|(?:rxn|1xx)\.(?:[a-z0-9-]+\.site|kkplayer\.wtf))\/hi\/[A-Za-z0-9_%-]+(?:\?[^\s#]*)?$/.test(src))return
  const session=await page.context().newCDPSession(page)
  try{
    await session.send('Page.enable')
    const {frameTree}=await session.send('Page.getResourceTree')
    const image=frameTree.resources.find(item=>item.type==='Image'&&item.url===src)
    if(!image||image.failed||image.canceled||!image.contentSize||image.contentSize>24*1024*1024)return
    const contentType=imageType(image.mimeType)
    const result=await session.send('Page.getResourceContent',{frameId:frameTree.frame.id,url:src})
    if(!result.base64Encoded||!result.content||result.content.length>32*1024*1024)return
    return {body:Buffer.from(result.content,'base64'),contentType}
  }finally{await session.detach().catch(()=>{})}
}
const readError = 'Comix 暫時未能完成載入，請稍後再試'
function sourceError(error: unknown) {
  return error instanceof Error && /^(?:Comix |已暫停|章節|圖片|作品)/.test(error.message) && error.message.length < 130 ? error : new Error(readError)
}

// The public Browse page fetches selected names separately, sometimes just
// after the results. Only keep requested IDs. A slow label must not block a
// successful search, and later pages can reuse the first page's labels.
function watchLabels(page:Page,filters:Filters,previous?:TermLabels){
  const selected=selectedTerms(filters)
  const labels:TermLabels=structuredClone(previous??{})
  const missing=()=>termTypes.some(type=>selected[type].some(id=>!labels[type]?.[id]))
  let complete!:()=>void
  const ready=new Promise<void>(resolve=>{complete=resolve})
  const receive=async(r:Response)=>{
    const u=new URL(r.url()),type=u.searchParams.get('type')
    if(!comixOrigin(u.origin)||u.pathname!=='/api/v1/tags/by-ids'||!isTermType(type)||!selected[type].length)return
    if(r.status()===403||r.status()===429){denied(r.status(),undefined,r.headers?.());complete();return}
    if(!r.ok())return
    try {
      for(const row of parseTerms((await r.json())?.result)){
        if(selected[type].includes(row.id))(labels[type]??={})[row.id]=row.label
      }
      if(!missing())complete()
    }catch{ /* Names are optional. Keep the selection by ID. */ }
  }
  const listen=missing()
  if(listen)page.on('response',receive)
  return {
    async read(){
      if(missing()){
        const timer=setTimeout(complete,1500)
        await ready
        clearTimeout(timer)
      }
      return Object.keys(labels).length?structuredClone(labels):undefined
    },
    stop(){if(listen)page.off('response',receive)},
  }
}

export class ComixClient implements ComicSource {
  private browser?: Browser
  private interactive=false
  private context?: BrowserContext
  private launch?: Promise<BrowserContext>
  private tabs = new Map<string, Tab>()
  private tails = new Map<string, Promise<void>>()
  private generation = 0
  private series = new Map<string, SourceSeries>()
  private lastSearch = ''
  private lastLabels?: TermLabels
  private suggestions = new Map<string,Term[]>()
  // Only a visible, dedicated connector can offer a human handoff. Keep
  // the original tab while Comix handles the challenge and its own reload.
  private verified=false
  private verification?: {page:Page; matches:(url:URL)=>boolean; deadline:number; ready:()=>Promise<boolean>}
  private async pendingVerification() {
    const v=this.verification
    if(!v)return
    if(v.deadline<=Date.now()||v.page.isClosed()||!v.matches(new URL(v.page.url()))){
      if(this.verification===v)this.verification=undefined
      return
    }
    if(await v.ready().catch(()=>false)&&!v.page.isClosed()&&v.matches(new URL(v.page.url()))){
      if(this.verification===v){this.verified=true;this.verification=undefined}
      return
    }
    return v
  }
  async verificationState(focus:boolean): Promise<VerificationState> {
    const v=await this.pendingVerification()
    if(!v)return this.verified?{pending:false,completed:true}:{pending:false}
    if(focus)await v.page.bringToFront()
    return {pending:true}
  }
  private hold(page:Page,ready:()=>Promise<boolean>,target?:URL) {
    this.verified=false
    if(!this.interactive)return new Error(verificationMessage)
    const original=page.url().split('#')[0]
    // The provider may replace its own query string during verification.
    const matches=(url:URL)=>target?url.origin===target.origin&&url.pathname===target.pathname:url.href.split('#')[0]===original
    this.verification??={page,matches,ready,deadline:Date.now()+15*60_000}
    return new Error(verificationMessage)
  }

  private async protectedView<T>(page:Page,hid:string|undefined,view:'reader'|'book',task:(signal:AbortSignal)=>Promise<T>) {
    let refuse!:(error:Error)=>void
    const rejection=new Promise<never>((_,reject)=>{refuse=reject})
    const ctrl=new AbortController()
    const check=async(response:Response)=>{
      const status=response.status()
      if(status!==403&&status!==429)return
      const url=new URL(response.url())
      if(!comixOrigin(url.origin)||!url.pathname.startsWith('/api/v1/'))return
      if(view==='book'&&url.pathname!=='/api/v1/manga/'+hid+'/chapters')return
      const headers=response.headers?.()??{}
      if(status===403&&!headers['retry-after']&&headers['cf-mitigated']!=='challenge'&&headers['content-type']?.includes('application/json')){
        const data=await response.json().catch(()=>null)
        if(ctrl.signal.aborted)return
        if(data?.error==='captcha_required'&&comixOrigin(new URL(page.url()).origin)){
          const selector=view==='book'?'.mpage__chapters .mchap-item':'.rpage-page[data-page]'
          refuse(this.hold(page,async()=>!!await page.locator(selector).count()))
          return
        }
      }
      if(view==='book'||/\/chapters?\//.test(url.pathname))refuse(denied(status,hid,headers))
    }
    page.on('response',check)
    try{return await Promise.race([rejection,task(ctrl.signal)])}
    finally{ctrl.abort();page.off('response',check)}
  }

  private async ready(): Promise<BrowserContext> {
    if (this.browser?.isConnected() && this.context) return this.context
    if (this.launch) return this.launch
    const generation = this.generation
    if (this.browser) await this.browser.close().catch(() => undefined)
    this.launch = (async () => {
      let headless=config.browserHeadless
      const launch=()=>chromium.launch({
        headless, executablePath: config.browserExecutablePath,
        proxy: config.comixProxyUrl ? { server: config.comixProxyUrl } : undefined,
        args: ['--disable-dev-shm-usage'],
      })
      const browser=await launch().catch(e=>{
        // The private desktop may still be starting. Only recover a missing
        // display at launch, before any source request has been made.
        if(headless||!/Missing X server|cannot open display|without having a XServer/i.test(e.message))throw e
        headless=true
        return launch()
      })
      try {
        const context = await browser.newContext({ locale: 'zh-HK', viewport: { width: 1365, height: 900 }, serviceWorkers: 'block' })
        if (generation !== this.generation) throw new Error('Comix 連線已關閉，請重試')
        this.browser = browser
        this.interactive=!headless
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
    const refusals: Tab['refusals'] = new Map()
    page.on('popup', child => void child.close().catch(() => undefined))
    page.on('dialog', dialog => void dialog.dismiss().catch(() => undefined))
    if (name === 'reader') {
      page.on('response', response => {
        const uri = response.url()
        if (!uri.startsWith('https://') || response.request().resourceType() !== 'image') return
        const status=response.status(),headers=response.headers()
        // A reader also requests ads and other pages. Only act on a refusal
        // if this exact resource becomes the requested page's terminal error.
        if(status===403||status===429||headers['cf-mitigated']==='challenge'){
          if(refusals.size>=32)refusals.delete(refusals.keys().next().value!)
          refusals.set(uri,{status,headers:{'retry-after':headers['retry-after']??'','cf-mitigated':headers['cf-mitigated']??''}})
          return
        }
        if (!response.ok() || !headers['content-type']?.startsWith('image/')) return
        refusals.delete(uri)
        if (images.size >= 12) images.delete(images.keys().next().value!)
        images.set(uri, (async () => {
          const contentType = imageType(response.headers()['content-type']!)
          if (Number(response.headers()['content-length']) > 24 * 1024 * 1024) return
          const body = await response.body()
          if (body.length && body.length <= 24 * 1024 * 1024) return { body, contentType }
        })().catch(() => undefined))
      })
    }
    const tab = { page, images, refusals, failedPages:new Set<number>() }
    this.tabs.set(name, tab)
    return tab
  }

  private withTab<T>(name: string, task: (tab: Tab) => Promise<T>, hid?:string, imageKey?:string): Promise<T> {
    const generation = this.generation
    const started = Date.now()
    const run = async (retry: boolean): Promise<T> => {
      if (generation !== this.generation) throw new Error('Comix 連線已關閉，請重試')
      checkAccess(hid)
      if(imageKey)checkAccess(imageKey)
      if(await this.pendingVerification())throw new Error(verificationMessage)
      let tab = this.tabs.get(name)
      try {
        if (!tab || tab.page.isClosed() || !this.browser?.isConnected()) tab = await this.newTab(name)
        return await task(tab)
      } catch (error) {
        if (error instanceof PageUnavailable || (imageKey && error instanceof SourcePause) ||
            tab && this.verification?.page===tab.page) throw sourceError(error)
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
    const hold=(target:URL)=>{
      const selector=validChapter(path)?'.rpage-page[data-page]':'script#initial-data'
      return this.hold(page,async()=>!!await page.locator(selector).count(),target)
    }
    const response = await fromComix(path,url=>openDocument(page,url,this.interactive?hold:undefined))
    if (!response.ok() || !comixOrigin(new URL(page.url()).origin)) throw new Error('Comix 暫時無法提供此內容。')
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

  async discover(filters:Filters={}): Promise<Discover> {
    return this.withTab('catalog', async ({ page }) => {
      return discoverFrom(await this.initial(page, '/'), filters)
    })
  }

  // Use the public suggestion controls so Comix remains the source of tag
  // and creator IDs, including authors who share a display name.
  async suggest(type:TermType,text:string):Promise<Term[]> {
    if(!isTermType(type)||!validTerm(text))throw Error('Comix 搜尋條件無效。')
    const q=text.trim().toLowerCase()
    const key=type+'\n'+q
    const cached=this.suggestions.get(key)
    if(cached)return cached
    return this.withTab('terms',async({page})=>{
      const previous=this.suggestions.get(key)
      if(previous)return previous
      if(!browsePage(page.url()))await this.navigate(page,'/browse')
      const expand=page.getByRole('button',{name:/advanced filters/i})
      if(await expand.getAttribute('aria-expanded',{timeout:10000})!=='true')await expand.click()
      const label={author:'AUTHORS',artist:'ARTISTS',tag:'GENRES'}[type]
      const group=page.locator('.fdrop').filter({has:page.locator('.fdrop__label',{hasText:label})})
      const trigger=group.locator('.fdrop__btn')
      if(await trigger.getAttribute('aria-expanded',{timeout:5000})!=='true')await trigger.press('Enter',{timeout:4000})
      const field=page.getByPlaceholder(type==='tag'?'Type to add a tag, press Enter…':'Type to search '+type+'s…')
      const pending=page.waitForResponse(r=>{
        const u=new URL(r.url())
        return comixOrigin(u.origin)&&u.pathname==='/api/v1/tags/search'&&u.searchParams.get('type')===type&&u.searchParams.get('q')?.toLowerCase()===q
      },{timeout:9000}).catch(()=>null)
      await field.fill(q,{timeout:4000})
      const response=await pending
      if(response?.status()===403||response?.status()===429)throw denied(response.status(),undefined,response.headers?.())
      if(!response?.ok())throw Error(readError)
      // Dismiss the floating menu before opening another field. The tag
      // panel can otherwise cover the author and artist triggers.
      if(await trigger.getAttribute('aria-expanded')==='true')await trigger.press('Enter',{timeout:3500})
      const items=parseTerms((await response.json())?.result).slice(0,30)
      if(this.suggestions.size>=160)this.suggestions.delete(this.suggestions.keys().next().value!)
      this.suggestions.set(key,items)
      return items
    })
  }

  async search(query: string, current = 1, filters:Filters={}): Promise<SearchPage> {
    const values=parseFilters(filters)
    const key=JSON.stringify([query,filterKey(values)])
    return this.withTab('search', async ({ page }) => {
      // Read only the result of the public browse screen. The site's own page
      // constructs its requests, and authentication challenges are terminal.
      const payload = page.waitForResponse(r => {
        const url = new URL(r.url())
        return comixOrigin(url.origin) && url.pathname === '/api/v1/manga' && r.request().method() === 'GET'
      }, { timeout: 45_000 }).then(async r => {
        if (r.status() === 403 || r.status() === 429) throw denied(r.status(),undefined,r.headers?.())
        const data = await r.json()
        if (!r.ok() || !Array.isArray(data?.result?.items)) throw new Error(readError)
        return data.result
      }).catch((e: unknown) => e instanceof Error && e.name === 'TimeoutError' ? e : sourceError(e))
      const labels=watchLabels(page,values,this.lastSearch===key?this.lastLabels:undefined)
      try {
        const paging = this.lastSearch === key && page.url().startsWith(COMIX + '/browse') ? page.locator('nav[aria-label="Pagination"]').first().getByRole('button', { name: String(current), exact: true }) : undefined
        if (paging && await paging.count() && !await paging.getAttribute('aria-current')) await paging.press('Enter')
        else await this.navigate(page, browsePath(query, current, values))
        const data = await payload
        if (data instanceof Error) throw data
        this.lastSearch = key
        this.lastLabels=await labels.read()
        const meta = data.meta ?? {}
        if (Number(meta.page) !== current) throw new Error('Comix 搜尋頁碼不符，請重試。')
        return { ...(this.lastLabels&&{labels:this.lastLabels}), items: parseShelf(data.items,ratingsFor(values)), meta: {
          page: current, total: Number(meta.total) || 0, lastPage: Number(meta.lastPage) || current, hasNext: !!meta.hasNext,
        } }
      } finally { labels.stop() }
    })
  }

  async book(hid: string, requested = 1, query = ''): Promise<BookPage> {
    if (!validHid(hid) || !Number.isInteger(requested) || requested < 1 || requested > 1000 || (query && !/^\d{1,6}(?:\.\d{1,4})?$/.test(query))) throw new Error('作品或章節編號無效')
    return this.withTab('book', ({page}) =>
      this.protectedView(page,hid,'book',signal=>this.readBook(page,hid,requested,query,signal)),hid)
  }

  private async readBook(page:Page,hid:string,requested:number,query:string,signal:AbortSignal):Promise<BookPage>{
      let series = this.series.get(hid)
      const path = new URL(page.url()).pathname
      const chapterRoot = page.locator('.mpage__chapters')
      if ((!query && requested === 1) || !series || !path.match(new RegExp('^/title/' + hid + '(?:-|$)')) || !(await chapterRoot.count())) {
        const queries = await this.initial(page, '/title/' + hid)
        const key = JSON.stringify(['manga', 'detail', hid])
        series = parseSeries(queries[key],Object.keys(menus.content_rating)) ?? undefined
        if (!series || series.hid !== hid) throw new Error('Comix 暫時未有可閱讀的作品資料。')
        if (this.series.size > 32) this.series.clear()
        this.series.set(hid, series)
        if (!series.firstChapterUrl && !series.latestChapterUrl) return { series, chapters: [], page: 1, lastPage: 1, sourceCount: 0, complete: true }
        await chapterRoot.locator('.mchap-item').first().waitFor({ state: 'attached', timeout: 40_000 })
      }
      signal.throwIfAborted()
      const search = chapterRoot.locator('input[inputmode="numeric"]').first()
      const queryChanged = await search.count() && await search.inputValue() !== query
      if (queryChanged) {
        const change = page.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/manga/' + hid + '/chapters', { timeout: 16_000 }).catch(() => null)
        signal.throwIfAborted()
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
        signal.throwIfAborted()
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
            group: item.querySelector('.mchap-row__group')?.textContent || 'Unknown Group',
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
      return { series, chapters, page: requested, lastPage, sourceCount, complete: !query && lastPage === 1 && !result.hasNext }
  }

  private openReader(tab:Tab,path:string,id?:number) {
    return this.protectedView(tab.page,titleId(path),'reader',()=>this.loadReader(tab,path,id))
  }

  private async loadReader(tab: Tab, path: string, id?: number) {
    if (!validChapter(path, id)) throw new Error('章節來源路徑無效')
    checkAccess(titleId(path))
    const { page, images } = tab
    if (new URL(page.url()).pathname !== path || !await page.locator('.rpage-page').count()) {
      images.clear()
      tab.refusals.clear()
      tab.failedPages.clear()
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
    },titleId(chapter.url))
  }

  async downloadSource(rawUrl: string, request: SourceImageRequest = {}): Promise<SourceImage> {
    checkAccess()
    if (request.chapterUrl) {
      const pos = request.pagePosition ?? 0
      if (!Number.isSafeInteger(pos) || pos < 1 || pos > 1000 || !validChapter(request.chapterUrl)) throw new Error('章節頁碼無效')
      const imageKey='image:'+request.chapterUrl+'#'+pos
      return this.withTab('reader', async tab => {
        await this.openReader(tab, request.chapterUrl!)
        const container = tab.page.locator('.rpage-page[data-page="' + pos + '"]')
        await container.scrollIntoViewIfNeeded({ timeout: 5500 })
        // The source leaves a failed image in place. After the access check
        // above, retry just that page using the reader's own control.
        if(tab.failedPages.has(pos)){
          const retry=container.locator('button.rpage-page__retry')
          if(await retry.isVisible())await retry.click({timeout:2500})
          tab.failedPages.delete(pos)
        }
        const result=await tab.page.waitForFunction(position => {
          const root = document.querySelector('.rpage-page[data-page="' + position + '"]')
          const img = root?.querySelector('img')
          const canvas = root?.querySelector('canvas')
          if(img?.complete && img.naturalWidth>0 && img.currentSrc)return {src:img.currentSrc,failed:false}
          if(canvas && canvas.width>0 && canvas.height>0)return {src:'',failed:false}
          const retry=root?.querySelector('.rpage-page__retry')
          if(root?.classList.contains('is-errored')||retry?.getClientRects().length)return {src:img?.currentSrc||img?.src||'',failed:true}
          return false
        }, pos, { timeout: 16_000, polling:100 }).catch(error=>{
          if(error?.name==='TimeoutError'){
            tab.failedPages.add(pos)
            throw new PageUnavailable('Comix 圖片載入逾時。')
          }
          throw error
        })
        const state=await result.jsonValue().finally(()=>result.dispose())
        if(!state)throw new PageUnavailable('Comix 圖片未能載入。')
        const {src}=state
        if(state.failed){
          tab.failedPages.add(pos)
          const refusal=tab.refusals.get(src)
          if(refusal)throw denied(refusal.status===429?429:403,imageKey,refusal.headers)
          throw new PageUnavailable('Comix 圖片暫時未能載入。')
        }
        if (src) {
          const loaded = await tab.images.get(src)??await renderedImage(tab.page,src).catch(()=>undefined)
          if (loaded) return loaded
          // Use the URL of the rendered page only. Never accept a caller-supplied CDN location.
          const u = new URL(src)
          if (u.protocol !== 'https:' || u.username || u.password || u.port || !/^lov\.[a-z0-9-]+\.site$/.test(u.hostname) || !/^\/hi\/[a-zA-Z0-9_%-]+$/.test(u.pathname)) throw new Error('圖片來源未能確認')
          return this.readImage(u.href)
        }
        const png = await container.locator('canvas').evaluate(c => (c as HTMLCanvasElement).toDataURL('image/png'))
        if (png.length > 34_000_000 || !png.startsWith('data:image/png;base64,')) throw new Error('圖片資料無效')
        return { body: Buffer.from(png.slice(22), 'base64'), contentType: 'image/png' }
      },titleId(request.chapterUrl),imageKey)
    }
    if (!isAllowedSourceUrl(rawUrl)) throw new Error('圖片來源網域不受信任')
    if(await this.pendingVerification())throw new Error(verificationMessage)
    return this.readImage(rawUrl).catch(e => { throw sourceError(e) })
  }

  private async readImage(url: string): Promise<SourceImage> {
    const ctx = await this.ready()
    const response = allowedCover(url)
      ? await fromComix(new URL(url).pathname,src=>ctx.request.get(src,{timeout:10_000,maxRedirects:0}))
      : await ctx.request.get(url, { timeout: 35_000, maxRedirects: 0 })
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
    this.interactive=false
    this.verified=false
    this.verification=undefined
    const browser = this.browser
    this.browser = undefined
    this.context = undefined
    this.tabs.clear()
    this.lastSearch = ''
    await browser?.close()
  }
}
