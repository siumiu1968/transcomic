import { createHash, randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import { allowedCover, legacyCover } from './catalog.js'
import type { ComicSource } from './comix.js'
import type { Catalogues } from './catalogues.js'
import type { Store } from './db.js'
import { cachedOriginalPath } from './premium.js'

// The chapter list only needs a stat. Decode one suspect page on a reader retry.
async function usableOriginal(data: Buffer, verify: boolean) {
  if (!data.length) return false
  if (data.toString('ascii', 0, 4) === 'RIFF' && (data.length < 12 || data.readUInt32LE(4) + 8 > data.length)) return false
  if (!verify) return true
  try {
    await sharp(data, { limitInputPixels: 80_000_000, failOn:'warning' }).resize(1, 1, {fit:'fill'}).raw().toBuffer()
    return true
  } catch { return false }
}

async function readOriginal(file: string) {
  return fs.readFile(file).catch((error:NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
}

export class LibraryMedia {
  private pending = new Map<string, Promise<Buffer>>()
  constructor(private root: string, private store: Store, private source: ComicSource | Catalogues) {}

  private async cached(key: string, relative: string, fetch: () => Promise<Buffer>, verify?: (data:Buffer)=>Promise<boolean>): Promise<Buffer> {
    const filename = path.join(this.root, relative)
    const work = async () => {
      const found = verify ? await readOriginal(filename) : await fs.readFile(filename).catch(() => null)
      if (found && (!verify || await verify(found))) return found
      const image = await fetch()
      // A different writer may have repaired the same path during the download.
      if (found && verify) {
        const current = await readOriginal(filename)
        if (current && !found.equals(current) && await verify(current)) return current
      }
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
    if ('forBook' in this.source) return this.source.acceptsCover(url)
    if (allowedCover(url)) return true
    return legacyCover(url) && !!this.store.db.prepare('SELECT 1 FROM series WHERE poster_url=? LIMIT 1').get(url)
  }

  async cover(url: string, verify=false) {
    const provider = 'forBook' in this.source ? this.source.coverSource(url) : this.acceptsCover(url) ? this.source : undefined
    if (!provider) throw new Error('圖片來源網域不受信任')
    const hash = createHash('sha256').update(url).digest('hex')
    // A pending verification belongs to the requesting account. Only the
    // validated image on disk may be reused by other readers.
    return this.cached((provider.current?.()??'')+':'+hash, path.join('covers', hash + '.webp'), async () => {
      const source = await provider.downloadSource(url)
      return sharp(source.body, { limitInputPixels: 20_000_000 }).rotate().resize({ width: 560, withoutEnlargement: true }).webp({ quality: 88 }).toBuffer()
    }, data=>usableOriginal(data,verify))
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
    if (!page) return
    if ('forBook' in this.source) {
      const chapter = this.store.getChapter(chapterId)
      if (!chapter || !this.source.validPage(chapter, page)) return
    }
    const file=cachedOriginalPath(this.root,page.original_path)
    if(!file)return
    const stat=await fs.stat(file).catch(()=>undefined)
    if(!stat?.isFile())return
    const key=createHash('sha256').update(JSON.stringify([page.original_path,stat.size,stat.mtimeMs])).digest('hex')
    return this.cached('preview-'+key,path.join('media',String(chapterId),'previews',key+'.webp'),()=>
      sharp(file,{limitInputPixels:80_000_000}).rotate().resize({width:152,height:224,fit:'inside',withoutEnlargement:true}).webp({quality:74}).toBuffer())
  }

  hasOriginal(stored: string) {
    const file = cachedOriginalPath(this.root, stored)
    if (!file) return false
    try {
      const stat = statSync(file, { throwIfNoEntry:false })
      return !!stat?.isFile() && stat.size > 0
    } catch { return false }
  }

  async original(chapterId: number, position: number, verify = false, repair = true): Promise<Buffer> {
    const page = this.store.getPage(chapterId,position)
    const chapter = this.store.getChapter(chapterId)
    if (!page || !chapter) throw new Error('找不到來源頁面')
    // Authorise the stored relationship before opening a cached copy as well
    // as before downloads. A caller cannot choose the image transport.
    const source = this.source
    if ('forBook' in source && !source.validPage(chapter, page)) throw new Error('頁面不屬於此章節。')
    const provider = 'forBook' in source ? source.forBook(chapter.series_hid).source : source
    const existing = cachedOriginalPath(this.root, page.original_path)
    if (existing) {
      const file = await readOriginal(existing)
      if (file && await usableOriginal(file, verify)) return file
    }
    const key = chapterId + '-' + position + '-' + createHash('sha256').update(page.source_url).digest('hex').slice(0, 16)
    const relative = path.join('media', String(chapterId), 'original', key + '.webp')
    const download = () => this.cached(key, relative, async () => {
      const { body, contentType } = await provider.downloadSource(page.source_url, { chapterUrl: chapter.source_url, pagePosition: position })
      const image = sharp(body, { limitInputPixels: 80_000_000 })
      const meta = await image.metadata()
      if (!meta.width || !meta.height || (page.width && page.height && Math.abs((meta.width / meta.height)/(page.width/page.height) - 1) > 0.015)) throw new Error('圖片尺寸不符，請重新載入這一話。')
      if (contentType !== 'image/webp' || meta.format !== 'webp') return image.rotate().webp({ quality: 94 }).toBuffer()
      if (!await usableOriginal(body, verify || !!existing)) throw new Error('圖片未能完整載入，請再試。')
      return body
    }, data => usableOriginal(data, verify || !!existing))
    // The chapter may have been imported or replaced while the connector
    // was loading. Only serve the currently registered copy of this page.
    let failure:unknown
    try{
      const buffer=await download()
      if ('forBook' in this.source && !this.source.validPage(chapter, page)) throw new Error('章節已更新，請重新載入。')
      const saved=this.store.db.prepare('UPDATE pages SET original_path=? WHERE chapter_id=? AND position=? AND source_url=? AND original_path=?')
        .run(relative, chapterId, position, page.source_url, page.original_path)
      if(saved.changes)return buffer
    }catch(error){failure=error}
    const latest=this.store.getPage(chapterId,position)
    if (repair && 'forBook' in source) {
      // Another prefetch may already have replaced this URL during the disk lookup.
      const replaced = latest && latest.source_url !== page.source_url && source.validPage(chapter, latest)
      const missing = failure instanceof Error && 'status' in failure && (failure.status === 404 || failure.status === 410)
      if (replaced || (missing && await source.repairMissingPage(chapter, page)))
        return this.original(chapterId, position, verify, false)
    }
    if(latest?.source_url===page.source_url&&latest.original_path!==page.original_path &&
      (!('forBook' in this.source) || this.source.validPage(chapter, latest))){
      const current=cachedOriginalPath(this.root,latest.original_path)
      if(current){
        const file=await fs.readFile(current)
        if(await usableOriginal(file,verify))return file
      }
    }
    throw failure??new Error('章節已更新，請重新載入。')
  }
}
