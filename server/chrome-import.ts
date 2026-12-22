import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import type { Store } from './db.js'
import { COMIX, parseChapter, validChapter, validHid, type BookPage } from './catalog.js'
import type { SourceSeries } from './types.js'

export class ImportError extends Error {
  constructor(message:string,readonly status=422){super(message)}
}
const invalid=()=>new ImportError('章節資料不完整，請在 Comix 確認後再試。')
const changed=()=>new ImportError('章節已更新或正在翻譯，請重新載入。',409)
const positive=(n:unknown,max:number):n is number=>Number.isSafeInteger(n)&&Number(n)>=1&&Number(n)<=max

// Only accept public title metadata and the links from one visible catalogue page.
export function checkedCatalogue(store:Store,hid:string,body:unknown,known?:SourceSeries):BookPage {
  if(!validHid(hid)||!body||typeof body!=='object')throw invalid()
  const {page,total,links,title,first}=body as Record<string,unknown>
  if(!positive(page,1000)||!positive(total,20_000)||!Array.isArray(links)||!links.length||
    links.length!==Math.min(20,total-(page-1)*20)||typeof title!=='string'||!title.trim()||title.length>400)throw invalid()
  const seen=new Set<number>()
  const chapter=(href:unknown)=>{
    if(typeof href!=='string'||href.length>520||/%(?:2f|5c|2e|25)/i.test(href))throw invalid()
    const c=parseChapter(hid,{href})
    if(!c||!Number.isSafeInteger(c.id)||c.number>999999||!href.includes('-chapter-'))throw invalid()
    const old=store.getChapter(c.id)
    if(old&&(old.series_hid!==hid||old.number!==c.number))throw changed()
    if(old){c.url=old.source_url;c.name=old.name;c.volume=old.volume;c.language=old.language}
    return c
  }
  const chapters=links.map(link=>{
    if(!link||typeof link!=='object')throw invalid()
    const c=chapter(link.href)
    if(seen.has(c.id))throw invalid()
    seen.add(c.id)
    if(!c.name&&typeof link.name==='string')c.name=link.name.trim().slice(0,240)
    if(link.group!==undefined&&(typeof link.group!=='string'||link.group.length>100||/[\p{Cc}\p{Cf}]/u.test(link.group)))throw invalid()
    c.group=link.group?.trim()||'Unknown Group'
    c.isOfficial=link.official===true
    return c
  })
  if(known&&known.hid!==hid)throw invalid()
  const series:SourceSeries=known?{...known}:{hid,title:title.trim(),altTitles:[],type:'',status:'',
    originalLanguage:'',poster:{},latestChapter:chapters[0].number,url:'/title/'+hid}
  if(first)series.firstChapterUrl=chapter(first).url
  const lastPage=Math.ceil(total/20)
  return {series,chapters,page,lastPage,sourceCount:total,complete:lastPage===1}
}

interface Pending {
  owner:string;id:number;source:string;hid:string;folder:string
  sizes:[number,number][];hashes:string[];bytes:number;writing:boolean
  timeout:NodeJS.Timeout
}
const maxTotal=160*1024*1024
export const maxPage=8*1024*1024
const digest=(data:Buffer)=>createHash('sha256').update(data).digest('hex')

export class ChapterImport {
  private pending=new Map<string,Pending>()
  private temp:string
  constructor(private store:Store,private root:string,private busy:(id:number)=>boolean){
    this.temp=path.join(root,'incoming-chapters')
    fs.mkdirSync(this.temp,{recursive:true,mode:0o700})
    for(const name of fs.readdirSync(this.temp)){
      const folder=path.join(this.temp,name)
      if(/^[a-f0-9-]{36}$/.test(name)&&fs.lstatSync(folder).isDirectory()&&Date.now()-fs.statSync(folder).mtimeMs>3600_000)
        fs.rmSync(folder,{recursive:true,force:true})
    }
  }
  source(id:number){
    const row=this.store.getChapter(id)
    if(!row||!validChapter(row.source_url,id,row.series_hid))throw new ImportError('找不到章節。',404)
    return {source:row.source_url,hid:row.series_hid}
  }
  begin(owner:string,id:number,body:unknown){
    const {source,hid}=this.source(id)
    const {sizes,path:from}=(body??{}) as Record<string,unknown>
    if(from!==source||!Array.isArray(sizes)||!positive(sizes.length,1000)||
      !sizes.every(s=>Array.isArray(s)&&s.length===2&&positive(s[0],8192)&&positive(s[1],32768)&&s[0]*s[1]<=32_000_000))throw invalid()
    if(this.busy(id)||[...this.pending.values()].some(t=>t.id===id||t.owner===owner)||this.pending.size>=4)
      throw new ImportError('已有匯入或翻譯正在進行，請稍後再試。',409)
    const token=randomUUID(),folder=path.join(this.temp,token)
    fs.mkdirSync(folder,{mode:0o700})
    const timeout=setTimeout(()=>this.cancel(owner,token),5*60_000).unref()
    this.pending.set(token,{owner,id,source,hid,folder,sizes,hashes:[],bytes:0,timeout,writing:false})
    return token
  }
  cancel(owner:string,token:string){
    const t=this.pending.get(token)
    if(!t||t.owner!==owner)return
    clearTimeout(t.timeout)
    this.pending.delete(token)
    fs.rmSync(t.folder,{recursive:true,force:true})
  }
  async append(owner:string,token:string,n:number,bytes:Buffer){
    const t=this.pending.get(token)
    if(!t||t.owner!==owner)throw new ImportError('匯入已取消或逾時，請重新開始。',404)
    if(t.writing||n!==t.hashes.length+1||n>t.sizes.length)throw invalid()
    t.writing=true
    try{
      if(!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>maxPage||(t.bytes+=bytes.length)>maxTotal)
        throw new ImportError('漫畫圖片過大，未有匯入。',413)
      const [w,h]=t.sizes[n-1]
      const image=sharp(bytes,{limitInputPixels:32_000_000,failOn:'warning'})
      const m=await image.metadata()
      if(!['webp','jpeg','png','avif','heif'].includes(m.format??'')||m.width!==w||m.height!==h||
        (m.pages??1)!==1||(m.orientation??1)!==1)throw invalid()
      // Decode the entire image and drop metadata. Preserve the original WebP pixels.
      let data:Buffer
      if(m.format==='webp'&&!m.exif&&!m.xmp&&!m.icc&&!m.iptc&&bytes.subarray(0,4).toString()==='RIFF'&&bytes.readUInt32LE(4)===bytes.length-8){
        await image.resize(1,1).toBuffer()
        data=bytes
      }else data=await image.webp({quality:94}).toBuffer()
      if(!this.pending.has(token))throw invalid()
      fs.writeFileSync(path.join(t.folder,n+'.webp'),data,{flag:'wx',mode:0o600})
      t.hashes.push(digest(data))
      if(n<t.sizes.length){t.timeout.refresh();return {received:n,complete:false}}
      this.commit(t,token)
      this.cancel(owner,token)
      return {received:n,complete:true}
    }catch(e){
      this.cancel(owner,token)
      throw e instanceof ImportError?e:new ImportError('圖片未能讀取，原有頁面已保留。')
    }finally{t.writing=false}
  }

  // No original or translation is replaced. Fill gaps only in the exact same edition.
  private commit(t:Pending,token:string){
    const {id,source,hid,sizes,hashes}=t,db=this.store.db
    const rel=path.join('media',String(id),'original','chrome-'+token)
    const target=path.join(this.root,rel)
    let moved=false
    db.exec('BEGIN IMMEDIATE')
    try{
      const c=this.source(id)
      const rows=this.store.listPages(id)
      if(this.busy(id)||c.source!==source||c.hid!==hid||rows.length&&rows.length!==sizes.length)throw changed()
      const insert=db.prepare('INSERT INTO pages(chapter_id,position,source_url,original_path,width,height,scramble) VALUES(?,?,?,?,?,?,0)')
      const fill=db.prepare("UPDATE pages SET original_path=? WHERE chapter_id=? AND position=? AND original_path=''")
      let added=0
      for(const [i,[w,h]] of sizes.entries()){
        const n=i+1, url=COMIX+source+'#page='+n, file=path.join(rel,n+'.webp')
        const old=rows[i]
        if(old){
          if(old.position!==n||old.width!==w||old.height!==h||old.source_url!==url||old.scramble!==0)throw changed()
          if(old.original_path){
            const stored=path.resolve(this.root,old.original_path)
            if(!stored.startsWith(path.resolve(this.root,'media')+path.sep)||!fs.existsSync(stored)||digest(fs.readFileSync(stored))!==hashes[i])throw changed()
            fs.unlinkSync(path.join(t.folder,n+'.webp'))
            continue
          }
          if(old.translated_path||old.translation_json||fill.run(file,id,n).changes!==1)throw changed()
        }else insert.run(id,n,url,file,w,h)
        added++
      }
      if(added){
        fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700})
        fs.renameSync(t.folder,target);moved=true
        db.prepare('UPDATE chapters SET page_count=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(sizes.length,id)
      }
      db.exec('COMMIT')
    }catch(e){
      db.exec('ROLLBACK')
      if(moved)fs.rmSync(target,{recursive:true,force:true})
      throw e
    }
  }
}
