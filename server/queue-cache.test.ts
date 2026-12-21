import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import type { ComixClient } from './comix.js'
import { config, defaultFreeModel } from './config.js'
import { Store } from './db.js'
import { TranslationQueue } from './queue.js'
import type { MangaTranslator } from './translator.js'
import type { SourcePage } from './types.js'

const chapterId = 10
const sources: SourcePage[] = [1, 2].map((position) => ({ url: `https://static.comix.to/cache-${position}.webp`, width: 120, height: 180, scramble: position === 2 }))
const emptyOcr = async () => ({ words: [], successfulEngines: ['tesseract' as const], failedEngines: [] })

const markedPage = (background: string) => sharp(Buffer.from('<svg width="120" height="180" xmlns="http://www.w3.org/2000/svg"><rect width="120" height="180" fill="' + background + '"/><rect x="5" y="10" width="80" height="15" fill="#777"/></svg>')).webp().toBuffer()

async function fixture() {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'transcomic-local-cache-'))
  const previousDataDir = config.dataDir
  config.dataDir = folder
  const store = new Store(folder)
  store.upsertSeries({ hid: 'cache', title: '快取測試', altTitles: [], type: 'manga', status: 'releasing', originalLanguage: 'en', poster: {}, latestChapter: 1, url: '/title/cache' })
  store.upsertChapters('cache', [{ id: chapterId, mangaId: 1, number: 1, volume: 1, name: '', language: 'en', url: '/title/cache/chapter-1' }])
  store.upsertPages(chapterId, sources)
  const original = await markedPage('#fff')
  await fs.mkdir(path.join(folder, 'saved'), { recursive: true })
  for (const position of [1, 2]) {
    const relative = `saved/source-${position}.webp`
    await fs.writeFile(path.join(folder, relative), original)
    store.updatePage(chapterId, position, { original_path: relative, translated_path: relative, translation_json: '{"regions":[]}', status: 'completed' })
  }
  const images: Buffer[] = []
  const translator = {
    profileFor: () => ({ model: defaultFreeModel, effort: 'low' }),
    translate: async (image: Buffer) => { images.push(image); return { regions: [] } },
  } as unknown as MangaTranslator
  return {
    folder, store, original, translator, images,
    cleanup: async () => { store.db.close(); config.dataDir = previousDataDir; await fs.rm(folder, { recursive: true, force: true }) },
  }
}

async function finish(queue: TranslationQueue, store: Store): Promise<string> {
  const job = queue.enqueue([chapterId], 'balanced', new Set([chapterId]))[0]!
  const deadline = Date.now() + 8_000
  while (['queued', 'running'].includes(store.getJob(job.id)?.status ?? '')) {
    if (Date.now() >= deadline) throw new Error('快取測試工作未結束')
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  await queue.stop()
  return job.id
}

test('a failed language page is retried after later pages without repeating completed work',async()=>{
  for(const outage of [false,true]) {
    const data=await fixture()
    try {
      for(const pos of [1,2])data.store.updatePage(chapterId,pos,{translation_json:'{"regions":[],"verified":true}'})
      const attempts:number[]=[]
      const queue=new TranslationQueue(data.store,{} as ComixClient,data.translator,1,emptyOcr,async(_,p)=>{
        attempts.push(p.position)
        if(outage || attempts.length===1) throw Error('unavailable')
        return {file:'saved',notes:[]}
      })
      const job=queue.enqueue([chapterId],'balanced')[0]!
      data.store.addLanguage(job.id,'ko')
      const limit=Date.now()+5000
      while(['queued','running'].includes(data.store.getJob(job.id)!.status) && Date.now()<limit)
        await new Promise(resolve=>setTimeout(resolve,3))
      await queue.stop()
      const result=data.store.getJob(job.id)!
      assert.deepEqual(attempts,outage?[1,2]:[1,2,1])
      assert.equal(result.status,outage?'failed':'completed')
      assert.equal(result.variant_pages,outage?0:2)
      assert.equal(result.reused_pages,2)
      assert.equal(data.images.length,0)
      assert.equal(data.store.getChapter(chapterId)?.status,'completed')
    } finally {await data.cleanup()}
  }
})

test('forced retranslation of a complete saved chapter needs no Comix metadata or image requests', async () => {
  const data = await fixture()
  let sourceRequests = 0
  const comix = {
    getChapterPages: async () => { sourceRequests++; throw new Error('unexpected external metadata request') },
    downloadSource: async () => { sourceRequests++; throw new Error('unexpected external image request') },
  } as unknown as ComixClient
  const queue = new TranslationQueue(data.store, comix, data.translator, 1, emptyOcr)
  try {
    const jobId = await finish(queue, data.store)
    assert.equal(data.store.getJob(jobId)?.status, 'completed')
    assert.equal(sourceRequests, 0)
    assert.equal(data.images.length, 2)
    assert.ok(data.images.every((image) => image.equals(data.original)))
    assert.deepEqual(data.store.listPages(chapterId).map((page) => page.original_path), ['saved/source-1.webp', 'saved/source-2.webp'])
    assert.deepEqual(data.store.listPages(chapterId).map((page) => page.scramble), [0, 1])
  } finally {
    await queue.stop()
    await data.cleanup()
  }
})

test('a missing original refreshes metadata and invalidates a changed source before downloading', async () => {
  const data = await fixture()
  await fs.unlink(path.join(data.folder, 'saved/source-2.webp'))
  const replacement = await markedPage('#000')
  const refreshed = sources.map((page, index) => index === 0 ? { ...page, url: 'https://static.comix.to/replaced.webp', scramble: true } : page)
  let metadataRequests = 0
  const downloads: Array<{ url: string; scramble: boolean }> = []
  const comix = {
    getChapterPages: async () => { metadataRequests++; return refreshed },
    downloadSource: async (url: string, request: { scramble: boolean }) => { downloads.push({ url, scramble: request.scramble }); return { body: replacement } },
  } as unknown as ComixClient
  const queue = new TranslationQueue(data.store, comix, data.translator, 1, emptyOcr)
  try {
    const jobId = await finish(queue, data.store)
    assert.equal(data.store.getJob(jobId)?.status, 'completed')
    assert.equal(metadataRequests, 1)
    assert.deepEqual(downloads, refreshed.map((page) => ({ url: page.url, scramble: true })))
    assert.equal(data.images.length, 2)
    assert.ok(data.images.every((image) => !image.equals(data.original)), 'changed source must not reuse the old original')
    assert.equal(data.store.listPages(chapterId)[0]?.source_url, refreshed[0]?.url)
  } finally {
    await queue.stop()
    await data.cleanup()
  }
})

test('incomplete counts, page positions and uncertain source metadata require the existing refresh path', async () => {
  const invalidate = [
    (store: Store) => store.db.prepare('UPDATE chapters SET page_count=3 WHERE id=?').run(chapterId),
    (store: Store) => store.db.prepare('UPDATE chapters SET page_count=0 WHERE id=?').run(chapterId),
    (store: Store) => store.db.prepare('UPDATE pages SET position=3 WHERE chapter_id=? AND position=2').run(chapterId),
    (store: Store) => store.db.prepare('UPDATE pages SET scramble=2 WHERE chapter_id=?').run(chapterId),
    (store: Store) => store.db.prepare("UPDATE pages SET source_url='' WHERE chapter_id=?").run(chapterId),
    (store: Store) => store.db.prepare('UPDATE pages SET width=0 WHERE chapter_id=?').run(chapterId),
    (store: Store) => {
      const list = store.listPages.bind(store)
      store.listPages = (id) => list(id).map((page) => ({ ...page, scramble: null }))
    },
  ]
  for (const change of invalidate) {
    const data = await fixture()
    change(data.store)
    let metadataRequests = 0
    const comix = { getChapterPages: async () => { metadataRequests++; throw new Error('expected metadata refresh') } } as unknown as ComixClient
    const queue = new TranslationQueue(data.store, comix, data.translator, 1, emptyOcr)
    try {
      const jobId = await finish(queue, data.store)
      assert.equal(data.store.getJob(jobId)?.error, 'expected metadata refresh')
      assert.equal(metadataRequests, 1)
      assert.equal(data.images.length, 0)
    } finally {
      await queue.stop()
      await data.cleanup()
    }
  }
})

test('retry a transient detector failure before sending an illustration to the translation model', async () => {
  const data=await fixture()
  let calls=0
  const detect=async()=> (++calls===1
    ? {words:[],successfulEngines:['rapidocr' as const],failedEngines:['tesseract' as const]}
    : {words:[],successfulEngines:['rapidocr' as const,'tesseract' as const],failedEngines:[]})
  const queue=new TranslationQueue(data.store,{} as ComixClient,data.translator,1,detect)
  try {
    const id=await finish(queue,data.store)
    assert.equal(data.store.getJob(id)?.status,'completed')
    assert.equal(data.store.getJob(id)?.skipped_pages,2)
    assert.equal(data.images.length,0)
    assert.equal(calls,3)
  } finally { await queue.stop();await data.cleanup() }
})

test('a changed slice cannot inherit an adjacent correction, and a stale second page rolls back both writes',async()=>{
  const data=await fixture()
  try {
    const {store}=data,[a,b]=store.listPages(chapterId)
    const first=JSON.stringify({regions:[],verified:true,joined:[2]})
    const second=JSON.stringify({regions:[],verified:true,joined:[1]})
    assert.throws(()=>store.joinPageNotes(a,{...b,translation_json:'stale'},first,second))
    assert.equal(store.listPages(chapterId)[0].translation_json,a.translation_json)
    store.joinPageNotes(a,b,first,second)
    assert.deepEqual(store.listPages(chapterId).map(p=>p.translation_json),[first,second])
    store.upsertPages(chapterId,[sources[0],{...sources[1],url:'https://static.comix.to/changed.webp'}])
    const [x,y]=store.listPages(chapterId)
    assert.ok(x.original_path)
    assert.equal(y.original_path,'')
    assert.equal(x.translation_json,'')
    assert.equal(y.translation_json,'')
    assert.equal(x.status,'pending')
  } finally {await data.cleanup()}
})
