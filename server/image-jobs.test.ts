import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, {type TestContext} from 'node:test'
import sharp from 'sharp'
import { Store } from './db.js'
import { editImage, imageSettings, imageModel } from './image-api.js'
import { ImageJobs } from './image-jobs.js'
import { ReaderCorrections } from './reader-corrections.js'
import { GptBatch } from './gpt-batch.js'
import { type OcrDetection } from './ocr.js'
import { PremiumStore } from './premium.js'

const fake = { TRANSCOMIC_IMAGE_API_KEY:'unit-test-only', TRANSCOMIC_IMAGE_UNTIL:'2099-03-01T00:00:00Z',TRANSCOMIC_IMAGE_MAX_REQUESTS:'1' }
const opts = imageSettings(fake)!
const none = async ():Promise<OcrDetection> => ({words:[],successfulEngines:['tesseract'],failedEngines:[]})
const text = async ():Promise<OcrDetection> => ({...await none(),words:[{
  line:'1',x:200,y:190,width:225,height:40,engine:'rapidocr',text:'Where is the station?',confidence:97,
}]})
const source = (position:number) => ({width:920,height:1210,url:'https://example.org/'+position+'.webp'})
async function fixture(t:TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(),'tc-image-test-'))
  const store=new Store(dir), sheets=new PremiumStore(dir)
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true})})
  store.upsertSeries({hid:'test',title:'Test',altTitles:[],url:'/title/test',type:'manga',originalLanguage:'en',status:'releasing',poster:{},latestChapter:1})
  store.upsertChapters('test',[{id:101,number:1,mangaId:10,volume:1,name:'',language:'en',url:'/test/1'}])
  store.upsertPages(101,[source(1),source(2),source(3)])
  store.updatePage(101,1,{translated_path:'kept.webp',translation_json:'{"regions":[]}',status:'completed'})
  const image=await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="920" height="1210"><rect width="100%" height="100%" fill="#fff"/><text x="200" y="200" font-size="22">Where is the station?</text><circle cx="500" cy="750" r="290" fill="#e33"/></svg>')).png().toBuffer()
  return {dir,store,sheets,page:{position:1,image},other:{position:2,image}}
}

test('image credentials require an explicit limit and expiry, never a standard backend key',async t=>{
  assert.ok(opts)
  for (const bad of [{TRANSCOMIC_IMAGE_MAX_REQUESTS:'0'},{TRANSCOMIC_IMAGE_MAX_REQUESTS:'bad'},
    {TRANSCOMIC_IMAGE_API_KEY:'',OPENAI_API_KEY:'test'},{TRANSCOMIC_IMAGE_UNTIL:'2099-02-31T00:00:00Z'},{TRANSCOMIC_IMAGE_UNTIL:''}]) {
    assert.equal(imageSettings({...fake,...bad}),undefined)
  }
  const {store,sheets,page}=await fixture(t)
  const expired=new ImageJobs(store,sheets,{...opts,end:0})
  assert.equal(expired.status(true).automatic,false)
  assert.equal(new ImageJobs(store,sheets,opts).status(false).automatic,false)
  await assert.rejects(expired.start(101,[page]),/到期/)
  assert.equal(expired.history(101).length,0)
})

test('single edit respects the exact API boundary, retains token counts, splits, deduplicates and keeps free output',async t=>{
  const {store,sheets,page,other}=await fixture(t)
  store.completePageTranslation(101,1,'kept.webp','{"regions":[]}',[
    {source:'Station',translation:'車站',category:'place',note:'internal note'},
    {source:'Dock',translation:'碼頭',category:'place',note:''},
  ])
  let calls=0, release=()=>{}
  const pause=new Promise<void>(resolve=>{release=resolve})
  const jobs=new ImageJobs(store,sheets,opts,async(s,src,key)=>editImage(s,src,key,async(url,init)=>{
    calls++
    assert.equal(url,'https://api.openai.com/v1/images/edits')
    assert.equal(init?.redirect,'error')
    assert.equal(new Headers(init?.headers).get('Authorization'),'Bearer '+fake.TRANSCOMIC_IMAGE_API_KEY)
    const form=init?.body as FormData
    assert.equal(form.get('model'),imageModel)
    assert.equal(form.get('n'),'1')
    assert.equal(form.get('size'),s.width+'x'+s.height)
    assert.equal(form.get('quality'),'high')
    assert.equal(form.get('complexity'),'high')
    assert.equal(form.get('prompt'),s.prompt)
    assert.match(s.prompt,/車站/u)
    assert.doesNotMatch(s.prompt,/碼頭|internal note/u)
    assert.equal((form.get('image') as Blob).size,src.length)
    await pause
    const zh=await sharp(src).composite(s.pages.map(p=>({
      input:Buffer.from('<svg width="270" height="75"><rect width="100%" height="100%" fill="white"/><text x="40" y="32" font-size="28">車站在哪裡？</text></svg>'),
      left:p.left+Math.max(0,180-p.fragments![0].x),top:p.top+Math.max(0,160-p.fragments![0].y),
    }))).png().toBuffer()
    return Response.json({data:[{b64_json:zh.toString('base64')}],usage:{input_tokens:830,output_tokens:946}})
  }),async image=>image.equals(page.image)?text():none())
  const r=await jobs.start(101,[other,page])
  assert.equal(r.job?.status,'running')
  assert.equal(jobs.status(true).remaining,0)
  assert.equal(jobs.pageUrls(101,store.listPages(101)).size,0)
  assert.deepEqual((await jobs.start(101,[page])).reused,[1])
  release()
  await jobs.stop()
  const [job]=jobs.history(101)
  assert.equal(job.status,'completed')
  assert.equal(job.inputTokens,830)
  assert.equal(job.outputTokens,946)
  assert.equal(jobs.recent()[0].engine,'image')
  assert.equal(jobs.pageUrls(101,store.listPages(101)).size,2)
  assert.equal(store.listPages(101)[0].translated_path,'kept.webp')
  assert.equal(JSON.stringify([jobs.recent(),job,jobs.status(true)]).includes(opts.key),false)
  const restarted=new ImageJobs(store,sheets,opts,async()=>{calls++;throw Error('no retry')},text)
  assert.deepEqual((await restarted.start(101,[page,other])).reused,[1,2])
  assert.equal(calls,1)
  await assert.rejects(restarted.start(101,[{...other,position:3}]),/次數已用完/)
  store.upsertPages(101,[source(77),source(2)])
  assert.equal(restarted.pageUrls(101,store.listPages(101)).has(1),false)
  assert.equal(restarted.pageUrls(101,store.listPages(101)).has(2),true)
  assert.deepEqual(await restarted.results(101),[])
})

test('blank and ambiguous pages spend nothing. Mixed batches preserve the exact page numbers',async t=>{
  const {store,sheets,page}=await fixture(t)
  const blank={position:2,image:await sharp({create:{width:1280,height:23,channels:3,background:'white'}}).png().toBuffer()}
  let calls=0
  const jobs=new ImageJobs(store,sheets,opts,async(_s,image)=>{calls++;return {image}},none)
  const check=await jobs.start(101,[blank,page])
  assert.deepEqual(check.uncertain,[1])
  assert.deepEqual(check.skipped,[2])
  assert.deepEqual((await jobs.start(101,[blank],true)).skipped,[2])
  assert.equal(jobs.status(true).remaining,1)
  assert.equal(calls,0)
  const r=await jobs.start(101,[blank,page],true)
  await jobs.stop()
  assert.equal(calls,1)
  assert.deepEqual(r.job?.positions,[1])
  assert.deepEqual(r.skipped,[2])
  assert.equal(jobs.history(101)[0].status,'review')
  assert.equal(jobs.pageUrls(101,store.listPages(101)).size,0)
  assert.equal((await jobs.results(101)).length,1)
})

test('a partial edit or high-confidence original dialogue requires review without another paid call',async t=>{
  const {store,sheets,page,other}=await fixture(t)
  let calls=0
  const jobs=new ImageJobs(store,sheets,opts,async(s,src)=>{
    calls++
    const p=s.pages[0]
    const image=await sharp(src).composite([{input:Buffer.from('<svg width="50" height="50"><rect width="50" height="50" fill="black"/></svg>'),left:p.left+10,top:p.top+10}]).png().toBuffer()
    return {image,inputTokens:200,outputTokens:1000}
  },text)
  await jobs.start(101,[page,other])
  await jobs.stop()
  const j=jobs.history(101)[0]
  assert.equal(j.status,'review')
  assert.match(j.error,/第 1 頁可能仍有原文/)
  assert.match(j.error,/第 2 頁未見有效改動/)
  assert.equal(jobs.pageUrls(101,store.listPages(101)).size,0)
  assert.equal(jobs.status(true).remaining,0)
  assert.equal((await jobs.results(101)).length,1)
  const restarted=new ImageJobs(store,sheets,opts,async()=>{calls++;throw Error('no replay')},text)
  assert.deepEqual((await restarted.start(101,[page,other])).reused,[1,2])
  assert.equal(calls,1)
})

test('expensive side-by-side scrolling strips pause before reservation and never silently split requests',async t=>{
  const {store,sheets}=await fixture(t)
  const image=await sharp(Buffer.from('<svg width="1280" height="2400"><rect width="1280" height="2399" fill="#367"/></svg>')).png().toBuffer()
  const pages=[{position:2,image},{position:1,image}]
  let calls=0
  const jobs=new ImageJobs(store,sheets,opts,async(_s,image)=>{calls++;return {image}},text)
  const advice=await jobs.start(101,pages)
  assert.deepEqual(advice.alternative,{combined:4341,separate:3166})
  assert.equal(calls,0)
  assert.equal(jobs.status(true).remaining,1)
  assert.equal(jobs.history(101).length,0)
  await jobs.start(101,pages,false,true)
  await jobs.stop()
  assert.equal(calls,1)
  assert.equal(jobs.status(true).remaining,0)
})

test('wrong-size result and upstream failures never overwrite an original, leak details or auto-retry',async t=>{
  const {store,sheets,page}=await fixture(t)
  const badImage=await sharp({create:{width:128,height:200,channels:3,background:'red'}}).png().toBuffer()
  const before=store.listPages(101)
  let calls=0
  for (const kind of ['size','quota','redirect','noimage','invalid']) {
    const jobs=new ImageJobs(store,sheets,{...opts,limit:5,edits:5},async(s,src,key)=>editImage(s,src,key,async()=>{
      calls++
      if (kind==='quota') return Response.json({error:{message:'secret message',code:'insufficient_quota'}},{status:429})
      if (kind==='redirect') throw Error('secret connection')
      if (kind==='noimage') return Response.json({data:[{url:'https://example.org/secret'}]})
      if (kind==='invalid') return Response.json({data:[{b64_json:'iVBORw0KGgoAAA'}]})
      return Response.json({data:[{b64_json:badImage.toString('base64')}]})
    }),text)
    await jobs.start(101,[page])
    await jobs.stop()
    const j=jobs.history(101)[0]
    assert.equal(j.status,'failed')
    assert.ok(j.error&&!j.error.includes('secret'))
    if(kind==='quota')assert.match(j.error,/額度不足/)
    if(kind==='size')assert.match(j.error,/圖片必須維持/)
    assert.equal(jobs.pageUrls(101,store.listPages(101)).size,0)
    await assert.rejects(sheets.image(j.id,'result',1))
  }
  assert.equal(calls,5)
  assert.deepEqual(store.listPages(101),before)
})

test('restart never replays an interrupted operation or releases a possibly billed slot',async t=>{
  const {store,sheets,page}=await fixture(t)
  new ImageJobs(store,sheets,opts)
  store.db.prepare("INSERT INTO premium_edits(id,chapter_id,pages,status,budget_until) VALUES ('lost',101,'[]','running',?)").run(opts.until)
  const after=new ImageJobs(store,sheets,opts,async()=>{throw Error('no network')},text)
  assert.equal(after.history(101)[0].status,'failed')
  assert.equal(after.status(true).remaining,0)
  await assert.rejects(after.start(101,[page]),/次數已用完/)
})

const budget={...opts,limit:30,edits:12}
const approved=async()=>({result:{verdict:'pass',reason:''},inputTokens:27,outputTokens:5})
async function correctionFixture(t:TestContext,cfg=budget){
  const {store,sheets,page,dir}=await fixture(t)
  const original=async()=>page.image
  const images=new ImageJobs(store,sheets,cfg)
  const batch=new GptBatch(store,dir,{prepare:async()=>{},original},images,cfg)
  t.after(async()=>{await batch.stop()})
  const reader=(edit:typeof editImage,review?:ConstructorParameters<typeof ReaderCorrections>[8],binding?:ConstructorParameters<typeof ReaderCorrections>[9])=>
    new ReaderCorrections(store,dir,sheets,images,batch,original,cfg,edit,review??approved,binding)
  const selection=(r:ReaderCorrections,ns=[1,2])=>ns.map(position=>({position,version:r.versions(101,store.listPages(101)).get(position)!}))
  return {store,sheets,images,batch,reader,selection}
}

const stamp=async(buf:Buffer,x=80)=>({image:await sharp(buf).composite([{
  input:Buffer.from('<svg width="140" height="60"><rect width="140" height="60" fill="#345"/></svg>'),left:x,top:123,
}]).png().toBuffer(),inputTokens:102,outputTokens:405})

test('reader corrections reserve all pages, publish individually only after QA, and work from the version on screen',async t=>{
  const {store,images,batch,reader,selection}=await correctionFixture(t)
  const prompts:string[]=[],reviews:number[]=[]
  let release=()=>{}
  const wait=new Promise<void>(resolve=>{release=resolve})
  const worker=reader(async(s,input,key)=>{
    assert.equal(key,budget.imageKey)
    prompts.push(s.prompt)
    await wait
    return stamp(input,prompts.length===3?280:80)
  },async(_original,before,_after,n,feedback,model)=>{
    assert.equal(model,'gpt-6-luna')
    assert.match(feedback,/書面語/u)
    reviews.push(n)
    if(reviews.length===3)assert.deepEqual([...(await sharp(before).removeAlpha().raw().toBuffer()).subarray((130*920+90)*3,(130*920+90)*3+3)],[51,68,85])
    return {...await approved(),result:{verdict:n===2?'uncertain':'pass',reason:''}}
  })
  const picked=selection(worker),old=picked[0]
  const jobs=worker.enqueue(101,picked,' 對白改為書面語。 ')
  assert.deepEqual(jobs.map(j=>j.position),[1,2])
  assert.equal(images.status(true).remaining,26)
  assert.equal(images.status(true).editsRemaining,10)
  assert.equal(images.pageUrls(101,store.listPages(101)).size,0)
  assert.throws(()=>worker.enqueue(101,picked,'重複'),/處理/)
  assert.throws(()=>batch.enqueue([101],true),/修圖/u)
  release();await worker.idle()
  assert.deepEqual(reviews,[1,2])
  assert.equal(images.published(jobs[0].id),true)
  assert.equal(images.published(jobs[1].id),false)
  assert.equal(prompts.length,2)
  assert.match(prompts[0],/書面語/)
  assert.ok(prompts.every(p=>p.includes('editorNote')))
  assert.equal(images.pageUrls(101,store.listPages(101)).size,1)
  assert.deepEqual(images.history(101).map(j=>j.status),['failed','completed'])
  assert.equal(store.db.prepare('SELECT count(*) n FROM reader_corrections').get()?.n,0)
  assert.throws(()=>worker.enqueue(101,[picked[1],old],'錯版'),/更新/)
  assert.equal(images.status(true).remaining,26)
  const again=worker.enqueue(101,selection(worker,[1]),'改正書面語標點。')
  await worker.idle()
  assert.equal(images.published(again[0].id),true)
  assert.equal(images.published(jobs[0].id),false)
  assert.equal(store.getChapter(101)?.number,1)
  assert.equal(store.listPages(101)[0].translated_path,'kept.webp')
  assert.equal(store.db.prepare('SELECT sum(input_tokens) total FROM gpt_requests').get()?.total,81)
})

test('reader rejects invalid selections and shortages atomically and never sends unchanged results to QA',async t=>{
  const {store,images,reader,selection}=await correctionFixture(t,{...budget,limit:3,edits:3})
  let sends=0,reviews=0
  const worker=reader(async(_,input)=>{sends++;return {image:input}},async()=>{reviews++;return approved()})
  const picked=selection(worker)
  for(const invalid of [[],null,[picked[0],picked[0]],[{position:0,version:''}],Array(13).fill(picked[0])])
    assert.throws(()=>worker.enqueue(101,invalid,'修改'),/選取/u)
  for(const invalid of ['',{},'  ','多'.repeat(801)])assert.throws(()=>worker.enqueue(101,[picked[0]],invalid),/描述/u)
  assert.throws(()=>worker.enqueue(101,picked,'需四次請求'),/額度/u)
  assert.equal(images.status(true).remaining,3)
  worker.enqueue(101,[picked[0]],'不要改動')
  await worker.idle()
  assert.equal(sends,1)
  assert.equal(reviews,0)
  assert.equal(images.status(true).remaining,2)
  assert.match(images.history(101)[0].error,/有效改動/)
  assert.equal(images.pageUrls(101,store.listPages(101)).size,0)
})

test('reader restores the submitting account per unsent correction and forgets it after QA',async t=>{
  const {store,reader,selection}=await correctionFixture(t)
  const scope=new AsyncLocalStorage<string>()
  const binding={current:()=>scope.getStore(),run:<T>(id:string,fn:()=>T)=>scope.run(id,fn)}
  const ids:(string|undefined)[]=[]
  const edit:typeof editImage=async(_,input)=>{ids.push(scope.getStore());return stamp(input)}
  const first=reader(edit,undefined,binding)
  const jobs=scope.run('reader-A',()=>first.enqueue(101,selection(first,[1,2,3]),'調整字距'))
  await first.stop()
  assert.doesNotMatch(JSON.stringify(jobs),/reader-A/)
  assert.deepEqual(ids,['reader-A'])
  // Simulate a legacy queued correction with no paired account.
  store.db.prepare('DELETE FROM reader_correction_owners WHERE id=?').run(jobs[2].id)
  const next=scope.run('reader-B',()=>reader(edit,undefined,binding))
  await next.idle()
  assert.deepEqual(ids,['reader-A','reader-A',''])
  assert.equal(store.db.prepare('SELECT count(*) n FROM reader_correction_owners').get()?.n,0)
})

test('reader resumes unsent pages only, rejects stale input during check, and keeps editor instructions private',async t=>{
  const {store,images,reader,selection}=await correctionFixture(t)
  let calls=0
  const edit:typeof editImage=async(_,input)=>{calls++;return stamp(input)}
  const first=reader(edit)
  first.enqueue(101,selection(first),'請調整字距')
  await first.stop()
  assert.equal(calls,1)
  assert.deepEqual(images.history(101).map(j=>j.status),['queued','completed'])
  const next=reader(edit,async()=>{
    store.upsertPages(101,[source(1),source(30),source(3)])
    return approved()
  })
  await next.idle()
  assert.equal(calls,2)
  assert.equal(images.history(101)[0].status,'failed')
  assert.match(images.history(101)[0].error,/更新/)
  assert.equal(store.db.prepare('SELECT count(*) n FROM reader_corrections').get()?.n,0)
  assert.ok(!JSON.stringify(images.recent()).includes('請調整字距'))
  assert.deepEqual([...images.pageUrls(101,store.listPages(101)).keys()],[1])
})
