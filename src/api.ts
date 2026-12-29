import { filterKey, readFilters } from '../server/filters'
import { bookCatalogue, catalogueCover, catalogueFilters, catalogueId, chapterCatalogue, type Catalogue } from './catalogue'
import type { Mark, Route, Series } from './types'
const base = '/transcomic/api'

export function waitForRetry(delay: number, signal?: AbortSignal | null) {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted()
    const stop = () => { clearTimeout(timer); reject(signal?.reason) }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve() }, delay)
    signal?.addEventListener('abort', stop, { once:true })
  })
}

const changedAccount='帳戶已變更，請重新載入。'
const returnScope='transcomic:return-scope'
// An empty scope is still loading. A detached page must never accept a late response.
let activeScope:string|null=''
export const hasAccountScope=()=>!!activeScope
let marks:Mark[]=[]
const unsynced=new Map<string,{mark:Mark;retryAt:number}>()
export function clearAccount(){
  activeScope=null
  marks=[]
  unsynced.clear()
  document.documentElement.style.visibility='hidden'
}
export function accountReturnPath(){
  if(activeScope===null)return '/transcomic/'
  // An expired session may resume a chapter, but only for its original reader.
  if(activeScope&&location.search){
    try{sessionStorage.setItem(returnScope,activeScope)}
    catch{return '/transcomic/'}
  }
  return location.pathname+location.search
}
function setAccount(value:string,changed:boolean) {
  if(activeScope===null)throw new AccessCheckError(changedAccount)
  if(!value&&!changed)return
  let expected=activeScope
  if(!expected){
    try{
      expected=sessionStorage.getItem(returnScope)??''
      sessionStorage.removeItem(returnScope)
    }catch{ /* No stored return path. */ }
  }
  // A full history restore can recreate an old reader without a pageshow cache hit.
  const entry=typeof history!=='undefined'&&location.search?history:undefined
  const owner=entry?.state?.transcomicScope
  if(changed||expected&&expected!==value||owner&&owner!==value){
    clearAccount()
    location.replace('/transcomic/')
    throw new AccessCheckError(changedAccount)
  }
  if(entry&&!owner){
    try{entry.replaceState({...entry.state,transcomicScope:value},'')}catch{ /* Inactive document. */ }
  }
  activeScope=value
}

export class AccessCheckError extends Error {
  constructor(message='暫時未能核實漫畫權限，請重試。') { super(message) }
}

export class ConnectionError extends Error {
  // A server response can defer retries to the foreground scheduler, even
  // when it has no explicit deadline. Only transport loss gets quick retries.
  readonly retryAt?:number
  constructor(message='暫時連不上漫畫服務，請檢查網絡後再試。',retryAt?:number) {
    super(message)
    this.retryAt=retryAt
  }
}

export function recoveryDelay(failures:number){
  return Math.min(60_000,5000*2**Math.min(failures,4))
}

export function temporaryResponse(status:number,until:number){
  return [408,500,502,503,504,520,521,522,523,524].includes(status)||(status===429&&until>0)
}

export function retryDeadline(value:string|null){
  if(!value)return 0
  const now=Date.now()
  const time=/^\d+$/.test(value)?now+Number(value)*1000:Date.parse(value)
  return Number.isFinite(time)?Math.max(now+1000,time):0
}

export class ReaderTimeout extends ConnectionError {}

export class UnconfirmedSubmission extends ConnectionError {
  constructor(){
    super('未能連接漫畫服務，請先查看翻譯進度，確認是否已提交。')
  }
}

class MissingReceipt extends Error {}

function submission(path:string){
  return /^\/premium\/(?:batch|translate|jobs\/[\w-]+\/retry-page|chapters\/\d+\/corrections)$/.test(path)
}

function accepted(path:string,value:unknown){
  if(!value||typeof value!=='object')return false
  const data=value as Record<string,unknown>
  if(path.endsWith('/retry-page'))return data.ok===true
  if(path.endsWith('/corrections'))return Array.isArray(data.jobs)
  if(!Array.isArray(data.reused))return false
  if(path==='/premium/translate')return Array.isArray(data.skipped)&&!!data.premium
  return Array.isArray(data.jobs)&&Array.isArray(data.joined)
}

export class SourceWait extends Error {
  readonly until:number
  constructor(message:string,until:number){super(message);this.until=until}
}

// Only page reads returned by the chapter service may carry the account scope.
function chapterImage(path:string) {
  return /^\/source-image\?chapterId=\d+&position=\d+(?:&retry=\d{1,16})?$/.test(path)
    || /^\/media\/(?:original|translated)\/\d+\/\d+(?:\?retry=\d{1,16})?$/.test(path)
    || /^\/media\/translated\/\d+\/\d+\?lang=(?:zh-Hant|zh-Hans|ja|ko)(?:&retry=\d{1,16})?$/.test(path)
    || /^\/premium\/(?:batch|lettering)\/\d+\/\d+\?v=[a-f0-9-]{36}(?:&layout=[234])?(?:&retry=\d{1,16})?$/.test(path)
    || /^\/premium\/[a-f0-9-]{36}\/pages\/\d+(?:\?retry=\d{1,16})?$/.test(path)
}

export async function sourcePage(url:string,signal:AbortSignal) {
  const path=url.slice(base.length)
  if(!url.startsWith(base)||!chapterImage(path))throw new SourceWait('無效頁面',0)
  const image=await request(path,{signal,headers:{Accept:'image/webp, image/png, image/jpeg, application/json'}})
  if(!(image instanceof Blob)||!image.size)throw new SourceWait('圖片內容無效。',0)
  return image
}

async function request(path:string, init?: RequestInit) {
  if(activeScope===null)throw new AccessCheckError(changedAccount)
  const metadata=/^\/chapters\/\d+\/pages(?:\?content_rating=[a-z,%0-9A-F]+)?$/.test(path)
  const source=chapterImage(path)
  const reader=metadata||source
  const local=path==='/library'||path==='/translation-status'||path==='/reading'||path==='/catalogue/chinese'||path==='/comix/verification'||path.includes('?local=1')
  const timeout=source?24_000:metadata?18_000:local?12_000:
    path.startsWith('/premium/submissions/')?5000:
    path==='/premium/translate'||path==='/premium/prepare'||path.endsWith('/result')?120_000:
    submission(path)?20_000:
    /^\/(?:jobs(?:\?|\/|$)|library\/|premium\/chapters\/|chapters\/\d+\/previews|search\/suggestions)/.test(path)?15_000:
    /^\/(?:search\?|discover\?|books\/)/.test(path)?60_000:0
  if(timeout) {
    const controller=new AbortController()
    const abort=()=>controller.abort()
    init?.signal?.throwIfAborted()
    init?.signal?.addEventListener('abort',abort,{once:true})
    const timer=setTimeout(abort,timeout)
    try{return await readResponse(path,{...init,signal:controller.signal},reader)}
    catch(e){
      init?.signal?.throwIfAborted()
      if(controller.signal.aborted&&!reader)throw new ConnectionError('連線逾時。',0)
      if(controller.signal.aborted)throw new ReaderTimeout(source?'圖片載入逾時。':'漫畫頁面載入逾時。')
      throw e
    }finally{
      clearTimeout(timer)
      init?.signal?.removeEventListener('abort',abort)
    }
  }
  return readResponse(path,init,false)
}

async function readResponse(path:string, init:RequestInit|undefined, reader:boolean) {
  const signal=init?.signal
  let response:Response
  try{
    response=await fetch(base + path, {
      ...init, signal, credentials: 'same-origin',
      headers: { Accept: 'application/json', ...(activeScope?{'X-Transcomic-Scope':activeScope}:{}), ...(init?.body ? { 'Content-Type': 'application/json' } : {}), ...init?.headers },
    })
  }catch(e){
    init?.signal?.throwIfAborted()
    if(e instanceof TypeError||signal?.aborted)throw new ConnectionError()
    throw e
  }
  if (response.status === 401 || response.status === 403 || response.redirected || response.headers.get('cf-mitigated')==='challenge') {
    window.dispatchEvent(new Event('aulama:check-session'))
    // Only Aulama ID can confirm that the shared session has expired.
    throw new AccessCheckError()
  }
  if(response.ok&&chapterImage(path)){
    init?.signal?.throwIfAborted()
    setAccount(response.headers.get('X-Transcomic-Scope')??'',false)
    const type=response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
    if(!type||!/^image\/(?:webp|png|jpeg)$/.test(type)){
      void response.body?.cancel().catch(()=>{})
      throw new SourceWait('圖片內容無效。',0)
    }
    const blob=await response.blob()
    init?.signal?.throwIfAborted()
    setAccount(response.headers.get('X-Transcomic-Scope')??'',false)
    return blob
  }
  const until=retryDeadline(response.headers.get('Retry-After'))
  const transient=temporaryResponse(response.status,until)
  if(reader&&transient&&until){
    const reason=await response.json().catch(()=>null)
    init?.signal?.throwIfAborted()
    setAccount(response.headers.get('X-Transcomic-Scope')??'',response.status===409&&reason?.error===changedAccount)
    throw new SourceWait(typeof reason?.error==='string'&&reason.error||'來源暫時無法提供圖片。',until)
  }
  const catalogue=path==='/catalogue/chinese'||!reader&&(init?.method??'GET')==='GET'&&/^\/(?:library|translation-status|jobs|discover|search|books\/[a-z0-9]+|premium\/chapters\/\d+|chapters\/\d+\/previews)(?:\?|$)/.test(path)
  if (!response.headers.get('content-type')?.includes('application/json')) {
    void response.body?.cancel().catch(()=>{})
    const message='未能連接漫畫服務，請稍後再試。'
    if(transient||response.ok&&(reader||catalogue||submission(path)))throw new ConnectionError(message,until||undefined)
    throw new Error(message)
  }
  let body:{error?:string}
  try{body=await response.json()}
  catch{
    init?.signal?.throwIfAborted()
    if(response.ok||transient&&(catalogue||reader||submission(path)))throw new ConnectionError(undefined,until||undefined)
    throw new Error('未能完成操作，請再試。')
  }
  init?.signal?.throwIfAborted()
  // The gateway returns a scope mismatch before adding its normal scope header.
  setAccount(response.headers.get('X-Transcomic-Scope')??'',response.status===409&&body?.error===changedAccount)
  if(response.status===404&&path.startsWith('/premium/submissions/'))throw new MissingReceipt()
  if(!body||typeof body!=='object')throw response.ok||transient?new ConnectionError(undefined,until):new Error('回應資料無效。')
  if(!response.ok&&reader){
    const message=body.error??'未能載入漫畫。'
    if(/驗證|已暫停|拒絕|403|存取權限|次數已達上限/.test(message)||!transient)throw new SourceWait(message,0)
    throw new ConnectionError(message)
  }
  if (!response.ok) {
    const message=body.error ?? '未能完成操作，請再試。'
    if(catalogue&&path.startsWith('/books/')&&response.status===503&&/^Comix .*?(?:驗證|拒絕|403|存取權限)/.test(message))
      throw new SourceWait(message,until)
    if(submission(path)&&transient&&response.status!==429&&!/驗證|已暫停|拒絕|權限|未啟用|額度|次數已達上限/.test(message))
      throw new ConnectionError(message,until)
    if(transient&&(catalogue||path==='/reading')&&!/驗證|已暫停|拒絕|403|存取權限|未獲授權|已處理/.test(message)&&
       (until||!message.includes('次數已達上限')))throw new ConnectionError(message,until)
    throw new Error(message)
  }
  if(catalogue){
    const data=body as Record<string,unknown>
    const book=data.book as {series?:{hid?:string}}|undefined
    if(path.startsWith('/books/')&&book&&book.series?.hid!==path.slice(7).split('?')[0])
      throw new Error('作品識別碼不符，請重試。')
    if((path==='/library'||path==='/catalogue/chinese'||path.startsWith('/jobs')||path.startsWith('/search'))&&!Array.isArray(data.items)
        ||path==='/translation-status'&&typeof (data.premium as {allowed?:unknown}|null)?.allowed!=='boolean'
        ||path.startsWith('/premium/chapters/')&&!Array.isArray(data.jobs)
        ||/^\/premium\/chapters\/\d+$/.test(path)&&(!Array.isArray(data.sheets)||!data.premium)
        ||path.includes('/previews?')&&(!data.images||typeof data.images!=='object')
        ||path.startsWith('/discover')&&![data.trending,data.updates,data.newTitles].every(Array.isArray))
      throw new ConnectionError('漫畫資料未完整，正在重新載入。',0)
  }
  if(path==='/library') {
    const list=(body as {marks?:Mark[]}).marks
    if(Array.isArray(list)){
      const latest=new Map(list.map(m=>[m.hid,m]))
      for(const m of marks){
        const remote=latest.get(m.hid)
        if(remote?m.time>remote.time:unsynced.has(m.hid))latest.set(m.hid,m)
      }
      marks=[...latest.values()].sort((a,b)=>b.time-a.time).slice(0,80)
    }
  }
  return body
}

async function submitOnce<T>(path:string,init:RequestInit):Promise<T>{
  const scope=activeScope
  const id=scope&&globalThis.crypto?.randomUUID?.()
  try{
    const result=await request(path,id?{...init,headers:{...init.headers,'X-Transcomic-Request':id}}:init)
    if(!accepted(path,result))throw new ConnectionError()
    return result as T
  }catch(e){
    init.signal?.throwIfAborted()
    if(!(e instanceof ConnectionError))throw e
    // The server may have committed the job before the reply was lost.
    // Only look up this account's exact receipt, never infer success from
    // similar chapters or repeat the paid operation.
    for(let attempt=0;id&&scope===activeScope&&(e.retryAt??0)<=Date.now()&&attempt<2;attempt++){
      if(attempt)await waitForRetry(900,init.signal)
      if(scope!==activeScope||globalThis.navigator?.onLine===false||globalThis.document?.hidden)break
      try{
        const receipt=await request('/premium/submissions/'+id,{signal:init.signal,cache:'no-store'})
        if(accepted(path,receipt))return receipt as T
        break
      }catch(readError){
        init.signal?.throwIfAborted()
        if(readError instanceof AccessCheckError)throw readError
        if(!(readError instanceof MissingReceipt))break
      }
    }
    throw new UnconfirmedSubmission()
  }
}

export async function api<T>(path:string, init?:RequestInit):Promise<T>{
  if(init?.method==='POST'&&submission(path))return submitOnce(path,init)
  // A link can drop before the headers or halfway through the body.
  // Only retry reads. A lost reply does not mean a paid job was rejected.
  const delays=[450,1250]
  for(let i=0;;i++){
    init?.signal?.throwIfAborted()
    const readPath=i&&/^\/(?:search|discover)\?/.test(path)&&!path.includes('&recover=1')?path+'&recover=1':path
    try{return await request(readPath,init) as T}
    catch(e){
      if(!(e instanceof ConnectionError)||e.retryAt!==undefined||e instanceof ReaderTimeout||(init?.method??'GET')!=='GET'||i>=delays.length)throw e
      await waitForRetry(delays[i],init?.signal)
    }
  }
}

export const sourceImage = (url?: string) => url&&catalogueCover(url) ? base + '/source-image?url=' + encodeURIComponent(url) : ''
export function parseRoute(): Route {
  const p = new URL(location.href).searchParams
  const area = p.get('view')
  const book = /^[a-z0-9]{2,24}$/.test(p.get('book') || '') ? p.get('book')! : undefined
  const read = /^\d{1,14}$/.test(p.get('read') || '') ? Number(p.get('read')) : undefined
  const filters=readFilters(p)
  // Old search and shelf links belong to Comix. A fresh launch may restore a saved choice.
  let source:Catalogue|undefined
  if(p.has('source'))source=catalogueId(p.get('source'))
  else if(book)source=bookCatalogue(book)
  else if(read)source=chapterCatalogue(read)
  else if(p.has('q')||p.has('shelf')||Object.keys(filters).length)source='comix'
  return {
    area: area === 'library' || area === 'jobs' ? area : 'explore',
    source,
    q: p.get('q')?.slice(0, 100).trim() || undefined,
    filters: catalogueFilters(source??'comix',filters),
    page: Math.max(1, Math.min(1000, Math.trunc(Number(p.get('page'))) || 1)),
    book,
    read,
    shelf: p.get('shelf') || undefined,
    imagePage: p.has('read') && /^\d{1,5}$/.test(p.get('image') || '') ? Number(p.get('image')) : undefined,
  }
}
export function searchParams({q='',page=1,source='comix',filters={}}:Route) {
  const params=new URLSearchParams({q,page:String(page)})
  if(source!=='comix')params.set('source',source)
  const options=filterKey(catalogueFilters(source,filters))
  return params.toString()+(options?'&'+options:'')
}
export function hrefFor(route: Route) {
  const url = new URL(location.href)
  url.search = ''
  const p = url.searchParams
  if (route.area !== 'explore') p.set('view',route.area)
  if (route.source && (route.source!=='comix'||bookCatalogue(route.book)!=='comix')) p.set('source',route.source)
  if (route.q) p.set('q',route.q)
  if (route.filters) new URLSearchParams(filterKey(catalogueFilters(route.source??'comix',route.filters))).forEach((v,k)=>p.set(k,v))
  if (route.page && route.page > 1) p.set('page',String(route.page))
  if (route.book) p.set('book',route.book)
  if (route.read) p.set('read',String(route.read))
  if (route.shelf) p.set('shelf',route.shelf)
  if (route.read && route.imagePage) p.set('image',String(route.imagePage))
  return url.pathname + url.search
}
export const errorText = (error: unknown) => error instanceof Error && !/fetch failed|Failed to fetch|networkerror|Load failed/i.test(error.message) ? error.message : '暫時連不上漫畫服務，請檢查網絡後再試。'
function localKey(key:string){
  if(key!=='catalogue'&&!key.startsWith('group:')&&!key.startsWith('reader:'))return 'transcomic:'+key
  if(activeScope)return 'transcomic:'+activeScope+':'+key
}
export function readLocal<T>(key: string, fallback: T): T {
  const name=localKey(key)
  if(!name)return fallback
  try { return JSON.parse(localStorage.getItem(name) ?? 'null') ?? fallback } catch { return fallback }
}
export function writeLocal(key: string, value: unknown) {
  const name=localKey(key)
  if(!name)return
  try { localStorage.setItem(name, JSON.stringify(value)) } catch { /* Private browsing can disable storage. */ }
}
export function readingMarks() { return marks }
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
export function resumeMarks(_library: SavedTitle[]) { return readingMarks() }
let saving=Promise.resolve()
export function saveMark(mark: Mark) {
  if(!activeScope)return
  const first=marks[0]
  if(first?.id===mark.id&&first.page===mark.page)return
  marks = [mark,...marks.filter(m=>m.hid!==mark.hid)].slice(0,80)
  unsynced.delete(mark.hid)
  syncMark(mark)
}

// Only the current position is a replaceable write. A previous page or a
// detached account may never overwrite a newer reading position.
function syncMark(mark:Mark){
  const scope=activeScope
  const current=()=>scope&&scope===activeScope&&marks.find(m=>m.hid===mark.hid)===mark
  saving=saving.then(async()=>{
    if(!current())return
    const send=()=>api('/reading',{method:'PUT',keepalive:true,body:JSON.stringify({id:mark.id,page:mark.page})})
    try{await send()}
    catch(e){
      if(!(e instanceof ConnectionError)||e.retryAt!==undefined||navigator.onLine===false||!current())throw e
      await waitForRetry(900)
      if(current())await send()
    }
  }).catch(e=>{
    if(!current())return
    if(e instanceof ConnectionError)unsynced.set(mark.hid,{mark,retryAt:e.retryAt??0})
    window.dispatchEvent(new Event('transcomic:progress-failed'))
  })
}
export function resumeReadingSync(){
  for(const [hid,{mark,retryAt}] of unsynced){
    if(retryAt>Date.now())continue
    unsynced.delete(hid)
    syncMark(mark)
  }
}
