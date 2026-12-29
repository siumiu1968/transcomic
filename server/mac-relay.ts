import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import express, {type Request} from 'express'
import sharp from 'sharp'
import { allowedOperation, publicVerification, type Operation } from './bridge.js'
import { COMIX, allowedCover, browsePath, legacyCover, parseSeries, type SearchPage } from './catalog.js'
import { checkedCatalogue, maxPage } from './chrome-import.js'
import { checkAccess, SourcePause, verificationMessage, type ComicSource, type SourceImageRequest } from './comix.js'
import { menus, ratingsFor, type Filters, type TermType } from './filters.js'
import type { Store } from './db.js'
import type { SourceChapter, SourceSeries } from './types.js'

type Task=Exclude<Operation,{op:'suggest'|'discover'}>
type Work={id:string;task:Task;expires:number;uploadUntil?:number;sent:boolean;finish:(value:unknown)=>void;fail:(error:Error)=>void}
type Reply={data?:unknown;error?:unknown}
type Link={device:string;covers:boolean;timer:NodeJS.Timeout;jobs:Map<string,Work>;wake?:(superseded?:boolean)=>void}
const offline='Comix 無法連接這部 Mac，請確認 Chrome 已開啟轉接。'
export class MacVerification extends SourcePause {
  constructor(){super(verificationMessage,0)}
}
class PageTimeout extends Error {
  constructor(){super('Comix 在這部 Mac 載入頁面逾時。');this.name='TimeoutError'}
}
const invalid=()=>new Error('Comix 頁面未能完整讀取，請在 Mac 確認原站顯示正常。')
const positive=(v:unknown,max:number):v is number=>Number.isSafeInteger(v)&&Number(v)>0&&Number(v)<=max
const devicePattern=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

export function macReadTtl(remaining:number,paired:boolean,batchSlot?:number){
  const available=Math.max(0,remaining-800)
  if(batchSlot===undefined)return available
  // The first page captures one MHTML archive for its neighbours too. Give
  // paired reads time for a larger chapter, never borrowing upload time.
  const cap=paired?12_000+2_500*(batchSlot-1):5_500+3_500*(batchSlot-1)
  return Math.min(available,cap)
}

export function searchResult(value:unknown,n:number,filters:Filters):SearchPage{
  const {items,meta,selectedRatings}=(value??{}) as SearchPage&{selectedRatings?:string[]}
  const selected=ratingsFor(filters)
  if(!Array.isArray(selectedRatings)||selectedRatings.length!==selected.length||
      !selected.every(r=>selectedRatings.includes(r))||!Array.isArray(items)||!meta)throw invalid()
  const {page,total,lastPage,hasNext}=meta
  if(page!==n||typeof total!=='number'||!Number.isSafeInteger(total)||total<0||total>10_000_000||
    lastPage!==Math.max(1,Math.ceil(total/28))||page>lastPage||hasNext!==(page<lastPage)||
    items.length!==Math.min(28,total-(page-1)*28))throw invalid()
  const seen=new Set<string>()
  const series=items.map(item=>{
    const result=parseSeries({...item,ratedAvg:item?.rating,contentRating:item?.contentRating??selected[0]},selected)
    if(!result||seen.has(result.hid))throw invalid()
    if(!item.contentRating&&selected.length>1)delete result.contentRating
    seen.add(result.hid)
    return result
  })
  return {items:series,meta:{page,total,lastPage,hasNext}}
}

// A bounded per-account queue. Jobs are delivered at most once. Only a live,
// authenticated Chrome tab can post the result, and never an arbitrary URL.
export class MacRelay implements ComicSource {
  private readonly account=new AsyncLocalStorage<string>()
  private readonly pairedReader=new AsyncLocalStorage<boolean>()
  private readonly links=new Map<string,Link>()
  private readonly pauses=new Map<string,SourcePause>()
  private readonly coverPauses=new Map<string,SourcePause>()
  private readonly previews=new Map<string,SourceSeries>()
  constructor(private source:ComicSource,private store:Store,private known:(hid:string)=>SourceSeries|undefined){}
  run<T>(id:string,fn:()=>T){return this.account.run(id,fn)}
  paired<T>(fn:()=>T){return this.pairedReader.run(true,fn)}
  current(){return this.account.getStore()}
  connected(){return this.links.has(this.account.getStore()??'')}
  private useMac(){
    const id=this.current()
    if(!id)return false
    const pause=this.pauses.get(id)
    if(pause&&pause.until>Date.now())throw pause
    if(pause)this.pauses.delete(id)
    if(this.links.has(id))return true
    // An accepted Chrome job must wait for its own tab after a restart.
    if(this.pairedReader.getStore())throw new Error(offline)
    return false
  }
  private disconnect(id:string,link:Link){
    if(this.links.get(id)!==link)return
    this.links.delete(id)
    clearTimeout(link.timer)
    for(const job of link.jobs.values())job.fail(new Error(offline))
    link.wake?.()
  }
  stop(){for(const [id,link] of this.links)this.disconnect(id,link)}
  async close(){this.stop();await this.source.close()}

  router(admin:(req:Request)=>boolean){
    const api=express.Router()
    api.use((req,res,next)=>{
      const id=res.locals.accountId
      if(!admin(req)||req.get('Sec-Fetch-Site')!=='same-origin'||!id||id!==this.account.getStore()){
        res.status(403).end();return
      }
      if(req.method==='GET'&&req.path==='/status'){
        res.json({available:true,connected:this.connected(),covers:this.links.get(id)?.covers===true});return
      }
      const device=req.get('X-Transcomic-Device')??''
      if(req.method!=='POST'||req.get('X-Transcomic-Scope')!==id||!devicePattern.test(device)){
        res.status(403).end();return
      }
      const existing=this.links.get(id)
      if(existing&&existing.device!==device){res.status(409).end();return}
      if(!existing&&req.path!=='/poll'){res.status(410).end();return}
      next()
    })
    api.post('/poll',async (req,res)=>{
      const id=res.locals.accountId
      let link=this.links.get(id)
      const covers=req.get('X-Transcomic-Covers')==='1'
      if(!link){
        const created:Link={device:req.get('X-Transcomic-Device')!,covers,jobs:new Map(),
          timer:setTimeout(()=>this.disconnect(id,created),35_000).unref()}
        this.links.set(id,created)
        res.json({connected:true});return
      }
      link.timer.refresh()
      const take=()=>{
        const jobs=[...link.jobs.values()]
        const check=jobs.find(j=>!j.sent&&j.task.op==='verification')
        if(check||jobs.filter(j=>j.sent).length>=4)return check
        // One background cover at a time. Never queue a grid ahead of a reader.
        return jobs.find(j=>!j.sent&&j.task.op!=='cover')??
          (covers&&link.covers&&!jobs.some(j=>j.sent&&j.task.op==='cover')?jobs.find(j=>!j.sent):undefined)
      }
      // A fresh poll from the same device replaces a stale HTTP connection.
      // Never let two long polls claim the same work.
      link.wake?.(true)
      const batch=req.get('X-Transcomic-Batch')==='1'
      // Sibling HTTP reads arrive a few milliseconds apart, even when the
      // browser started them together. Let a waiting poll collect one burst.
      const collect=()=>{
        const first=take()?.task
        if(!batch||first?.op!=='page')return false
        const jobs=[...link.jobs.values()]
        return jobs.filter(j=>j.sent||j.task.op==='page'&&j.task.chapter===first.chapter).length<4
      }
      if(!take()||collect()){
        const replaced=await new Promise<boolean>(resolve=>{
          let burst:NodeJS.Timeout|undefined
          const finish=(superseded=false)=>{
            clearTimeout(burst)
            clearTimeout(timer)
            if(link.wake===wake)delete link.wake
            res.off('close',closed)
            resolve(superseded)
          }
          const closed=()=>finish(true)
          const wake=(superseded=false)=>{
            if(superseded||this.links.get(id)!==link)return finish(superseded)
            if(!take())return
            if(!collect())return finish()
            burst??=setTimeout(finish,45)
          }
          const timer=setTimeout(finish,12_000)
          link.wake=wake
          res.once('close',closed)
          wake()
        })
        if(replaced){if(!res.destroyed&&!res.writableEnded)res.json({});return}
      }
      if(res.destroyed||res.writableEnded)return
      const work=take()
      if(!work||this.links.get(id)!==link){res.json({});return}
      work.sent=true
      const task=work.task
      const others=[]
      // The extension can peek at neighbours simultaneously but only scroll
      // to one page at a time. Leave time for the next page and the upload.
      const inFlight=[...link.jobs.values()].filter(j=>j.sent).length
      const now=Date.now()
      const timing=(j:Work,slot:number)=>({
        ttl:macReadTtl(j.expires-now,j.uploadUntil!==undefined,batch&&j.task.op==='page'?slot:undefined),
        // Relative to dispatch, including local capture time. Only paired
        // page jobs get a separate upload window.
        uploadTtl:j.uploadUntil===undefined?undefined:Math.max(0,j.uploadUntil-now-800),
      })
      if(task.op==='page'&&batch){
        let slots=4-inFlight
        for(const j of link.jobs.values()){
          if(slots<=0)break
          if(j.sent||j.task.op!=='page'||j.task.chapter!==task.chapter)continue
          j.sent=true;slots--
          others.push({id:j.id,...timing(j,4-slots),task:j.task})
        }
      }
      res.json({id:work.id,...timing(work,inFlight),others:others.length?others:undefined,task:task.op==='search'?
        {...task,path:browsePath(task.query,task.page,task.filters)}:task})
    })
    api.post('/disconnect',(_req,res)=>{
      const id=res.locals.accountId
      const link=this.links.get(id)
      if(link)this.disconnect(id,link)
      res.status(204).end()
    })
    api.post('/reply/:id',express.raw({type:'application/octet-stream',limit:maxPage,inflate:false}),(req,res)=>{
      const id=res.locals.accountId
      const link=this.links.get(id),job=link?.jobs.get(String(req.params.id))
      if(!job?.sent||!link||link.device!==req.get('X-Transcomic-Device')){res.status(410).end();return}
      const body=req.body as Reply
      if(body?.error==='verification'){
        const error=new MacVerification()
        for(const j of link.jobs.values())if(j.task.op!=='verification'||j===job)j.fail(error)
      }
      else if(body?.error==='denied'&&job.task.op==='cover'){
        const error=new SourcePause('Comix 暫時拒絕提供封面（403）。',Date.now()+300_000)
        this.coverPauses.set(id,error)
        for(const j of link.jobs.values())if(j.task.op==='cover')j.fail(error)
      }else if(body?.error==='denied'||body?.error==='rate'){
        const error=new SourcePause(body.error==='denied'?'Comix 拒絕存取（403），請在原站確認權限。':
          'Comix 請求次數已達上限，請稍後再試。',Date.now()+300_000)
        this.pauses.set(id,error)
        for(const j of link.jobs.values())j.fail(error)
      }else if(body?.error==='timeout')job.fail(new PageTimeout())
      else if(job.task.op==='page'||job.task.op==='cover'){
        if(Buffer.isBuffer(body)&&body.length)job.finish(body)
        else job.fail(invalid())
      }
      else if(body?.data&&typeof body.data==='object'&&!Array.isArray(body.data))job.finish(body.data)
      else job.fail(invalid())
      res.status(204).end()
    })
    return api
  }

  private async request(task:Task,remaining=21_000):Promise<unknown>{
    const account=this.account.getStore()
    const link=account&&this.links.get(account)
    if(!link||!account)throw new Error(offline)
    if(!allowedOperation(task))throw invalid()
    if(task.op!=='verification'){
      checkAccess(task.op==='book'?task.hid:undefined)
    }
    if(link.jobs.size>=(task.op==='verification'?28:24))throw new Error('Comix 正在載入其他頁面，請稍後再試。')
    return new Promise((resolve,reject)=>{
      const id=randomUUID(),timeout=task.op==='verification'?6000:task.op==='pages'?16_000:remaining
      const pairedPage=task.op==='page'&&this.pairedReader.getStore()
      const expires=Date.now()+timeout
      const uploadUntil=pairedPage?expires+24_000:undefined
      const done=()=>{clearTimeout(timer);link.jobs.delete(id);link.wake?.()}
      const expire=()=>{done();reject(new PageTimeout())}
      let timer=setTimeout(()=>{
        // A paired translation may still be uploading a decoded image. Keep
        // its existing ID for one upload window without extending Chrome's
        // read TTL, the retry budget, the device lease or any foreground read.
        const left=(uploadUntil??expires)-Date.now()
        if(pairedPage&&link.jobs.get(id)?.sent&&left>0)
          timer=setTimeout(expire,left).unref()
        else expire()
      },timeout).unref()
      link.jobs.set(id,{id,task,expires,uploadUntil,sent:false,
        finish:value=>{done();resolve(value)},fail:error=>{done();reject(error)}})
      link.wake?.()
    })
  }
  async verificationState(focus:boolean){
    // A stale button must never focus the server's browser or report another
    // connection's result as a completed challenge.
    const owner=this.current()??''
    const link=this.links.get(owner)
    if(!link){
      const state=await this.source.verificationState?.(false)
      return this.links.has(owner)||focus?{pending:true}:publicVerification(state)
    }
    try{
      const state=await this.request({op:'verification',focus}) as {pending:boolean}
      if(this.links.get(owner)!==link)return {pending:true}
      return {...publicVerification(state),mac:true}
    }catch(error){
      if(this.links.get(owner)!==link)return {pending:true}
      throw error
    }
  }
  discover(filters?:Filters){return this.source.discover(filters)}
  suggest(type:TermType,text:string){return this.source.suggest(type,text)}
  async search(query:string,page=1,filters:Filters={}){
    if(!this.useMac())return this.source.search(query,page,filters)
    const result=searchResult(await this.request({op:'search',query,page,filters}),page,filters)
    for(const item of result.items){
      this.previews.set(this.account.getStore()+'/'+item.hid,item)
      if(this.previews.size>112)this.previews.delete(this.previews.keys().next().value!)
    }
    return result
  }
  async book(hid:string,page=1,query=''){
    if(!this.useMac())return this.source.book(hid,page,query)
    const value=await this.request({op:'book',hid,page,query}) as Partial<SourceSeries>&{
      page:number;total:number;links:unknown[];cover?:string}
    if(value.page!==page)throw invalid()
    const known=this.known(hid)??this.previews.get(this.account.getStore()+'/'+hid)
    if(query&&value.total===0&&Array.isArray(value.links)&&!value.links.length)throw new Error('找不到指定章節。')
    const result=checkedCatalogue(this.store,hid,value,known)
    if(query&&result.chapters.some(c=>c.number!==Number(query)))throw invalid()
    const s=result.series
    if(value.contentRating&&Object.hasOwn(menus.content_rating,value.contentRating))s.contentRating=value.contentRating
    s.contentRating??='unknown'
    if(value.type&&Object.hasOwn(menus.types,value.type))s.type=value.type
    if(value.status&&Object.hasOwn(menus.statuses,value.status))s.status=value.status
    if(typeof value.originalLanguage==='string'&&/^[a-z]{2}$/.test(value.originalLanguage))s.originalLanguage=value.originalLanguage
    if(typeof value.synopsis==='string'&&value.synopsis.trim())s.synopsis=value.synopsis.trim().slice(0,3500)
    if(positive(value.year,3000))s.year=value.year
    if(value.cover&&typeof value.cover==='string'&&allowedCover(value.cover))s.poster={...s.poster,medium:value.cover}
    if(!query&&page===1)s.latestChapter=Math.max(s.latestChapter,...result.chapters.map(c=>c.number))
    return result
  }
  async getChapterPages(chapter:Pick<SourceChapter,'id'|'url'>){
    if(!this.useMac())return this.source.getChapterPages(chapter)
    const {sizes}=await this.request({op:'pages',chapter:{id:chapter.id,url:chapter.url}}) as {sizes:unknown}
    if(!Array.isArray(sizes)||!positive(sizes.length,1000))throw invalid()
    return sizes.map((size,i)=>{
      if(!Array.isArray(size)||size.length!==2||!positive(size[0],8192)||!positive(size[1],32768)||
        size[0]*size[1]>32_000_000)throw invalid()
      return {width:size[0],height:size[1],url:COMIX+chapter.url+'#page='+(i+1),scramble:false}
    })
  }
  async downloadSource(url:string,options:SourceImageRequest={}){
    if(!options.chapterUrl){
      if(legacyCover(url))return this.source.downloadSource(url,options)
      if(!allowedCover(url))throw invalid()
      // Only the registered, canonical image path may be opened by Chrome.
      // Other catalogue providers and old extensions retain their existing transport.
      const parsed=new URL(url)
      if(url!==parsed.origin+parsed.pathname)throw invalid()
      const id=this.current()
      if(!id||!this.useMac()||!this.links.get(id)?.covers)return this.source.downloadSource(url,options)
      const pause=this.coverPauses.get(id)
      if(pause&&pause.until>Date.now())throw pause
      if(pause)this.coverPauses.delete(id)
      const image=await this.request({op:'cover',url:COMIX+parsed.pathname},13_000)
      return this.image(image as Buffer)
    }
    if(!this.useMac())return this.source.downloadSource(url,options)
    const task={op:'page' as const,chapter:options.chapterUrl,position:options.pagePosition??0}
    const deadline=Date.now()+21_000
    const link=this.links.get(this.current()!)
    const body=await this.request(task).catch(error=>{
      const remaining=deadline-Date.now()
      if(!(error instanceof PageTimeout)||remaining<4_000||!this.useMac()||this.links.get(this.current()!)!==link)throw error
      return this.request(task,remaining)
    }) as Buffer
    return this.image(body)
  }
  private async image(body:Buffer){
    const meta=await sharp(body,{limitInputPixels:32_000_000}).metadata().catch(()=>null)
    if(!meta?.width||!meta.height||!meta.format||!['webp','png','jpeg','avif','heif'].includes(meta.format)||
       meta.width>8192||meta.height>32768||meta.width*meta.height>32_000_000||(meta.pages??1)>1)throw invalid()
    return {body,contentType:'image/'+(meta.format==='heif'?'avif':meta.format)}
  }
}
