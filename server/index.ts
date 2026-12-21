import fs from 'node:fs'
import path from 'node:path'
import express, { type NextFunction, type Request, type Response } from 'express'
import { assertTranslationReady, config, getTranslationStatus } from './config.js'
import { ComixClient, getComixStatus } from './comix.js'
import { LinkedSource } from './bridge.js'
import { accountId, Accounts, type Shelf } from './accounts.js'
import { Books } from './books.js'
import { ChineseBooks } from './chinese-books.js'
import { validHid } from './catalog.js'
import { LibraryMedia } from './media.js'
import { hasTranslationOutput, Store } from './db.js'
import { shutdownOcrWorkers } from './ocr.js'
import { presentJobError, TranslationQueue } from './queue.js'
import { withEffects } from './effects.js'
import { validLanguage, notesOf, isVariantReady, savedVariant } from './variants.js'
import { visionAvailable } from './local-vision.js'
import { MangaTranslator } from './translator.js'
import { cachedOriginalPath, canUsePremium, PremiumInputError, PremiumStore } from './premium.js'
import { ImageJobs } from './image-jobs.js'
import { GptBatch } from './gpt-batch.js'
import type { TranslationMode } from './types.js'

const app = express()
const store = new Store(config.dataDir)
const accounts=new Accounts(config.dataDir)
const shelf=(res:Response):Shelf=>accounts.for(res.locals.accountId)
const comix = process.env.COMIX_PRIVATE_SOCKET ? new LinkedSource(process.env.COMIX_PRIVATE_SOCKET) : new ComixClient()
const books = new Books(store, comix, config.dataDir)
const chinese = new ChineseBooks(store)
function libraryCard(s:NonNullable<ReturnType<Store['getSeries']>>){
  const progress=batch.progress(s.hid)
  const additional=progress.size?store.listChapters(s.hid).filter(c=>c.status!=='completed'&&c.page_count>0&&c.page_count===progress.get(c.id)).length:0
  return chinese.card({...s,translated_count:s.translated_count+additional})
}
function localBook(book:NonNullable<ReturnType<Books['info']>>,saved:boolean){
  const progress=batch.progress(book.series.hid)
  const busy=batch.activeChapters(book.series.hid)
  return {...book,series:chinese.card(book.series,true),saved,chapters:book.chapters.map(c=>({...c,premiumPages:progress.get(c.id),premiumBusy:busy.has(c.id)}))}
}
const media = new LibraryMedia(config.dataDir, store, comix)
const translator = new MangaTranslator()
const queue = new TranslationQueue(store, comix, translator)
const premium = new PremiumStore(config.dataDir)
const imageJobs = new ImageJobs(store,premium)
const batch = new GptBatch(store,config.dataDir,{
  prepare:ensurePages,original:(id,n)=>media.original(id,n),
  opening:async hid=>{
    let book=books.info(hid)
    if(!book?.lastPage)book=await books.load(hid)
    if(!book.complete) {
      book=await books.load(hid,book.lastPage)
      if(book.lastPage>1&&!book.complete)book=await books.load(hid,book.lastPage-1)
    }
    return book.chapters
  },
},imageJobs)
const isPremiumAdmin = (request: Request) => config.authMode === 'proxy' && canUsePremium(request.headers, config.trustedHeader, config.trustedValue)

app.disable('x-powered-by')
app.use(express.json({ limit: '128kb' }))

app.get('/transcomic/api/health', (_request, response) => {
  response.json({ ok: true, service: 'transcomic' })
})

app.use((request, response, next) => {
  if (!['GET','HEAD'].includes(request.method) && ['cross-site','same-site'].includes(request.get('Sec-Fetch-Site') ?? '')) {
    response.status(403).json({ error: '請由 TransComic 提交。' })
    return
  }
  if (request.path.startsWith('/transcomic/api/')) response.setHeader('Cache-Control','private, no-store')
  const id=accountId(request.headers,config,process.env.NODE_ENV==='production')
  if(!id) {
    const code=request.headers[config.trustedHeader]===config.trustedValue ? 403 : 401
    response.status(code).json({error:'需要最高管理員權限'})
    return
  }
  response.locals.accountId=id
  if (request.path.startsWith('/transcomic/api/')) {
    if (request.get('X-Transcomic-Scope') && request.get('X-Transcomic-Scope')!==id) {
      response.status(409).json({error:'帳戶已變更，請重新載入。'})
      return
    }
    response.setHeader('X-Transcomic-Scope',id)
  }
  next()
})

function asyncRoute(handler: (request: Request, response: Response) => Promise<void>) {
  return (request: Request, response: Response, next: NextFunction) => handler(request, response).catch(next)
}

function parseId(raw: unknown): number {
  const value = /^\d+$/.test(String(raw)) ? Number(raw) : NaN
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error('識別碼無效')
  return value
}

async function ensurePages(chapterId: number): Promise<void> {
  const chapter = store.getChapter(chapterId)
  if (!chapter) throw new Error('找不到章節')
  const storedPages = store.listPages(chapterId)
  const saved = store.db.prepare('SELECT page_count FROM chapters WHERE id=?').get(chapterId) as {page_count:number}
  if (storedPages.length > 0 && saved.page_count === storedPages.length && storedPages.every((page,i) => page.position === i+1 && (page.scramble === 0 || page.scramble === 1))) return
  const pages = await comix.getChapterPages({ id: chapter.id, url: chapter.source_url })
  if (pages.length === 0) throw new Error('章節未有可用圖片')
  store.upsertPages(chapterId, pages)
}

app.get('/transcomic/api/discover', asyncRoute(async (request, response) => {
  const refresh = request.query.refresh === '1'
  const saved = !refresh && request.query.snapshot === '1' ? books.snapshot('discover') : undefined
  const lists=saved&&'trending' in saved?saved:await books.discover(refresh)
  const cards=(items:typeof lists.trending)=>items.map(s=>chinese.card(s))
  response.json({...lists,trending:cards(lists.trending),updates:cards(lists.updates),newTitles:cards(lists.newTitles)})
}))

app.get('/transcomic/api/search', asyncRoute(async (request, response) => {
  const query = chinese.original(String(request.query.q ?? '').trim().slice(0, 100))
  const searchPage = Math.max(1, Math.min(1000, Number.parseInt(String(request.query.page ?? '1'), 10) || 1))
  if (query.length < 1) {
    response.json({ items: [] })
    return
  }
  const refresh = request.query.refresh === '1'
  const results=await books.results(query,searchPage,refresh,request.query.snapshot==='1')
  response.json({...results,items:results.items.map(s=>chinese.card(s))})
}))

app.post('/transcomic/api/catalogue/chinese',(request,response)=>{
  if(!isPremiumAdmin(request)){response.status(403).json({error:'需要最高管理員權限'});return}
  const {ids,details,poll}=request.body??{}
  if(!Array.isArray(ids)||!ids.length||ids.length>(details?1:48)||ids.some(id=>typeof id!=='string'||!validHid(id))){
    response.status(400).json({error:'作品編號無效。'});return
  }
  response.json({items:poll===true?chinese.poll(ids,!!details):chinese.request(ids,!!details)})
})

app.get('/transcomic/api/translation-status', (request, response) => {
  response.json({ ...getTranslationStatus(), languages:visionAvailable()?['zh-Hant','zh-Hans','ja','ko']:['zh-Hant','zh-Hans'], source: getComixStatus(), premium: imageJobs.status(isPremiumAdmin(request)) })
})

// Premium always requires the trusted highest-admin assertion, including local auth-off mode.
app.use('/transcomic/api/premium', (request, response, next) => {
  response.setHeader('Cache-Control', 'private, no-store')
  if (!isPremiumAdmin(request)) { response.status(403).json({ error: 'Premium 只開放畀最高管理員' }); return }
  if (request.method !== 'GET' && request.headers['sec-fetch-site'] === 'cross-site') { response.status(403).json({ error: '請喺工作台提交' }); return }
  next()
})
app.post('/transcomic/api/premium/batch', (request,response)=>{
  const {chapterIds,wholeSeries,language}=request.body??{}
  if(language!==undefined&&language!=='zh-Hant'){response.status(422).json({error:'GPT 譯圖目前支援繁體中文。'});return}
  const full=typeof wholeSeries==='string'&&validHid(wholeSeries)?books.info(wholeSeries):undefined
  if(wholeSeries!==undefined&&(!full?.complete||chapterIds!==undefined)){
    response.status(409).json({error:'請先載入完整目錄。'});return
  }
  const ids=full?full.chapters.map(c=>c.id):chapterIds
  if(!Array.isArray(ids)||!ids.length){response.status(400).json({error:'請先選擇章節。'});return}
  if(!full&&new Set(ids.map(id=>Number.isSafeInteger(id)?store.getChapter(id)?.series_hid:undefined)).size!==1){
    response.status(422).json({error:'請選擇同一作品的章節。'});return
  }
  const result=batch.enqueue(ids)
  const mine=shelf(response)
  for(const job of result.jobs)mine.follow(job.id,!result.joined.includes(job.chapter_id))
  response.status(result.jobs.length?202:200).json(result)
})
app.get('/transcomic/api/premium/batch/:chapter/:position',(request,response)=>{
  const file=batch.file(parseId(request.params.chapter),parseId(request.params.position),String(request.query.v??''))
  if(!file){response.status(404).end();return}
  response.sendFile(file,{root:config.dataDir,dotfiles:'deny'})
})

app.get('/transcomic/api/premium/chapters/:id', asyncRoute(async (request, response) => {
  const chapterId = parseId(request.params.id)
  const mine=shelf(response).history()
  const jobs=imageJobs.history(chapterId).filter(j=>j.status==='completed'||mine.has(j.id))
  const sheets=(await imageJobs.results(chapterId)).filter(s=>mine.has(s.id)||jobs.some(j=>j.id===s.id))
  response.json({sheets,jobs,premium:imageJobs.status(true)})
}))
app.post(['/transcomic/api/premium/prepare','/transcomic/api/premium/translate'], asyncRoute(async (request, response) => {
  const automatic = /\/translate\/?$/iu.test(request.path)
  if (automatic && !imageJobs.status(true).automatic) { response.status(503).json({error:'未啟用自動圖片翻譯或額度已到期。'}); return }
  const chapterId = request.body?.chapterId
  const positions: unknown = request.body?.positions
  if (!Number.isSafeInteger(chapterId) || chapterId < 1 || !Array.isArray(positions) || positions.length < 1 || positions.length > 2 || positions.some(p => !Number.isSafeInteger(p) || p < 1) || new Set(positions).size !== positions.length) {
    response.status(400).json({ error: '每次請選擇 1 至 2 頁' }); return
  }
  await ensurePages(chapterId)
  const chapter = store.getChapter(chapterId)!
  const pages = store.listPages(chapterId)
  const inputs = []
  for (const position of positions as number[]) {
    const page = pages.find(p => p.position === position)
    if (!page) { response.status(404).json({ error: '找不到頁面' }); return }
    const image = await media.original(chapter.id, position)
    inputs.push({ position, image })
  }
  if (automatic) {
    if(batch.busy(chapterId)){
      response.status(409).json({error:'這一話正在翻譯，請稍後再校訂。'});return
    }
    const result = await imageJobs.start(chapterId, inputs, request.body.includeUncertain===true, request.body.combine===true)
    if(result.job) shelf(response).follow(result.job.id,!result.reused.length)
    response.status(result.job?.status==='running'?202:200).json({...result,premium:imageJobs.status(true)})
    return
  }
  const sheet=await premium.prepare(chapterId,inputs)
  shelf(response).follow(sheet.id,true)
  response.status(201).json({sheet})
}))
app.get('/transcomic/api/premium/:id/source', asyncRoute(async (request, response) => {
  if(!shelf(response).history().has(String(request.params.id))){response.status(404).end();return}
  response.type('png').send(await premium.image(String(request.params.id), 'source'))
}))
app.put('/transcomic/api/premium/:id/result', express.raw({ type: ['image/png', 'image/webp', 'image/jpeg'], limit: '32mb' }), asyncRoute(async (request, response) => {
  if (!Buffer.isBuffer(request.body)) { response.status(400).json({ error: '請選擇 PNG、WebP 或 JPEG 圖片' }); return }
  if(!shelf(response).history().get(String(request.params.id))){response.status(404).end();return}
  response.json({ sheet: await premium.importResult(String(request.params.id), request.body) })
}))
app.get('/transcomic/api/premium/:id/pages/:position', asyncRoute(async (request, response) => {
  if(!shelf(response).history().has(String(request.params.id))&&!imageJobs.published(String(request.params.id))){response.status(404).end();return}
  response.type('png').send(await premium.image(String(request.params.id), 'result', parseId(request.params.position)))
}))

app.get('/transcomic/api/library', (_request, response) => {
  const mine=shelf(response)
  response.json({items:mine.items(store).map(libraryCard),marks:mine.marks(store).map(s=>chinese.card(s))})
})

app.put('/transcomic/api/reading', (request,response)=>{
  const {id,page}=request.body??{}
  if(!Number.isSafeInteger(id) || id<1 || !shelf(response).progress(store,id,page)){
    response.status(400).json({error:'閱讀頁碼無效。'})
    return
  }
  response.json({ok:true})
})

app.get('/transcomic/api/books/:hid', asyncRoute(async (request, response) => {
  const hid = String(request.params.hid)
  const query = String(request.query.number ?? '')
  const page = parseId(request.query.page ?? '1')
  if (!validHid(hid) || page > 1000 || (query && !/^\d{1,6}(?:\.\d{1,4})?$/.test(query))) {
    response.status(400).json({ error:'作品或章節編號無效。' })
    return
  }
  if (request.query.local === '1') {
    const book=books.info(hid)
    response.json({book:book?localBook(book,shelf(response).saved(hid)):null})
    return
  }
  const book=await books.load(hid,page,query,request.query.refresh==='1')
  response.json({book:localBook(book,shelf(response).saved(hid))})
}))

app.post('/transcomic/api/library/:hid', asyncRoute(async (request, response) => {
  const hid = String(request.params.hid)
  if (!validHid(hid)) {
    response.status(400).json({ error: '漫畫識別碼無效' })
    return
  }
  if (!store.getSeries(hid)) await books.load(hid)
  shelf(response).save(hid,true)
  response.status(201).json(localBook(books.info(hid)!,true))
}))

app.delete('/transcomic/api/library/:hid', (request, response) => {
  const hid = String(request.params.hid)
  if (!store.getSeries(hid)) { response.status(404).json({ error:'找不到作品。' }); return }
  shelf(response).save(hid,false)
  response.json({ ok:true })
})

app.get('/transcomic/api/library/:hid', (request, response) => {
  const book = books.info(String(request.params.hid))
  if (!book || !shelf(response).saved(book.series.hid)) { response.status(404).json({ error:'書庫未有這套漫畫。' }); return }
  response.json(localBook(book,true))
})

app.get('/transcomic/api/chapters/:id/pages', asyncRoute(async (request, response) => {
  const chapterId = parseId(request.params.id)
  await ensurePages(chapterId)
  const chapter = store.getChapter(chapterId)
  if (!chapter) {
    response.status(404).json({ error: '找不到章節' })
    return
  }
  const rows = store.listPages(chapterId)
  const translated = isPremiumAdmin(request) ? imageJobs.pageUrls(chapterId,rows) : undefined
  const automatic = translated?batch.pages(chapterId,rows):undefined
  const lang=request.query.lang
  if (lang!==undefined && lang!=='zh-Hant' && !validLanguage(lang)) { response.status(422).json({error:'不支援這個語言。'}); return }
  const pages = await Promise.all(rows.map(async(page) => {
    const standard=hasTranslationOutput(page)&&fs.existsSync(cachedOriginalPath(config.dataDir,page.translated_path)??'')
    const other=standard&&validLanguage(lang)?await savedVariant(config.dataDir,page,lang):undefined
    const manual=translated?.get(page.position)
    const auto=validLanguage(lang)||manual?undefined:automatic?.get(page.position)
    const originalUrl=page.original_path && fs.existsSync(cachedOriginalPath(config.dataDir,page.original_path) ?? '')
      ? `/transcomic/api/media/original/${chapterId}/${page.position}`
      : `/transcomic/api/source-image?chapterId=${chapterId}&position=${page.position}`
    return {
    position: page.position,
    width: page.width,
    height: page.height,
    status: page.status,
    originalUrl,
    translatedUrl: standard && (!validLanguage(lang)||other)
      ? `/transcomic/api/media/translated/${chapterId}/${page.position}`+(validLanguage(lang)?'?lang='+lang:'')
      : null,
    notes: !standard || (validLanguage(lang) && !other) ? [] : withEffects(
      other?.notes ?? notesOf(page.translation_json), page.effects_json, lang),
    premiumUrl: validLanguage(lang)?undefined:manual??(auto&&(auto.url??originalUrl)),
    premiumNotes:auto?.notes,
    needsRetranslation: page.status === 'needs_retranslation',
  }}))
  response.json({ chapter:{...chapter,premiumBusy:!!translated&&batch.busy(chapterId)}, series: chinese.card(store.getSeries(chapter.series_hid)!), pages })
}))

app.get('/transcomic/api/chapters/:id/previews', asyncRoute(async (request,response)=>{
  const raw=request.query.pages
  if(typeof raw!=='string'||!/^\d{1,6}(,\d{1,6}){0,19}$/u.test(raw)||raw.split(',').some(n=>Number(n)<1)){
    response.status(422).json({error:'請選擇 1 至 20 個有效頁碼。'})
    return
  }
  const positions=[...new Set(raw.split(',').map(Number))]
  response.json({images:await media.previews(parseId(request.params.id),positions)})
}))

app.get('/transcomic/api/chapters/:id/preview/:position', asyncRoute(async (request,response)=>{
  const preview=await media.preview(parseId(request.params.id),parseId(request.params.position))
  if(!preview){response.sendStatus(404);return}
  response.setHeader('Cache-Control','private, max-age=0, must-revalidate')
  response.type('image/webp').send(preview)
}))

app.get('/transcomic/api/source-image', asyncRoute(async (request, response) => {
  const url = String(request.query.url ?? '')
  if (url && !media.acceptsCover(url)) { response.status(400).json({error:'無效封面。'}); return }
  const data = url ? await media.cover(url) : await media.original(parseId(request.query.chapterId), parseId(request.query.position))
  response.setHeader('Cache-Control', 'private, max-age=86400')
  response.type('image/webp').send(data)
}))

app.get('/transcomic/api/media/:kind/:chapterId/:position', asyncRoute(async (request, response) => {
  const chapterId = parseId(request.params.chapterId)
  const position = parseId(request.params.position)
  const page = store.listPages(chapterId).find((item) => item.position === position)
  const stored = request.params.kind === 'translated'
    ? page && hasTranslationOutput(page) ? page.translated_path : ''
    : request.params.kind === 'original' ? page?.original_path : ''
  if (!stored) {
    response.status(404).end()
    return
  }
  const lang=request.query.lang
  if(request.params.kind==='translated' && lang!==undefined && lang!=='zh-Hant'){
    if(!page||!validLanguage(lang)){response.status(422).end();return}
    const item=await savedVariant(config.dataDir,page,lang)
    if(!item || !fs.existsSync(item.file)){response.status(404).end();return}
    response.setHeader('Cache-Control','private, max-age=0, must-revalidate')
    response.sendFile(path.relative(config.dataDir,item.file),{root:config.dataDir,dotfiles:'deny'})
    return
  }
  const target = path.resolve(config.dataDir, stored)
  const root = `${path.resolve(config.dataDir)}${path.sep}`
  if (!target.startsWith(root) || !fs.existsSync(target)) {
    response.status(404).end()
    return
  }
  response.setHeader('Cache-Control', request.params.kind === 'translated'
    ? 'private, max-age=0, must-revalidate'
    : 'private, max-age=31536000, immutable')
  response.sendFile(stored, { root: config.dataDir, dotfiles: 'deny' })
}))

app.post('/transcomic/api/translate', (request, response) => {
  const lang=request.body?.language??'zh-Hant'
  if ((request.body?.engine && request.body.engine !== 'standard') || (lang!=='zh-Hant' && !validLanguage(lang))) {
    response.status(422).json({ error:'不支援這個翻譯方式或語言。' })
    return
  }
  const full = typeof request.body?.wholeSeries === 'string' ? books.info(request.body.wholeSeries) : undefined
  if (request.body?.wholeSeries && !full?.complete) {
    response.status(409).json({ error:'請先載入完整目錄。' })
    return
  }
  const rawIds = full ? full.chapters.map(c=>c.id)
    : Array.isArray(request.body?.chapterIds) ? request.body.chapterIds : []
  if (rawIds.length > 5000) {
    response.status(413).json({ error:'一次最多翻譯 5,000 話，請分批選擇。' })
    return
  }
  const chapterIds = [...new Set<number>(rawIds.map((value: unknown) => Number(value)).filter((value: number) => Number.isSafeInteger(value) && value > 0))].slice(0, 5000)
  const mode: TranslationMode = request.body?.mode === 'fast' || request.body?.mode === 'quality' ? request.body.mode : 'balanced'
  if (chapterIds.length === 0) {
    response.status(400).json({ error: '請先選擇章節' })
    return
  }
  if (chapterIds.some(id => !store.getChapter(id))) {
    response.status(404).json({error:'找不到指定章節，請更新目錄。'})
    return
  }
  // Shared results are immutable from a normal batch, including older clients
  // that used to submit forceChapterIds for every previously translated chapter.
  const reused:number[]=[], joined:number[]=[], pending:number[]=[]
  for(const id of chapterIds) {
    if(store.activeJobForChapter(id))joined.push(id)
    else if(store.isComplete(id,config.dataDir) && (!validLanguage(lang) ||
      store.listPages(id).every(p=>isVariantReady(config.dataDir,p,lang)))) { reused.push(id); continue }
    pending.push(id)
  }
  if(pending.length && (lang==='ja'||lang==='ko') && !visionAvailable()){
    response.status(503).json({error:'這個語言暫時無法翻譯。'});return
  }
  if(pending.length>joined.length) {
    try { assertTranslationReady() }
    catch (error) {
      response.status(503).json({ error: error instanceof Error ? error.message : '翻譯服務未設定' })
      return
    }
  }
  const jobs=pending.length?queue.enqueue(pending,mode):[]
  const mine=shelf(response)
  for(const job of jobs){
    if(validLanguage(lang))store.addLanguage(job.id,lang)
    mine.follow(job.id,!joined.includes(job.chapter_id))
  }
  response.status(jobs.length?202:200).json({jobs,reused,joined})
})

app.get('/transcomic/api/jobs', (request, response) => {
  const history=shelf(response).history()
  const images = isPremiumAdmin(request) ? [...batch.recent(history),...imageJobs.recent().filter(j=>history.has(j.id))] : []
  const standard = store.listJobs(160,[...history.keys()]).map(j=>({...j,canCancel:history.get(j.id),error:presentJobError(j.error)}))
  const busy = (s:string) => s==='running' || s==='queued'
  const items = [...images,...standard].sort((a,b)=>Number(busy(b.status))-Number(busy(a.status)) ||
    (busy(a.status) ? a.created_at.localeCompare(b.created_at) : b.created_at.localeCompare(a.created_at)))
  const active=store.activeJobs([...history.keys()])+images.filter(j=>busy(j.status)).length
  response.json({active,items:items.slice(0,160).map(j=>({...j,series_title:chinese.label(j.series_hid,j.series_title)}))})
})

app.post('/transcomic/api/jobs/:id/cancel', (request, response) => {
  if (!shelf(response).history().get(String(request.params.id)) || !(queue.cancel(String(request.params.id))||(isPremiumAdmin(request)&&batch.cancel(String(request.params.id))))) {
    response.status(409).json({ error: '工作已經完結或不存在' })
    return
  }
  response.json({ ok: true })
})

app.use('/transcomic/api', (_req, res) => { res.status(404).json({ error:'找不到此功能。' }) })
const staticRoot = path.resolve('dist')
// Translate loads the same protected workspace as the standalone reader.
// Resolve the asset on each release so a copied bundle never drifts out of date.
app.get('/transcomic/workspace.js', (_req, res) => {
  const html = fs.readFileSync(path.join(staticRoot, 'index.html'), 'utf8')
  const asset = /src="(\/transcomic\/assets\/index-[\w-]+\.js)"/.exec(html)?.[1]
  res.set('Cache-Control', 'private, no-store')
  if (!asset) { res.status(503).end(); return }
  res.type('application/javascript').send('import ' + JSON.stringify(asset) + ';')
})
app.use('/transcomic', express.static(staticRoot, { index: false, setHeaders: (res,file) => {
  res.setHeader('Cache-Control', file.endsWith('.html') ? 'private, no-store' : 'private, max-age=86400')
} }))
app.use('/transcomic/assets', (_req, res) => { res.status(404).end() })
app.get(/^\/transcomic(?:\/.*)?$/, (_request, response) => response.set('Cache-Control', 'private, no-store').sendFile(path.join(staticRoot, 'index.html')))

app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
  const message = error instanceof Error ? error.message : '伺服器發生錯誤'
  const safe = /^(?:Comix|找不到|已暫停|章節|作品|圖片|識別碼|漫畫)/.test(message) || error instanceof PremiumInputError
  const status = error instanceof PremiumInputError ? 422 : message.includes('找不到') ? 404 : message.startsWith('Comix') ? 503 : 500
  response.status(status).json({ error: safe ? presentJobError(message) : '漫畫服務暫時未能處理，請稍後再試。' })
})

const server = app.listen(config.port, config.host, () => {
  console.log(`TransComic listening on http://${config.host}:${config.port}/transcomic/`)
  queue.start()
})

let shutdownTask: Promise<void> | undefined

function shutdown(): Promise<void> {
  shutdownTask ??= (async () => {
    const closeServer = new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
    })
    await Promise.all([closeServer, queue.stop(), imageJobs.stop(), batch.stop(), chinese.stop()])
    await shutdownOcrWorkers()
    await comix.close()
    accounts.close()
    store.db.close()
  })()
  return shutdownTask
}

function requestShutdown(): void {
  void shutdown().catch((error: unknown) => {
    console.error('[transcomic] 關閉失敗', error)
    process.exitCode = 1
  })
}

process.once('SIGINT', requestShutdown)
process.once('SIGTERM', requestShutdown)
