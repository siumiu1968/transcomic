import fs from 'node:fs'
import path from 'node:path'
import express, { type NextFunction, type Request, type Response } from 'express'
import { config } from './config.js'
import { ComixClient, getComixStatus, SourcePause } from './comix.js'
import { LinkedSource } from './bridge.js'
import { MacRelay, MacVerification } from './mac-relay.js'
import { accountId, Accounts, type Shelf } from './accounts.js'
import type { Books } from './books.js'
import { Catalogues } from './catalogues.js'
import { Atsumaru } from './atsumaru.js'
import { isAtsumaruChapter } from './atsumaru-links.js'
import { isMangaDexChapter } from './mangadex-links.js'
import { MangaDot } from './mangadot.js'
import { isMangaDotChapter } from './mangadot-links.js'
import { catalogueTransport } from './catalogue-transport.js'
import { ChapterImport, checkedCatalogue, ImportError, maxPage } from './chrome-import.js'
import type { SourceSeries } from './types.js'
import { ChineseBooks } from './chinese-books.js'
import { allRatings, baseRatings, isTermType, parseFilters, validTerm, type Filters } from './filters.js'
import { validHid } from './catalog.js'
import { LibraryMedia } from './media.js'
import { hasTranslationOutput, Store } from './db.js'
import { shutdownOcrWorkers } from './ocr.js'
import { presentJobError } from './queue.js'
import { validLanguage, savedVariant } from './variants.js'
import { cachedOriginalPath, canUsePremium, PremiumInputError, PremiumStore } from './premium.js'
import { ImageJobs } from './image-jobs.js'
import { inlineLettering } from './inline-lettering.js'
import { GptBatch } from './gpt-batch.js'
import { ReaderCorrections } from './reader-corrections.js'
import { SubmissionReceipts, type Accepted } from './submissions.js'

const app = express()
const store = new Store(config.dataDir)
const accounts=new Accounts(config.dataDir)
const shelf=(res:Response):Shelf=>accounts.for(res.locals.accountId)
const upstream = process.env.COMIX_PRIVATE_SOCKET ? new LinkedSource(process.env.COMIX_PRIVATE_SOCKET)
  : process.env.COMIX_INTERACTIVE_SOCKET ? new LinkedSource(process.env.COMIX_INTERACTIVE_SOCKET,new ComixClient())
  : new ComixClient()
const comix:MacRelay = new MacRelay(upstream,store,hid=>{
  const detail=books.info(hid)?.details
  return detail?.hid===hid?detail as SourceSeries:undefined
})
const transport = catalogueTransport(process.env.TRANSCOMIC_CATALOGUE_PROXY)
const catalogues = new Catalogues(store, comix, config.dataDir, {
  atsumaru: new Atsumaru(store, transport.fetch),
  mangadot: new MangaDot(store, transport.fetch),
})
const books = catalogues.comix
const chinese = new ChineseBooks(store)
function libraryCard(s:NonNullable<ReturnType<Store['getSeries']>>,localize:boolean){
  const progress=batch.progress(s.hid)
  const complete=progress.size?new Set(store.listChapters(s.hid).filter(c=>c.page_count>0&&c.page_count===progress.get(c.id)).map(c=>c.number)).size:0
  return chinese.card({...s,translated_count:complete},false,localize)
}
function localBook(book:NonNullable<ReturnType<Books['info']>>,saved:boolean,request:Request){
  const progress=batch.progress(book.series.hid)
  const busy=batch.activeChapters(book.series.hid)
  const editions=book.editions.map(c=>{
    const count=progress.get(c.id)??0
    return {...c,premiumPages:count,premiumBusy:busy.has(c.id),translated_pages:count,
      status:busy.has(c.id)?'translating':count&&count===c.page_count?'completed':count?'needs_retranslation':'ready'}
  })
  const byId=new Map(editions.map(c=>[c.id,c]))
  const chapters=book.chapters.map(c=>byId.get(c.id)!)
  const translated_count=new Set(editions.filter(c=>c.status==='completed').map(c=>c.number)).size
  return {...book,series:chinese.card({...book.series,translated_count},true,canLocalize(request)),saved,chapters,editions}
}
const media = new LibraryMedia(config.dataDir, store, catalogues)
const premium = new PremiumStore(config.dataDir)
const imageJobs = new ImageJobs(store,premium)
const batch = new GptBatch(store,config.dataDir,{
  prepare:ensurePages,original:(id,n)=>media.original(id,n),
  cachedRetry:async(id,n)=>{
    const {ready,storedPages}=storedChapter(id)
    const file=ready&&cachedOriginalPath(config.dataDir,storedPages[n-1]?.original_path??'')
    return file?fs.promises.readFile(file):undefined
  },
  opening:async hid=>{
    const books=catalogues.forBook(hid)
    const load=(page=1)=>books.load(hid,page,'',false,{content_rating:allRatings})
    let book=books.info(hid)
    if(!book?.lastPage)book=await load()
    if(!book.complete) {
      book=await load(book.lastPage)
      if(book.lastPage>1&&!book.complete)book=await load(book.lastPage-1)
    }
    return book.chapters
  },
},imageJobs,undefined,undefined,undefined,{
  current:()=>comix.current(),
  run:(id,fn)=>comix.run(id,fn),
  paired:fn=>comix.paired(fn),
  connected:id=>!(id&&(isMangaDexChapter(id)||isAtsumaruChapter(id)||isMangaDotChapter(id)))&&comix.connected(),
})
const corrections=new ReaderCorrections(store,config.dataDir,premium,imageJobs,batch,
  (id,n)=>media.original(id,n),undefined,undefined,undefined,comix)
const isPremiumAdmin = (request: Request) => config.authMode === 'proxy' && request.headers['x-aulama-role']==='super_admin' && canUsePremium(request.headers, config.trustedHeader, config.trustedValue)
// Readers share existing translations. Only the administrator's own requests
// may advertise or start new translation work, never a background recovery.
const canLocalize = (request: Request) => request.method!=='HEAD' && request.query.recover!=='1' && isPremiumAdmin(request)
  && !['cross-site','same-site'].includes(request.get('Sec-Fetch-Site')??'')

function catalogueFilters(request: Request): Filters {
  let filters: Filters
  try { filters = parseFilters(request.query) }
  catch (error) { throw new ImportError(error instanceof Error ? error.message : '篩選條件無效。',400) }
  if (!filters.content_rating && isPremiumAdmin(request)) filters.content_rating = allRatings
  return filters
}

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
  comix.run(id,next)
})
app.use('/transcomic/api/mac',comix.router(isPremiumAdmin))

function asyncRoute(handler: (request: Request, response: Response) => Promise<void>) {
  return (request: Request, response: Response, next: NextFunction) => handler(request, response).catch(next)
}

function parseId(raw: unknown): number {
  const value = /^\d+$/.test(String(raw)) ? Number(raw) : NaN
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error('識別碼無效')
  return value
}

function storedChapter(chapterId: number) {
  const chapter = store.getChapter(chapterId)
  if (!chapter || !catalogues.validChapter(chapter)) throw new Error('找不到章節')
  const storedPages = store.listPages(chapterId)
  const saved = store.db.prepare('SELECT page_count FROM chapters WHERE id=?').get(chapterId) as {page_count:number}
  const ready = storedPages.length > 0 && saved.page_count === storedPages.length && storedPages.every((page,i) =>
    page.position === i+1 && (page.scramble === 0 || page.scramble === 1) && catalogues.validPage(chapter,page))
  return {chapter,storedPages,ready}
}

async function ensurePages(chapterId: number): Promise<void> {
  const {chapter,storedPages,ready}=storedChapter(chapterId)
  if(ready)return
  const pages = await catalogues.getChapterPages(chapter)
  if (pages.length === 0) throw new Error('章節未有可用圖片')
  // A Chrome import may have finished while the source was loading.
  const current=store.listPages(chapterId)
  if(current.length!==storedPages.length||current.some((p,i)=>p.original_path!==storedPages[i]?.original_path))return
  store.upsertPages(chapterId, pages)
}

app.get('/transcomic/api/discover', asyncRoute(async (request, response) => {
  const books=catalogues.forSource(request.query.source)
  const refresh = request.query.refresh === '1'
  const {content_rating}=catalogueFilters(request)
  const saved = !refresh && request.query.snapshot === '1' ? books.snapshot('discover',{content_rating}) : undefined
  const lists=saved&&'trending' in saved?saved:await books.discover(refresh,{content_rating})
  const localize=canLocalize(request)&&!saved&&!lists.cached
  const cards=(items:typeof lists.trending)=>items.map(s=>chinese.card(s,false,localize))
  response.json({...lists,defaultRatings:isPremiumAdmin(request)?allRatings:baseRatings,
    trending:cards(lists.trending),updates:cards(lists.updates),newTitles:cards(lists.newTitles)})
}))

app.get('/transcomic/api/search/suggestions', asyncRoute(async (request, response) => {
  const {type,q}=request.query
  if(!isTermType(type)||!validTerm(q)){
    response.status(400).json({error:'請輸入有效的搜尋詞。'})
    return
  }
  const books=catalogues.forSource(request.query.source)
  response.json({items:await books.source.suggest(type,q)})
}))

app.get('/transcomic/api/search', asyncRoute(async (request, response) => {
  const books=catalogues.forSource(request.query.source)
  const filters=catalogueFilters(request)
  const query = chinese.original(String(request.query.q ?? '').trim().slice(0, 100))
  const searchPage = Math.max(1, Math.min(1000, Number.parseInt(String(request.query.page ?? '1'), 10) || 1))
  if (!query && !request.query.content_rating && Object.keys(filters).every(k=>k==='content_rating')) {
    response.json({ items: [] })
    return
  }
  const refresh = request.query.refresh === '1'
  const results=await books.results(query,searchPage,refresh,request.query.snapshot==='1',filters)
  const localize=canLocalize(request)&&!results.stale&&!results.cached
  response.json({...results,defaultRatings:isPremiumAdmin(request)?allRatings:baseRatings,
    items:results.items.map(s=>chinese.card(s,false,localize))})
  if(localize)chinese.pretranslate(query,results,books,filters)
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
  const premium=imageJobs.status(isPremiumAdmin(request))
  response.json({provider:'gpt',configured:premium.automatic,model:premium.model,languages:['zh-Hant'],source:getComixStatus(),premium})
})

const incoming=new ChapterImport(store,config.dataDir,id=>batch.busy(id)||!!store.db.prepare(
  "SELECT 1 FROM premium_edits WHERE chapter_id=? AND status IN ('queued','running') UNION SELECT 1 FROM jobs WHERE chapter_id=? AND status IN ('queued','running')"
).get(id,id))
const chromeApi='/transcomic/api/chrome'
app.use(chromeApi,(request,response,next)=>{
  if(!isPremiumAdmin(request)||request.get('Sec-Fetch-Site')!=='same-origin'||
    request.get('X-Transcomic-Scope')!==response.locals.accountId){
    response.status(403).json({error:'請由 TransComic 開始匯入。'});return
  }
  next()
})
app.get(chromeApi+'/chapters/:id',(req,res)=>{
  res.json(incoming.source(parseId(req.params.id)))
})
app.post(chromeApi+'/books/:hid',(req,res)=>{
  const hid=String(req.params.hid)
  if(!validHid(hid)||catalogues.forBook(hid)!==books)throw new ImportError('作品編號無效。')
  const current=books.info(hid)
  const filters=catalogueFilters(req)
  const known=current?.details.hid===hid?current.details as SourceSeries:books.preview(hid,
    chinese.original(String(req.query.q??'').trim().slice(0,100)),Number(req.query.page??1),filters)
  const page=checkedCatalogue(store,hid,req.body,known)
  const result=books.record(page,'',true)
  res.json({book:localBook(result,shelf(res).saved(hid),req)})
})
app.post(chromeApi+'/chapters/:id',(req,res)=>{
  const token=incoming.begin(res.locals.accountId,parseId(req.params.id),req.body)
  res.status(201).json({token})
})
app.put(chromeApi+'/incoming/:token/:n',express.raw({type:'application/octet-stream',limit:maxPage,inflate:false}),
  asyncRoute(async(req,res)=>{
    res.json(await incoming.append(res.locals.accountId,String(req.params.token),parseId(req.params.n),req.body))
  }))
app.delete(chromeApi+'/incoming/:token',(req,res)=>{
  incoming.cancel(res.locals.accountId,String(req.params.token))
  res.json({cancelled:true})
})

// Only the administrator can focus an existing verification tab.
app.post('/transcomic/api/comix/verification',asyncRoute(async(request,response)=>{
  if(!isPremiumAdmin(request)||request.get('Sec-Fetch-Site')!=='same-origin'||
    request.get('X-Transcomic-Scope')!==response.locals.accountId){
    response.status(403).json({error:'請由 TransComic 完成驗證。'})
    return
  }
  const body=request.body
  if(!body||typeof body.focus!=='boolean'||Object.keys(body).length!==1){
    response.status(400).json({error:'驗證要求無效。'})
    return
  }
  response.json(await comix.verificationState(body.focus))
}))

// Premium always requires the trusted highest-admin assertion, including local auth-off mode.
app.use('/transcomic/api/premium', (request, response, next) => {
  response.setHeader('Cache-Control', 'private, no-store')
  if (!isPremiumAdmin(request)) { response.status(403).json({ error: '只有最高管理員可使用 GPT 圖片翻譯。' }); return }
  if (request.method !== 'GET' && request.headers['sec-fetch-site'] === 'cross-site') { response.status(403).json({ error: '請喺工作台提交' }); return }
  next()
})
const submissions=new SubmissionReceipts()
app.get('/transcomic/api/premium/submissions/:id',submissions.lookup)
app.post('/transcomic/api/premium/chapters/:id/corrections',submissions.submit((request,response,accepted)=>{
  if(!request.is('application/json')){response.status(415).json({error:'請使用閱讀器提交修圖。'});return}
  const id=parseId(request.params.id)
  const jobs=corrections.enqueue(id,request.body?.pages,request.body?.instruction)
  const mine=shelf(response)
  for(const job of jobs)mine.follow(job.id,true)
  accepted(202,{jobs})
}))
app.post('/transcomic/api/premium/batch',submissions.submit((request,response,accepted)=>{
  const {chapterIds,wholeSeries,language}=request.body??{}
  if(language!==undefined&&language!=='zh-Hant'){response.status(422).json({error:'GPT 譯圖目前支援繁體中文。'});return}
  const full=typeof wholeSeries==='string'&&validHid(wholeSeries)?catalogues.forBook(wholeSeries).info(wholeSeries):undefined
  if(wholeSeries!==undefined&&(!full?.complete||(chapterIds!==undefined&&(!Array.isArray(chapterIds)||
    chapterIds.length!==full.chapters.length||full.chapters.some((c,i)=>c.id!==chapterIds[i]))))){
    response.status(409).json({error:'請重新載入完整目錄並核對章節。'});return
  }
  const ids=full?full.chapters.map(c=>c.id):chapterIds
  if(!Array.isArray(ids)||!ids.length){response.status(400).json({error:'請先選擇章節。'});return}
  if(!full&&new Set(ids.map(id=>Number.isSafeInteger(id)?store.getChapter(id)?.series_hid:undefined)).size!==1){
    response.status(422).json({error:'請選擇同一作品的章節。'});return
  }
  if(request.body?.reuseOnly===true&&(request.body?.retranslate===true||ids.some(id=>!Number.isSafeInteger(id)||!batch.complete(id)))){
    response.status(409).json({error:'譯文已變更，請重新載入後再試。未有使用額度。'});return
  }
  const result=batch.enqueue(ids,request.body?.retranslate===true,request.body?.dialogueModel)
  const mine=shelf(response)
  const joined=new Set(result.joined)
  for(const job of result.jobs)mine.follow(job.id,!joined.has(job.chapter_id))
  mine.recordBatch(result.jobs.map(j=>j.chapter_id),result.reused)
  accepted(result.jobs.length?202:200,result)
}))
app.post('/transcomic/api/premium/jobs/:id/retry-page',submissions.submit((request,response,accepted)=>{
  const id=String(request.params.id)
  if(!shelf(response).history().get(id)){
    response.status(409).json({error:'工作不存在或沒有操作權限。'});return
  }
  batch.retryPage(id,request.body?.position)
  accepted(202,{ok:true})
}))
app.get('/transcomic/api/premium/lettering/:chapter/:position',asyncRoute(async(request,response)=>{
  const record=batch.lettering(parseId(request.params.chapter),parseId(request.params.position),String(request.query.v??''))
  const file=record&&cachedOriginalPath(config.dataDir,record.file||record.original||'')
  if(!record||!file||!fs.existsSync(file)){response.status(404).end();return}
  response.type('png').send(await inlineLettering(file,record.notes,record.dialogue))
}))
app.get('/transcomic/api/premium/batch/:chapter/:position',(request,response)=>{
  const file=batch.file(parseId(request.params.chapter),parseId(request.params.position),String(request.query.v??''))
  if(!file){response.status(404).end();return}
  response.sendFile(file,{root:config.dataDir,dotfiles:'deny'})
})

app.get('/transcomic/api/premium/chapters/:id', asyncRoute(async (request, response) => {
  const chapterId = parseId(request.params.id)
  const mine=shelf(response).history()
  const jobs=imageJobs.history(chapterId).filter(j=>j.status==='completed'||mine.has(j.id))
  if(request.query.jobs==='1'){response.json({jobs});return}
  const sheets=(await imageJobs.results(chapterId)).filter(s=>mine.has(s.id)||jobs.some(j=>j.id===s.id))
  response.json({sheets,jobs,premium:imageJobs.status(true)})
}))
async function prepareImage(request:Request,response:Response,accepted?:Accepted) {
  if (accepted && !imageJobs.status(true).automatic) { response.status(503).json({error:'未啟用自動圖片翻譯或額度已到期。'}); return }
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
  if (accepted) {
    if(batch.busy(chapterId)){
      response.status(409).json({error:'這一話正在翻譯，請稍後再校訂。'});return
    }
    const result = await imageJobs.start(chapterId, inputs, request.body.includeUncertain===true, request.body.combine===true)
    if(result.job) shelf(response).follow(result.job.id,!result.reused.length)
    accepted(result.job?.status==='running'?202:200,{...result,premium:imageJobs.status(true)})
    return
  }
  const sheet=await premium.prepare(chapterId,inputs)
  shelf(response).follow(sheet.id,true)
  response.status(201).json({sheet})
}
app.post('/transcomic/api/premium/prepare',asyncRoute(prepareImage))
app.post('/transcomic/api/premium/translate',submissions.submit(prepareImage))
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

app.get('/transcomic/api/library', (request, response) => {
  const mine=shelf(response)
  const localize=canLocalize(request)
  response.json({items:mine.items(store).map(s=>libraryCard(s,localize)),marks:mine.marks(store).map(s=>chinese.card(s,false,localize))})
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
  const books=catalogues.forBook(hid)
  const filters=catalogueFilters(request)
  if (request.query.local === '1') {
    const book=books.info(hid,filters)
    if(book){response.json({book:localBook(book,shelf(response).saved(hid),request)});return}
    const keyword=chinese.original(String(request.query.q??'').trim().slice(0,100))
    const card=books.preview(hid,keyword,page,filters)
    const preview=card?chinese.card(card,true,canLocalize(request)):undefined
    response.json({book:null,preview})
    return
  }
  const book=await books.load(hid,page,query,request.query.refresh==='1',filters)
  response.json({book:localBook(book,shelf(response).saved(hid),request)})
}))

app.post('/transcomic/api/library/:hid', asyncRoute(async (request, response) => {
  const hid = String(request.params.hid)
  if (!validHid(hid)) {
    response.status(400).json({ error: '漫畫識別碼無效' })
    return
  }
  const books=catalogues.forBook(hid)
  const filters=catalogueFilters(request)
  const book=books.info(hid,filters)??await books.load(hid,1,'',false,filters)
  shelf(response).save(hid,true)
  response.status(201).json(localBook(book,true,request))
}))

app.delete('/transcomic/api/library/:hid', (request, response) => {
  const hid = String(request.params.hid)
  if (!store.getSeries(hid)) { response.status(404).json({ error:'找不到作品。' }); return }
  shelf(response).save(hid,false)
  response.json({ ok:true })
})

app.get('/transcomic/api/library/:hid', (request, response) => {
  const hid=String(request.params.hid)
  const book = catalogues.forBook(hid).info(hid,catalogueFilters(request))
  if (!book || !shelf(response).saved(book.series.hid)) { response.status(404).json({ error:'書庫未有這套漫畫。' }); return }
  response.json(localBook(book,true,request))
})

app.get('/transcomic/api/chapters/:id/pages', asyncRoute(async (request, response) => {
  const chapterId = parseId(request.params.id)
  const selected = store.getChapter(chapterId)
  if (!selected || !catalogues.forBook(selected.series_hid).allowsChapter(selected.series_hid, catalogueFilters(request))) {
    response.status(404).json({ error: selected ? '作品不符合所選分級。' : '找不到章節' })
    return
  }
  await ensurePages(chapterId)
  const chapter = store.getChapter(chapterId)
  if (!chapter) {
    response.status(404).json({ error: '找不到章節' })
    return
  }
  const rows = store.listPages(chapterId)
  const group=catalogues.forBook(chapter.series_hid).withJobDetails([{series_hid:chapter.series_hid,chapter_id:chapter.id}])[0]?.group
  const translated = isPremiumAdmin(request) ? imageJobs.pageUrls(chapterId,rows) : undefined
  const automatic = translated?batch.pages(chapterId,rows):undefined
  const versions=translated&&corrections.versions(chapterId,rows,translated,automatic)
  const pages = rows.map(page => {
    if(!catalogues.validPage(chapter,page))throw new Error('章節已更新，請重新載入。')
    const size=page.width&&page.height?page:catalogues.dimensions(page.source_url)??page
    const manual=translated?.get(page.position)
    const auto=automatic?.get(page.position)
    const originalUrl=media.hasOriginal(page.original_path)
      ? `/transcomic/api/media/original/${chapterId}/${page.position}`
      : `/transcomic/api/source-image?chapterId=${chapterId}&position=${page.position}`
    return {
    position: page.position,
    width: size.width,
    height: size.height,
    status: auto||manual?'completed':'pending',
    originalUrl,
    translatedUrl: null,
    editVersion:versions?.get(page.position),
    premiumUrl: manual??(auto&&(auto.inlineUrl??auto.url??originalUrl)),
  }})
  const premiumBusy=!!translated&&(batch.busy(chapterId)||imageJobs.correcting(chapterId))
  const count=automatic?.size??0
  response.json({ chapter:{...chapter,group,premiumBusy,premiumPages:count,translated_pages:count,
    status:premiumBusy?'translating':count&&count===rows.length?'completed':count?'needs_retranslation':'ready'}, series: chinese.card(store.getSeries(chapter.series_hid)!,false,canLocalize(request)), pages })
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

function retryImage(request: Request) {
  return typeof request.query.retry === 'string' && /^\d{1,16}$/.test(request.query.retry)
}

app.get('/transcomic/api/source-image', asyncRoute(async (request, response) => {
  const url = String(request.query.url ?? '')
  if (url && !media.acceptsCover(url)) { response.status(400).json({error:'無效封面。'}); return }
  const data = url ? await media.cover(url,retryImage(request)) : await media.original(parseId(request.query.chapterId), parseId(request.query.position),retryImage(request))
  response.setHeader('Cache-Control', 'private, max-age=86400')
  response.type('image/webp').send(data)
}))

app.get('/transcomic/api/media/:kind/:chapterId/:position', asyncRoute(async (request, response) => {
  const chapterId = parseId(request.params.chapterId)
  const position = parseId(request.params.position)
  const page = store.getPage(chapterId,position)
  const chapter = store.getChapter(chapterId)
  if (!page || !chapter || !catalogues.validPage(chapter,page)) { response.status(404).end(); return }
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
  if (request.params.kind === 'original' && retryImage(request) && target.startsWith(root)
    && !stored.split(path.sep).some(part=>part.startsWith('.'))) {
    response.type('image/webp').send(await media.original(chapterId, position, true))
    return
  }
  if (!target.startsWith(root) || !fs.existsSync(target)) {
    response.status(404).end()
    return
  }
  response.setHeader('Cache-Control', request.params.kind === 'translated'
    ? 'private, max-age=0, must-revalidate'
    : 'private, max-age=31536000, immutable')
  response.sendFile(stored, { root: config.dataDir, dotfiles: 'deny' })
}))

// A tab opened before the switch may still promise a free job. Never convert
// that request into a paid operation.
app.post('/transcomic/api/translate', (_request, response) => {
  response.status(410).json({error:'舊版翻譯已停用，請重新載入後使用 GPT 圖片翻譯。'})
})

// Notify only the account following a changed job. Data always goes through
// the scoped, authenticated jobs endpoint, including after reconnects.
const streams=new Set<Response>()
app.get('/transcomic/api/jobs/events',(request,response)=>{
  if(!isPremiumAdmin(request)){response.sendStatus(403);return}
  response.set({'Content-Type':'text/event-stream','X-Accel-Buffering':'no','Cache-Control':'private, no-store, no-transform'})
  response.write('retry: 3000\n\n')
  streams.add(response)
  const mine=shelf(response)
  let timer:NodeJS.Timeout|undefined
  const unsubscribe=batch.onChange(id=>{
    if(timer||!mine.history().has(id))return
    timer=setTimeout(()=>{timer=undefined;response.write('data: update\n\n')},160)
  })
  const heartbeat=setInterval(()=>response.write(': keepalive\n\n'),15_000)
  const expire=setTimeout(()=>response.end(),300_000)
  response.once('close',()=>{
    streams.delete(response);unsubscribe()
    clearTimeout(timer);clearInterval(heartbeat);clearTimeout(expire)
  })
})
app.get('/transcomic/api/jobs', (request, response) => {
  if(!isPremiumAdmin(request)){response.status(403).json({error:'需要最高管理員權限'});return}
  const mine=shelf(response),history=mine.history()
  const full=request.query.full==='1'
  const recent=batch.recent(history,-1)
  const adopted=full?batch.adopted(mine.reused()):[]
  const adoptedIds=new Set(adopted.map(j=>j.chapter_id))
  const latest=new Set<number>()
  const busy=(j:{status:string})=>j.status==='running'||j.status==='queued'
  const chapters=recent.filter(j=>{
    if(latest.has(j.chapter_id))return false
    latest.add(j.chapter_id)
    return busy(j)||!adoptedIds.has(j.chapter_id)
  })
  const sheets=imageJobs.recent().filter(j=>history.has(j.id))
  const items=[...chapters,...adopted,...sheets].sort((a,b)=>Number(busy(b))-Number(busy(a)) ||
    (busy(a)?a.created_at.localeCompare(b.created_at):b.created_at.localeCompare(a.created_at)))
  const active=items.filter(busy).length
  const visible=books.withJobDetails(full?items:items.slice(0,Math.max(160,active)))
  response.json({active,items:visible.map(j=>({...j,series_title:chinese.label(j.series_hid,j.series_title)}))})
})

app.post('/transcomic/api/jobs/:id/cancel', (request, response) => {
  if(!isPremiumAdmin(request)){response.status(403).json({error:'需要最高管理員權限'});return}
  if (!shelf(response).history().get(String(request.params.id)) || !batch.cancel(String(request.params.id))) {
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
  if(error instanceof ImportError){response.status(error.status).json({error:error.message});return}
  if((error as {type?:string})?.type==='entity.too.large'){response.status(413).json({error:'圖片或資料過大。'});return}
  const message = error instanceof Error ? error.message : '伺服器發生錯誤'
  if(error instanceof MacVerification)response.set('X-Transcomic-Verification','mac')
  if(error instanceof SourcePause&&error.until>0)response.set('Retry-After',String(Math.max(1,Math.ceil((error.until-Date.now())/1000))))
  const provider=/^(?:Comix|Atsumaru|MangaDex|MangaDot)\b/.test(message)
  const safe = provider || /^(?:找不到|已暫停|章節|作品|圖片|識別碼|漫畫)/.test(message) || error instanceof PremiumInputError
  const status = error instanceof PremiumInputError ? 422 : message.includes('找不到') ? 404 :
    message==='漫畫來源無效。'||provider&&message.includes('不支援這組篩選條件') ? 400 : provider ? 503 : 500
  response.status(status).json({ error: safe ? presentJobError(message) : '漫畫服務暫時未能處理，請稍後再試。' })
})

const server = app.listen(config.port, config.host, () => {
  console.log(`TransComic listening on http://${config.host}:${config.port}/transcomic/`)
})

let shutdownTask: Promise<void> | undefined

function shutdown(): Promise<void> {
  shutdownTask ??= (async () => {
    for(const stream of streams)stream.end()
    comix.stop()
    const closeServer = new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
    })
    await Promise.all([closeServer, corrections.stop(), imageJobs.stop(), batch.stop(), chinese.stop()])
    await shutdownOcrWorkers()
    await catalogues.close()
    transport.close()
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
