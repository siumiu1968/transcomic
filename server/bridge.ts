import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http'
import { filterKey, isTermType, validFilters, validTerm, type Filters, type Term, type TermType } from './filters.js'
import { allowedCover, legacyCover, validChapter, validHid, type BookPage, type SearchPage, type Discover } from './catalog.js'
import { checkAccess, imageType, SourcePause, type ComicSource, type VerificationState, type SourceImage, type SourceImageRequest } from './comix.js'
import type { SourcePage, SourceChapter } from './types.js'

type ChapterKey = Pick<SourceChapter,'id'|'url'>
export type Operation = { op:'verification'; focus:boolean } | { op:'discover'; filters?:Filters } | { op:'search'; query:string; page:number; filters?:Filters } |
  { op:'suggest'; type:TermType; text:string } |
  { op:'book'; hid:string; page:number; query:string } | { op:'pages'; chapter:ChapterKey } |
  { op:'cover'; url:string } | { op:'page'; chapter:string; position:number }
const disconnected='Comix 連接器暫時離線，只可閱讀已儲存的頁面。'
const validNumber = (val: number,max:number) => Number.isSafeInteger(val) && val>=1 && val<=max
export function allowedOperation(op: Operation) {
  if (!op || typeof op !== 'object') return false
  switch(op.op){
    case 'verification': return typeof op.focus==='boolean'&&Object.keys(op).length===2
    case 'discover': return op.filters===undefined||validFilters(op.filters)
    case 'suggest': return isTermType(op.type) && validTerm(op.text)
    case 'search': return typeof op.query==='string' && op.query.length<=100 && validNumber(op.page,1000) &&
      (op.filters===undefined||validFilters(op.filters)) && !!(op.query.trim()||filterKey(op.filters))
    case 'book': return typeof op.hid==='string' && validHid(op.hid) && validNumber(op.page,1000) && typeof op.query==='string' && (!op.query || /^\d{1,6}(?:\.\d{1,4})?$/.test(op.query))
    case 'pages': return !!op.chapter && typeof op.chapter.url==='string' && validNumber(op.chapter.id,Number.MAX_SAFE_INTEGER) && validChapter(op.chapter.url,op.chapter.id)
    case 'page': return typeof op.chapter==='string' && validChapter(op.chapter) && validNumber(op.position,1000)
    case 'cover': return typeof op.url==='string' && (allowedCover(op.url) || legacyCover(op.url))
    default: return false
  }
}
export function publicVerification(state?:VerificationState):VerificationState{
  if(state?.pending===true)return {pending:true}
  return state?.completed===true?{pending:false,completed:true}:{pending:false}
}
function problem(res:ServerResponse, status:number, message:string, until?:number) {
  res.writeHead(status, {'Content-Type':'application/json'}).end(JSON.stringify({error:message,until}))
}
export function connectorServer(source:ComicSource) {
  let pending=0
  const run=async (req:IncomingMessage,res:ServerResponse) => {
    if(req.method!=='POST'||req.url!=='/comic'||req.headers['content-type']!=='application/json' || !validNumber(Number(req.headers['content-length']),2048))return problem(res,400,'無效請求。')
    req.setEncoding('utf8')
    let raw=''
    for await (const chunk of req){raw+=chunk;if(raw.length>2048)return problem(res,400,'無效請求。') }
    let op:Operation
    try{op=JSON.parse(raw)}catch{return problem(res,400,'無效請求。')}
    if(!allowedOperation(op))return problem(res,400,'無效請求。')
    if(pending>=16)return problem(res,429,'Comix 連接器繁忙，請稍後再試。')
    ++pending
    try{
      if(op.op==='verification'){
        const state=await source.verificationState?.(op.focus)
        res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(publicVerification(state)))
        return
      }
      checkAccess()
      if(op.op==='cover'||op.op==='page'){
        const data=op.op==='cover'?await source.downloadSource(op.url):await source.downloadSource('',{chapterUrl:op.chapter,pagePosition:op.position})
        res.writeHead(200,{'Content-Type':imageType(data.contentType),'Content-Length':data.body.length}).end(data.body)
        return
      }
      const data=op.op==='discover'?await source.discover(op.filters):op.op==='search'?await source.search(op.query,op.page,op.filters):
        op.op==='suggest'?await source.suggest(op.type,op.text):
        op.op==='book'?await source.book(op.hid,op.page,op.query):await source.getChapterPages({id:op.chapter.id,url:op.chapter.url})
      res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(data))
    }finally{--pending}
  }
  return createServer((req,res)=>{
    void run(req,res).catch(e=>{
      const msg=e instanceof Error&&/^(?:Comix |章節|圖片|已暫停)/.test(e.message)&&e.message.length<100?e.message:'Comix 暫時未能提供內容。'
      if(!res.headersSent)problem(res,503,msg,e instanceof SourcePause?e.until:undefined)
      else res.destroy()
    })
  })
}

// The service talks to a private Unix socket on the server. No proxy URLs,
// browser cookies, account headers or arbitrary target hosts cross the link.
export class LinkedSource implements ComicSource {
  constructor(private socketPath:string,private catalogue?:ComicSource){}
  private send<T>(op:Operation,offline?:()=>Promise<T>):Promise<T> {
    if (!allowedOperation(op))return Promise.reject(new Error('Comix 請求資料不完整。'))
    const body=JSON.stringify(op)
    return new Promise((resolve,reject)=>{
      const req=request({socketPath:this.socketPath,path:'/comic',method:'POST',agent:false,headers:{
        'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)
      }},res=>{
        const chunks:Buffer[]=[]
        let size=0
        res.on('data',(chunk:Buffer)=>{
          size+=chunk.length
          if(size>24*1024*1024){res.destroy();reject(new Error('Comix 圖片過大。'));return}
          chunks.push(chunk)
        })
        res.on('error',()=>reject(new Error(disconnected)))
        res.on('end',()=>{
          try {
            const data=Buffer.concat(chunks)
            if(res.statusCode!==200){
              const {error,until}=JSON.parse(data.toString())
              reject(Number.isSafeInteger(until)&&until>=0?new SourcePause(error||disconnected,until):new Error(error||disconnected))
              return
            }
            if(op.op==='page'||op.op==='cover'){
              resolve({body:data,contentType:imageType(res.headers['content-type']??'')} as T)
            }else resolve(JSON.parse(data.toString()) as T)
          } catch{reject(new Error(disconnected))}
        })
      })
      req.setTimeout(115_000,()=>req.destroy())
      req.on('error',(error:NodeJS.ErrnoException)=>{
        // Only fall back if the private socket never accepted the request.
        if(offline&&(error.code==='ENOENT'||error.code==='ECONNREFUSED')&&error.syscall==='connect'){
          resolve(offline())
          return
        }
        reject(new Error(disconnected))
      })
      req.end(body)
    })
  }
  private nextFocus=0
  verificationState(focus:boolean){
    // Concurrent tabs can check progress, but only one should raise the window.
    const raise=focus&&Date.now()>=this.nextFocus
    if(raise)this.nextFocus=Date.now()+2_000
    return this.send<VerificationState>({op:'verification',focus:raise})
  }
  discover(filters?:Filters){return this.catalogue?.discover(filters)??this.send<Discover>({op:'discover',filters})}
  search(query:string,page=1,filters?:Filters){return this.catalogue?.search(query,page,filters)??this.send<SearchPage>({op:'search',query,page,filters})}
  suggest(type:TermType,text:string){return this.catalogue?.suggest(type,text)??this.send<Term[]>({op:'suggest',type,text})}
  book(hid:string,page=1,query=''){return this.send<BookPage>({op:'book',hid,page,query},this.catalogue?()=>this.catalogue!.book(hid,page,query):undefined)}
  getChapterPages(chapter:ChapterKey){return this.send<SourcePage[]>({op:'pages',chapter},this.catalogue?()=>this.catalogue!.getChapterPages(chapter):undefined)}
  downloadSource(url:string,options:SourceImageRequest={}){
    if(!options.chapterUrl)return this.catalogue?.downloadSource(url,options)??this.send<SourceImage>({op:'cover',url})
    return this.send<SourceImage>({op:'page',chapter:options.chapterUrl,position:options.pagePosition??0},
      this.catalogue?()=>this.catalogue!.downloadSource(url,options):undefined)
  }
  async close(){await this.catalogue?.close()}
}
