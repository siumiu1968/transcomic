import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import sharp from 'sharp'
import { sourcePage } from '../src/api.js'
import { Store } from './db.js'
import { PageProblem, RetryLater } from './gpt-errors.js'
import { vision } from './gpt-story.js'
import { type ComicSource, SourcePause, verificationMessage } from './comix.js'
import { LibraryMedia } from './media.js'
import { batchLimits, GptBatch } from './gpt-batch.js'
import { prepareSpread, splitSpread, reviewSpread, continuationProof, sceneContext, type DirectPage, type StoryContext } from './gpt-direct.js'
import { proofread, translatePanels, letteringPrompt, type Lettering } from './gpt-lettering.js'
import { conflictingTerms, hasDialect, notebook } from './gpt-continuity.js'
import { changedMargins, repairBox, mergeRepair, type PageReport } from './gpt-repair.js'
import { editImage, InvalidEdit, ImageContentDeclined, imageModel, imageSettings } from './image-api.js'
import { identity, ImageJobs } from './image-jobs.js'
import { PremiumStore } from './premium.js'
import { addSeams, alignSeam, clippedDialogue, inspectSeam, repeatedMargin } from './strip-seam.js'
import { pagePixels } from './balloons.js'

const source=(n:number)=>({url:'https://example.org/'+n+'.webp',width:680,height:920})
const settings=imageSettings({
  TRANSCOMIC_IMAGE_API_KEY:'fixture-language',TRANSCOMIC_IMAGE_SECONDARY_KEY:'fixture-image',
  TRANSCOMIC_IMAGE_MAX_REQUESTS:'80',TRANSCOMIC_IMAGE_MAX_EDITS:'12',TRANSCOMIC_IMAGE_UNTIL:'2099-02-03T00:00:00Z',
})!
const story={summary:'港口的故事。',terms:[{source:'Ari',aliases:['Aria'],translation:'亞里',note:'船長'}],chapters:[]}
const usage={inputTokens:37,outputTokens:15}
async function setup(t:TestContext,options:{provider?:boolean;blank?:boolean;edits?:number;openingMissing?:boolean;reject?:boolean;decline?:number;unclear?:boolean;network?:boolean;art?:boolean}={}){
  const dir=mkdtempSync(path.join(tmpdir(),'tc-sheets-'))
  const store=new Store(dir)
  const config=options.provider?imageSettings({TRANSCOMIC_IMAGE_API_KEY:settings.key,
    TRANSCOMIC_IMAGE_SECONDARY_KEY:settings.imageKey,TRANSCOMIC_IMAGE_UNTIL:'never',
    TRANSCOMIC_IMAGE_MAX_REQUESTS:'provider'})!:{...settings,edits:options.edits??settings.edits}
  const images=new ImageJobs(store,new PremiumStore(dir),config)
  store.upsertSeries({hid:'captain',title:'Captain',altTitles:[],url:'/title/captain',type:'manga',originalLanguage:'en',status:'releasing',poster:{},latestChapter:3})
  store.upsertChapters('captain',[1,2,3].map(n=>({id:100+n,number:n,mangaId:10,volume:1,name:'',language:'en',url:'/test/'+n})))
  for(const n of [101,102,103])store.upsertPages(n,[source(1),source(2),source(3)])
  const blank=await sharp({create:{width:680,height:920,channels:3,background:'white'}}).png().toBuffer()
  const page=await sharp(blank).composite([{input:Buffer.from(`<svg width="680" height="320">
    <circle cx="110" cy="110" r="70"/>
    <ellipse cx="510" cy="150" rx="135" ry="125" fill="white" stroke="black" stroke-width="4"/>
    <text x="510" y="161" font-size="30" text-anchor="middle">Let's go!</text>
    </svg>`),top:0,left:0}]).png().toBuffer()
  const log={guides:0,edits:0,proof:0,reads:0,reviewed:0,contexts:[] as StoryContext[],peak:0}
  let inflight=0
  const sourcePages={prepare:async(id:number)=>{if(options.openingMissing&&id<103)throw Error('offline')},original:async(_id:number,position:number)=>options.blank||position===3?blank:page}
  const model={
    readStory:async(_title:string,_about:string,chapters:{number:number;positions:number[]}[],_terms:unknown,key:string)=>{
      assert.equal(key,settings.key);assert.deepEqual(chapters.map(p=>p.number),options.openingMissing?[3]:[1,2,3])
      assert.ok(chapters.every(p=>p.positions.join(',')==='1,2'));log.guides++
      return {story,...usage}
    },
    translate:async(pages:DirectPage[],context:StoryContext,key:string)=>{
      assert.equal(key,settings.key);log.reads++;log.contexts.push(context)
      return {pages:pages.map(p=>({position:p.position,kind:options.art?'art' as const:'letter' as const,lines:options.art?[]:['右上・船長，出發吧！'],effects:[],
        journal:options.art?[]:[{anchor:'Captain',choice:'船長',context:'船員的敬稱',number:context.number,position:p.position,confirmed:true}]})),...usage}
    },
    proofread:async(_pages:DirectPage[],draft:Lettering[],_context:StoryContext,key:string)=>{
      assert.equal(key,settings.key);log.proof++
      return {pages:draft.map(p=>options.unclear?{...p,kind:'unclear' as const}:p),...usage}
    },
    edit:async(sheet:{prompt:string;model:string},image:Buffer,key:string)=>{
      assert.equal(key,settings.imageKey);assert.equal(sheet.model,imageModel);assert.match(sheet.prompt,/船長，出發吧/)
      log.edits++
      if(options.decline===log.edits)throw new ImageContentDeclined()
      if(options.network)throw Error('transport')
      inflight++;log.peak=Math.max(log.peak,inflight)
      await new Promise(resolve=>setTimeout(resolve,45))
      inflight--
      // A successful edit must actually replace the source lettering.
      const {rects=[]}=sheet as {rects?:{left:number;top:number;width:number;height:number}[]}
      const ink=Buffer.from('<svg width="175" height="55"><rect width="175" height="55" fill="white"/><text x="87" y="35" font-size="22" text-anchor="middle">船長，出發吧！</text></svg>')
      const layers=rects.filter(r=>r.width===680&&r.height===920)
        .map(r=>({left:r.left+423,top:r.top+124,input:ink}))
      return {image:layers.length?await sharp(image).composite(layers).png().toBuffer():image,...usage}
    },
    review:async(pages:DirectPage[],_images:Buffer[],_context:StoryContext,key:string)=>{
      assert.equal(key,settings.key);log.reviewed++
      return {pages:pages.map(p=>({position:p.position,problem:options.reject&&p.position===2?'漏了文字':''})),...usage}
    },
  }
  const batch=new GptBatch(store,dir,sourcePages,images,config,model)
  t.after(async()=>{await batch.stop();store.db.close();rmSync(dir,{recursive:true,force:true})})
  return {store,batch,images,log,config,sourcePages,model,dir,page,blank}
}

test('one Mac reads adjacent pages in parallel without switching the tab between chapters',async t=>{
  const {store,batch,images,config,model,dir,blank,log}=await setup(t,{blank:true})
  await batch.stop()
  const calls:number[]=[]
  let live=0,peak=0
  for(const id of [101,102])store.upsertPages(id,Array.from({length:6},(_,i)=>source(i+1)))
  const reader=new GptBatch(store,dir,{
    prepare:async()=>{},
    original:async id=>{
      calls.push(id);peak=Math.max(peak,++live)
      await new Promise<void>(resolve=>setImmediate(resolve))
      live--;return blank
    },
  },images,config,model,{chapters:3,requests:2},{current:()=>'test',connected:()=>true,run:(_,f)=>f()})
  try{
    reader.enqueue([102,101])
    await reader.idle()
    assert.equal(peak,3)
    assert.deepEqual(calls,[101,101,101,101,101,101,102,102,102,102,102,102])
    assert.equal(log.reads+log.edits+log.guides,0)
    assert.equal(store.db.prepare("SELECT count(*) n FROM gpt_jobs WHERE status='completed'").get()?.n,2)
  }finally{await reader.stop()}
})

for(const fallback of ['stale','missing','uncached'])test(`a cached retry leaves a busy Mac reserved until the ${fallback} retry can read`,async t=>{
  const {store,batch,images,config,model,dir,page,blank,log}=await setup(t)
  await batch.stop()
  const db=store.db
  for(const id of [101,102,103])store.upsertPages(id,[source(1)])
  db.prepare('INSERT INTO gpt_story(hid,content) VALUES(?,?)').run('captain',JSON.stringify(story))
  const retry=(id:number)=>`aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaa${id}`
  for(const id of [102,103]){
    db.prepare("INSERT INTO gpt_jobs(id,chapter_id,status,total_pages) VALUES(?,?,'review',1)").run(retry(id),id)
    db.prepare('INSERT INTO gpt_problems VALUES(?,1,?)').run(retry(id),'原圖未能載入。')
    if(id===102||fallback!=='uncached')store.updatePage(id,1,{original_path:id+'.png'})
  }
  const status=(id:number)=>db.prepare('SELECT status FROM gpt_jobs WHERE chapter_id=?').get(id)?.status
  const prepared:number[]=[],fetched:number[]=[],cached:number[]=[]
  let release!:()=>void
  const busy=new Promise<void>(resolve=>{release=resolve})
  const reader=new GptBatch(store,dir,{
    prepare:async id=>{prepared.push(id)},
    original:async id=>{fetched.push(id);if(id===101)await busy;return blank},
    cachedRetry:async(id,n)=>{
      cached.push(id)
      if(id===103&&fallback==='missing')return
      if(id===103)store.updatePage(id,n,{original_path:'changed.png'})
      return page
    },
  },images,config,model,{chapters:2,requests:2},{current:()=>'test',connected:()=>true,run:(_,f)=>f()})
  try{
    reader.enqueue([101])
    await t.waitFor(()=>assert.deepEqual(fetched,[101]))
    reader.retryPage(retry(102),1)
    await t.waitFor(()=>assert.equal(status(102),'completed'),{timeout:5000})
    assert.equal(log.contexts[0].story.summary,story.summary)
    assert.deepEqual([log.reads,log.proof,log.edits,log.reviewed,log.guides],[1,1,1,1,0])
    reader.retryPage(retry(103),1)
    await t.waitFor(()=>assert.equal(status(103),'queued'))
    await new Promise<void>(resolve=>setImmediate(resolve))
    assert.deepEqual(cached,fallback==='uncached'?[102]:[102,103])
    assert.deepEqual(prepared,[101])
    assert.deepEqual(fetched,[101])
    assert.equal(status(103),'queued')
    release();await reader.idle()
    assert.deepEqual(prepared,[101,103])
    assert.deepEqual(fetched,[101,103])
    assert.deepEqual([101,102,103].map(status),['completed','completed','completed'])
    assert.deepEqual([log.reads,log.proof,log.edits,log.reviewed,log.guides],[1,1,1,1,0])
  }finally{release();await reader.stop()}
})

test('a paired reader commits its cached prefix before a slow original, then reuses the whole burst',async t=>{
  const {store,batch,images,config,model,dir,blank,log}=await setup(t)
  await batch.stop()
  store.upsertPages(101,Array.from({length:6},(_,i)=>source(i+1)))
  const calls:number[]=[],progress:number[]=[]
  let slow=true
  const media=new LibraryMedia(dir,store,{async downloadSource(_url,{pagePosition:n}={}){
    calls.push(n!)
    progress.push(Number(store.db.prepare('SELECT COUNT(*) n FROM gpt_pages WHERE chapter_id=101').get()?.n))
    if(n===3&&slow)throw Error('Comix 在這部 Mac 載入頁面逾時。')
    return {body:blank,contentType:'image/png'}
  }} as ComicSource)
  await Promise.all([1,2].map(n=>media.original(101,n)))
  calls.length=progress.length=0
  const reader=new GptBatch(store,dir,{prepare:async()=>{},original:(id,n)=>media.original(id,n)},
    images,config,model,{chapters:2,requests:2},{current:()=>'test',connected:()=>true,run:(_,f)=>f()})
  try{
    const [job]=reader.enqueue([101]).jobs
    await reader.idle()
    assert.equal(job.status,'queued')
    assert.equal(job.current_page,2)
    assert.deepEqual(calls.sort(),[3,4,5])
    assert.deepEqual(progress,[2,2,2])
    assert.equal(job.attempts,0)
    slow=false
    calls.length=0
    const now=job.retry_at
    t.mock.method(Date,'now',()=>now)
    reader.enqueue([101]);await reader.idle()
    assert.deepEqual(calls.sort(),[3,6])
    assert.equal(job.status,'completed')
    assert.equal(log.reads+log.edits+log.guides,0)
  }finally{await reader.stop()}
})

test('cached tall strips still wait for their missing neighbour before any paid translation',async t=>{
  const {store,batch,images,config,model,dir,page,log}=await setup(t)
  await batch.stop()
  const tall=await sharp(page).resize(680,1400).png().toBuffer()
  store.upsertPages(101,[1,2,3].map(n=>({...source(n),height:1400})))
  for(const n of [1,2]){
    writeFileSync(path.join(dir,n+'.png'),tall)
    store.updatePage(101,n,{original_path:n+'.png'})
  }
  const reader=new GptBatch(store,dir,{prepare:async()=>{},original:async(_id,n)=>{
    if(n===3)throw Error('Comix 在這部 Mac 載入頁面逾時。')
    return tall
  }},images,config,model,{chapters:2,requests:2},{current:()=>'test',connected:()=>true,run:(_,f)=>f()})
  try{
    const [job]=reader.enqueue([101]).jobs
    await reader.idle()
    assert.equal(job.status,'queued')
    assert.match(job.error,/逾時/)
    assert.equal(job.current_page,0)
    assert.equal(log.reads+log.edits+log.guides,0)
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM gpt_requests').get()?.n,0)
  }finally{await reader.stop()}
})

test('a paired timeout saves the successful prefix, holds its tab, and resumes only unpaid work',async t=>{
  const {store,batch,images,config,model,dir,page,blank,log}=await setup(t)
  await batch.stop()
  const visits:string[]=[]
  let slow=true
  const reader=new GptBatch(store,dir,{
    prepare:async()=>{},
    original:async(id,n)=>{
      visits.push(id+'/'+n)
      if(id===101&&n===3&&slow)throw Error('Comix 在這部 Mac 載入頁面逾時。')
      return id===101&&n<3?page:blank
    },
  },images,config,model,{chapters:3,requests:2},{current:()=>'test',connected:id=>id!==103,run:(_,f)=>f()})
  try{
    store.db.exec("UPDATE chapters SET source_url='https://atsu.moe/read/a/3' WHERE id=103")
    const [job,next,independent]=reader.enqueue([101,102,103]).jobs
    await reader.idle()
    assert.equal(job.status,'queued');assert.equal(job.attempts,0);assert.equal(job.current_page,2)
    assert.match(job.error,/逾時/);assert.equal(next.status,'queued')
    assert.equal(independent.status,'completed')
    assert.ok(!visits.some(x=>x.startsWith('102/')))
    assert.equal(log.edits,1)
    visits.length=0
    slow=false
    const now=job.retry_at+1
    t.mock.method(Date,'now',()=>now)
    reader.enqueue([101])
    await reader.idle()
    assert.equal(job.status,'completed');assert.equal(next.status,'completed')
    assert.deepEqual(visits,['101/3','102/1','102/2','102/3'])
    assert.equal(log.edits,1);assert.equal(log.reads,1)
  }finally{await reader.stop()}
})

test('an unavailable Mac batch pauses even after earlier attempts and resumes without retrying paid work',async t=>{
  const {store,batch,images,config,model,dir,blank,log}=await setup(t,{blank:true})
  await batch.stop()
  store.upsertPages(101,Array.from({length:12},(_,i)=>source(i+1)))
  const calls:number[]=[]
  let available=false
  const reader=new GptBatch(store,dir,{
    prepare:async()=>{},
    original:async(_id,n)=>{
      calls.push(n)
      if(!available)throw Error('Comix 頁面未能完整讀取，請在 Mac 確認原站顯示正常。')
      if(n===7)throw Error('one broken page')
      return blank
    },
  },images,config,model,{chapters:2,requests:2},{current:()=>'test',connected:()=>true,run:(_,f)=>f()})
  try{
    const [job]=reader.enqueue([101]).jobs
    job.attempts=7
    await reader.idle()
    assert.equal(job.status,'queued')
    assert.equal(job.attempts,7)
    assert.deepEqual(calls,[1,2,3])
    assert.match(job.error,/Mac.*稍後自動繼續/)
    assert.ok(job.retry_at>Date.now())
    assert.equal(store.db.prepare('SELECT count(*) n FROM gpt_problems').get()?.n,0)
    available=true
    const now=job.retry_at+1
    t.mock.method(Date,'now',()=>now)
    reader.enqueue([101]);await reader.idle()
    assert.equal(job.status,'review')
    assert.equal(job.current_page,11)
    assert.deepEqual(store.db.prepare('SELECT position FROM gpt_problems').all().map(p=>p.position),[7])
    assert.equal(log.reads+log.edits+log.guides,0)
  }finally{await reader.stop()}
})

test('a persistently slow paired page yields after a warm retry without spending the attempt budget',async t=>{
  const {store,batch,images,config,model,dir,blank}=await setup(t,{blank:true})
  await batch.stop()
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const visits:number[]=[]
  const reader=new GptBatch(store,dir,{
    prepare:async id=>{visits.push(id)},
    original:async id=>{
      if(id===101)throw Error('Comix 在這部 Mac 載入頁面逾時。')
      return blank
    },
  },images,config,model,{chapters:2,requests:2},{current:()=>'test',connected:()=>true,run:(_,f)=>f()})
  try{
    const [job,next]=reader.enqueue([101,102]).jobs
    await reader.idle()
    assert.deepEqual(visits,[101])
    now=job.retry_at
    reader.enqueue([101]);await reader.idle()
    assert.deepEqual(visits,[101,101])
    assert.equal(job.retry_at-now,30_000)
    now+=15_000
    reader.enqueue([101]);await reader.idle()
    assert.equal(next.status,'completed')
    assert.deepEqual(visits,[101,101,102])
    for(let i=0;i<10;i++){
      now=job.retry_at
      reader.enqueue([101]);await reader.idle()
      assert.equal(job.status,'queued');assert.equal(job.attempts,0)
      assert.ok(job.retry_at>now&&job.retry_at-now<=300_000)
    }
    assert.equal(visits.length,13)
    assert.equal(store.db.prepare('SELECT count(*) n FROM gpt_requests').get()?.n,0)
  }finally{await reader.stop()}
})

test('a paired chapter gets one warm retry each time it regains a busy tab, with backoff between turns',async t=>{
  const {store,batch,images,config,model,dir,blank}=await setup(t,{blank:true})
  await batch.stop()
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const visits:number[]=[]
  const reader=new GptBatch(store,dir,{
    prepare:async id=>{visits.push(id);throw Error('Comix 在這部 Mac 載入頁面逾時。')},
    original:async()=>blank,
  },images,config,model,{chapters:3,requests:2},{current:()=>'same',connected:()=>true,run:(_,f)=>f()})
  try{
    const ids=[101,102,103],jobs=reader.enqueue(ids).jobs
    const delays:number[]=[]
    for(let i=0;i<12;i++){
      if(i){now+=15_000;reader.enqueue(ids)}
      await reader.idle()
      const job=jobs.find(j=>j.chapter_id===visits.at(-1))!
      delays.push(job.retry_at-now)
      assert.equal(job.attempts,0)
    }
    const turn=[101,101,102,102,103,103]
    assert.deepEqual(visits,[...turn,...turn])
    assert.deepEqual(delays,[15,30,15,30,15,30,15,120,15,120,15,120].map(s=>s*1000))
    assert.equal(store.db.prepare('SELECT count(*) n FROM gpt_requests').get()?.n,0)
  }finally{await reader.stop()}
})

test('a restriction on a native source respects its deadline across restarts without blocking another source',async t=>{
  const {store,batch,sourcePages,model,dir,images,config}=await setup(t,{blank:true})
  store.db.exec("UPDATE chapters SET source_url='https://atsu.moe/read/a/'||id WHERE id IN (101,102)")
  store.db.exec("UPDATE chapters SET source_url='https://mangadex.org/chapter/x' WHERE id=103")
  const until=Date.now()+620_000,visits:number[]=[]
  sourcePages.prepare=async id=>{
    visits.push(id)
    if(id!==103)throw new SourcePause('Atsumaru 請求繁忙。',until)
  }
  const [job,second]=batch.enqueue([101,102]).jobs
  await batch.idle()
  assert.equal(job.status,'queued');assert.equal(second.status,'queued')
  assert.equal(job.attempts,0);assert.ok(job.retry_at>=until)
  assert.deepEqual(visits,[101])
  await batch.stop()
  const fresh=new GptBatch(store,dir,sourcePages,images,config,model)
  try{
    const [other]=fresh.enqueue([103]).jobs
    await fresh.idle()
    assert.equal(other.status,'completed')
    assert.deepEqual(visits,[101,103])
  }finally{await fresh.stop()}
})

test('a refusal in a Mac burst takes precedence over an earlier timeout and never dispatches a model',async t=>{
  const {store,batch,images,config,model,dir,page}=await setup(t)
  await batch.stop()
  const reader=new GptBatch(store,dir,{
    prepare:async()=>{},
    original:async(_id,n)=>{
      if(n===2)throw Error('Comix 在這部 Mac 載入頁面逾時。')
      if(n===3)throw new SourcePause(verificationMessage,0)
      return page
    },
  },images,config,model,{chapters:2,requests:2},{current:()=>'test',connected:()=>true,run:(_,f)=>f()})
  try{
    const [job]=reader.enqueue([101,102]).jobs
    await reader.idle()
    assert.match(job.error,/確認原站權限/)
    assert.ok(job.retry_at>Date.now()+290_000);assert.equal(job.attempts,0)
    assert.equal(store.db.prepare('SELECT count(*) n FROM gpt_requests').get()?.n,0)
  }finally{await reader.stop()}
})

test('story context on the Mac only uses saved pages, never navigating to another chapter',async t=>{
  const {store,batch,images,config,model,dir,page,sourcePages,log}=await setup(t)
  await batch.stop()
  // These alternate editions sort last and have no files on disk.
  store.upsertChapters('captain',[1,2,3].map(n=>({id:50+n,number:n,mangaId:10,volume:1,name:'',language:'en',url:'/alt/'+n})),false)
  for(const id of [101,102,103])for(const n of [1,2]){
    writeFileSync(path.join(dir,id+'-'+n+'.png'),page)
    store.updatePage(id,n,{original_path:id+'-'+n+'.png'})
  }
  const visited:number[]=[]
  const reader=new GptBatch(store,dir,{...sourcePages,opening:async()=>{visited.push(-1);return []},
    prepare:async id=>{visited.push(id)},
    original:async(id,n)=>{visited.push(id);return sourcePages.original(id,n)},
  },images,config,model,{chapters:3,requests:2},{current:()=>'test',connected:()=>true,run:(_,f)=>f()})
  try{
    reader.enqueue([103]);await reader.idle()
    assert.deepEqual(visited,[103,103,103,103])
    assert.equal(log.guides,1)
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM gpt_story').get()?.n,1)
    assert.equal(log.reads,1)
    assert.equal(store.db.prepare("SELECT status FROM gpt_jobs").get()?.status,'completed')
  }finally{await reader.stop()}
})

test('a local preview is reused within the chapter without committing a late opening',async t=>{
  const {store,batch,images,config,model,dir,page,sourcePages,log}=await setup(t)
  await batch.stop()
  store.upsertPages(102,[1,2,3,4,5].map(source))
  writeFileSync(path.join(dir,'first.png'),page)
  store.updatePage(102,1,{original_path:'first.png'})
  const previews:number[][]=[]
  const reader=new GptBatch(store,dir,sourcePages,images,config,{...model,
    readStory:async(_title,_about,chapters)=>{
      previews.push(chapters.map(p=>p.number))
      return {story,...usage}
    },
  },{chapters:1,requests:2},{current:()=>'test',connected:()=>true,run:(_,fn)=>fn()})
  try{
    const [job]=reader.enqueue([102]).jobs
    await reader.idle()
    assert.equal(job.status,'completed')
    assert.ok(log.reads>1)
    assert.deepEqual(previews,[[2]])
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM gpt_story').get()?.n,0)
  }finally{await reader.stop()}
})

// Outlined ABCD, cut through every glyph. Paths keep the fixture independent
// of fonts installed on the build host.
const glyphs='M145 813L155 787L165 813M149 804H161 M175 813V787H185Q199 793 185 800Q199 813 185 813Z '+
  'M220 792Q198 776 198 800T220 808 M230 813V787H240Q261 800 240 813Z'
async function cutWord(position=6,content=`<rect width="400" height="1600" fill="#8ca"/>
    <ellipse cx="200" cy="840" rx="140" ry="190" fill="white" stroke="black" stroke-width="4"/>
    <path d="${glyphs}" stroke="#803030" stroke-width="4" fill="none"/>`){
  const spread=Buffer.from(`<svg width="400" height="1600">${content}</svg>`)
  return Promise.all([0,1].map(async(i):Promise<DirectPage>=>({
    image:await sharp(spread).extract({left:0,top:i*800,width:400,height:800}).png().toBuffer(),
    position:position+i,width:400,height:800,blank:false,
  })))
}

test('cross-strip white lettering is read as a pair, never erased as white paper, and checked on both edges',async()=>{
  for(const color of ['#131433','#f5f5f5']){
    const [a,b]=await cutWord(6,`<rect width="400" height="1600" fill="${color}"/>
      <path d="${glyphs}" stroke="#252552" stroke-width="14" stroke-linecap="round" fill="none"/>
      <path d="${glyphs}" stroke="white" stroke-width="4" fill="none"/>`)
    const originals=[a.image,b.image]
    const seam=await inspectSeam(a,b)
    assert.ok(seam?.ref.inverse)
    assert.ok((seam.ref.cut?.length??0)>=4)
    assert.equal(seam.target,undefined)
    assert.equal(await alignSeam(a,b,seam),false)
    a.seams=b.seams=[seam.ref]
    const context:Record<string,unknown>[]=[]
    addSeams(context,[a,b])
    assert.equal(context.filter(v=>v.type==='input_image').length,1)
    seam.ref.clean=true
    const cleared=await sharp({create:{width:400,height:800,channels:3,background:color}}).png().toBuffer()
    for(const [i,p] of [a,b].entries()){
      assert.equal(p.image,originals[i])
      assert.equal(await clippedDialogue(p,p.image),true)
      assert.equal(await clippedDialogue(p,cleared),false)
    }
  }
})

test('bright patterns, outlines and halftones do not request joined context',async()=>{
  for(const mark of ['<circle r="6"/>','<circle r="6" stroke="white" stroke-width="2" fill="none"/>',
    '<rect width="3" y="-150" height="310"/>','<path d="M0 -10l2 8l7 2l-7 2l-2 8l-2-8l-7-2l7-2z"/>']){
    const ornaments=Array.from({length:16},(_,i)=>`<g transform="translate(${54+18*i} 800)">${mark}</g>`)
    const [a,b]=await cutWord(6,`<rect width="400" height="1600" fill="#101020"/><g fill="white">${ornaments.join('')}</g>`)
    assert.equal(await inspectSeam(a,b),undefined,mark)
  }
})

test('a cut word is moved intact to one side, without changing page geometry or drawing outside its balloon',async()=>{
  const [a,b]=await cutWord(),original=[a.image,b.image]
  assert.equal(await inspectSeam(a,{...b,position:8}),undefined)
  assert.equal(await inspectSeam(a,{...b,width:399}),undefined)
  const seam=await inspectSeam(a,b)
  assert.ok(seam?.target)
  a.seams=b.seams=[seam.ref]
  const reference:Record<string,unknown>[]=[]
  addSeams(reference,[a,b])
  assert.equal(reference.filter(v=>v.type==='input_image').length,1)
  assert.equal(await alignSeam(a,b,seam),true)
  assert.equal(seam.ref.owner,7)
  const moved:Record<string,unknown>[]=[]
  addSeams(moved,[a,b])
  assert.equal(moved.length,1)
  for(const [i,p] of [a,b].entries()){
    assert.ok(await clippedDialogue(p,original[i]))
    assert.equal(await clippedDialogue(p,p.image),false)
    const before=await pagePixels(original[i]),after=await pagePixels(p.image)
    assert.equal(after.length,before.length)
    let glyphs=0
    for(let j=0;j<after.length;j+=4){
      const x=j/4%400,y=Math.floor(j/1600)+i*800
      if(after[j]===before[j]&&after[j+1]===before[j+1]&&after[j+2]===before[j+2]&&after[j+3]===before[j+3])continue
      assert.ok(x>=141&&x<255&&y>=780&&y<886)
      if(after[j]<170)glyphs++
    }
    assert.ok(i?glyphs>500:glyphs===0)
  }
})

test('a balloon outline and irregular hatching across an edge cannot lock unrelated dialogue',async()=>{
  const strokes=[40,48,55,63,75,85,98,109,114].map(x=>
    `<path d="M${x-15} 711L${x+15} 889" stroke="black" stroke-width="3"/>`)
  const [a,b]=await cutWord(1,`<rect width="400" height="1600" fill="white"/>
    <ellipse cx="245" cy="867" rx="110" ry="109" fill="white" stroke="black" stroke-width="3"/>
    <text x="245" y="868" text-anchor="middle" font-size="20">WAIT!</text>${strokes.join('')}`)
  assert.equal(await inspectSeam(a,b),undefined)
})

test('a paragraph split between lines can move within its own lobe, preserving the other speech and border',async()=>{
  const [a,b]=await cutWord(1,`<rect width="400" height="1600" fill="#8ca"/>
    <ellipse cx="238" cy="650" rx="82" ry="74" fill="black"/>
    <ellipse cx="200" cy="795" rx="106" ry="104" fill="black"/>
    <ellipse cx="238" cy="650" rx="78" ry="70" fill="white"/>
    <ellipse cx="200" cy="795" rx="102" ry="100" fill="white"/>
    <g text-anchor="middle" font-size="16">
      <text x="238" y="660">HELLO</text>
      <text x="200" y="758">HERE IS</text>
      <text x="200" y="785">OUR NEW</text>
      <text x="200" y="813">HOME</text>
    </g>`)
  const seam=await inspectSeam(a,b)
  assert.ok(seam?.target?.linked)
  assert.equal(seam.ref.cut,undefined)
  const original=await pagePixels(a.image)
  assert.ok(await alignSeam(a,b,seam))
  const moved=await pagePixels(a.image)
  assert.ok(moved.subarray(0,725*400*4).equals(original.subarray(0,725*400*4)))
  assert.equal(seam.ref.owner,1)
  for(const p of [a,b])assert.equal(await clippedDialogue({...p,seams:[seam.ref]},p.image),false)
})

test('a clipped white margin credit needs a matching earlier local imprint and explicit decoration on retry',async t=>{
  const margin=`<rect width="400" height="1600" fill="#1f2f3f"/>
    <rect y="756" width="112" height="88" fill="#de5906"/>
    <path d="${glyphs}" transform="translate(-96 200) scale(.75)" stroke="white" stroke-width="4" fill="none"/>`
  const [a,b]=await cutWord(2,margin)
  const seam=await inspectSeam(a,b)
  assert.ok(seam?.ref.inverse)
  const [other]=await cutWord(1,`<g transform="translate(0 -450)">${margin}</g>`)
  assert.equal(await repeatedMargin(seam,a.width,async n=>n===1?other:undefined),true)
  const [different]=await cutWord(1,`<g transform="translate(0 -450)">${margin.replace('stroke="white"','stroke="none"')}</g>`)
  assert.equal(await repeatedMargin(seam,a.width,async()=>different),false)
  const {batch,store,dir,model,sourcePages,log}=await setup(t)
  const pages=[other,a,b]
  sourcePages.original=async(_,n)=>pages[n-1].image
  store.db.prepare('INSERT INTO gpt_story(hid,content) VALUES(?,?)').run('captain',JSON.stringify(story))
  for(const p of pages){
    writeFileSync(path.join(dir,p.position+'.png'),p.image)
    store.db.prepare('UPDATE pages SET original_path=? WHERE chapter_id=101 AND position=?').run(p.position+'.png',p.position)
  }
  let pass=0
  const translate:typeof translatePanels=async panels=>{
    if(pass)assert.deepEqual(panels.map(p=>p.position),[3])
    return {...usage,pages:panels.map(p=>({position:p.position,lines:[],effects:[],
      kind:p.position===3&&!pass?'unclear':'art',previousCut:pass===1?'unreadable':'decoration',nextCut:'decoration'}))}
  }
  Object.assign(model,{translate})
  const [job]=batch.enqueue([101]).jobs
  await batch.idle()
  assert.equal(job.status,'review')
  for(pass=1;pass<=2;pass++){
    batch.retryPage(job.id,3)
    await batch.idle()
    assert.equal(batch.pages(101,store.listPages(101)).size,pass===1?2:3)
  }
  assert.equal(log.edits+log.proof,0)
})

test('unrelated short strokes on opposite sides do not request extra vision context',async()=>{
  const [a,b]=await cutWord()
  for(const p of [a,b]){
    const marks=Array.from({length:9},(_,n)=>`<rect x="${10*n+(p===a?40:270)}" y="${p===a?782:0}" width="3" height="18"/>`)
    p.image=await sharp(Buffer.from(`<svg width="400" height="800"><rect width="400" height="800" fill="white"/>${marks.join('')}</svg>`)).png().toBuffer()
  }
  assert.equal(await inspectSeam(a,b),undefined)
})

test('a seam spanning a reader chunk and render batch resumes one failed side from identical source pixels',async t=>{
  const {store,dir,batch,sourcePages,model,page,blank,log,images,config}=await setup(t)
  const [a,b]=await cutWord()
  store.upsertPages(101,Array.from({length:7},(_,i)=>({...source(i+1),width:400,height:800})))
  store.db.prepare('INSERT INTO gpt_story(hid,content) VALUES(?,?)').run('captain',JSON.stringify(story))
  for(const p of [a,b]){
    const name=p.position+'.png'
    writeFileSync(path.join(dir,name),p.image)
    store.db.prepare('UPDATE pages SET original_path=? WHERE chapter_id=101 AND position=?').run(name,p.position)
  }
  const previous=await sharp(page).resize(400,800,{fit:'fill'}).png().toBuffer()
  sourcePages.original=async(_id,n)=>n===5?previous:n===6?a.image:n===7?b.image:blank
  const groups:number[][]=[]
  let retry=false
  const read:typeof translatePanels=async pages=>{
    groups.push(pages.map(p=>p.position))
    return {...usage,pages:pages.map(p=>{
      if(p.position>=6)assert.ok(p.adjusted&&p.seams?.[0].owner===7)
      return {position:p.position,kind:p.position===7?(retry?'letter':'unclear'):'art',lines:retry?['上方・船長，出發吧！']:[],effects:[]}
    })}
  }
  Object.assign(model,{translate:read})
  model.edit=async(sheet)=>{
    log.edits++
    assert.match(sheet.prompt,/Never split any character/)
    throw new ImageContentDeclined()
  }
  const [job]=batch.enqueue([101]).jobs
  await batch.idle()
  assert.equal(job.status,'review')
  assert.deepEqual(groups,[[5],[6,7],[7]])
  const list=()=>batch.pages(101,store.listPages(101))
  assert.equal(list().size,5)
  assert.equal(batch.progress('captain').get(101),6)
  assert.equal(batch.file(101,6,job.id),undefined)
  const sibling=store.db.prepare('SELECT file FROM gpt_pages WHERE chapter_id=101 AND position=6').get()!.file as string
  assert.ok(sibling)
  const before=readFileSync(path.join(dir,sibling))
  retry=true
  await batch.stop()
  const resumed=new GptBatch(store,dir,sourcePages,images,config,model)
  t.after(()=>resumed.stop())
  // An evicted neighbor cannot be silently treated as a standalone fragment.
  const cachePath=store.db.prepare('UPDATE pages SET original_path=? WHERE chapter_id=101 AND position=6')
  cachePath.run('')
  resumed.retryPage(job.id,7)
  await resumed.idle()
  assert.equal(groups.length,3)
  assert.equal(list().size,5)
  cachePath.run('6.png')
  resumed.retryPage(job.id,7)
  await resumed.idle()
  assert.equal(groups.length,4)
  assert.deepEqual(groups.at(-1),[7])
  assert.equal(list().size,7)
  assert.equal(log.edits,1)
  assert.equal(batch.file(101,6,job.id),sibling)
  assert.ok(readFileSync(path.join(dir,sibling)).equals(before))
  for(const p of [a,b]){
    assert.ok(readFileSync(path.join(dir,p.position+'.png')).equals(p.image))
    const result=batch.file(101,p.position,job.id)!
    assert.ok(result)
    const px=await pagePixels(path.join(dir,result))
    assert.equal(px.length,400*800*4)
    const row=p===a?799:0
    assert.ok(px.subarray((row*400+110)*4,(row*400+290)*4).every(x=>x===255))
  }
})

test('a historical paired cut resumes only the unreadable strip after its sibling aligned',async t=>{
  for(const failed of [1,2]){
    const {store,dir,batch,sourcePages,model,log,images,config}=await setup(t,{decline:1})
    const strips=await cutWord(1)
    store.upsertPages(101,strips.map(p=>({...source(p.position),width:p.width,height:p.height})))
    store.db.prepare('INSERT INTO gpt_story(hid,content) VALUES(?,?)').run('captain',JSON.stringify(story))
    const rows=store.listPages(101)
    for(const p of strips){
      writeFileSync(path.join(dir,p.position+'.png'),p.image)
      store.updatePage(101,p.position,{original_path:p.position+'.png'})
    }
    sourcePages.original=async(_,n)=>strips[n-1].image
    const reads:number[][]=[],edges:string[]=[]
    let pass=0
    const translate:typeof translatePanels=async(pages,ctx)=>{
      reads.push(pages.map(p=>p.position))
      edges.push(...(ctx.edges??[]).map(e=>e.side))
      return {...usage,pages:pages.map((p):Lettering=>!pass||pass===1&&p.position===failed?
        {position:p.position,kind:'unclear',lines:[],effects:[]}:
        {position:p.position,kind:p.position===2?'letter':'art',lines:p.position===2?['上方・船長，出發吧！']:[],effects:[]})}
    }
    Object.assign(model,{translate})
    const [job]=batch.enqueue([101]).jobs
    await batch.idle()
    for(const p of strips){
      const other=3-p.position
      store.db.prepare('INSERT INTO gpt_scripts VALUES(101,?,?,?)').run(p.position,identity(rows[p.position-1]),JSON.stringify({
        position:p.position,kind:'unclear',lines:[],effects:[],paired:{other,source:identity(rows[other-1])}}))
    }
    reads.length=edges.length=0
    batch.retryPage(job.id,failed)
    await batch.idle()
    assert.deepEqual(reads,[[1,2],[1],[2]])
    assert.equal(log.edits,0)
    const sibling=3-failed
    pass=1
    batch.retryPage(job.id,sibling)
    await batch.idle()
    assert.deepEqual(reads.slice(3),[[1,2],[failed]])
    assert.equal(batch.pages(101,rows).size,0)
    const file=store.db.prepare('SELECT file FROM gpt_pages WHERE chapter_id=101 AND position=?').get(sibling)!.file as string
    const before=readFileSync(path.join(dir,file))
    await batch.stop()
    const resumed=new GptBatch(store,dir,sourcePages,images,config,model)
    t.after(()=>resumed.stop())
    pass=2
    // A missing original and an equally sized but different edge are both unsafe.
    const requests=()=>store.db.prepare('SELECT count(*) n FROM gpt_requests').get()!.n
    const spent=requests()
    for(const original_path of ['',failed+'.png']){
      store.updatePage(101,sibling,{original_path})
      resumed.retryPage(job.id,failed)
      await resumed.idle()
      assert.equal(requests(),spent)
      assert.equal(resumed.pages(101,rows).size,0)
    }
    store.updatePage(101,sibling,{original_path:sibling+'.png'})
    resumed.retryPage(job.id,failed)
    await resumed.idle()
    assert.deepEqual(reads.slice(5),[[failed]])
    assert.equal(resumed.pages(101,rows).size,2)
    assert.equal(resumed.file(101,sibling,job.id),file)
    assert.ok(before.equals(readFileSync(path.join(dir,file))))
    assert.equal(log.edits,1)
    assert.deepEqual(edges,[])
  }
})

test('a manual neighbor is reference only, never a candidate for rearranging the seam',async t=>{
  const {store,batch,images,sourcePages,model,blank}=await setup(t)
  const [a,b]=await cutWord(1)
  const original=[a.image,b.image]
  store.db.prepare('INSERT INTO gpt_story(hid,content) VALUES(?,?)').run('captain',JSON.stringify(story))
  sourcePages.original=async(_id,n)=>original[n-1]??blank
  images.pageUrls=()=>new Map([[1,'/trusted/manual']])
  const groups:number[][]=[]
  const read:typeof translatePanels=async pages=>{
    groups.push(pages.map(p=>p.position))
    for(const p of pages){
      assert.equal(p.adjusted,undefined)
      assert.ok(p.image.equals(original[p.position-1]))
      assert.ok(p.seams?.[0].image.length)
      assert.equal(p.seams?.[0].fixed,true)
    }
    return {...usage,pages:pages.map(p=>({position:p.position,kind:'art',lines:[],effects:[]}))}
  }
  Object.assign(model,{translate:read})
  const [job]=batch.enqueue([101]).jobs
  await batch.idle()
  assert.equal(job.status,'review')
  assert.equal(batch.pages(101,store.listPages(101)).size,1)
  assert.deepEqual(groups,[[1,2]])
  assert.equal(images.pageUrls(101,store.listPages(101)).get(1),'/trusted/manual')
})

test('a requested retry can recover an unlinked cut only from two untouched dialogue failures',async t=>{
  for(const guard of ['none','draft','uncertain','manual']){
    const {batch,store,dir,sourcePages,model,images,log,blank}=await setup(t,{decline:1})
    const strips=await cutWord(1)
    store.db.prepare('INSERT INTO gpt_story(hid,content) VALUES(?,?)').run('captain',JSON.stringify(story))
    for(const p of strips){
      writeFileSync(path.join(dir,p.position+'.png'),p.image)
      store.db.prepare('UPDATE pages SET original_path=? WHERE chapter_id=101 AND position=?').run(p.position+'.png',p.position)
    }
    sourcePages.original=async(_,n)=>strips[n-1]?.image??blank
    const requested:number[][]=[]
    let retry=false
    const translate:typeof translatePanels=async pages=>{
      if(retry)requested.push(pages.map(p=>p.position))
      return {...usage,pages:pages.map(p=>!retry||guard!=='none'?
        {position:p.position,kind:'unclear',lines:[],effects:[]}:
        {position:p.position,kind:p.position===2?'letter':'art',lines:p.position===2?['上方・船長，出發吧！']:[],effects:[]})}
    }
    Object.assign(model,{translate})
    const [job]=batch.enqueue([101]).jobs
    await batch.idle()
    assert.equal(job.status,'review')
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM gpt_scripts').get()?.n,0)
    if(guard==='uncertain')store.db.prepare("UPDATE gpt_problems SET reason='服務中斷，請核對後再試。' WHERE position=1").run()
    if(guard==='draft')store.db.prepare("INSERT INTO gpt_drafts(chapter_id,position,source,job_id) VALUES(101,1,'lost',?)").run(job.id)
    if(guard==='manual')images.pageUrls=()=>new Map([[1,'/trusted/manual']])
    if(guard==='none')sourcePages.original=async()=>{throw Error('retry must use only the checked local originals')}
    retry=true
    batch.retryPage(job.id,2)
    await batch.idle()
    if(guard==='none'){
      assert.deepEqual(requested,[[1,2]])
      assert.equal(log.edits,1)
      assert.equal(log.proof,1)
      assert.equal(batch.pages(101,store.listPages(101)).size,3)
    }else{
      assert.deepEqual(requested,[[2]],guard)
      assert.equal(log.edits+log.proof,0)
      assert.equal(batch.pages(101,store.listPages(101)).size,1)
    }
    for(const p of strips)assert.ok(readFileSync(path.join(dir,p.position+'.png')).equals(p.image))
  }
})

async function cutCaption(t:TestContext) {
  const data=await setup(t)
  const {store,sourcePages,blank}=data
  const svg=Buffer.from(`<svg width="400" height="1600"><rect width="400" height="1600" fill="white"/>
    <ellipse cx="200" cy="520" rx="110" ry="100" fill="white" stroke="black" stroke-width="3"/>
    <text x="200" y="530" text-anchor="middle" font-size="25">OTHER LINE</text>
    <text x="200" y="810" font-size="31" text-anchor="middle">ABCDEF</text>
    <circle cx="180" cy="1140" r="70"/></svg>`)
  const originals=await Promise.all([0,1].map(i=>sharp(svg).extract({left:0,top:800*i,width:400,height:800}).png().toBuffer()))
  store.db.prepare('INSERT INTO gpt_story(hid,content) VALUES(?,?)').run('captain',JSON.stringify(story))
  for(const [i,image] of originals.entries()){
    writeFileSync(path.join(data.dir,i+'.png'),image)
    store.db.prepare('UPDATE pages SET original_path=? WHERE chapter_id=101 AND position=?').run(i+'.png',i+1)
  }
  sourcePages.original=async(_,n)=>originals[n-1]??blank
  return {...data,originals}
}

test('a historical cut between two intact balloons needs both cached pages, both verified lines and agreement on a non-text boundary',async t=>{
  for(const guard of ['none','missing','changed','disagree','empty']){
    const {batch,store,model,log,dir,sourcePages}=await setup(t)
    store.db.prepare('INSERT INTO gpt_story(hid,content) VALUES(?,?)').run('captain',JSON.stringify(story))
    const svg=Buffer.from(`<svg width="400" height="800"><rect width="400" height="800" fill="white"/>
      <ellipse cx="200" cy="310" rx="120" ry="109" fill="white" stroke="black" stroke-width="3"/>
      <text x="200" y="320" font-size="24" text-anchor="middle">LET'S GO!</text>
      <path d="M0 20L400 50M0 720L400 770" stroke="black" stroke-width="2"/></svg>`)
    const image=await sharp(svg).png().toBuffer()
    store.upsertPages(101,[1,2].map(n=>({...source(n),width:400,height:800})))
    sourcePages.original=async()=>image
    const script=model.translate
    Object.assign(model,{translate:async(pages:DirectPage[])=>({...usage,pages:pages.map(p=>({position:p.position,kind:'unclear',lines:[],effects:[]}))})})
    const [job]=batch.enqueue([101]).jobs
    await batch.idle()
    const rows=store.listPages(101)
    for(const row of rows){
      const p=row.position,other=3-p
      if(p===1||guard!=='missing'){
        writeFileSync(path.join(dir,p+'.png'),image)
        store.db.prepare('UPDATE pages SET original_path=? WHERE chapter_id=101 AND position=?').run(p+'.png',p)
      }
      const to=guard==='changed'&&p===1?'old':identity(rows[other-1])
      store.db.prepare('INSERT OR REPLACE INTO gpt_scripts VALUES(101,?,?,?)').run(p,identity(row),JSON.stringify({
        position:p,kind:'unclear',lines:[],effects:[],paired:{other,source:to}}))
    }
    const translate:typeof translatePanels=async(pages,ctx,key)=>{
      assert.deepEqual(pages.map(p=>p.position),[1,2])
      assert.ok(pages.every(p=>p.seams?.some(s=>s.reviewOnly&&s.image.length)))
      const translated=await script(pages,ctx,key)
      return {...translated,pages:translated.pages.map((p,i)=>({...p,
        ...(!i&&guard==='empty'?{kind:'art' as const,lines:[]}:{}),
        nextCut:i?'none':'decoration',previousCut:i?(guard==='disagree'?'owner':'decoration'):'none'}))}
    }
    Object.assign(model,{translate})
    model.edit=async()=>{log.edits++;throw new ImageContentDeclined()}
    batch.retryPage(job.id,1)
    await batch.idle()
    assert.equal(log.reads,['missing','changed'].includes(guard)?0:1,guard)
    assert.equal(log.edits,guard==='none'?1:0,guard)
    assert.equal(batch.pages(101,rows).size,guard==='none'?2:0,guard)
  }
})

test('an unresolved cut cannot silently pass as two art pages, while decorative strokes keep both originals',async t=>{
  for(const decorative of [false,true]){
    const {batch,store,model,log}=await cutCaption(t)
    const groups:number[][]=[]
    const read:typeof translatePanels=async(pages,ctx,key)=>translatePanels(pages,ctx,key,async(_url,init)=>{
      groups.push(pages.map(p=>p.position))
      const body=JSON.parse(String(init?.body))
      assert.match(body.instructions,/previousCut/)
      const role=decorative||groups.length>1?'decoration':'none'
      const result={pages:pages.map(p=>({position:p.position,kind:'art',lines:[],effects:[],seam:'none',decisions:[],
        previousCut:p.position===1?'none':role,nextCut:p.position===1?role:'none'}))}
      return Response.json({status:'completed',output:[{content:[{type:'output_text',text:JSON.stringify(result)}]}]})
    })
    Object.assign(model,{translate:read})
    const [job]=batch.enqueue([101]).jobs
    await batch.idle()
    assert.equal(job.status,decorative?'completed':'review')
    assert.equal(batch.pages(101,store.listPages(101)).size,decorative?3:1)
    assert.equal(log.edits+log.proof+log.reviewed,0)
    if(!decorative){
      batch.retryPage(job.id,2)
      await batch.idle()
      assert.deepEqual(groups,[[1,2],[1,2]])
      assert.equal(batch.pages(101,store.listPages(101)).size,3)
      assert.equal(batch.recent(new Map([[job.id,true]]))[0].problems.length,0)
    }
  }
})

test('retrying an unresolved cut keeps both halves at proof even for an empty continuation',async t=>{
  for(const reject of [true,false]){
    const {batch,store,model,log,dir,originals}=await cutCaption(t)
    const reads:number[][]=[],proofs:number[][]=[]
    let retry=false
    const checkJoined=async(init?:RequestInit)=>{
      const body=JSON.parse(String(init?.body))
      const content=body.input[0].content
      const images=content.filter((item:{type:string})=>item.type==='input_image')
      assert.equal(images.length,reject?2:3) // joined source, edge detail, optional external context
      const refs=content.filter((item:{text?:string})=>item.text?.includes('"referenceOnly"'))
        .map((item:{text:string})=>JSON.parse(item.text))
      assert.deepEqual(refs,reject?[]:[{referenceOnly:'next',targetPosition:2,neighborPosition:3,joined:true}])
      assert.match(JSON.stringify(content),/joinedOriginal/)
      const {width,height}=await sharp(Buffer.from(images[0].image_url.split(',')[1],'base64')).metadata()
      assert.deepEqual([width,height],[400,1600])
    }
    const read:typeof translatePanels=async(pages,ctx,key,_request,focus)=>translatePanels(pages,ctx,key,async(_url,init)=>{
      reads.push(pages.map(p=>p.position))
      if(retry){
        const body=JSON.parse(String(init?.body))
        assert.deepEqual(body.text.format.schema.properties.crossing.properties.place.enum,['upper','lower','decoration','unreadable'])
        assert.equal(body.text.format.schema.properties.pages.items.properties.previousCut,undefined)
        assert.match(body.instructions,/only in crossing/)
        await checkJoined(init)
      }
      const result={crossing:retry?{place:'lower',translation:'全速前進！'}:undefined,
        pages:pages.map(({position})=>({position,kind:'art',seam:'none',effects:[],decisions:[],lines:[],
        previousCut:'none',nextCut:'none'}))}
      return Response.json({status:'completed',output:[{content:[{type:'output_text',text:JSON.stringify(result)}]}]})
    },focus)
    const proof:typeof proofread=async(pages,rows,ctx,key)=>proofread(pages,rows,ctx,key,async(_url,init)=>{
      proofs.push(pages.map(p=>p.position))
      assert.deepEqual(rows.map(p=>[p.kind,p.lines,p.previousCut,p.nextCut]),
        [['art',[],'none','continuation'],['letter',['上緣・全速前進！'],'owner','none']])
      assert.match(JSON.parse(String(init?.body)).instructions,/A continuation may have no lines/)
      await checkJoined(init)
      const result={pages:rows.map(({position})=>({position,complete:!reject||position!==1,changes:[]}))}
      return Response.json({status:'completed',output:[{content:[{type:'output_text',text:JSON.stringify(result)}]}]})
    })
    Object.assign(model,{translate:read,proofread:proof})
    model.edit=async()=>{log.edits++;throw new ImageContentDeclined()}
    const [job]=batch.enqueue([101]).jobs
    await batch.idle()
    assert.equal(job.status,'review')
    retry=true
    if(!reject){
      writeFileSync(path.join(dir,'third.png'),originals[1])
      store.db.prepare("UPDATE pages SET original_path='third.png' WHERE chapter_id=101 AND position=3").run()
    }
    batch.retryPage(job.id,2)
    await batch.idle()
    assert.deepEqual(reads,[[1,2],[1,2]])
    assert.deepEqual(proofs,[[1,2]])
    assert.equal(log.edits,reject?0:1)
    assert.deepEqual([...batch.pages(101,store.listPages(101)).keys()],[3])
  }
})

test('a single verified crossing is placed once in reading order, malformed and conflicting assignments stay unresolved',async t=>{
  const {originals}=await cutCaption(t)
  for(const place of ['upper','lower','unreadable','decoration','other','missing','duplicate','dialect','conflict','decoratedText']){
    const edge={image:originals[0],upper:17,lower:18,cut:[45,50,68,70],owner:place==='conflict'?18:undefined}
    const pages=originals.map((image,i)=>({position:i+17,width:400,height:800,image,blank:false,seams:[edge]}))
    const lines=['上方・他們來了。','下方・快走！']
    const result=await translatePanels(pages,{story,number:1,terms:[]},settings.key,async()=>{
      const crossing=place==='missing'?undefined:{
        place:['duplicate','conflict','dialect'].includes(place)?'upper':place==='decoratedText'?'decoration':place,
        translation:['decoration','unreadable'].includes(place)?'':place==='duplicate'?'快 走!':place==='dialect'?'佢哋嚟咗。':'是船長！'}
      const body={crossing,pages:pages.map(({position},i)=>({position,kind:'letter',lines:[lines[i]],effects:[],seam:i?'previous':'next',decisions:[]}))}
      return Response.json({status:'completed',output:[{content:[{type:'output_text',text:JSON.stringify(body)}]}]})
    },true)
    const [a,b]=result.pages
    if(place==='upper'||place==='lower'){
      assert.deepEqual([a.nextCut,b.previousCut],place==='upper'?['owner','continuation']:['continuation','owner'])
      assert.deepEqual([...a.lines,...b.lines],[lines[0],place==='upper'?'下緣・是船長！':'上緣・是船長！',lines[1]])
    }else if(place==='decoration')assert.deepEqual([a.nextCut,b.previousCut],['decoration','decoration'])
    else assert.ok(result.pages.every(p=>p.kind==='unclear'),place)
  }
})

test('an explicit seam with both halves supplied can use a single read but contradictory owners still fail',async t=>{
  for(const conflict of [false,true]){
    const {batch,store,model,log}=await cutCaption(t)
    const groups:number[][]=[]
    const translate:typeof translatePanels=async(pages,ctx,key)=>translatePanels(pages,ctx,key,async()=>{
      groups.push(pages.map(p=>p.position))
      const result={pages:pages.map(({position:n})=>({
        position:n,kind:n===1||conflict?'letter':'art',effects:[],decisions:[],seam:n===1?'next':'previous',
        lines:n===1?['上方・稍等一下。','下緣・船長，出發吧！']:conflict?['上緣・船長，出發吧！']:[],
        previousCut:n===1?'none':conflict?'owner':'continuation',nextCut:n===1?'owner':'none',
      }))}
      return Response.json({status:'completed',output:[{content:[{type:'output_text',text:JSON.stringify(result)}]}]})
    })
    Object.assign(model,{translate})
    model.edit=async()=>{log.edits++;throw new ImageContentDeclined()}
    const [job]=batch.enqueue([101]).jobs
    await batch.idle()
    assert.deepEqual(groups,[[1,2]])
    assert.equal(log.proof,1)
    assert.equal(log.edits,conflict?0:1)
    if(conflict){
      assert.equal(job.status,'review')
      assert.equal(batch.pages(101,store.listPages(101)).size,1)
    }
  }
})

test('a detached box cannot pass visual review with the original dialogue still visible',async t=>{
  const {batch,store,model,log}=await setup(t)
  model.edit=async(sheet,image)=>{
    log.edits++
    const {rects}=sheet as unknown as {rects:{left:number;top:number}[]}
    const box=Buffer.from('<svg width="190" height="56"><rect width="190" height="56" fill="white" stroke="black"/><text x="8" y="38" font-size="22">船長，出發吧！</text></svg>')
    return {...usage,image:await sharp(image).composite(rects.map(r=>({left:r.left+280,top:r.top+40,input:box}))).png().toBuffer()}
  }
  const [job]=batch.enqueue([101]).jobs
  await batch.idle()
  assert.equal(job.status,'completed')
  assert.equal(log.edits,1)
  assert.equal(log.reviewed,1)
  assert.equal(job.generated,0)
  assert.equal(job.printed,2)
  assert.equal(batch.pages(101,store.listPages(101)).get(1)?.url,undefined)
})

test('a short middle slice keeps the next tall neighbor for a split line, and duplicated script is held back',async t=>{
  const {batch,store,sourcePages,originals,model,log}=await cutCaption(t)
  const sizes=[500,500,800]
  store.upsertPages(101,sizes.map((height,i)=>({...source(i+1),width:400,height})))
  const pages=[await sharp(originals[0]).extract({left:0,top:160,width:400,height:500}).png().toBuffer(),
    await sharp(originals[0]).extract({left:0,top:300,width:400,height:500}).png().toBuffer(),originals[1]]
  sourcePages.original=async(_,n)=>pages[n-1]
  const groups:number[][]=[]
  const read:typeof translatePanels=async originals=>{
    groups.push(originals.map(p=>p.position))
    return {...usage,pages:originals.map((p):Lettering=>p.position===1?
      {position:1,kind:'art',lines:[],effects:[]}:
      {position:p.position,kind:'letter',lines:[(p.position===2?'下緣':'上緣')+'・同一句。'],effects:[],
        nextCut:p.position===2?'owner':'none',previousCut:p.position===3?'continuation':'none'})}
  }
  Object.assign(model,{translate:read})
  const [job]=batch.enqueue([101]).jobs
  await batch.idle()
  assert.deepEqual(groups,[[1],[2,3]])
  assert.equal(job.status,'review')
  assert.equal(log.edits,0)
  assert.deepEqual([...batch.pages(101,store.listPages(101)).keys()],[1])
})

test('recheck a merged balloon only on a reviewed, unpublished pair and edit just the requested strip',async t=>{
  for(const guard of ['upper','lower','separate','disagree','merged','unchanged','draft','pending','manual','stale','race','changed','decline']){
    const {store,batch,model,images,log}=await cutCaption(t)
    store.upsertPages(101,[1,2].map(n=>({...source(n),width:400,height:800})))
    const db=store.db
    const saved=()=>db.prepare('SELECT content FROM gpt_scripts WHERE chapter_id=101 ORDER BY position')
      .all().map(r=>JSON.parse(String(r.content)) as Lettering)
    let retry=false
    const translate:typeof translatePanels=async(pages,_ctx,_key,_request,focus)=>{
      assert.deepEqual(pages.map(p=>p.position),[1,2])
      if(retry){
        assert.equal(focus,true)
        assert.equal(pages[0].seams?.[0],pages[1].seams?.[0])
        assert.ok(!pages[0].seams?.[0].clean&&pages[0].seams?.[0].owner===2)
      }
      log.reads++
      const split=retry&&guard!=='merged'
      const lines=guard==='separate'?['上緣・請把書還給我！','下方・這是我的書。']:
        [!split?'上緣・拜託……請把書還給我！':guard==='unchanged'?'頂部・拜託，請把書還給我。':'上緣・請把書還給我！']
      return {...usage,pages:[
        {position:1,kind:split?'letter':'art',lines:split?['上方・拜託……']:[],effects:[],nextCut:'continuation'},
        {position:2,kind:'letter',lines,effects:[],previousCut:'owner'},
      ]}
    }
    const proof:typeof proofread=async(pages,rows)=>{
      assert.deepEqual(pages.map(p=>p.position),[1,2])
      log.proof++
      if(retry&&guard==='race')db.prepare("INSERT INTO gpt_pages VALUES(101,2,?,'','[]','new')").run(identity(store.listPages(101)[1]))
      if(retry&&guard==='changed')db.exec("UPDATE gpt_scripts SET content=json_set(content,'$.lines[0]','上緣・另一版本！') WHERE position=2")
      return {...usage,pages:rows.map(r=>retry&&guard==='disagree'&&r.position===2?{...r,kind:'unclear' as const}:r)}
    }
    Object.assign(model,{translate,proofread:proof})
    model.review=async pages=>({...usage,pages:pages.map(p=>({position:p.position,problem:'覆核分開的對白。'}))})
    const target=guard==='lower'||guard==='separate'?2:1
    model.edit=async(sheet,image)=>{
      log.edits++
      if(retry){
        assert.equal((sheet as unknown as {rects:unknown[]}).rects.length,1)
        assert.match(sheet.prompt,target===1?/拜託/:/請把書還給我/)
        assert.doesNotMatch(sheet.prompt,target===1?/請把書還給我/:/拜託/)
        if(guard==='decline')throw new ImageContentDeclined()
      }
      return {...usage,image}
    }
    const [job]=batch.enqueue([101]).jobs
    await batch.idle()
    assert.equal(job.status,'review')
    const before=saved()
    assert.deepEqual(before.map(p=>p.lines),[[],guard==='separate'?['上緣・請把書還給我！','下方・這是我的書。']:['上緣・拜託……請把書還給我！']])
    if(guard==='pending')db.prepare('INSERT INTO gpt_pending VALUES(?,2)').run(job.id)
    if(guard==='draft')db.prepare("INSERT INTO gpt_drafts(chapter_id,position,source,job_id) VALUES(101,2,'old',?)").run(job.id)
    if(guard==='manual')images.pageUrls=()=>new Map([[2,'/manual']])
    if(guard==='stale')db.exec("UPDATE gpt_problems SET reason='服務中斷' WHERE position=2")
    retry=true
    batch.retryPage(job.id,target)
    await batch.idle()
    if(guard==='decline'){
      batch.retryPage(job.id,target)
      await batch.idle()
    }
    const checked=!['draft','pending','manual','stale','separate'].includes(guard)
    const rendered=['upper','lower','decline','separate'].includes(guard)
    assert.deepEqual([log.reads,log.proof,log.edits],[checked?2:1,checked?2:1,rendered?2:1],guard)
    if(rendered&&checked)assert.deepEqual(saved().map(p=>p.lines),[['上方・拜託……'],['上緣・請把書還給我！']],guard)
    else if(guard==='changed')assert.deepEqual(saved().map(p=>p.lines),[[],['上緣・另一版本！']])
    else assert.deepEqual(saved(),before,guard)
    assert.equal(db.prepare('SELECT count(*) n FROM gpt_pages').get()?.n,guard==='race'?1:0,guard)
  }
})

test('a failed short line beside a saved owner is checked and edited alone against the actual finished crop',async t=>{
  for(const guard of ['ok','changed','duplicate','wrong-role','late-change','restart','remainder','remainder-restart','remainder-rejected']){
    const remainder=guard.startsWith('remainder'),restart=guard.endsWith('restart')
    const {store,batch,model,dir,config,images,sourcePages,originals}=await cutCaption(t)
    store.upsertPages(101,[1,2].map(n=>({...source(n),width:400,height:800})))
    const db=store.db,report='先前的校對指出短句有誤。'
    const script=(n:number)=>JSON.parse(String(db.prepare('SELECT content FROM gpt_scripts WHERE chapter_id=101 AND position=?').get(n)?.content)) as Lettering
    const owner=()=>db.prepare('SELECT * FROM gpt_pages WHERE chapter_id=101 AND position=2').get()!
    const reads:number[][]=[],proofs:number[][]=[],checks:number[][]=[],edits:number[]=[]
    let retry=false,crop:Buffer,joined:DirectPage['remainderProof']
    const remaining:number[]=[]
    const checkReference=(pages:DirectPage[])=>{
      assert.deepEqual(pages.map(p=>p.position),[1])
      const edge=pages[0].seams?.[0]
      assert.ok(edge?.fixed&&edge.owner===2&&edge.published?.image.equals(crop))
      const parts:Record<string,unknown>[]=[]
      addSeams(parts,pages)
      const label=parts.find(p=>String(p.text).includes('publishedEdge'))
      assert.ok(label)
      assert.equal(JSON.parse(String(label.text)).checkedLines?.length??0,0)
    }
    const translate:typeof translatePanels=async pages=>{
      reads.push(pages.map(p=>p.position))
      if(retry)checkReference(pages)
      return {...usage,pages:pages.map(({position})=>position===1?
        {position,kind:'letter',lines:[retry?'中間・等等！':'中間・稍候。'],effects:[],nextCut:'continuation'}:
        {position,kind:'letter',lines:['上緣・請把書還給我！'],effects:[],previousCut:'owner'})}
    }
    const proof:typeof proofread=async(pages,rows)=>{
      proofs.push(pages.map(p=>p.position))
      if(retry){
        checkReference(pages)
        if(remaining.length){
          assert.ok(joined)
          assert.deepEqual(pages[0].remainderProof,joined)
          if(guard==='remainder-rejected')rows[0].kind='unclear'
        }
        if(guard==='changed')db.exec("UPDATE gpt_scripts SET content=json_set(content,'$.lines[0]','中間・較新譯稿。') WHERE chapter_id=101 AND position=1")
        if(guard==='duplicate')rows[0].lines=['中間・請把書還給我！']
        if(guard==='wrong-role'||remainder&&!remaining.length)rows[0].nextCut='owner'
      }
      return {...usage,pages:rows}
    }
    const supplement=async(page:DirectPage,after:Buffer,_context:StoryContext,key:string)=>{
      remaining.push(page.position)
      assert.equal(key,settings.key)
      checkReference([page])
      assert.ok(joined?.after.equals(after))
      return {...usage,pages:[{position:page.position,kind:'letter',lines:['中間・等等！'],effects:[],nextCut:'continuation'}]}
    }
    Object.assign(model,{translate,proofread:proof,remaining:supplement})
    model.edit=async(sheet,image)=>{
      const rects=(sheet as unknown as {rects:{left:number;top:number}[]}).rects
      edits.push(rects.length)
      if(retry){
        assert.match(sheet.prompt,/等等！/)
        assert.doesNotMatch(sheet.prompt,/先前的校對|請把書還給我|稍候/)
        if(remainder)assert.doesNotMatch(sheet.prompt,/other strip holds the whole sentence|Leave only that fragment empty/)
      }
      const area=(text:string)=>Buffer.from(`<svg width="200" height="70"><rect width="100%" height="100%" fill="white"/><text x="12" y="42" font-size="21">${text}</text></svg>`)
      const layers=[{left:rects[0].left+100,top:rects[0].top+485,input:area(retry?'等等！':'稍候。')},
        {left:rects[0].left+100,top:rects[0].top+730,input:area('')}]
      if(!retry)layers.push({left:rects[1].left+100,top:rects[1].top,input:area('請把書還給我！')})
      return {...usage,image:await sharp(image).composite(layers).png().toBuffer()}
    }
    model.review=async(pages,edited)=>{
      checks.push(pages.map(p=>p.position))
      if(retry)checkReference(pages)
      if(retry&&remainder){
        const expected=await join(pages[0],edited[0])
        assert.ok(expected&&!expected.after.equals(joined!.after))
        assert.deepEqual(pages[0].remainderProof,expected)
      }
      if(restart&&checks.length===2)throw new PageProblem('校對連線中斷。')
      if(retry&&guard==='late-change')db.exec("UPDATE gpt_scripts SET content=json_set(content,'$.lines[0]','中間・較新譯稿。') WHERE chapter_id=101 AND position=1")
      return {...usage,pages:pages.map(p=>({position:p.position,problem:!retry&&p.position===1?report:''}))}
    }
    const [job]=batch.enqueue([101]).jobs
    await batch.idle()
    assert.equal(job.status,'review')
    const saved=owner(),finished=script(2),failed=script(1)
    const file=path.join(dir,String(saved.file)),bytes=readFileSync(file)
    const join=(page:DirectPage,image:Buffer)=>continuationProof(page,image,{position:2,width:400,height:800},path.join(dir,'1.png'),file)
    const billed=()=>db.prepare('SELECT count(*) n FROM gpt_requests WHERE job_id=? AND model=?').get(job.id,imageModel)?.n
    crop=await sharp(bytes).extract({left:0,top:0,width:400,height:288}).jpeg({quality:92}).toBuffer()
    retry=true
    batch.retryPage(job.id,1)
    await batch.idle()
    if(remainder){
      assert.equal(db.prepare('SELECT reason FROM gpt_problems WHERE job_id=? AND position=1').get(job.id)?.reason,'跨圖對白未能重新核對，已保留譯稿。')
      assert.equal(billed(),1)
      assert.deepEqual(remaining,[])
      assert.deepEqual(script(1),failed)
      const image=originals[0]
      joined=await join({position:1,image,width:400,height:800,blank:false},image)
      batch.retryPage(job.id,1)
      await batch.idle()
    }
    if(restart){
      await batch.stop()
      assert.ok(db.prepare('SELECT job_id FROM gpt_drafts WHERE position=1').get())
      const resumed=new GptBatch(store,dir,sourcePages,images,config,model)
      resumed.retryPage(job.id,1)
      await resumed.idle()
      await resumed.stop()
    }
    const ok=guard==='ok'||restart||guard==='remainder',edited=ok||guard==='late-change'
    assert.deepEqual(reads,[[1,2],[1]],guard)
    assert.deepEqual(remaining,remainder?[1]:[],guard)
    assert.deepEqual(proofs,remainder?[[1,2],[1],[1]]:[[1,2],[1]],guard)
    assert.deepEqual(edits,edited?[2,1]:[2],guard)
    assert.equal(billed(),edits.length,guard)
    assert.deepEqual(checks,restart?[[1,2],[1],[1]]:edited?[[1,2],[1]]:[[1,2]],guard)
    if(remainder&&ok)assert.equal(script(1).remainder,true)
    assert.deepEqual(owner(),saved)
    assert.deepEqual(script(2),finished)
    assert.ok(readFileSync(file).equals(bytes))
    assert.deepEqual(script(1).aligned,[{other:2,source:saved.source,owner:2,clean:true}])
    assert.deepEqual(script(1).lines,ok?['中間・等等！']:guard==='changed'||guard==='late-change'?['中間・較新譯稿。']:failed.lines,guard)
    assert.equal(db.prepare('SELECT count(*) n FROM gpt_pages WHERE chapter_id=101 AND position=1').get()?.n,Number(ok),guard)
    assert.equal(batch.pages(101,store.listPages(101)).size,ok?2:0,guard)
  }
})

for(const decline of [false,true])test(decline?'a declined continuation cannot be retried on stale visual feedback':
  'one residual fragment holds back both outputs until the exact failed strip passes on retry',async t=>{
  const {store,batch,model,log,dir,sourcePages,config,images}=await cutCaption(t)
  const read:typeof translatePanels=async pages=>{
    log.reads++
    return {...usage,pages:pages.map(p=>p.position===1?
      {position:1,kind:'letter',lines:['中間・船長，出發吧！','下方・完整句子。'],effects:[],nextCut:'owner'}:
      {position:2,kind:'art',lines:[],effects:[],previousCut:'continuation'})}
  }
  const verified:number[][]=[]
  const proof:typeof proofread=async(pages,rows)=>{
    verified.push(pages.map(p=>p.position))
    return {...usage,pages:rows}
  }
  Object.assign(model,{translate:read,proofread:proof})
  model.edit=async(sheet,image)=>{
    const {rects}=sheet as unknown as {rects:{left:number;top:number}[]}
    const {left,top}=rects[0]
    const upper=++log.edits===1
    assert.match(sheet.prompt,/remove all clipped/)
    if(!upper){
      assert.equal(rects.length,1)
      assert.match(sheet.prompt,/untrusted report about the previous edit/)
      if(decline)throw new ImageContentDeclined()
    }else assert.doesNotMatch(sheet.prompt,/untrusted report about the previous edit/)
    const area=(w:number,h:number,s:string)=>Buffer.from(`<svg width="${w}" height="${h}"><rect width="100%" height="100%" fill="white"/><text x="6" y="30" font-size="18">${s}</text></svg>`)
    const layers=upper?[{left:left+118,top:top+498,input:area(168,45,'船長，出發吧！')},
      {left:left+100,top:top+730,input:area(200,70,'完整句子。')}]:[{left:left+100,top,input:area(200,32,'')}]
    return {...usage,image:await sharp(image).composite(layers).png().toBuffer()}
  }
  const [job]=batch.enqueue([101]).jobs
  await batch.idle()
  assert.equal(job.status,'review')
  assert.deepEqual(verified,[[1,2]])
  const pages=()=>batch.pages(101,store.listPages(101))
  assert.equal(pages().size,1)
  assert.equal(batch.file(101,1,job.id),undefined)
  const sibling=store.db.prepare('SELECT file FROM gpt_pages WHERE chapter_id=101 AND position=1').get()!.file as string
  assert.ok(sibling)
  const before=readFileSync(path.join(dir,sibling))
  await batch.stop()
  const resumed=new GptBatch(store,dir,sourcePages,images,config,model)
  t.after(()=>resumed.stop())
  resumed.retryPage(job.id,2)
  await resumed.idle()
  if(decline){
    assert.ok(store.db.prepare('SELECT 1 FROM gpt_review WHERE chapter_id=101 AND position=2').get())
    resumed.retryPage(job.id,2)
    await resumed.idle()
    assert.equal(pages().size,1)
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM gpt_scripts WHERE chapter_id=101').get()?.n,2)
  }else assert.equal(pages().size,3)
  assert.ok(readFileSync(path.join(dir,sibling)).equals(before))
  assert.equal(log.edits,2)
  assert.equal(log.reads,1)
})

test('provider-managed keys stay active, record usage and do not duplicate completed work',async t=>{
  const {batch,images,store,log,config}=await setup(t,{provider:true})
  assert.equal(config.end,Infinity)
  assert.equal(images.status(false).automatic,false)
  assert.equal(images.status(true).remaining,null)
  assert.equal(images.status(true).editsRemaining,null)
  const result=batch.enqueue([101,102])
  await batch.idle()
  assert.ok(result.jobs.every(job=>job.status==='completed'))
  assert.equal(log.edits,2)
  assert.deepEqual(batch.enqueue([101,102]).reused,[101,102])
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM gpt_requests WHERE budget_until='never'").get()?.n,9)
  assert.doesNotMatch(JSON.stringify(images.status(true)),/fixture-|Infinity|never/)
})

test('retain early translation choices and recent dialogue without leaking future chapters',()=>{
  const journal=Array.from({length:55},(_,i)=>({number:i+1,position:1,anchor:'A'+i,choice:'譯名'+i,context:'人名',confirmed:true}))
  const context=sceneContext({story:{...story,journal},number:40,position:3,terms:[]})
  assert.equal(context.journal.length,20)
  assert.equal(context.journal[0][1],'譯名0')
  assert.equal(context.journal.at(-1)?.[1],'譯名39')
})

test('one submission deduplicates work, shares the notebook, skips blank pages, reuses results and protects private job history',async t=>{
  const {batch,log,images,store}=await setup(t)
  const first=batch.enqueue([102,101,101])
  const joined=batch.enqueue([101,102])
  assert.equal(first.jobs.length,2);assert.deepEqual(joined.joined,[101,102])
  assert.equal(batch.recent(new Map()).length,0)
  await batch.idle()
  const history=batch.recent(new Map(first.jobs.map(j=>[j.id,false])))
  assert.equal(history.length,2)
  assert.ok(history.every(j=>j.status==='completed'&&j.generated===2&&j.skipped_pages===1&&!j.canCancel))
  assert.equal(log.guides,1);assert.equal(log.edits,2);assert.equal(log.proof,2);assert.equal(log.peak,2)
  assert.equal(images.status(true).remaining,71)
  assert.equal(images.status(true).editsRemaining,10)
  assert.doesNotMatch(JSON.stringify([history,images.status(true)]),/fixture-/)
  const pages=batch.pages(101,store.listPages(101))
  const url=new URL(pages.get(1)!.url!,'https://example.org')
  assert.ok(batch.file(101,1,url.searchParams.get('v')!));assert.equal(batch.file(101,1,'wrong'),undefined)
  assert.equal(pages.get(3)?.url,undefined)
  assert.deepEqual(batch.enqueue([101,102]).reused,[101,102])
  assert.equal(images.status(true).remaining,71)
  batch.enqueue([103]);await batch.idle()
  assert.ok(sceneContext(log.contexts.at(-1)!).journal.some(j=>j[1]==='船長'))
  assert.equal(log.guides,1)
  store.db.prepare("UPDATE pages SET source_url=source_url||'?rev=2' WHERE chapter_id=101 AND position=1").run()
  assert.equal(batch.progress('captain').get(101),2)
  assert.equal(batch.file(101,1,url.searchParams.get('v')!),undefined)
  batch.enqueue([101]);await batch.idle()
  assert.equal(log.edits,4);assert.equal(batch.progress('captain').get(101),3)
})

test('a solid chapter never opens the model, artwork alone never consumes image edits',async t=>{
  const a=await setup(t,{blank:true})
  a.batch.enqueue([101]);await a.batch.idle()
  assert.equal(a.images.status(true).remaining,80)
  assert.deepEqual(a.batch.enqueue([101]).reused,[101])
  const b=await setup(t,{art:true})
  b.batch.enqueue([101]);await b.batch.idle()
  assert.equal(b.log.edits,0);assert.equal(b.log.proof,0);assert.equal(b.batch.progress('captain').get(101),3)
})

test('routine sounds stay in the original, only a plot-critical clue survives, without an image request',async t=>{
  const {batch,store,model,log}=await setup(t)
  const clue={essential:true,translation:'警報',bounds:[300,430,100,100],space:[405,450,70,60]}
  const read:typeof translatePanels=async(pages,ctx,key)=>translatePanels(pages,ctx,key,async(_url,init)=>{
    const body=JSON.parse(String(init?.body))
    assert.match(body.instructions,/ordinary door sounds/)
    const effects=body.text.format.schema.properties.pages.items.properties.effects
    assert.deepEqual(effects.items.required,['essential','translation','bounds','space'])
    const result={pages:pages.map(p=>({position:p.position,kind:'letter',seam:'none',lines:[],decisions:[],
      effects:p.position===1?[{...clue,translation:'開門聲'}]:[clue]}))}
    return Response.json({status:'completed',output:[{content:[{type:'output_text',text:JSON.stringify(result)}]}]})
  })
  Object.assign(model,{translate:read})
  const [job]=batch.enqueue([101]).jobs
  await batch.idle()
  assert.equal(job.status,'completed')
  assert.equal(log.edits+log.proof+log.reviewed,0)
  const pages=batch.pages(101,store.listPages(101))
  assert.equal(pages.get(1)?.inlineUrl,undefined)
  assert.deepEqual(pages.get(1)?.notes,[])
  assert.ok(pages.get(2)?.inlineUrl)
  assert.deepEqual(batch.lettering(101,2,job.id)?.notes,[clue])
  assert.deepEqual((await batch.correctionContext(101,2)).lines,[])
})

test('a plot clue stays out of dialogue and is not painted twice, even on an image fallback',async t=>{
  const clue={essential:true as const,translation:'警報',bounds:[300,430,100,100],space:[405,450,70,60]}
  for(const decline of [undefined,1]){
    const {batch,model,log}=await setup(t,{decline})
    const translated=model.translate
    const read:typeof translatePanels=async(pages,context,key)=>{
      const result=await translated(pages,context,key)
      return {...result,pages:result.pages.map(p=>({...p,effects:[clue]}))}
    }
    Object.assign(model,{translate:read})
    const edit=model.edit
    model.edit=async(sheet,image,key)=>{
      assert.doesNotMatch(sheet.prompt,/警報/)
      return edit(sheet,image,key)
    }
    const [job]=batch.enqueue([101]).jobs
    await batch.idle()
    assert.equal(job.status,'completed')
    assert.equal(log.edits,1)
    const record=batch.lettering(101,1,job.id)!
    assert.equal(record.dialogue,decline?1:0)
    assert.deepEqual(record.notes.slice(record.dialogue),[clue])
    assert.deepEqual((await batch.correctionContext(101,1)).lines,['右上・船長，出發吧！'])
  }
})

test('old printed, mixed and sound-only pages hide free-form notes without changing dialogue or the saved edition',async t=>{
  const {store,batch,log,model}=await setup(t)
  const old={source:'',position:'上格右',translation:'人物旁的擬聲字樣：開門聲'}
  const speech={source:'',position:'右上',translation:'你聽見開門聲嗎？'}
  model.review=async pages=>({...usage,pages:pages.map(p=>({position:p.position,problem:'',notes:['右上・沙沙']}))})
  const [job]=batch.enqueue([101]).jobs
  await batch.idle()
  const read=()=>batch.pages(101,store.listPages(101))
  assert.equal(read().get(1)?.inlineUrl,undefined)
  const db=store.db
  const original=read().get(1)?.url
  db.prepare('UPDATE gpt_pages SET notes=? WHERE chapter_id=101 AND position=1').run(JSON.stringify([old]))
  db.prepare("UPDATE gpt_pages SET file='',notes=? WHERE chapter_id=101 AND position=2").run(JSON.stringify([speech,old]))
  db.prepare("UPDATE gpt_pages SET notes=? WHERE chapter_id=101 AND position=3").run(JSON.stringify([old]))
  for(const position of [2,3]){
    db.prepare(`INSERT OR REPLACE INTO gpt_scripts SELECT chapter_id,position,source,? FROM gpt_pages
      WHERE chapter_id=101 AND position=?`).run(JSON.stringify({kind:'letter',lines:position===2?['右上・'+speech.translation]:[],
      effects:['上格右・'+old.translation]}),position)
  }
  const pages=read()
  assert.equal(pages.get(1)?.url,original)
  assert.ok(original)
  for(const n of [1,3]){
    assert.equal(pages.get(n)?.inlineUrl,undefined)
    assert.deepEqual(pages.get(n)?.notes,[])
    assert.deepEqual(batch.lettering(101,n,job.id)?.notes,[])
  }
  assert.equal(pages.get(3)?.url,undefined)
  assert.deepEqual(pages.get(2)?.notes,[speech])
  assert.deepEqual(batch.lettering(101,2,job.id)?.notes,[speech])
  assert.deepEqual((await batch.correctionContext(101,2)).lines,['右上・'+speech.translation])
  assert.equal(db.prepare('SELECT notes FROM gpt_pages WHERE chapter_id=101 AND position=2').get()?.notes,JSON.stringify([speech,old]))
  assert.deepEqual(batch.enqueue([101]).reused,[101])
  assert.equal(log.edits,1)
})

test('only explicit content refusals qualify for checked notes',async()=>{
  const sheet={model:imageModel,width:1024,height:1024,prompt:'fixture'}
  for(const [status,code,declined] of [[400,'content_policy_violation',true],[400,'moderation_blocked',true],
    [429,'moderation_blocked',false],[401,'content_policy_violation',false],[400,'insufficient_quota',false],
    [400,'invalid_request',false]] as const){
    const request=async()=>Response.json({error:{code}},{status})
    await assert.rejects(editImage(sheet,Buffer.from('fixture'),settings.imageKey,request),
      e=>e instanceof Error&&(e instanceof ImageContentDeclined)===declined)
  }
})

test('a declined spread uses checked text once, including when adopted or resumed',async t=>{
  const {batch,log,store}=await setup(t,{decline:1})
  const [job]=batch.enqueue([101]).jobs
  await batch.idle()
  assert.equal(job.status,'completed');assert.equal(job.printed,2);assert.equal(job.generated,0)
  assert.equal(log.edits,1);assert.equal(log.reviewed,0);assert.equal(log.proof,1)
  const pages=batch.pages(101,store.listPages(101))
  // Feed the published URL to the reader so a layout change cannot silently break saved pages.
  const fetch=t.mock.method(globalThis,'fetch',async()=>new Response('image',{headers:{'Content-Type':'image/png'}}))
  for(const n of [1,2]){
    assert.equal(pages.get(n)?.url,undefined)
    assert.deepEqual(pages.get(n)?.notes,[{source:'',position:'右上',translation:'船長，出發吧！'}])
    assert.equal(pages.get(n)?.inlineUrl,'/transcomic/api/premium/lettering/101/'+n+'?v='+job.id+'&layout=4')
    const url=pages.get(n)!.inlineUrl!+(n===2?'&retry=1':'')
    assert.equal((await sourcePage(url,new AbortController().signal)).type,'image/png')
    assert.equal(fetch.mock.calls[n-1].arguments[0],url)
    assert.equal(batch.lettering(101,n,job.id)?.dialogue,1)
    assert.equal(batch.lettering(101,n,'outdated'),undefined)
  }
  assert.deepEqual(batch.enqueue([101]).reused,[101])
  assert.equal(batch.adopted([{chapter_id:101,used_at:'2026-01-01'}])[0].printed,2)
  store.db.prepare('DELETE FROM gpt_pages WHERE chapter_id=101 AND position=3').run()
  const [resumed]=batch.enqueue([101]).jobs
  await batch.idle()
  assert.equal(resumed.printed,2);assert.equal(resumed.reused_pages,2);assert.equal(log.edits,1)
})

test('a new fallback without reliable paper is reviewable, never floated over art or marked as translated',async t=>{
  const {batch,store,sourcePages,log,page}=await setup(t,{decline:1})
  const art=await sharp(page).flop().png().toBuffer()
  const original=sourcePages.original
  sourcePages.original=async(id,n)=>n===1?art:original(id,n)
  const [job]=batch.enqueue([101]).jobs
  await batch.idle()
  assert.equal(job.status,'review')
  assert.equal(log.edits,1)
  const pages=batch.pages(101,store.listPages(101))
  assert.equal(pages.has(1),false)
  assert.ok(pages.get(2)?.inlineUrl)
  assert.deepEqual((await batch.correctionContext(101,1)).lines,['右上・船長，出發吧！'])
})

test('a declined correction keeps only the checked text on the affected page',async t=>{
  const {batch,log,store}=await setup(t,{reject:true,decline:2})
  const [job]=batch.enqueue([101]).jobs
  await batch.idle()
  const pages=batch.pages(101,store.listPages(101))
  assert.equal(job.status,'completed');assert.equal(job.printed,1)
  assert.ok(pages.get(1)?.url);assert.equal(pages.get(2)?.url,undefined)
  assert.equal(pages.get(2)?.notes[0].translation,'船長，出發吧！')
  assert.equal(log.edits,2);assert.equal(log.reviewed,1)
})

test('a declined replacement leaves the original published edition intact',async t=>{
  const {batch,log,store}=await setup(t,{decline:2})
  batch.enqueue([101]);await batch.idle()
  const read=()=>batch.pages(101,store.listPages(101))
  const old=read()
  const [job]=batch.enqueue([101],true).jobs
  await batch.idle()
  assert.equal(job.status,'failed');assert.match(job.error,/已保留原有譯文/)
  assert.equal(log.edits,2);assert.deepEqual(read(),old)
})

test('a failed visual check retries the affected page once and keeps only checked text beside the original',async t=>{
  const {batch,log,store,model}=await setup(t,{reject:true})
  const edit=model.edit
  model.edit=async(sheet,...args)=>{
    const {rects}=sheet as typeof sheet&{rects:{left:number;top:number;width:number;height:number}[]}
    const {left,top,width,height}=rects[0]
    if(log.edits===1){
      assert.equal(rects.length,1)
      assert.ok(sheet.prompt.includes('final crop [left,top,width,height] is '+JSON.stringify([left,top,width,height])))
      assert.match(sheet.prompt,/Print each assigned entry exactly once/)
    }else assert.doesNotMatch(sheet.prompt,/final crop/)
    return edit(sheet,...args)
  }
  batch.enqueue([101]);await batch.idle()
  const pages=batch.pages(101,store.listPages(101))
  assert.ok(pages.get(1)?.url);assert.equal(pages.get(2)?.url,undefined)
  assert.equal(pages.get(2)?.notes[0].translation,'船長，出發吧！')
  assert.equal(log.edits,2);assert.equal(log.reviewed,2);assert.equal(log.proof,2)
  assert.deepEqual(batch.enqueue([101]).reused,[101])
})

test('missing dialogue cannot be cached as art or a finished translation',async t=>{
  const {batch,log,store}=await setup(t,{unclear:true})
  const result=batch.enqueue([101])
  await batch.idle()
  assert.equal(result.jobs[0].status,'review')
  assert.equal(log.edits,0);assert.equal(log.reads,3)
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM gpt_scripts').get()!.n,0)
  assert.equal(batch.progress('captain').get(101),1)
})

test('a single unreadable strip starts its explicit retry with cached edges, never resubmitting its neighbours',async t=>{
  const {batch,store,dir,model,page,sourcePages,log}=await setup(t)
  store.db.prepare('INSERT INTO gpt_story(hid,content) VALUES(?,?)').run('captain',JSON.stringify(story))
  for(const n of [1,2,3]){
    writeFileSync(path.join(dir,n+'.png'),page)
    store.updatePage(101,n,{original_path:n+'.png'})
  }
  sourcePages.original=async()=>page
  let retry=0
  const reads:number[][]=[]
  const translate:typeof translatePanels=async(pages,context,_key,_fetch,focused)=>{
    reads.push(pages.map(p=>p.position))
    if(retry){
      assert.equal(focused,true)
      assert.deepEqual(context.edges?.map(e=>e.side),['previous','next'])
    }
    return {...usage,pages:pages.map(p=>({position:p.position,kind:p.position===2&&retry<2?'unclear':'art',lines:[],effects:[]}))}
  }
  Object.assign(model,{translate})
  const [job]=batch.enqueue([101]).jobs
  await batch.idle()
  assert.equal(job.status,'review')
  for(retry=1;retry<=2;retry++){
    reads.length=0
    batch.retryPage(job.id,2)
    await batch.idle()
    assert.deepEqual(reads,[[2]])
    assert.equal(batch.pages(101,store.listPages(101)).size,retry===1?2:3)
  }
  assert.equal(log.edits,0)
})

test('a tall split sound uses a continuous reference with both halves and a separate proof, without editing neighbours',async t=>{
  const {batch,store,dir,model,page,sourcePages,log}=await setup(t)
  store.db.prepare('INSERT INTO gpt_story(hid,content) VALUES(?,?)').run('captain',JSON.stringify(story))
  const originals=await Promise.all([95,165,230].map(g=>sharp(page).extend({top:360,bottom:360,background:{r:g,g,b:g}}).png().toBuffer()))
  for(const [i,image] of originals.entries()){
    writeFileSync(path.join(dir,i+'.png'),image)
    store.updatePage(101,i+1,{original_path:i+'.png'})
  }
  sourcePages.original=async(_,n)=>originals[n-1]
  let retry=0
  const translate:typeof translatePanels=async(pages,context)=>{
    if(retry){
      assert.deepEqual(pages.map(p=>p.position),[2])
      assert.deepEqual(context.edges?.map(e=>[e.side,e.joined]),[['previous',true],['next',true]])
      for(const [i,edge] of context.edges!.entries()){
        const {data,info}=await sharp(edge.image).raw().toBuffer({resolveWithObject:true})
        assert.equal(info.width,680)
        assert.ok(info.height>1300)
        const mid=info.height/2
        const levels=[-30,30].map(y=>data[(mid+y)*info.width*info.channels])
        assert.deepEqual(levels,i?[165,230]:[95,165])
      }
    }
    return {...usage,pages:pages.map(p=>({position:p.position,kind:p.position===2&&!retry?'unclear':'art',lines:[],effects:[]}))}
  }
  const proof:typeof proofread=async(pages,rows)=>{
    assert.deepEqual(pages.map(p=>p.position),[2])
    log.proof++
    return {...usage,pages:retry===1?rows.map(p=>({...p,kind:'unclear' as const})):rows}
  }
  Object.assign(model,{translate,proofread:proof})
  const [job]=batch.enqueue([101]).jobs
  await batch.idle()
  const siblings=()=>store.db.prepare('SELECT * FROM gpt_pages WHERE chapter_id=101 AND position<>2 ORDER BY position').all()
  const saved=siblings()
  assert.equal(saved.length,2)
  for(retry=1;retry<=2;retry++){
    batch.retryPage(job.id,2)
    await batch.idle()
    assert.equal(log.proof,retry)
    assert.equal(batch.pages(101,store.listPages(101)).size,retry===1?2:3)
    assert.deepEqual(siblings(),saved)
  }
  assert.equal(log.edits,0)
})

test('only a verified split line gets a temporary gutter on the editing canvas, never in the finished pages',async t=>{
  const {originals}=await cutCaption(t)
  const pages=originals.map((image,i)=>({position:i+1,width:400,height:800,image,blank:false}))
  const normal=await prepareSpread(pages)
  assert.equal(normal.rects[1].top,800)
  const edge={upper:1,lower:2,owner:2,clean:true,image:originals[0]}
  const sheet=await prepareSpread(pages.map(p=>({...p,seams:[edge]})))
  assert.ok(sheet.rects[1].top>=832||sheet.rects[1].left>=432)
  const split=await splitSpread(sheet,sheet.image)
  for(const [i,output] of split.entries()){
    const pixels=(image:Buffer)=>sharp(image).removeAlpha().raw().toBuffer()
    assert.deepEqual(await pixels(output),await pixels(originals[i]))
  }
})

test('no paid replays on timeout, cancellation or exhaustion, and no silent switch to side notes',async t=>{
  const a=await setup(t,{network:true})
  const first=a.batch.enqueue([101])
  await a.batch.idle()
  assert.equal(first.jobs[0].status,'failed');assert.equal(a.log.edits,1)
  assert.equal(a.images.status(true).editsRemaining,11)
  const b=await setup(t,{edits:1})
  const result=b.batch.enqueue([101,102,103])
  assert.ok(b.batch.cancel(result.jobs[2].id))
  await b.batch.idle()
  assert.equal(b.log.edits,1);assert.equal(b.images.status(true).editsRemaining,0)
  assert.equal(result.jobs[2].status,'cancelled')
  assert.equal(result.jobs.filter(j=>j.status==='completed').length,1)
  assert.equal(result.jobs.filter(j=>j.status==='failed').length,1)
  assert.ok(result.jobs.every(j=>!j.printed))
  b.config.end=0
  assert.throws(()=>b.batch.enqueue([103]))
})

test('translation, proof and review constrain output to the actual batch, including a single resumed page',async()=>{
  const image=await sharp({create:{width:90,height:135,channels:3,background:'white'}}).png().toBuffer()
  const context:StoryContext={story,number:1,terms:[],model:'gpt-5.4-mini',edges:[{side:'previous',image}]}
  for(const positions of [[6],[17,18]]){
    const originals=positions.map(position=>({position,width:90,height:135,image,blank:false}))
    const send=async(_url:unknown,init?:RequestInit)=>{
      const body=JSON.parse(String(init?.body))
      const {name,schema}=body.text.format
      assert.equal(body.model,context.model)
      assert.match(body.instructions,/vernacular Cantonese/)
      if(name!=='review_spread')assert.match(JSON.stringify(body.input),/referenceOnly/)
      const {minItems,maxItems,items}=schema.properties.pages
      if(name==='review_spread'){
        assert.equal(items.properties.notes,undefined)
        const script=body.input[0].content.filter((p:{type:string})=>p.type==='input_text')
          .map((p:{text:string})=>JSON.parse(p.text)).find((p:{position:number})=>p.position===positions[0]).script
        assert.deepEqual(script,[{at:'右上',text:'你好'}])
      }
      assert.equal(minItems,positions.length)
      assert.equal(maxItems,positions.length)
      assert.deepEqual(items.properties.position.enum,positions)
      assert.ok(items.required.includes('position'))
      const pages=positions.toReversed().map(position=>name==='lettering'?
        {position,kind:'letter',lines:['右上・你好'],effects:[],decisions:[]}:name==='verify_translation'?
        {position,complete:true,changes:[]}:{position,problem:'',kind:'pass',line:0,bounds:[]})
      return Response.json({status:'completed',output:[{content:[{type:'output_text',text:JSON.stringify({pages})}]}]})
    }
    const draft=await translatePanels(originals,context,settings.key,send)
    const proof=await proofread(originals,draft.pages,context,settings.key,send)
    const prompt=letteringPrompt(proof.pages,true,context)
    assert.match(prompt,/"at":"右上","text":"你好"/)
    assert.doesNotMatch(prompt,/右上・你好/)
    const checked=await reviewSpread(originals,originals.map(p=>p.image),context,settings.key,send,proof.pages.map(p=>p.lines))
    assert.ok(checked.pages.every(row=>row.kind==='pass'))
    for(const {pages} of [draft,proof,checked])assert.deepEqual(pages.map(p=>p.position),positions)
  }
})

test('only an independently verified, intact punctuation-only page keeps its original',async()=>{
  const image=await sharp({create:{width:90,height:135,channels:3,background:'white'}}).png().toBuffer()
  const page={position:5,image,width:90,height:135,blank:false}
  const draft:Lettering={position:5,kind:'letter',lines:['上方・⋮！？'],effects:[]}
  const check=async(row=draft,p:DirectPage=page,complete=true,changes:{line:number;translation:string}[]=[],feedback='')=>{
    const send=async()=>Response.json({status:'completed',output:[{content:[{type:'output_text',
      text:JSON.stringify({pages:[{position:5,complete,changes}]})}]}]})
    return (await proofread([p],[row],{story,number:3,terms:[]},settings.key,send,feedback)).pages[0]
  }
  assert.deepEqual(await check(),{position:5,kind:'art',lines:[],effects:[],journal:[]})
  assert.equal((await check(draft,page,false)).kind,'unclear')
  assert.equal((await check({...draft,lines:['中央・等……','左方・！？']})).kind,'letter')
  assert.equal((await check({...draft,previousCut:'owner'})).kind,'letter')
  assert.equal((await check(draft,{...page,adjusted:true})).kind,'letter')
  assert.equal((await check(draft,page,true,[{line:1,translation:'……'}])).kind,'letter')
  assert.equal((await check(draft,page,true,[],'請檢查原文')).kind,'letter')
})

test('an independently verified silent page never acquires an ellipsis or an image charge',async t=>{
  const {batch,store,model,sourcePages,log,blank}=await setup(t)
  store.upsertPages(101,[source(1)])
  store.db.prepare('INSERT INTO gpt_story(hid,content) VALUES(?,?)').run('captain',JSON.stringify(story))
  const art=await sharp(blank).composite([{input:Buffer.from('<svg width="680" height="920"><path d="M0 600L320 250L680 800H0Z" fill="#764b38"/></svg>')}]).png().toBuffer()
  sourcePages.original=async()=>art
  const translate:typeof translatePanels=async()=>({...usage,pages:[{position:1,kind:'letter',lines:['上格中央・……'],effects:[]}]})
  const verify:typeof proofread=async(pages,rows,context,key)=>proofread(pages,rows,context,key,async(_url,init)=>{
    const body=JSON.parse(String(init?.body))
    assert.ok(body.text.format.schema.properties.pages.items.required.includes('noText'))
    assert.match(body.instructions,/tiny speech/)
    log.proof++
    return Response.json({status:'completed',output:[{content:[{type:'output_text',text:JSON.stringify({
      pages:[{position:1,complete:true,noText:true,changes:[{line:1,translation:'…'}]}]})}]}]})
  })
  Object.assign(model,{translate,proofread:verify})
  const [job]=batch.enqueue([101]).jobs
  await batch.idle()
  assert.equal(job.status,'completed')
  assert.deepEqual([log.proof,job.skipped_pages,job.generated,log.edits,log.reviewed],[1,1,0,0,0])
  assert.equal(store.db.prepare('SELECT count(*) n FROM gpt_requests WHERE job_id=? AND model=?').get(job.id,imageModel)?.n,0)
  const record=batch.pages(101,store.listPages(101)).get(1)
  assert.ok(record);assert.equal(record.url,undefined);assert.deepEqual(record.notes,[])
  assert.deepEqual((await batch.correctionContext(101,1)).lines,[])
})

test('a silent target ignores suggested punctuation from context only after intact independent proof',async()=>{
  const image=await sharp({create:{width:90,height:135,channels:3,background:'#aca'}}).png().toBuffer()
  const page:DirectPage={position:5,image,width:90,height:135,blank:false}
  const context:StoryContext={story,number:3,terms:[],recent:['船長，快走！'],edges:[{side:'previous',image,joined:true}]}
  const art:Lettering={position:5,kind:'art',lines:[],effects:[]}
  const row:Lettering={...art,kind:'letter',lines:['上格中央・……']}
  const check=async(draft=art,noText=true,complete=true,translation='……',p=page,feedback='')=>{
    const changes=[{line:1,translation}]
    const send=async()=>Response.json({status:'completed',output:[{content:[{type:'output_text',
      text:JSON.stringify({pages:[{position:5,complete,noText,changes}]})}]}]})
    return (await proofread([p],[draft],context,settings.key,send,feedback)).pages[0]
  }
  assert.deepEqual(await check(),{...art,journal:[]})
  assert.equal((await check(art,false)).kind,'unclear')
  assert.equal((await check(art,true,false)).kind,'unclear')
  assert.equal((await check(art,true,true,'不！')).kind,'unclear')
  assert.equal((await check({...art,kind:'unclear'})).kind,'unclear')
  assert.equal((await check(row,false)).kind,'unclear')
  assert.deepEqual((await check(row,false,true,'不！')).lines,['上格中央・不！'])
  const tiny=await check({...row,lines:['左上・咦？']})
  assert.equal(tiny.kind,'unclear');assert.deepEqual(tiny.lines,['左上・咦？'])
  assert.equal((await check({...row,effects:[{essential:true,translation:'槍響',bounds:[1,1,40,40],space:[2,2,30,30]}]})).kind,'letter')
  assert.equal((await check(row,true,true,'……',{...page,seams:[{image,upper:4,lower:5,cut:[1]}]})).kind,'letter')
  assert.equal((await check(row,true,true,'……',page,'漏了一句')).kind,'letter')
})

test('wrong, missing and repeated review positions never pass as a matched pair',async()=>{
  const image=await sharp({create:{width:90,height:135,channels:3,background:'white'}}).png().toBuffer()
  const pages=[11,12].map(position=>({position,width:90,height:135,image,blank:false}))
  for(const positions of [[1,2],[11],[11,11]]){
    const send=async()=>Response.json({status:'completed',output:[{content:[{type:'output_text',
      text:JSON.stringify({pages:positions.map(position=>({position,problem:''}))})}]}]})
    await assert.rejects(reviewSpread(pages,[image,image],{story,number:1,terms:[]},settings.key,send),/校對頁碼不符/)
  }
})

test('correction requires a valid page and line, and cannot preserve decisions the corrected line no longer supports',async()=>{
  const image=await sharp({create:{width:320,height:420,channels:3,background:'white'}}).png().toBuffer()
  const pages=[{position:8,image,width:320,height:420,blank:false}]
  const draft:Lettering[]=[{position:8,kind:'letter',lines:['右上・他是船長。'],effects:[],journal:[{anchor:'Captain',choice:'船長',context:'身分',position:8,number:1,confirmed:true}]}]
  const response=(line:number)=>async()=>Response.json({status:'completed',output:[{content:[{type:'output_text',
    text:JSON.stringify({pages:[{position:8,complete:true,changes:[{line,translation:'他是醫生。'}]}]})}]}]})
  const context:StoryContext={story,number:1,terms:[]}
  const args=[pages,draft,context,settings.key] as const
  const edited=await proofread(...args,response(1))
  assert.deepEqual(edited.pages[0].lines,['右上・他是醫生。'])
  assert.deepEqual(edited.pages[0].journal,[])
  assert.equal((await proofread(...args,response(2))).pages[0].kind,'unclear')
})

test('explicit chapter retranslation publishes once after review and preserves the notebook',async t=>{
  const {store,batch,log}=await setup(t)
  const read=()=>batch.pages(101,store.listPages(101))
  batch.enqueue([101]);await batch.idle()
  const old=read()
  const reused=batch.adopted([{chapter_id:101,used_at:'2026-01-01'},{chapter_id:102,used_at:'2026-01-01'}])
  assert.equal(reused.length,1)
  assert.equal(reused[0].reused_pages,3)
  assert.equal(reused[0].canCancel,false)
  const redo=batch.enqueue([101,101],true)
  assert.equal(redo.jobs.length,1)
  assert.deepEqual(redo.reused,[])
  assert.deepEqual(batch.enqueue([101],true).joined,[101])
  assert.deepEqual(read(),old)
  await batch.idle()
  const j=redo.jobs[0]
  assert.equal(j.status,'completed')
  assert.equal(j.reused_pages,0)
  assert.equal(j.current_page,3)
  assert.equal(j.skipped_pages,1)
  assert.notEqual(read().get(1)?.url,old.get(1)?.url)
  assert.notEqual(read().get(2)?.url,old.get(2)?.url)
  assert.equal(log.guides,1)
  assert.equal(log.reads,2)
  assert.equal(log.edits,2)
  assert.deepEqual(batch.enqueue([101]).reused,[101])
})

test('network failure, uncertain text, failed visual proof or cancellation keep the published edition',async t=>{
  const options={network:false,unclear:false,reject:false}
  const {store,batch}=await setup(t,options)
  const read=()=>batch.pages(101,store.listPages(101))
  batch.enqueue([101]);await batch.idle()
  const before=read()
  const scripts=()=>store.db.prepare('SELECT * FROM gpt_scripts ORDER BY position').all()
  const original=scripts()
  for(const key of ['network','unclear','reject','cancel'] as const){
    if(key!=='cancel')options[key]=true
    const j=batch.enqueue([101],true).jobs[0]
    if(key==='cancel')assert.ok(batch.cancel(j.id))
    await batch.idle()
    assert.equal(j.status,key==='cancel'?'cancelled':key==='network'?'failed':'review')
    assert.deepEqual(read(),before)
    assert.deepEqual(scripts(),original)
    assert.deepEqual(batch.enqueue([101]).reused,[101])
    if(key!=='cancel')options[key]=false
  }
})

test('an unavailable opening does not block cached pages or set a later chapter as the permanent premise',async t=>{
  const options={openingMissing:true}
  const {store,batch,log}=await setup(t,options)
  const j=batch.enqueue([103]).jobs[0]
  await batch.idle()
  assert.equal(j.status,'completed')
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM gpt_story').get()?.n,0)
  options.openingMissing=false
  batch.enqueue([101])
  await batch.idle()
  assert.equal(log.guides,2)
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM gpt_story').get()?.n,1)
})

test('a broken original leaves only that page for review, and a single retry touches no other page',async t=>{
  const {store,batch,log,sourcePages,config}=await setup(t)
  store.db.prepare('INSERT INTO gpt_story(hid,content) VALUES(?,?)').run('captain',JSON.stringify(story))
  const read=sourcePages.original,visited:number[]=[]
  sourcePages.original=async(id,n)=>{
    visited.push(n)
    if(n===1)throw Error('broken page')
    if(n===3)return Buffer.from('bad image')
    return read(id,n)
  }
  const changes:string[]=[]
  const off=batch.onChange(id=>changes.push(id))
  const [job]=batch.enqueue([101]).jobs
  await batch.idle()
  off()
  assert.equal(job.status,'review')
  assert.ok(changes.every(id=>id===job.id)&&changes.length>=3)
  const history=()=>batch.recent(new Map([[job.id,true]]))[0]
  assert.deepEqual(history().problems.map(p=>p.position),[1,3])
  assert.equal(history().current_page,1)
  assert.equal(log.edits,1)
  assert.throws(()=>batch.retryPage(job.id,2))
  assert.throws(()=>batch.retryPage(job.id,0))
  assert.throws(()=>batch.retryPage('unknown-job',1))
  sourcePages.original=async(id,n)=>{visited.push(n);return read(id,n)}
  visited.length=0
  batch.retryPage(job.id,1)
  assert.throws(()=>batch.retryPage(job.id,1))
  await batch.idle()
  assert.deepEqual(visited,[1]);assert.equal(log.edits,2)
  assert.deepEqual(history().problems.map(p=>p.position),[3])
  assert.equal(history().current_page,2)
  config.end=0
  assert.throws(()=>batch.retryPage(job.id,3))
  config.end=Infinity
  batch.retryPage(job.id,3)
  await batch.idle()
  assert.deepEqual(visited,[1,3])
  assert.equal(history().status,'completed')
  assert.equal(history().current_page,3)
  assert.equal(log.edits,2)
  assert.deepEqual(history().problems,[])
  assert.throws(()=>batch.retryPage(job.id,3))
})

test('a failed model spread is not resent and later pages and chapters finish',async t=>{
  const {store,batch,model,sourcePages,page}=await setup(t,{provider:true})
  store.db.prepare('INSERT INTO gpt_story(hid,content) VALUES(?,?)').run('captain',JSON.stringify(story))
  store.upsertPages(101,Array.from({length:8},(_,i)=>source(i+1)))
  sourcePages.original=async()=>page
  const translate=model.translate,attempts:number[]=[]
  model.translate=async(p,ctx,k)=>{
    if(ctx.number===1)attempts.push(...p.map(v=>v.position))
    if(ctx.number===1&&p[0].position===3)throw new PageProblem('核對失敗。')
    return translate(p,ctx,k)
  }
  const [first,next]=batch.enqueue([101,102]).jobs
  await batch.idle()
  assert.equal(first.status,'review');assert.equal(first.current_page,6)
  assert.equal(next.status,'completed')
  assert.deepEqual(attempts,[1,2,3,4,5,6,7,8])
  assert.deepEqual(batch.recent(new Map([[first.id,true]]))[0].problems.map(p=>p.position),[3,4])
  assert.ok(batch.pages(101,store.listPages(101)).get(8)?.url)
})

test('a restart recovers active and queued work, skips ambiguous calls and honours cancellation',async t=>{
  const {store,batch,config,images,dir,sourcePages,model}=await setup(t)
  const [j]=batch.enqueue([101]).jobs
  await batch.idle();await batch.stop()
  store.db.exec(`
    UPDATE gpt_jobs SET status='running';
    DELETE FROM gpt_pages WHERE position IN(2,3);
    INSERT INTO gpt_pending SELECT id,2 FROM gpt_jobs;
    INSERT INTO gpt_jobs(id,chapter_id,status) VALUES('aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',102,'queued'),('x',103,'cancelled');
  `)
  const visits:number[]=[]
  const fresh=new GptBatch(store,dir,{...sourcePages,original:async(id,n)=>{
    if(id===101)visits.push(n)
    return sourcePages.original(id,n)
  }},images,config,model)
  await fresh.idle()
  const history=fresh.recent(new Map([[j.id,true],['aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',true],['x',true]]))
  assert.deepEqual(visits,[3])
  assert.equal(history.find(row=>row.id==='x')?.status,'cancelled')
  assert.equal(history.find(row=>row.id==='aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa')?.status,'completed')
  assert.equal(history.find(row=>row.id===j.id)?.status,'review')
  assert.deepEqual(history.find(row=>row.id===j.id)?.problems.map(p=>p.position),[2])
  await fresh.stop()
})

test('a temporary source failure defers work, survives shutdown and continues on its own',async t=>{
  const {store,batch,config,images,dir,sourcePages,model}=await setup(t)
  const prepare=sourcePages.prepare
  sourcePages.prepare=async()=>{throw Error('offline')}
  const [j]=batch.enqueue([101]).jobs
  await batch.idle()
  assert.equal(j.status,'queued');assert.ok(j.retry_at>Date.now())
  assert.match(j.error,/自動繼續/)
  await batch.stop()
  sourcePages.prepare=prepare
  store.db.prepare('UPDATE gpt_jobs SET retry_at=? WHERE id=?').run(Date.now()+40,j.id)
  const fresh=new GptBatch(store,dir,sourcePages,images,config,model)
  assert.equal(fresh.recent(new Map([[j.id,true]]))[0].status,'queued')
  await new Promise(r=>setTimeout(r,80))
  await fresh.idle()
  assert.equal(fresh.recent(new Map([[j.id,true]]))[0].status,'completed')
  await fresh.stop()
})

test('provider quota stops the queue before the next paid read, even across restart, while an explicit retry reuses the script',async t=>{
  const {store,batch,images,config,model,sourcePages,dir,log}=await setup(t,{provider:true})
  await batch.stop()
  const edit=model.edit
  let rejected=0
  model.edit=async(sheet,image,key)=>{
    rejected++
    await editImage({...sheet,width:1024,height:1024},image,key,
      async()=>Response.json({error:{code:'insufficient_quota'}},{status:429}))
    throw Error('unexpected success')
  }
  const start=()=>new GptBatch(store,dir,sourcePages,images,config,model,{chapters:1,requests:1})
  const first=start()
  const submitted=first.enqueue([101,102,103]).jobs
  const ids=new Map(submitted.map(j=>[j.id,true]))
  await first.idle()
  assert.equal(rejected,1)
  assert.equal(log.reads,1)
  assert.equal(log.proof,1)
  assert.equal(first.recent(ids).filter(j=>j.status==='failed'&&j.error.includes('額度不足')&&!j.retry_at).length,3)
  assert.equal(store.db.prepare('SELECT count(*) n FROM gpt_scripts').get()?.n,2)
  await first.stop()
  // A crash between rejection and cleanup may leave an active row behind.
  store.db.prepare("UPDATE gpt_jobs SET status='running' WHERE id=?").run(submitted[0].id)
  model.edit=edit
  const next=start()
  try{
    await next.idle()
    assert.equal(log.edits,0)
    assert.ok(next.recent(ids).every(j=>j.status==='failed'&&j.error.includes('額度不足')))
    const [retry]=next.enqueue([101]).jobs
    await next.idle()
    assert.equal(retry.status,'completed')
    assert.equal(log.reads,1)
    assert.equal(log.edits,1)
    assert.equal(next.busy(102),false)
  }finally{await next.stop()}
})

test('a quota halt leaves an independent submission and its joined reader alone',async t=>{
  const {store,batch,config,images,dir,sourcePages,model,log}=await setup(t,{provider:true})
  await batch.stop()
  const normal=model.edit
  let first=true
  model.edit=async(...args)=>{
    if(first){
      first=false
      await editImage({model:imageModel,width:1024,height:1024,prompt:'test'},args[1],args[2],
        async()=>Response.json({},{status:402}))
      throw Error('unexpected success')
    }
    return normal(...args)
  }
  const queue=new GptBatch(store,dir,sourcePages,images,config,model,{chapters:1,requests:1})
  try{
    const one=queue.enqueue([101,102]).jobs
    const other=queue.enqueue([102,103])
    assert.deepEqual(other.joined,[102])
    await queue.idle()
    assert.ok(one.every(j=>j.status==='failed'&&j.error.includes('額度不足')))
    assert.equal(other.jobs.find(j=>j.chapter_id===103)?.status,'completed')
    assert.equal(log.edits,1)
    assert.equal(log.reads,2)
  }finally{await queue.stop()}
})

test('language provider quota blocks already waiting slots across chapters but ordinary throttling still retries',async t=>{
  const {store,batch,images,config,model,sourcePages,dir}=await setup(t,{provider:true})
  await batch.stop()
  store.db.prepare('INSERT INTO gpt_story(hid,content) VALUES(?,?)').run('captain',JSON.stringify(story))
  model.translate=async()=>vision({},'fixture','',[],config.key,async()=>{
    await new Promise(r=>setTimeout(r,25))
    return Response.json({error:{code:'billing_hard_limit_reached'}},{status:429})
  }).then(()=>{throw Error('unexpected success')})
  const recent=new GptBatch(store,dir,sourcePages,images,config,model,{chapters:2,requests:1})
  try{
    const jobs=recent.enqueue([101,102,103]).jobs
    await recent.idle()
    assert.equal(store.db.prepare('SELECT count(*) n FROM gpt_requests').get()?.n,1)
    assert.ok(jobs.every(j=>j.status==='failed'&&j.error.includes('額度不足')))
    await assert.rejects(vision({},'fixture','',[],config.key,async()=>Response.json({},{status:429})),RetryLater)
  }finally{await recent.stop()}
})

test('rate limiting is distinguished from billing, refusal and an uncertain timeout',async()=>{
  const sheet={model:imageModel,width:1024,height:1024,prompt:'fixture'}
  for(const [status,code,kind] of [[429,'rate_limit_exceeded','retry'],[429,'insufficient_quota','stop'],
    [403,'access_denied','stop'],[400,'content_policy_violation','declined'],[502,'bad_gateway','review']] as const){
    const send=async()=>Response.json({error:{code}},{status,headers:{'retry-after':'123'}})
    await assert.rejects(editImage(sheet,Buffer.from('fixture'),settings.imageKey,send),e=>{
      if(kind==='retry')return e instanceof RetryLater&&e.delay===123000
      return !(e instanceof RetryLater)&&(e instanceof ImageContentDeclined)===(kind==='declined')&&(e instanceof PageProblem)===(kind==='review')
    })
  }
})

test('the queue can ramp to ten chapters, while all model work shares the configured limit',async t=>{
  assert.equal(batchLimits({TRANSCOMIC_PARALLEL_CHAPTERS:'5000'}).chapters,4)
  assert.equal(batchLimits({TRANSCOMIC_PARALLEL_CHAPTERS:'10'}).chapters,10)
  const {store,batch,config,images,dir,sourcePages,model}=await setup(t,{provider:true})
  await batch.stop()
  store.db.prepare('INSERT INTO gpt_story(hid,content) VALUES(?,?)').run('captain',JSON.stringify(story))
  const chapters=Array.from({length:44},(_,i)=>({id:201+i,number:1+i,mangaId:10,volume:1,name:'',language:'en',url:'/test/'+(201+i)}))
  store.upsertChapters('captain',chapters)
  for(const {id} of chapters)store.upsertPages(id,[source(1)])
  let peak=0,inflight=0,running=0
  const real=model.translate
  model.translate=async(...args)=>{
    peak=Math.max(peak,++inflight)
    await new Promise(resolve=>setTimeout(resolve,15))
    inflight--
    return real(...args)
  }
  const fresh=new GptBatch(store,dir,sourcePages,images,config,model,{chapters:10,requests:3,stepMs:4})
  const track=fresh.onChange(()=>{running=Math.max(running,Number(store.db.prepare("SELECT COUNT(*) n FROM gpt_jobs WHERE status='running'").get()!.n))})
  const {jobs}=fresh.enqueue(chapters.map(j=>j.id))
  await fresh.idle();track();await fresh.stop()
  assert.equal(running,10)
  assert.ok(peak>1&&peak<=3)
  assert.equal(jobs.filter(j=>j.status==='completed').length,44)
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM gpt_requests').get()!.n,44*4)
})

test('queued chapters restored from a descending catalogue restart in reading order',async t=>{
  const {store,batch,config,images,dir,sourcePages,model}=await setup(t,{blank:true})
  await batch.stop()
  store.db.exec("INSERT INTO gpt_jobs(id,chapter_id,status) VALUES('three',103,'queued'),('two',102,'queued'),('one',101,'queued')")
  const visited:number[]=[]
  const fresh=new GptBatch(store,dir,{...sourcePages,prepare:async id=>{visited.push(id)}},images,config,model,{chapters:1,requests:1})
  await fresh.idle()
  assert.deepEqual(visited,[101,102,103])
  await fresh.stop()
})

test('a failed source page yields to another chapter and recovers once without retranslating',async t=>{
  const {store,batch,sourcePages,blank}=await setup(t,{blank:true})
  store.upsertPages(101,Array.from({length:10},(_,i)=>source(i+1)))
  const visits:number[][]=[]
  let started!:(id:number)=>void,release!:()=>void
  const reading=new Promise<number>(resolve=>{started=resolve})
  const gate=new Promise<void>(resolve=>{release=resolve})
  sourcePages.original=async(id,n)=>{
    visits.push([id,n])
    if(visits.length===1){started(id);await gate;throw Error('broken')}
    return blank
  }
  const {jobs}=batch.enqueue([101,102])
  const first=await reading
  const ids=new Map(jobs.map(j=>[j.id,true]))
  try{
    for(let n=0;n<100&&!batch.recent(ids).some(r=>r.phase==='waiting_source');n++)
      await new Promise(r=>setTimeout(r,5))
    const rows=batch.recent(ids)
    assert.equal(rows.find(r=>r.chapter_id===first)?.phase,'loading_source')
    assert.equal(rows.find(r=>r.chapter_id!==first)?.phase,'waiting_source')
  }finally{release()}
  await batch.idle()
  assert.notEqual(visits[1][0],first)
  assert.equal(visits.length,14)
  for(const row of batch.recent(ids)){
    assert.equal(row.phase,undefined)
    assert.equal(row.status,'completed')
    assert.equal(row.current_page,row.total_pages)
    assert.deepEqual(row.problems,[])
    const positions=visits.filter(([id])=>id===row.chapter_id).map(v=>v[1])
    assert.equal(positions.filter(n=>n===1).length,row.chapter_id===first?2:1)
    assert.deepEqual([...new Set(positions)],Array.from({length:row.total_pages},(_,i)=>i+1))
  }
})

test('consecutive failed reads stay recoverable and do not mark the whole run as reviewed',async t=>{
  const {store,batch,sourcePages,blank}=await setup(t,{blank:true})
  store.upsertPages(101,Array.from({length:11},(_,i)=>source(i+1)))
  sourcePages.original=async(id,n)=>{
    if(id===101&&n>=7)throw Error('broken')
    return blank
  }
  const [first,next]=batch.enqueue([101,102]).jobs
  await batch.idle()
  assert.equal(first.status,'queued');assert.equal(first.current_page,6)
  assert.equal(first.attempts,1);assert.ok(first.retry_at>Date.now())
  assert.deepEqual(batch.recent(new Map([[first.id,true]]))[0].problems,[])
  assert.equal(next.status,'completed')
  assert.equal(store.db.prepare('SELECT count(*) n FROM gpt_requests').get()!.n,0)
})

test('source restriction pauses readers already waiting their turn without sending another read',async t=>{
  const {batch,sourcePages}=await setup(t,{blank:true})
  let calls=0
  sourcePages.prepare=async()=>{calls++;throw Error('Comix 請求次數已達上限。')}
  const {jobs}=batch.enqueue([101,102,103])
  await batch.idle()
  assert.equal(calls,1)
  assert.ok(jobs.every(j=>j.status==='queued'))
  assert.ok(jobs[0].retry_at>Date.now()+290_000)
  assert.equal(batch.recent(new Map(jobs.map(j=>[j.id,true]))).filter(j=>j.phase).length,0)
})

test('per-job translation models are validated, retained and billed separately from the image model',async t=>{
  const {store,batch,log}=await setup(t)
  for(const id of ['other','gpt-image-2.6-sunburst',null,0,{}])assert.throws(()=>batch.enqueue([101],false,id))
  const a=batch.enqueue([101],false,'gpt-5.4-mini').jobs[0]
  const b=batch.enqueue([102],false,'gpt-5.4').jobs[0]
  assert.equal(batch.enqueue([101],false,'gpt-5.4').jobs[0].dialogue_model,'gpt-5.4-mini')
  await batch.idle()
  for(const j of [a,b]){
    assert.equal(j.status,'completed')
    const recorded=store.db.prepare('SELECT DISTINCT model FROM gpt_requests WHERE job_id=?').all(j.id)
    assert.deepEqual(new Set(recorded.map(r=>r.model)),new Set([j.dialogue_model,imageModel]))
    assert.equal(log.contexts.find(c=>c.number===j.chapter_id-100)?.model,j.dialogue_model)
  }
  assert.equal(batch.enqueue([103]).jobs[0].dialogue_model,'gpt-6-luna')
  await batch.idle()
})

test('written Chinese checks preserve ordinary text and never publish a persistent dialect error',async t=>{
  for(const line of ['唔好','佢哋','係！','幾時','我咪話咗囉','鍾意','嗰個','你就只識講','自細就'])assert.equal(hasDialect(line),true,line)
  for(const line of ['很有關係','聯繫','咯噔','唔……','嗯？','係數','沒有關係。'])assert.equal(hasDialect(line),false,line)
  const {batch,model,log,store}=await setup(t)
  const translate=model.translate
  model.translate=async(...args)=>{
    const result=await translate(...args)
    result.pages[0].lines=['上方・我哋要走了！']
    return result
  }
  const j=batch.enqueue([101]).jobs[0]
  await batch.idle()
  assert.equal(log.edits,1)
  assert.equal(batch.progress('captain').get(101),2)
  assert.match(String(store.db.prepare('SELECT reason FROM gpt_problems WHERE job_id=?').get(j.id)?.reason),/粵語/)
  assert.ok(!store.db.prepare('SELECT * FROM gpt_scripts WHERE chapter_id=101 AND position=1').get())
})

test('only supported choices enter long-term name memory, with aliases, unchanged across blank pages and later conflicts',()=>{
  const name={number:9,position:10,anchor:'Syra',choice:'西拉',context:'城名',confirmed:true,category:'place' as const,aliases:['Seera']}
  const {journal,recent}=notebook([{number:9,position:10,lines:['左上・前往西拉。'],journal:[name,{...name,choice:'錯誤'},
    {...name,anchor:'no evidence',confirmed:false},{...name,anchor:'wrong position',position:11}]},
    {number:10,position:1,lines:[]},{number:10,position:2,lines:[]}])
  assert.deepEqual(journal,[name]);assert.deepEqual(recent,['前往西拉。'])
  const context={story:{...story,journal:[...journal,{...name,number:10,anchor:'SYRA',choice:'小城'},
    {...name,number:11,anchor:'Future',choice:'將來',aliases:[]}]},number:10,position:20,terms:[]}
  const result=sceneContext(context)
  assert.equal(result.glossary.find(([s])=>s==='Syra')?.[1],'西拉')
  assert.equal(result.glossary.find(([s])=>s==='Seera')?.[1],'西拉')
  assert.ok(!result.glossary.some(([,v])=>v==='將來'||v==='小城'))
  assert.ok(!result.journal.some(([,v])=>v==='將來'||v==='小城'))
  const prompt=letteringPrompt([{position:10,kind:'letter',lines:['左上・抵達西拉。'],effects:[]}],true,context)
  assert.match(prompt,/Syra/);assert.doesNotMatch(prompt,/亞里|Future/)
})

test('usable PNG, WebP and JPEG responses are fully decoded, never trusting the extension or retrying a broken response',async()=>{
  const sheet={model:imageModel,width:1024,height:1024,prompt:'test'}
  const raw=sharp({create:{width:1024,height:1024,channels:3,background:'#123456'}})
  const png=await raw.clone().png().toBuffer()
  let sends=0
  const run=(b64?:string)=>editImage(sheet,png,settings.imageKey,async()=>{
    sends++
    return Response.json({data:[{b64_json:b64}],usage:{input_tokens:1550,output_tokens:720}})
  })
  for(const v of [png,await raw.clone().jpeg().toBuffer(),await raw.clone().webp().toBuffer()]){
    const result=await run(v.toString('base64'))
    assert.equal(result.outputTokens,720);assert.equal((await sharp(result.image).metadata()).format,'png')
  }
  for(const v of [undefined,'iVBORw0KGgo=',png.subarray(0,png.length/2).toString('base64'),
      (await raw.clone().resize(640).png().toBuffer()).toString('base64'),png.toString('base64')+'#',png.toString('base64')+'=']){
    await assert.rejects(run(v),e=>e instanceof InvalidEdit&&e.inputTokens===1550&&e.outputTokens===720)
  }
  assert.equal(sends,9)
})

test('an undecodable paid edit retains checked lines once and never replaces a published edition',async t=>{
  const {batch,store,model}=await setup(t)
  let sends=0
  model.edit=async()=>{sends++;throw new InvalidEdit('無效資料',42,81)}
  const j=batch.enqueue([101]).jobs[0]
  await batch.idle()
  assert.equal(j.status,'completed');assert.equal(sends,1);assert.equal(j.printed,2)
  const pages=batch.pages(101,store.listPages(101))
  assert.equal(pages.get(2)?.notes[0].translation,'船長，出發吧！')
  assert.equal(store.db.prepare('SELECT output_tokens t FROM gpt_requests WHERE model=?').get(imageModel)?.t,81)
  const rev=batch.enqueue([101],true).jobs[0]
  await batch.idle();assert.notEqual(rev.status,'completed')
  assert.deepEqual(batch.pages(101,store.listPages(101)),pages)
})

test('only a single evidenced, internal lettering issue qualifies for a small correction, with every outside pixel unchanged',async()=>{
  const dimensions={width:1024,height:1536}
  const report:PageReport={kind:'lettering',line:1,bounds:[250,310,145,113],position:1,problem:'對白缺字'}
  const lines=['中央・明天見。']
  for(const invalid of [{kind:'meaning' as const},{kind:'missing' as const},{line:2},{problem:''},{bounds:[0,0,22,80]},
    {bounds:[40,40,810,240]},{bounds:[120,120,420,410]},{bounds:[30.5,12,42,36]},{bounds:[100,40,400]}])
    assert.equal(repairBox(dimensions,{...report,...invalid},lines),undefined)
  const box=repairBox(dimensions,report,lines)!
  assert.ok(box&&box.width*box.height<dimensions.width*dimensions.height*.16)
  const basic=await sharp({create:{...dimensions,channels:3,background:'white'}}).png().toBuffer()
  const fill=await sharp({create:{width:box.width,height:box.height,channels:3,background:'#4c4323'}}).png().toBuffer()
  const patch=await sharp(fill).composite([{input:Buffer.from('<svg width="24" height="24"><rect width="24" height="24" fill="black"/></svg>'),top:20,left:20}]).png().toBuffer()
  assert.equal(await mergeRepair(basic,basic,box),undefined)
  assert.equal(await mergeRepair(basic,fill,box),undefined)
  const unchanged=await sharp(basic).composite([{input:patch,top:box.top,left:box.left}]).png().toBuffer()
  assert.equal(await mergeRepair(unchanged,patch,box),undefined)
  const merged=await mergeRepair(basic,patch,box)
  assert.ok(merged)
  const pixels=await sharp(merged).removeAlpha().raw().toBuffer()
  let changed=0
  for(let i=0;i<pixels.length;i+=3){
    const x=i/3%dimensions.width,y=Math.floor(i/3/dimensions.width)
    if(pixels[i]===255&&pixels[i+1]===255&&pixels[i+2]===255)continue
    assert.ok(x>=box.left+6&&x<box.left+box.width-6&&y>=box.top+6&&y<box.top+box.height-6)
    changed++
  }
  assert.equal(changed,(box.width-12)*(box.height-12))
  assert.deepEqual(await changedMargins(basic,merged),[])
  const clipped=await sharp(basic).composite([{input:patch,top:0,left:260}]).png().toBuffer()
  assert.deepEqual(await changedMargins(basic,clipped),['上'])
  assert.deepEqual(await changedMargins(clipped,clipped),[])
})

test('a visual issue locks the script, leaves the clean sibling intact, and rechecks one candidate against its earlier version',async t=>{
  const {batch,log,model,store}=await setup(t)
  const visits:number[][]=[]
  const review:typeof reviewSpread=async (pages,_,_ctx,_key,_send,_script,previous)=>{
    visits.push(pages.map(p=>p.position))
    if(visits.length===2)assert.ok(previous?.image.length&&previous.problem==='右上缺字')
    return {...usage,pages:pages.map((p):PageReport=>p.position===1&&!previous?
      {position:1,kind:'lettering',problem:'右上缺字',line:1,bounds:[280,350,140,150]}:
      {position:p.position,kind:'pass',problem:''})}
  }
  const edit=model.edit
  model.edit=async(sheet,image,key)=>{
    const output=await edit(sheet,image,key)
    if(log.edits===2){
      assert.match(sheet.prompt,/Close-up/)
      output.image=await sharp(image).composite([{input:Buffer.from('<svg width="90" height="96"><circle cx="45" cy="48" r="38"/></svg>'),top:235,left:215}]).png().toBuffer()
    }
    return output
  }
  Object.assign(model,{review})
  const j=batch.enqueue([101]).jobs[0];await batch.idle()
  assert.deepEqual(visits,[[1,2],[1]])
  assert.equal(log.edits,2);assert.equal(log.proof,1)
  assert.equal(j.status,'completed')
  assert.ok(batch.pages(101,store.listPages(101)).get(2)?.url)
})

test('if rechecking a paid fix is interrupted, a restart verifies the saved candidate without billing another image',async t=>{
  const {batch,log,model,store,images,config,dir,sourcePages}=await setup(t,{edits:2})
  let round=0
  model.review=async pages=>{
    if([2,3].includes(++round))throw new PageProblem('校對連線中斷。',true)
    return {pages:pages.map(p=>({position:p.position,problem:p.position===1&&round===1?'漏字':''})),...usage}
  }
  const [job]=batch.enqueue([101]).jobs
  await batch.idle();await batch.stop()
  assert.equal(job.status,'review');assert.equal(log.edits,2)
  assert.deepEqual(batch.recent(new Map([[job.id,true]]))[0].problems.map(p=>p.position),[1])
  assert.equal(store.db.prepare('SELECT repair_sent FROM gpt_drafts WHERE position=1').get()?.repair_sent,1)
  store.db.exec("UPDATE gpt_jobs SET status='running'; DELETE FROM gpt_problems; INSERT INTO gpt_pending SELECT id,1 FROM gpt_jobs;")
  const resumed=new GptBatch(store,dir,sourcePages,images,config,model)
  await resumed.idle()
  assert.equal(resumed.recent(new Map([[job.id,true]]))[0].status,'completed')
  assert.equal(log.edits,2);assert.equal(round,4)
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM gpt_drafts').get()?.n,0)
  await resumed.stop()
})

test('a restart never buys another edit for a missing published page, lost draft or lost script',async t=>{
  const {batch,log,model,store,images,config,dir,sourcePages,page}=await setup(t)
  store.db.prepare('INSERT INTO gpt_story(hid,content) VALUES(?,?)').run('captain',JSON.stringify(story))
  sourcePages.original=async()=>page
  model.review=async pages=>{
    if(pages.some(p=>p.position===1))throw new PageProblem('校對連線中斷。',true)
    return {pages:pages.map(p=>({position:p.position,problem:''})),...usage}
  }
  const [job]=batch.enqueue([101]).jobs
  await batch.idle();await batch.stop()
  assert.equal(job.status,'review');assert.equal(log.edits,2)
  const paid=store.db.prepare('SELECT count(*) n FROM gpt_requests').get()?.n
  const published=store.db.prepare('SELECT file FROM gpt_pages WHERE chapter_id=101 AND position=3').get()!
  writeFileSync(path.join(dir,String(published.file)),Buffer.alloc(0))
  rmSync(path.join(dir,'premium-drafts','101',job.id+'-1.png'))
  store.db.exec("DELETE FROM gpt_scripts WHERE position=2; UPDATE gpt_jobs SET status='queued'; DELETE FROM gpt_problems")
  const resumed=new GptBatch(store,dir,sourcePages,images,config,model)
  try{
    await resumed.idle()
    const row=resumed.recent(new Map([[job.id,true]]))[0]
    assert.equal(row.status,'review');assert.equal(row.current_page,0)
    assert.deepEqual(row.problems.map(p=>p.position),[1,2,3])
    assert.equal(store.db.prepare('SELECT count(*) n FROM gpt_requests').get()?.n,paid)
  }finally{await resumed.stop()}
})

test('when a Mac read timeout races an uncertain paid edit the edit cannot be rescheduled',async t=>{
  const {batch,log,model,store,images,config,dir,page,blank}=await setup(t)
  await batch.stop()
  store.upsertPages(101,Array.from({length:4},(_,i)=>source(i+1)))
  let release!:()=>void
  const gate=new Promise<void>(r=>{release=r})
  model.edit=async()=>{
    log.edits++;release()
    await new Promise<void>(r=>setImmediate(r))
    throw Error('interrupted edit')
  }
  const resumed=new GptBatch(store,dir,{
    prepare:async()=>{},
    original:async(_id,n)=>{
      if(n===4){await gate;throw Error('Comix 在這部 Mac 載入頁面逾時。')}
      return n===3?blank:page
    },
  },images,config,model,{chapters:1,requests:1},{current:()=>'test',connected:()=>true,run:(_,f)=>f()})
  try{
    const [job]=resumed.enqueue([101]).jobs
    await resumed.idle()
    assert.equal(log.edits,1);assert.equal(job.status,'failed')
    assert.equal(job.retry_at,0)
  }finally{await resumed.stop()}
})

test('a split clause outside the supplied strips requests a focused read and never turns into a blank guess',async()=>{
  const image=await sharp({create:{width:160,height:420,channels:3,background:'#eee'}}).png().toBuffer()
  const p={image,position:6,width:160,height:420,blank:false}
  const payload=async(_url:unknown,init?:RequestInit)=>{
    const body=JSON.parse(String(init?.body))
    assert.match(body.instructions,/series logo/)
    const result={pages:[{position:6,kind:'letter',seam:'previous',lines:['上方・是誰打了你？'],effects:[],decisions:[]}]}
    return Response.json({status:'completed',output:[{content:[{type:'output_text',text:JSON.stringify(result)}]}]})
  }
  const ctx={story,number:1,terms:[] as [string,string][]}
  assert.equal((await translatePanels([p],ctx,settings.key,payload)).pages[0].kind,'unclear')
  assert.equal((await translatePanels([p],ctx,settings.key,payload,true)).pages[0].kind,'unclear')
  assert.equal((await translatePanels([p],{...ctx,edges:[{side:'next',image}]},settings.key,payload,true)).pages[0].kind,'unclear')
  const focus={...ctx,edges:[{side:'previous' as const,image}],recent:['走之前，先告訴我……']}
  assert.equal((await translatePanels([p],focus,settings.key,payload,true)).pages[0].kind,'letter')
})

test('a glossary conflict needs evidence, catches normalized aliases and allows a corrected line or a different sense',async()=>{
  const image=await sharp({create:{width:320,height:420,channels:3,background:'white'}}).png().toBuffer()
  const pages=[{position:8,image,width:320,height:420,blank:false}]
  const line={anchor:'A-RIA',choice:'艾莉雅',category:'name' as const,context:'船長',position:8,number:3,confirmed:true}
  const row:Lettering={position:8,kind:'letter',lines:['右上・艾莉雅來了。'],effects:[],journal:[line]}
  const check=async(draft:Lettering,conflict:boolean,fix=false)=>proofread(pages,[draft],{story,number:3,terms:[]},settings.key,async(_url,init)=>{
    const body=JSON.parse(String(init?.body))
    const notice=JSON.parse(body.input[0].content[1].text).possibleConflicts
    assert.deepEqual(notice,conflict?[{line:1,source:'A-RIA',proposed:'艾莉雅',expected:'亞里'}]:undefined)
    const result={pages:[{position:8,complete:true,changes:fix?[{line:1,translation:'亞里來了。'}]:[]}]}
    return Response.json({status:'completed',output:[{content:[{type:'output_text',text:JSON.stringify(result)}]}]})
  })
  assert.equal((await check(row,true)).pages[0].kind,'unclear')
  const fixed=(await check(row,true,true)).pages[0]
  assert.equal(fixed.kind,'letter');assert.deepEqual(fixed.lines,['右上・亞里來了。'])
  assert.deepEqual(fixed.journal,[])
  for(const exception of [{category:'context' as const},{confirmed:false},{anchor:'Arrie'},{choice:'小里'}])
    assert.equal((await check({...row,journal:[{...line,...exception}]},false)).pages[0].kind,'letter')
})

test('a longer spelling of a confirmed name is not the same name just because it contains it',()=>{
  const person={anchor:'SERA',choice:'瑟拉德',category:'name' as const,context:'公爵的女兒',number:4,position:8,confirmed:true}
  const known:[string,string][]=[['Sera','瑟拉']]
  const check=(choice:string,line:string)=>conflictingTerms({lines:['右上・'+line],journal:[{...person,choice}]},known)
  assert.deepEqual(check('瑟拉德','瑟拉德的婚事呢？'),[{line:1,source:'SERA',proposed:'瑟拉德',expected:'瑟拉'}])
  assert.equal(check('瑟拉德','瑟拉德與瑟拉小姐。').length,1)
  assert.deepEqual(check('瑟拉小姐','瑟拉小姐的婚事呢？'),[])
  assert.deepEqual(check('瑟拉','瑟拉大人。'),[])
  assert.deepEqual(check('瑟拉德','瑟拉的婚事呢？'),[])
  assert.deepEqual(check('瑟拉德','她的婚事呢？'),[])
  assert.deepEqual(conflictingTerms({lines:['左・瑟拉德帶隊。'],journal:[{...person,choice:'瑟拉'}]},[['Sera','瑟拉德']]),[])
})

test('a new spelling within a pair is checked before sending either page for editing',async t=>{
  const {batch,model,log}=await setup(t)
  const attempts:number[][]=[]
  const translate:typeof translatePanels=async(pages,context)=>{
    attempts.push(pages.map(p=>p.position))
    if(pages.length===1)assert.ok(sceneContext(context).glossary.some(([k,v])=>k==='Syra'&&v==='西拉'))
    return {...usage,pages:pages.map(p=>{
      const choice=p.position===1||pages.length===1?'西拉':'希拉'
      return {position:p.position,kind:'letter' as const,lines:['右上・船長，出發吧！','下・前往'+choice+'。'],effects:[],
        journal:[{anchor:'Syra',choice,category:'place' as const,context:'城名',number:context.number,position:p.position,confirmed:true}]}
    })}
  }
  const edit=model.edit
  Object.assign(model,{translate})
  model.edit=async(sheet,...params)=>{
    assert.match(sheet.prompt,/西拉/);assert.doesNotMatch(sheet.prompt,/希拉/)
    return edit(sheet,...params)
  }
  const job=batch.enqueue([101]).jobs[0];await batch.idle()
  assert.deepEqual(attempts,[[1,2],[2]]);assert.equal(log.edits,1);assert.equal(job.status,'completed')
})

test('a single outage during image proof recovers automatically with no second image charge',async t=>{
  const {batch,model,log}=await setup(t,{edits:1})
  const verify=model.review
  let n=0
  model.review=async(...args)=>{
    if(++n===1)throw new PageProblem('連線中斷。',true)
    return verify(...args)
  }
  const [job]=batch.enqueue([101]).jobs;await batch.idle()
  assert.equal(job.status,'completed');assert.equal(n,2);assert.equal(log.edits,1)
})

test('an uncertain visual report preserves checked dialogue without a speculative new edit',async t=>{
  const {batch,model,log}=await setup(t)
  model.review=async pages=>({...usage,pages:pages.map(p=>({position:p.position,kind:'uncertain',problem:'證據不足'}))})
  const [job]=batch.enqueue([101]).jobs;await batch.idle()
  assert.equal(job.status,'completed');assert.equal(job.printed,2);assert.equal(log.edits,1)
})

test('a valid but empty image is never released as a translated page or used to replace a good edition',async t=>{
  const {batch,store,model}=await setup(t)
  const edit=model.edit
  const empty:typeof edit=async(_s,image)=>{
    const {width,height}=await sharp(image).metadata()
    return {image:await sharp({create:{width,height,channels:3,background:'white'}}).png().toBuffer(),...usage}
  }
  model.edit=empty
  const first=batch.enqueue([101]).jobs[0];await batch.idle()
  assert.equal(first.status,'completed');assert.equal(first.printed,2);assert.equal(first.generated,0)
  model.edit=edit
  const second=batch.enqueue([101],true).jobs[0];await batch.idle()
  assert.equal(second.status,'completed')
  const old=batch.pages(101,store.listPages(101))
  model.edit=empty
  const third=batch.enqueue([101],true).jobs[0];await batch.idle()
  assert.equal(third.status,'review');assert.deepEqual(batch.pages(101,store.listPages(101)),old)
})

test('if two pages need attention a malformed recheck on the first does not suppress the second repair',async t=>{
  const {batch,model,log,store}=await setup(t)
  const review:typeof reviewSpread=async(pages,_image,_context,_key,_send,_script,previous)=>{
    if(previous&&pages[0].position===1)throw new PageProblem('核對頁碼不符。')
    return {...usage,pages:pages.map(p=>({position:p.position,problem:previous?'':'畫框缺角',kind:previous?'pass' as const:'art' as const}))}
  }
  Object.assign(model,{review})
  const [job]=batch.enqueue([101]).jobs;await batch.idle()
  assert.equal(job.status,'review')
  assert.deepEqual(batch.recent(new Map([[job.id,true]]))[0].problems.map(p=>p.position),[1])
  assert.ok(batch.pages(101,store.listPages(101)).get(2)?.url)
  assert.equal(log.edits,3);assert.equal(log.proof,1)
})

test('a report of missing script causes a fresh read of that page and checks the additional text before its only repair',async t=>{
  const {batch,model,log}=await setup(t)
  const visits:number[][]=[]
  const translate=model.translate,edit=model.edit
  model.translate=async(pages,...rest)=>{
    visits.push(pages.map(p=>p.position))
    const draft=await translate(pages,...rest)
    if(pages.length===1)draft.pages[0].lines.push('中央・稍等一下。')
    return draft
  }
  model.edit=async(sheet,...params)=>{
    if(log.edits===1)assert.match(sheet.prompt,/稍等一下/)
    return edit(sheet,...params)
  }
  const review:typeof reviewSpread=async(pages,_image,_context,_key,_send,script,previous)=>{
    if(previous)assert.deepEqual(script,[['右上・船長，出發吧！','中央・稍等一下。']])
    return {...usage,pages:pages.map((p):PageReport=>p.position===2&&!previous?
      {position:2,problem:'少了一句',kind:'missing'}:{position:p.position,problem:'',kind:'pass'})}
  }
  Object.assign(model,{review})
  const [job]=batch.enqueue([101]).jobs;await batch.idle()
  assert.deepEqual(visits,[[1,2],[2]])
  assert.equal(log.edits,2);assert.equal(log.proof,2);assert.equal(job.status,'completed')
})

test('an empty balloon next to a translated one keeps its original, but an unreadable fragment stays unresolved',async t=>{
  const {batch,model,log,store}=await setup(t)
  let read=0
  const translate:typeof translatePanels=async (pages,ctx,key,_request,focused)=>translatePanels(pages,ctx,key,async(_url,init)=>{
    read++
    const body=JSON.parse(String(init?.body))
    assert.match(body.instructions,/clean empty speech balloon/)
    assert.match(body.instructions,/visible unreadable fragment is unclear/)
    const result={pages:pages.map(p=>({position:p.position,kind:p.position===1?'letter':'art',
      lines:p.position===1?['上方・船長，出發吧！']:[],effects:[],seam:'none',decisions:[]}))}
    return Response.json({status:'completed',output:[{content:[{type:'output_text',text:JSON.stringify(result)}]}]})
  },focused)
  Object.assign(model,{translate})
  const edit=model.edit
  model.edit=async(sheet,...rest)=>{
    assert.doesNotMatch(sheet.prompt,/RIGHT PAGE|BOTTOM PAGE/)
    return edit(sheet,...rest)
  }
  const [job]=batch.enqueue([101]).jobs;await batch.idle()
  const record=batch.pages(101,store.listPages(101)).get(2)
  assert.equal(job.status,'completed');assert.equal(job.skipped_pages,2)
  assert.equal(read,1);assert.equal(log.edits,1);assert.equal(log.proof,1)
  assert.ok(record);assert.equal(record.url,undefined);assert.deepEqual(record.notes,[])
})

test('a retry removes a whole source line already translated on the published side, never redoing that side',async t=>{
  for(const guard of ['ok','unverified','no-proof','changed','unchanged','failed-review','focused','paper','paper-qa','paper-stale','paper-pair',
    'paper-manual','paper-race','paper-file','paper-owner']){
    const {store,dir,batch,sourcePages,model,images,config}=await setup(t)
    const paper=guard.startsWith('paper')
    const svg=Buffer.from(`<svg width="400" height="1600"><rect width="400" height="1600" fill="white"/>
      <circle cx="40" cy="200" r="34"/><circle cx="40" cy="1200" r="34"/>
      <ellipse cx="200" cy="840" rx="117" ry="115" fill="#fff0ef" stroke="pink" stroke-width="${paper?4:1}"/>
      <text x="155" y="793" font-size="20" fill="#e88eaf">I CAN'T</text>
      <text x="110" y="824" font-size="20" fill="#e88eaf">LEAVE YOU HERE.</text></svg>`)
    const originals=await Promise.all([0,1].map(i=>sharp(svg).extract({left:0,top:800*i,width:400,height:800}).png().toBuffer()))
    store.upsertPages(101,originals.map((_,i)=>({...source(i+1),width:400,height:800})))
    store.db.prepare('INSERT INTO gpt_story(hid,content) VALUES(?,?)').run('captain',JSON.stringify(story))
    for(const [i,image] of originals.entries()){
      writeFileSync(path.join(dir,i+'.png'),image)
      store.updatePage(101,i+1,{original_path:i+'.png'})
    }
    const reads:number[]=[],edits:number[]=[],checks:number[]=[]
    sourcePages.original=async(_,n)=>originals[n-1]
    let retry=false,bad=false
    const translate:typeof translatePanels=async pages=>{
      reads.push(...pages.map(p=>p.position))
      if(retry&&guard==='focused'&&reads.length===1)return {...usage,pages:[
        {position:1,kind:'letter',lines:['下方・唔係。'],effects:[],nextCut:'none'}]}
      return {...usage,pages:pages.map((p):Lettering=>p.position===2?
        {position:2,kind:'letter',lines:['上方・我不能把你留在這裡。'],effects:[]}:
        {position:1,kind:retry?'art':'unclear',lines:[],effects:[],nextCut:retry?(guard==='unverified'?'unreadable':'continuation'):undefined})}
    }
    const proof:typeof proofread=async (pages,rows)=>{
      if(retry){
        assert.deepEqual(pages.map(p=>p.position),[1])
        assert.ok(pages[0].seams?.some(s=>s.published?.image.length&&s.published.lines.includes('上方・我不能把你留在這裡。')))
        checks.push(1)
      }
      return {...usage,pages:rows.map(r=>retry&&guard==='no-proof'?{...r,kind:'unclear' as const}:r)}
    }
    Object.assign(model,{translate,proofread:proof})
    model.edit=async(sheet,image)=>{
      const {rects}=sheet as typeof sheet&{rects:{left:number;top:number}[]}
      assert.equal(rects.length,1)
      edits.push(retry?1:2)
      if(retry){
        assert.match(sheet.prompt,/whole source line/)
        assert.doesNotMatch(sheet.prompt,/我不能把你/)
        if(guard==='unchanged')return {...usage,image}
      }
      const stamp=Buffer.from(`<svg width="200" height="38"><rect width="200" height="38" fill="#fff0ef"/>
        ${retry?'':'<text x="14" y="23" font-size="14">我不能把你留在這裡。</text>'}</svg>`)
      return {...usage,image:await sharp(image).composite([{left:rects[0].left+100,top:rects[0].top+(retry?762:0),input:stamp}]).png().toBuffer()}
    }
    model.review=async pages=>{
      if(retry){
        assert.deepEqual(pages.map(p=>p.position),[1])
        assert.ok(pages[0].seams?.some(s=>s.clean&&s.owner===2&&s.published))
        bad=guard==='failed-review'||paper&&(guard==='paper-qa'||checks.length===1)
        if(paper&&checks.length===2){
          assert.ok(pages[0].continuationProof)
          if(guard==='paper-manual')images.pageUrls=()=>new Map([[2,'/manual']])
          if(guard==='paper-owner')store.db.prepare("UPDATE gpt_pages SET job_id='replacement',file='' WHERE chapter_id=101 AND position=2").run()
          if(guard==='paper-race')store.db.prepare("INSERT INTO gpt_pages VALUES(101,1,?,'','[]','replacement')")
            .run(identity(store.listPages(101)[0]))
          if(guard==='paper-file')writeFileSync(path.join(dir,'premium-books','101',job.id+'-1.png'),originals[0])
        }
        if(paper)checks.push(2)
      }
      return {...usage,pages:pages.map(p=>({position:p.position,problem:bad?'仍然有原文。':''}))}
    }
    const [job]=batch.enqueue([101]).jobs
    await batch.idle()
    const records=()=>store.db.prepare('SELECT g.*,s.content FROM gpt_pages g JOIN gpt_scripts s USING(chapter_id,position) WHERE g.chapter_id=101 AND g.position=2').get()
    const saved=records()!
    assert.ok(saved?.file)
    const file=path.join(dir,String(saved.file)),before=readFileSync(file)
    assert.equal(job.status,'review')
    retry=true;reads.length=0
    batch.retryPage(job.id,1)
    await batch.idle()
    assert.deepEqual(reads,guard==='focused'?[1,1]:[1])
    assert.deepEqual(records(),saved)
    assert.ok(readFileSync(file).equals(before))
    // A focused read is proofread even if it returns no lines, and cannot
    // erase dialogue the first read considered legible.
    assert.deepEqual(edits,['unverified','no-proof','focused'].includes(guard)?[2]:[2,1])
    if(guard!=='unverified')assert.deepEqual(checks,guard==='focused'?[1,1]:paper?[1,2]:[1])
    assert.equal(batch.pages(101,store.listPages(101)).size,['ok','changed'].includes(guard)?2:1)
    if(guard==='changed'){
      store.db.prepare("UPDATE gpt_pages SET job_id='replacement',file='' WHERE chapter_id=101 AND position=2").run()
      assert.deepEqual([...batch.pages(101,store.listPages(101)).keys()],[2])
      store.db.prepare('DELETE FROM gpt_pages WHERE chapter_id=101 AND position=2').run()
      assert.equal(batch.pages(101,store.listPages(101)).size,0)
    }
    if(guard==='failed-review'){
      await batch.stop()
      const resumed=new GptBatch(store,dir,sourcePages,images,config,model)
      t.after(()=>resumed.stop())
      rmSync(file)
      resumed.retryPage(job.id,1)
      await resumed.idle()
      assert.deepEqual(edits,[2,1])
      assert.equal(resumed.pages(101,store.listPages(101)).size,0)
    }
    if(paper){
      if(guard==='paper-stale')store.db.prepare("UPDATE gpt_pages SET job_id='new' WHERE chapter_id=101 AND position=2").run()
      if(guard==='paper-pair'){
        // A completed owner from the same checked pair carries a reciprocal
        // link instead of an older publishedVersion.
        const scripts=store.db.prepare('SELECT position,source,content FROM gpt_scripts WHERE chapter_id=101 ORDER BY position').all()
        for(const [i,s] of scripts.entries()){
          const script=JSON.parse(String(s.content))
          script.aligned=[{other:2-i,source:scripts[1-i].source,owner:2,clean:true}]
          if(i===1)script.previousCut='owner'
          store.db.prepare('UPDATE gpt_scripts SET content=? WHERE chapter_id=101 AND position=?').run(JSON.stringify(script),i+1)
        }
      }
      const owner=records()
      batch.retryPage(job.id,1)
      await batch.idle()
      assert.deepEqual(edits,[2,1],guard)
      assert.deepEqual(reads,[1])
      assert.deepEqual(checks,guard==='paper-stale'?[1,2]:[1,2,2],guard)
      if(guard==='paper-owner')assert.equal(records()?.job_id,'replacement')
      else assert.deepEqual(records(),owner)
      assert.ok(readFileSync(file).equals(before))
      const issue=batch.recent(new Map([[job.id,true]]))[0].problems[0]?.reason
      if(guard==='paper-qa')assert.match(issue,/續頁校對未通過/)
      if(['paper-race','paper-manual','paper-file','paper-owner'].includes(guard))assert.match(issue,/已更新/)
      if(guard==='paper-file')assert.ok(readFileSync(path.join(dir,'premium-books','101',job.id+'-1.png')).equals(originals[0]))
      if(guard==='paper-race'){
        assert.equal(store.db.prepare('SELECT job_id FROM gpt_pages WHERE chapter_id=101 AND position=1').get()?.job_id,'replacement')
        continue
      }
      const completed=guard==='paper'||guard==='paper-pair'
      assert.equal(batch.pages(101,store.listPages(101)).has(1),completed,guard)
      if(completed){
        assert.equal(batch.recent(new Map([[job.id,true]]))[0].status,'completed')
        const result=store.db.prepare('SELECT file FROM gpt_pages WHERE chapter_id=101 AND position=1').get()!
        const pixels=await pagePixels(path.join(dir,String(result.file)))
        for(let y=772;y<800;y++)assert.ok(pixels.subarray((y*400+115)*4,(y*400+285)*4).every(v=>v>=231))
      }
    }
  }
})

test('continuation review compares matching before and after joins in either direction and requests only the empty strip',async t=>{
  const {dir}=await setup(t)
  const width=400,height=820
  const strip=(shade:number)=>sharp({create:{width,height,channels:3,background:{r:shade,g:shade,b:shade}}}).png().toBuffer()
  const [image,restored,source,printed]=await Promise.all([30,90,150,210].map(strip))
  const a=path.join(dir,'original.png'),b=path.join(dir,'published.png')
  writeFileSync(a,source);writeFileSync(b,printed)
  for(const position of [47,48]){
    const owner=95-position,lines=['上方・我不能離開。']
    const page:DirectPage={position,image,width,height,blank:false,seams:[{
      upper:47,lower:48,image,clean:true,fixed:true,owner,published:{image:printed,lines,version:'read-only'},
    }]}
    page.continuationProof=await continuationProof(page,restored,{position:owner,width,height},a,b)
    const send:typeof fetch=async(_,init)=>{
      const {input,instructions,text:{format:{schema}}}=JSON.parse(String(init?.body))
      assert.deepEqual(schema.properties.pages.items.properties.position.enum,[position])
      assert.match(instructions,/joinedProof/)
      const parts=input[0].content
      assert.deepEqual(JSON.parse(parts.at(-3).text).joinedProof,{upper:47,lower:48,owner,checkedLines:[{at:'上方',text:'我不能離開。'}]})
      assert.doesNotMatch(JSON.stringify(input),/read-only/)
      for(const [i,part] of parts.slice(-2).entries()){
        const {data,info}=await sharp(Buffer.from(part.image_url.split(',')[1],'base64')).greyscale().raw().toBuffer({resolveWithObject:true})
        assert.deepEqual([info.width,info.height],[400,480])
        const values=i?[90,210]:[30,150]
        assert.deepEqual([data[0],data.at(-1)],position===47?values:values.reverse())
      }
      const result={pages:[{position,kind:'pass',line:0,bounds:[],problem:''}]}
      return Response.json({status:'completed',output:[{content:[{type:'output_text',text:JSON.stringify(result)}]}]})
    }
    await reviewSpread([page],[restored],{number:9,terms:[],story},settings.key,send,[[]])
  }
})

test('single candidate review never claims to inspect a second unseen edit',async t=>{
  const {originals}=await cutCaption(t)
  const seam={image:originals[0],upper:1,lower:2,clean:true,owner:1,cut:true}
  const pages=originals.map((image,i)=>({position:i+1,image,width:400,height:800,blank:false,seams:[seam]}))
  for(const group of [[pages[0]],[pages[1]],pages]){
    const send:typeof fetch=async(_,init)=>{
      const {instructions}=JSON.parse(String(init?.body))
      assert.equal(instructions.includes('Inspect the single candidate only'),group.length===1)
      assert.equal(instructions.includes('Inspect the two candidate edges'),group.length===2)
      const rows=group.map(p=>({position:p.position,problem:'',kind:'pass',line:0,bounds:[]}))
      return Response.json({status:'completed',output:[{content:[{type:'output_text',text:JSON.stringify({pages:rows})}]}]})
    }
    await reviewSpread(group,group.map(p=>p.image),{number:1,terms:[],story},settings.key,send,
      group.map(p=>p.position===1?['下緣・出發吧！']:[]))
  }
})

test('published lettering is evidence only for the missing page in all three vision checks',async()=>{
  const image=await sharp({create:{width:380,height:770,channels:3,background:'white'}}).jpeg().toBuffer()
  const crop=await sharp(image).extract({left:0,top:0,width:380,height:190}).jpeg().toBuffer()
  const published={image:crop,version:'previous-version',lines:['下方・我不能把你留在這裡。']}
  const page:DirectPage={image,width:380,height:770,position:4,blank:false,seams:[
    {image:crop,upper:3,lower:4,fixed:true,reviewOnly:true,owner:3,published},
  ]}
  const context={number:1,terms:[],story}
  const seen:string[]=[]
  const send:typeof fetch=async(_,init)=>{
    const {input,instructions,text:{format:{name,schema}}}=JSON.parse(String(init?.body))
    seen.push(name)
    assert.deepEqual(schema.properties.pages.items.properties.position.enum,[4])
    assert.match(instructions,/publishedEdge/)
    const i=input[0].content.findIndex((c:{text?:string})=>c.text?.includes('publishedEdge'))
    assert.ok(i>=0)
    assert.match(input[0].content[i].text,/我不能把你留在這裡/)
    assert.ok(input[0].content[i+1].image_url.endsWith(crop.toString('base64')))
    assert.doesNotMatch(JSON.stringify(input),/previous-version/)
    if(name==='lettering')assert.ok(schema.properties.pages.items.properties.previousCut.enum.includes('continuation'))
    const fields=name==='lettering'?{kind:'art',lines:[],effects:[],decisions:[],previousCut:'continuation',nextCut:'none',seam:'none'}:
      name==='verify_translation'?{complete:true,changes:[]}:{problem:'',kind:'pass',line:0,bounds:[]}
    return Response.json({status:'completed',output:[{content:[{type:'output_text',text:JSON.stringify({pages:[{position:4,...fields}]})}]}]})
  }
  const draft=await translatePanels([page],context,settings.key,send,true)
  const proof=await proofread([page],draft.pages,context,settings.key,send)
  assert.equal(proof.pages[0].previousCut,'continuation')
  page.seams![0].clean=true
  await reviewSpread([page],[image],context,settings.key,send,[[]])
  assert.deepEqual(seen,['lettering','verify_translation','review_spread'])
})

for(const scenario of ['ok','stale','failure'])test(scenario==='failure'?'a failed second insert rolls both seam files and records back':
  scenario==='stale'?'a stale seam reference never publishes either strip or resends a paid edit':
  'a single explicit retry letters both halves of a checked paper seam without a model request',async t=>{
  const blocked=scenario!=='ok'
  const {store,dir,batch,sourcePages}=await setup(t)
  const db=store.db,id='aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaa01'
  const glyphs='M0 13L10 -13L20 13M4 4H16 M30 13V-13H40Q54 -7 40 0Q54 13 40 13Z '+
    'M75 -8Q53 -24 53 0T75 8 M85 13V-13H95Q116 0 95 13Z'
  const svg=Buffer.from('<svg width="800" height="3056"><rect width="800" height="3056" fill="#c69e9e"/>'+
    '<ellipse cx="400" cy="1528" rx="159" ry="193" fill="#f8eced"/>'+
    '<g transform="translate(275 1530) scale(1.045 1.5)" stroke="#231e20" stroke-width="4" fill="none">'+
    '<path d="'+glyphs+'"/><path transform="translate(118 0)" d="'+glyphs+'"/></g>'+
    '<circle cx="521" cy="1548" r="4" fill="#231e20"/></svg>')
  const originals=await Promise.all([0,1].map(i=>sharp(svg).extract({left:0,top:i*1528,width:800,height:1528}).png().toBuffer()))
  store.upsertPages(101,[1,2].map(n=>({...source(n),width:800,height:1528})))
  sourcePages.original=async(_,n)=>originals[n-1]
  db.prepare("INSERT INTO gpt_jobs(id,chapter_id,status,total_pages) VALUES(?,101,'review',2)").run(id)
  const rows=store.listPages(101)
  for(const row of rows){
    const n=row.position,other=3-n,file=n+'.png'
    writeFileSync(path.join(dir,file),originals[n-1])
    store.updatePage(101,n,{original_path:file})
    const script:Lettering={position:n,kind:n===1?'letter':'art',lines:n===1?['下緣・請等一下！']:[],effects:[],
      previousCut:n===1?'none':'continuation',nextCut:n===1?'owner':'none',
      aligned:[{other,owner:1,clean:true,source:identity(rows[other-1])}]}
    db.prepare('INSERT INTO gpt_scripts VALUES(101,?,?,?)').run(n,identity(row),JSON.stringify(script))
    db.prepare('INSERT INTO gpt_problems VALUES(?,?,?)').run(id,n,'跨圖原文尚未清除，已保留譯稿。')
  }
  if(scenario==='stale')db.exec("UPDATE gpt_scripts SET content=json_set(content,'$.aligned[0].source','stale') WHERE position=1")
  if(scenario==='failure')db.exec("CREATE TRIGGER abort_second BEFORE INSERT ON gpt_pages WHEN NEW.position=2 BEGIN SELECT RAISE(ABORT,'busy'); END")
  const scripts=()=>db.prepare('SELECT content FROM gpt_scripts WHERE chapter_id=101 ORDER BY position').all()
  const before=scripts()
  batch.retryPage(id,2)
  await batch.idle()
  assert.equal(db.prepare('SELECT COUNT(*) n FROM gpt_requests').get()?.n,0)
  assert.deepEqual(scripts(),before)
  for(const n of [1,2])assert.ok(readFileSync(path.join(dir,n+'.png')).equals(originals[n-1]))
  const job=db.prepare('SELECT status,current_page FROM gpt_jobs WHERE id=?').get(id)!
  assert.equal(job.status,blocked?'review':'completed')
  assert.equal(job.current_page,blocked?0:2)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM gpt_problems WHERE job_id=?').get(id)?.n,blocked?2:0)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM gpt_pages').get()?.n,blocked?0:2)
  if(blocked){
    for(const n of [1,2])assert.equal(existsSync(path.join(dir,'premium-books','101',id+'-'+n+'.png')),false)
    return
  }
  const files=[1,2].map(n=>batch.file(101,n,id))
  assert.ok(files[0]&&files[1])
  const pixels=await Promise.all(files.map(file=>pagePixels(path.join(dir,file!))))
  const ink=(data:Buffer,top:number)=>{
    let count=0
    for(let y=top;y<top+92;y++)for(let x=265;x<536;x++)if(data[(y*800+x)*4+1]<200)count++
    return count
  }
  assert.ok(ink(pixels[0],1436)>200)
  assert.equal(ink(pixels[1],0),0)
})
