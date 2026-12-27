import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import { allowedCover, legacyCover } from './catalog.js'
import type { ComicSource } from './comix.js'
import type { Store } from './db.js'
import { cachedOriginalPath } from './premium.js'

export class LibraryMedia {
  private pending = new Map<string, Promise<Buffer>>()
  constructor(private root: string, private store: Store, private source: ComicSource) {}

  private async cached(key: string, relative: string, fetch: () => Promise<Buffer>): Promise<Buffer> {
    const filename = path.join(this.root, relative)
    const work = async () => {
      try { return await fs.readFile(filename) } catch { /* First load. */ }
      const image = await fetch()
      await fs.mkdir(path.dirname(filename), { recursive:true, mode: 0o700 })
      const tmp = filename + '.' + randomUUID() + '.tmp'
      await fs.writeFile(tmp, image, { mode:0o600 })
      await fs.rename(tmp, filename)
      return image
    }
    const duplicate = this.pending.get(key)
    if (duplicate) return duplicate
    const job = work()
    this.pending.set(key, job)
    try { return await job } finally { this.pending.delete(key) }
  }
  acceptsCover(url: string) {
    if (allowedCover(url)) return true
    return legacyCover(url) && !!this.store.db.prepare('SELECT 1 FROM series WHERE poster_url=? LIMIT 1').get(url)
  }

  async cover(url: string) {
    if (!this.acceptsCover(url)) throw new Error('圖片來源網域不受信任')
    const hash = createHash('sha256').update(url).digest('hex')
    return this.cached(hash, path.join('covers', hash + '.webp'), async () => {
      const source = await this.source.downloadSource(url)
      return sharp(source.body, { limitInputPixels: 20_000_000 }).rotate().resize({ width: 560, withoutEnlargement: true }).webp({ quality: 88 }).toBuffer()
    })
  }

  // A directory must never trigger a download of the whole chapter.
  async previews(chapterId:number,positions:number[]) {
    const rows=this.store.listPages(chapterId)
    const images:Record<number,string>={}
    for(let i=0;i<positions.length;i+=3){
      await Promise.all(positions.slice(i,i+3).map(async n=>{
        const image=await this.preview(chapterId,n,rows).catch(()=>undefined)
        if(image)images[n]=image.toString('base64')
      }))
    }
    return images
  }

  async preview(chapterId:number,position:number,rows=this.store.listPages(chapterId)) {
    const page=rows.find(p=>p.position===position)
    const file=page&&cachedOriginalPath(this.root,page.original_path)
    if(!file)return
    const stat=await fs.stat(file).catch(()=>undefined)
    if(!stat?.isFile())return
    const key=createHash('sha256').update(JSON.stringify([page.original_path,stat.size,stat.mtimeMs])).digest('hex')
    return this.cached('preview-'+key,path.join('media',String(chapterId),'previews',key+'.webp'),()=>
      sharp(file,{limitInputPixels:80_000_000}).rotate().resize({width:152,height:224,fit:'inside',withoutEnlargement:true}).webp({quality:74}).toBuffer())
  }

  async original(chapterId: number, position: number) {
    const page = this.store.getPage(chapterId,position)
    const chapter = this.store.getChapter(chapterId)
    if (!page || !chapter) throw new Error('找不到來源頁面')
    const existing = cachedOriginalPath(this.root, page.original_path)
    if (existing) {
      const file = await fs.readFile(existing).catch(() => null)
      if (file) return file
    }
    const key = chapterId + '-' + position + '-' + createHash('sha256').update(page.source_url).digest('hex').slice(0, 16)
    const relative = path.join('media', String(chapterId), 'original', key + '.webp')
    const download = () => this.cached(key, relative, async () => {
      const { body, contentType } = await this.source.downloadSource(page.source_url, { chapterUrl: chapter.source_url, pagePosition: position })
      const image = sharp(body, { limitInputPixels: 80_000_000 })
      const meta = await image.metadata()
      if (!meta.width || !meta.height || (page.width && page.height && Math.abs((meta.width / meta.height)/(page.width/page.height) - 1) > 0.015)) throw new Error('圖片尺寸不符，請重新載入這一話。')
      return contentType === 'image/webp' && meta.format === 'webp' ? body : image.rotate().webp({ quality: 94 }).toBuffer()
    })
    // The chapter may have been imported or replaced while the connector
    // was loading. Only serve the currently registered copy of this page.
    let failure:unknown
    try{
      const buffer=await download()
      const saved=this.store.db.prepare('UPDATE pages SET original_path=? WHERE chapter_id=? AND position=? AND source_url=? AND original_path=?')
        .run(relative, chapterId, position, page.source_url, page.original_path)
      if(saved.changes)return buffer
    }catch(error){failure=error}
    const latest=this.store.getPage(chapterId,position)
    if(latest?.source_url===page.source_url&&latest.original_path!==page.original_path){
      const current=cachedOriginalPath(this.root,latest.original_path)
      if(current)return fs.readFile(current)
    }
    throw failure??new Error('章節已更新，請重新載入。')
  }
}
