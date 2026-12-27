import { filterKey, readFilters } from '../server/filters'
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
let marks:Mark[]=[]
const unsynced=new Map<string,Mark>()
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
  constructor(message='暫時連不上漫畫服務，請檢查網絡後再試。') { super(message) }
}

export class ReaderTimeout extends ConnectionError {}

export class SourceWait extends Error {
  readonly until:number
  constructor(message:string,until:number){super(message);this.until=until}
}

// Only page reads returned by the chapter service may carry the account scope.
function chapterImage(path:string) {
  return /^\/source-image\?chapterId=\d+&position=\d+(?:&retry=\d{1,16})?$/.test(path)
    || /^\/media\/(?:original|translated)\/\d+\/\d+(?:\?retry=\d{1,16})?$/.test(path)
    || /^\/media\/translated\/\d+\/\d+\?lang=(?:zh-Hant|zh-Hans|ja|ko)(?:&retry=\d{1,16})?$/.test(path)
    || /^\/premium\/(?:batch|lettering)\/\d+\/\d+\?v=[a-f0-9-]{36}(?:&layout=[23])?(?:&retry=\d{1,16})?$/.test(path)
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
  const metadata=/^\/chapters\/\d+\/pages$/.test(path)
  const source=chapterImage(path)
  if(metadata||source) {
    const controller=new AbortController()
    const abort=()=>controller.abort()
    init?.signal?.throwIfAborted()
    init?.signal?.addEventListener('abort',abort,{once:true})
    const timer=setTimeout(abort,source?24_000:18_000)
    try{return await readResponse(path,{...init,signal:controller.signal},true)}
    catch(e){
      init?.signal?.throwIfAborted()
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
  const local=path==='/library'||path==='/translation-status'||path==='/reading'||path.includes('?local=1')
  const timeout=local?12_000:(path==='/jobs'||path.startsWith('/jobs?'))?15_000:0
  const signal=timeout&&typeof AbortSignal.any==='function'
    ?AbortSignal.any([...(init?.signal?[init.signal]:[]),AbortSignal.timeout(timeout)])
    :init?.signal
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
  if (response.status === 401 || response.status === 403 || response.redirected) {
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
  const wait=response.headers.get('Retry-After')
  if(reader&&!response.ok&&wait){
    const until=/^\d+$/.test(wait)?Date.now()+Number(wait)*1000:Date.parse(wait)
    if(Number.isFinite(until)){
      const reason=await response.json().catch(()=>null)
      init?.signal?.throwIfAborted()
      setAccount(response.headers.get('X-Transcomic-Scope')??'',response.status===409&&reason?.error===changedAccount)
      throw new SourceWait(typeof reason?.error==='string'&&reason.error||'來源暫時無法提供圖片。',Math.max(Date.now()+1000,until))
    }
  }
  if (!response.headers.get('content-type')?.includes('application/json')) {
    void response.body?.cancel().catch(()=>{})
    const message='未能連接漫畫服務，請稍後再試。'
    if([500,502,503,504].includes(response.status))throw new ConnectionError(message)
    throw new Error(message)
  }
  let body:{error?:string}
  try{body=await response.json()}
  catch{
    init?.signal?.throwIfAborted()
    if(response.ok)throw new ConnectionError()
    throw new Error('未能完成操作，請再試。')
  }
  init?.signal?.throwIfAborted()
  // The gateway returns a scope mismatch before adding its normal scope header.
  setAccount(response.headers.get('X-Transcomic-Scope')??'',response.status===409&&body.error===changedAccount)
  if(!response.ok&&reader){
    const message=body.error??'未能載入漫畫。'
    if(/驗證|已暫停|拒絕|403|存取權限|次數已達上限/.test(message)||response.status<500)throw new SourceWait(message,0)
    throw new ConnectionError(message)
  }
  if (!response.ok) throw new Error(body.error ?? '未能完成操作，請再試。')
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

export async function api<T>(path:string, init?:RequestInit):Promise<T>{
  // A link can drop before the headers or halfway through the body.
  // Only retry reads. A lost reply does not mean a paid job was rejected.
  const delays=[450,1250]
  for(let i=0;;i++){
    init?.signal?.throwIfAborted()
    try{return await request(path,init) as T}
    catch(e){
      if(!(e instanceof ConnectionError)||e instanceof ReaderTimeout||(init?.method??'GET')!=='GET'||i>=delays.length)throw e
      await waitForRetry(delays[i],init?.signal)
    }
  }
}

export const sourceImage = (url?: string) => url && (/^https:\/\/comix\.(?:li|st|ws)\/images\/covers\//.test(url) || url.startsWith('https://static.comix.to/')) ? base + '/source-image?url=' + encodeURIComponent(url) : ''
export function parseRoute(): Route {
  const p = new URL(location.href).searchParams
  const area = p.get('view')
  return {
    area: area === 'library' || area === 'jobs' ? area : 'explore',
    q: p.get('q')?.slice(0, 100).trim() || undefined,
    filters: readFilters(p),
    page: Math.max(1, Math.min(1000, Math.trunc(Number(p.get('page'))) || 1)),
    book: /^[a-z0-9]{2,24}$/.test(p.get('book') || '') ? p.get('book')! : undefined,
    read: /^\d{1,14}$/.test(p.get('read') || '') ? Number(p.get('read')) : undefined,
    shelf: p.get('shelf') || undefined,
    imagePage: p.has('read') && /^\d{1,5}$/.test(p.get('image') || '') ? Number(p.get('image')) : undefined,
  }
}
export function searchParams({q='',page=1,filters}:Route) {
  const options=filterKey(filters)
  return new URLSearchParams({q,page:String(page)}).toString()+(options?'&'+options:'')
}
export function hrefFor(route: Route) {
  const url = new URL(location.href)
  url.search = ''
  const p = url.searchParams
  if (route.area !== 'explore') p.set('view',route.area)
  if (route.q) p.set('q',route.q)
  if (route.filters) new URLSearchParams(filterKey(route.filters)).forEach((v,k)=>p.set(k,v))
  if (route.page && route.page > 1) p.set('page',String(route.page))
  if (route.book) p.set('book',route.book)
  if (route.read) p.set('read',String(route.read))
  if (route.shelf) p.set('shelf',route.shelf)
  if (route.read && route.imagePage) p.set('image',String(route.imagePage))
  return url.pathname + url.search
}
export const errorText = (error: unknown) => error instanceof Error && !/fetch failed|Failed to fetch|networkerror|Load failed/i.test(error.message) ? error.message : '暫時連不上漫畫服務，請檢查網絡後再試。'
function localKey(key:string){
  if(!key.startsWith('group:')&&!key.startsWith('reader:'))return 'transcomic:'+key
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
      if(!(e instanceof ConnectionError)||navigator.onLine===false||!current())throw e
      await waitForRetry(900)
      if(current())await send()
    }
  }).catch(e=>{
    if(!current())return
    if(e instanceof ConnectionError)unsynced.set(mark.hid,mark)
    window.dispatchEvent(new Event('transcomic:progress-failed'))
  })
}
export function resumeReadingSync(){
  for(const mark of unsynced.values())syncMark(mark)
  unsynced.clear()
}
