import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import express from 'express'
import sharp from 'sharp'
import { MacRelay, searchResult } from './mac-relay.js'
import { type ComicSource, verificationMessage } from './comix.js'
import type { Store } from './db.js'
import { browsePath } from './catalog.js'

const book={title:'範例',page:1,total:1,links:[{href:'/title/ab-sample/45-chapter-0',group:'範例組'}]}
const chapter={id:45,url:book.links[0].href}
const cover='https://comix.li/images/covers/00/01/000123456789abcd@280.jpg'
const withCovers={'X-Transcomic-Covers':'1'}
const device=randomUUID()
const headers={'Sec-Fetch-Site':'same-origin','X-Transcomic-Scope':'A','X-Transcomic-Device':device}
function fixture(t:TestContext,verificationState?:ComicSource['verificationState']){
  let calls=0
  const other={verificationState,async book(){calls++;throw Error('未配對')},
    async downloadSource(){calls++;throw Error('伺服器封面')},async close(){}} as unknown as ComicSource
  const relay=new MacRelay(other,{getChapter:()=>undefined} as unknown as Store,()=>undefined)
  const app=express()
  let requests=0
  app.use(express.json())
  app.use((req,res,next)=>{requests++;res.locals.accountId=req.get('owner')||'A';relay.run(res.locals.accountId,next)})
  app.use(relay.router(req=>!req.get('guest')))
  const server=app.listen(0,'127.0.0.1')
  t.after(async()=>{relay.stop();server.closeAllConnections();server.close()})
  const ready=once(server,'listening')
  async function post(path:string,body?:unknown,more:Record<string,string>={}){
    await ready
    const address=server.address()
    assert.ok(address&&typeof address!=='string')
    return fetch('http://127.0.0.1:'+address.port+'/'+path,{
      method:'POST',headers:{...headers,...more,'Content-Type':Buffer.isBuffer(body)?'application/octet-stream':'application/json'},
      body:Buffer.isBuffer(body)?body:JSON.stringify(body)})
  }
  const run=<T>(fn:()=>T)=>relay.run('A',fn)
  const poll=async()=>{const res=await post('poll');assert.equal(res.status,200);return res.json()}
  return {relay,post,run,poll,calls:()=>calls,requests:()=>requests}
}

test('Mac only dispatches scoped same-origin admin jobs once and rejects duplicate devices',async t=>{
  const {relay,post,run,poll,calls}=fixture(t)
  for(const extra of [{'Sec-Fetch-Site':'cross-site'},{guest:'true'},{'X-Transcomic-Scope':'B'},{'X-Transcomic-Device':'wrong'}])
    assert.equal((await post('poll',undefined,extra)).status,403)
  assert.deepEqual(await poll(),{connected:true})
  assert.equal((await post('poll',undefined,{'X-Transcomic-Device':randomUUID()})).status,409)
  await assert.rejects(relay.run('B',()=>relay.book('ab')),/未配對/)
  assert.equal(calls(),1)
  const reading=run(()=>relay.book('ab'))
  const job=await poll()
  assert.deepEqual(job.task,{op:'book',hid:'ab',page:1,query:''})
  const path='reply/'+job.id
  assert.equal((await post(path,{data:book},{owner:'B','X-Transcomic-Scope':'B'})).status,410)
  assert.equal((await post(path,{data:book})).status,204)
  const result=await reading
  assert.equal(result.series.contentRating,'unknown')
  assert.equal(result.chapters[0].number,0)
  assert.equal((await post(path,{data:book})).status,410)
  const pending=assert.rejects(run(()=>relay.book('ab')),/無法連接/)
  assert.equal((await post('disconnect')).status,204)
  await pending
  assert.equal(calls(),1)
  assert.deepEqual(await poll(),{connected:true})
})
test('a stale verification button never raises the server browser or accepts a different connection',async t=>{
  const focus:boolean[]=[]
  const waiting=Promise.withResolvers<{pending:boolean;completed:boolean}>()
  const {relay,post,run,poll}=fixture(t,async value=>{focus.push(value);return waiting.promise})
  const checking=run(()=>relay.verificationState(false))
  await poll()
  waiting.resolve({pending:false,completed:true})
  assert.deepEqual(await checking,{pending:true})
  const mac=run(()=>relay.verificationState(true))
  assert.equal((await poll()).task.focus,true)
  await post('disconnect')
  assert.deepEqual(await mac,{pending:true})
  assert.deepEqual(await run(()=>relay.verificationState(true)),{pending:true})
  assert.deepEqual(focus,[false,false])
  assert.deepEqual(await run(()=>relay.verificationState(false)),{pending:false,completed:true})
})
test('Mac validates visible search, chapter, dimensions, binary image and verification',async t=>{
  const {relay,post,run,poll,calls}=fixture(t)
  await poll()
  async function send(body:unknown){
    const job=await poll()
    assert.equal((await post('reply/'+job.id,body)).status,204)
    return job.task
  }
  const search=run(()=>relay.search('a 夏'))
  assert.equal((await send({data:{items:[{hid:'ab',title:'範例'}],selectedRatings:['safe','suggestive'],
    meta:{page:1,total:1,lastPage:1,hasNext:false}}})).path,browsePath('a 夏',1))
  assert.equal((await search).items[0].contentRating,undefined)
  const badTitle=assert.rejects(run(()=>relay.book('ab')),/章節資料/)
  await send({data:{...book,links:[{href:'/title/zz-sample/45-chapter-0'}]}})
  await badTitle
  const pages=run(()=>relay.getChapterPages(chapter))
  await send({data:{sizes:[[30,50]]}})
  assert.deepEqual(await pages,[{width:30,height:50,scramble:false,url:'https://comix.li'+chapter.url+'#page=1'}])
  const badSize=assert.rejects(run(()=>relay.getChapterPages(chapter)),/完整讀取/)
  await send({data:{sizes:[[8192,32768]]}})
  await badSize
  const img=run(()=>relay.downloadSource('',{chapterUrl:chapter.url,pagePosition:1}))
  const png=await sharp({create:{width:30,height:50,channels:3,background:'white'}}).png().toBuffer()
  await send(png)
  assert.deepEqual(await img,{body:png,contentType:'image/png'})
  const bad=assert.rejects(run(()=>relay.downloadSource('',{chapterUrl:chapter.url,pagePosition:1})),/完整讀取/)
  await send(Buffer.from('html'))
  await bad
  const verifying=assert.rejects(run(()=>relay.book('ab')),{message:verificationMessage})
  await send({error:'verification'})
  await verifying
  const state=run(()=>relay.verificationState(true))
  assert.equal((await send({data:{pending:true,private:'test'}})).focus,true)
  assert.deepEqual(await state,{pending:true,mac:true})
  const denied=assert.rejects(run(()=>relay.book('ab')),/上限/)
  await send({error:'rate'})
  await denied
  await post('disconnect')
  await assert.rejects(run(()=>relay.book('ab')),/上限/)
  await poll()
  await assert.rejects(run(()=>relay.book('ab')),/上限/)
  assert.equal(calls(),0)
})
test('Mac batches only requested pages of one chapter, with four slots and v1 compatibility',async t=>{
  const {relay,post,run,poll}=fixture(t)
  await poll()
  const batch=async()=>await (await post('poll',undefined,{'X-Transcomic-Batch':'1'})).json()
  const reads=run(()=>Promise.all([1,2,3,4,5,6].map(pagePosition=>
    relay.downloadSource('',{chapterUrl:pagePosition===3?'/title/ab-other/71-chapter-2':chapter.url,pagePosition}))))
  const first=await poll()
  assert.equal(first.task.position,1)
  assert.equal(first.others,undefined)
  const next=await batch()
  const jobs=[first,next,...next.others]
  assert.deepEqual(jobs.map(j=>j.task.position),[1,2,4,5])
  const png=await sharp({create:{width:13,height:9,channels:3,background:'white'}}).png().toBuffer()
  const reply=async(id:string)=>assert.equal((await post('reply/'+id,png)).status,204)
  const waiting=batch()
  await reply(jobs[3].id)
  const third=await waiting
  assert.equal(third.task.position,3)
  assert.equal(third.others,undefined)
  await Promise.all([...jobs.slice(0,3),third].map(j=>reply(j.id)))
  const last=await batch()
  assert.equal(last.task.position,6)
  await reply(last.id)
  assert.equal((await reads).length,6)
})

test('an idle batch poll collects separately arriving neighbours and only the newest poll claims them',async t=>{
  const {relay,post,run,poll,requests}=fixture(t)
  await poll()
  const batch=async()=>await (await post('poll',undefined,{'X-Transcomic-Batch':'1'})).json()
  const start=(pagePosition:number)=>run(()=>relay.downloadSource('',{chapterUrl:chapter.url,pagePosition}))
  const stale=batch()
  for(let i=0;requests()<2&&i<100;i++)await new Promise(r=>setTimeout(r,2))
  const a=start(8)
  const recent=batch()
  assert.deepEqual(await stale,{})
  await new Promise(r=>setTimeout(r,6))
  const b=start(9)
  const first=await recent
  assert.deepEqual([first.task.position,...first.others.map((j:typeof first)=>j.task.position)],[8,9])
  const png=await sharp({create:{width:13,height:9,channels:3,background:'white'}}).png().toBuffer()
  for(const job of [first,...first.others])assert.equal((await post('reply/'+job.id,png)).status,204)
  await Promise.all([a,b])
})

test('one stale long poll is superseded, not a disconnect, and a reply does not waste an idle poll',async t=>{
  const {relay,post,run,poll,requests}=fixture(t)
  await poll()
  const reading=run(()=>relay.book('ab'))
  const job=await poll()
  const waitFor=async(n:number)=>{
    for(let turn=0;turn<100&&requests()<n;turn++)await new Promise(r=>setTimeout(r,5))
    assert.equal(requests(),n)
  }
  const stale=poll()
  await waitFor(3)
  const fresh=poll()
  await waitFor(4)
  assert.deepEqual(await stale,{})
  await post('reply/'+job.id,{data:book})
  await reading
  const next=run(()=>relay.book('ab'))
  const current=await fresh
  assert.ok(current.id&&current.id!==job.id)
  await post('reply/'+current.id,{data:book})
  await next
})

test('a stalled page yields to its neighbour and gets one remaining-budget attempt',async t=>{
  const {relay,post,run,poll}=fixture(t)
  await poll()
  const next=async()=>await (await post('poll',undefined,{'X-Transcomic-Batch':'1'})).json()
  const reads=run(()=>Promise.allSettled([4,5].map(pagePosition=>relay.downloadSource('',{chapterUrl:chapter.url,pagePosition}))))
  const a=await next(),b=a.others[0]
  assert.ok(a.ttl>0&&a.ttl<b.ttl&&b.ttl<21_000)
  await post('reply/'+a.id,{error:'timeout'})
  const retry=await next()
  assert.notEqual(retry.id,a.id)
  assert.deepEqual(retry.task,a.task)
  await post('reply/'+retry.id,{error:'timeout'})
  const image=await sharp({create:{width:12,height:8,channels:3,background:'white'}}).png().toBuffer()
  await post('reply/'+b.id,image)
  const results=await reads
  assert.deepEqual(results.map(r=>r.status),['rejected','fulfilled'])
  assert.ok(results[0].status==='rejected'&&results[0].reason.name==='TimeoutError')
  assert.match(results[0].reason.message,/逾時/)
  assert.equal((await post('reply/'+a.id,image)).status,410)
})

test('only dispatched paired translation pages can finish uploading after the reader deadline',async t=>{
  const {relay,run,poll,post,calls}=fixture(t)
  const image=await sharp({create:{width:12,height:8,channels:3,background:'white'}}).png().toBuffer()
  await poll()
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()})
  const read=(pagePosition:number)=>relay.downloadSource('',{chapterUrl:chapter.url,pagePosition})
  const reads=run(()=>Promise.allSettled([read(1),relay.paired(()=>read(2)),relay.paired(()=>read(3))]))
  const reader=await poll(),background=await poll()
  assert.equal(reader.task.position,1)
  assert.equal(background.task.position,2)
  assert.equal(background.ttl,reader.ttl)
  assert.equal(reader.uploadTtl,undefined)
  assert.equal(background.uploadTtl,44_200)
  t.mock.timers.tick(25_000)
  assert.equal((await post('reply/'+reader.id,image)).status,410)
  assert.equal((await post('reply/'+background.id,image)).status,204)
  const result=await reads
  assert.deepEqual(result.map(r=>r.status),['rejected','fulfilled','rejected'])
  assert.ok(result[1].status==='fulfilled'&&result[1].value.body.equals(image))
  assert.equal(calls(),0)
})

test('the upload window follows each paired job in a mixed burst without increasing its read deadline',async t=>{
  const {relay,run,poll,post}=fixture(t)
  await poll()
  const read=(pagePosition:number)=>relay.downloadSource('',{chapterUrl:chapter.url,pagePosition})
  const reads=run(()=>Promise.allSettled([relay.paired(()=>read(1)),read(2),relay.paired(()=>read(3)),read(4)]))
  const job=await (await post('poll',undefined,{'X-Transcomic-Batch':'1'})).json()
  const burst=[job,...job.others]
  assert.deepEqual(burst.map(j=>j.ttl),[5500,9000,12500,16000])
  assert.deepEqual(burst.map(j=>j.uploadTtl!==undefined),[true,false,true,false])
  for(const j of [job,job.others[1]])assert.ok(j.uploadTtl>24_000&&j.uploadTtl<=44_200)
  await post('disconnect')
  await reads
})

test('late Mac timeout reports never grant another read or bypass the upload limit',async t=>{
  const {relay,run,poll,post,calls}=fixture(t)
  await poll()
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()})
  const reads=run(()=>relay.paired(()=>Promise.allSettled([4,5].map(pagePosition=>
    relay.downloadSource('',{chapterUrl:chapter.url,pagePosition})))))
  const a=await poll(),b=await poll()
  t.mock.timers.tick(25_000)
  assert.equal((await post('reply/'+a.id,{error:'timeout'})).status,204)
  t.mock.timers.tick(20_001)
  assert.equal((await post('reply/'+b.id,{error:'timeout'})).status,410)
  for(const r of await reads)assert.ok(r.status==='rejected'&&r.reason.name==='TimeoutError')
  assert.equal(calls(),0)
})

test('verification stops all outstanding pages without a timeout retry or a fallback',async t=>{
  const {relay,post,run,poll,calls}=fixture(t)
  await poll()
  const reads=run(()=>Promise.allSettled([4,5].map(pagePosition=>relay.downloadSource('',{chapterUrl:chapter.url,pagePosition}))))
  const a=await poll(),b=await poll()
  await post('reply/'+a.id,{error:'verification'})
  assert.equal((await post('reply/'+b.id,{error:'timeout'})).status,410)
  for(const r of await reads)assert.ok(r.status==='rejected'&&r.reason.message===verificationMessage)
  assert.equal(calls(),0)
})

test('only the paired Mac advertising cover support receives exact Comix cover paths',async t=>{
  const {run,post,relay,calls}=fixture(t)
  const next=async()=>await (await post('poll',undefined,withCovers)).json()
  assert.deepEqual(await next(),{connected:true})
  await assert.rejects(relay.run('B',()=>relay.downloadSource(cover)),/伺服器封面/)
  assert.equal(calls(),1)
  for(const bad of [cover+'?',cover+'#',cover+'?x',cover+'#x',cover.replace('comix.li','other.invalid'),cover.replace('/images/', '/x/../images/')])
    await assert.rejects(run(()=>relay.downloadSource(bad)),/完整讀取/)
  const image=run(()=>relay.downloadSource(cover.replace('comix.li','comix.ws')))
  const job=await next()
  assert.deepEqual(job.task,{op:'cover',url:cover})
  const png=await sharp({create:{width:20,height:30,channels:3,background:'green'}}).png().toBuffer()
  await post('reply/'+job.id,png)
  assert.deepEqual(await image,{body:png,contentType:'image/png'})
  const invalid=assert.rejects(run(()=>relay.downloadSource(cover)),/完整讀取/)
  await post('reply/'+(await next()).id,{data:{image:'pretend'}})
  await invalid
  const a=assert.rejects(run(()=>relay.downloadSource(cover)),/驗證/)
  const b=assert.rejects(run(()=>relay.downloadSource(cover)),/驗證/)
  await post('reply/'+(await next()).id,{error:'verification'})
  await Promise.all([a,b])
  assert.equal(calls(),1)
})

test('a rejected cover pauses cover reads, leaves the chapter alone and never retries on the server',async t=>{
  const {run,post,relay,calls}=fixture(t)
  const next=async()=>await (await post('poll',undefined,withCovers)).json()
  await next()
  const first=assert.rejects(run(()=>relay.downloadSource(cover)),/403/)
  const coverJob=await next()
  const second=assert.rejects(run(()=>relay.downloadSource(cover)),/403/)
  const reading=run(()=>relay.getChapterPages(chapter))
  const manifest=await next()
  assert.equal(manifest.task.op,'pages')
  await post('reply/'+coverJob.id,{error:'denied'})
  await Promise.all([first,second])
  await post('reply/'+manifest.id,{data:{sizes:[[20,30]]}})
  assert.equal((await reading).length,1)
  await assert.rejects(run(()=>relay.downloadSource(cover)),/403/)
  assert.equal(calls(),0)
})

test('older Mac clients never receive cover jobs they cannot read',async t=>{
  const {run,poll,relay,calls}=fixture(t)
  await poll()
  await assert.rejects(run(()=>relay.downloadSource(cover)),/伺服器封面/)
  assert.equal(calls(),1)
})

test('a slow table of contents is distinguished from malformed data or a disconnected Mac',async t=>{
  const {relay,post,run,poll}=fixture(t)
  await poll()
  const read=assert.rejects(run(()=>relay.getChapterPages(chapter)),{name:'TimeoutError'})
  await post('reply/'+(await poll()).id,{error:'timeout'})
  await read
  assert.equal(run(()=>relay.connected()),true)
})

test('paired reads wait for the same Mac after a disconnect without switching the data source',async t=>{
  const {relay,run,calls}=fixture(t)
  await assert.rejects(run(()=>relay.paired(()=>relay.book('ab'))),/無法連接這部 Mac/)
  assert.equal(calls(),0)
  await assert.rejects(run(()=>relay.book('ab')),/未配對/)
  assert.equal(calls(),1)
})

test('Mac never substitutes a rating, page or total from an inconsistent search',()=>{
  const valid={items:[{hid:'ab',title:'範例'}],selectedRatings:['safe'],meta:{page:1,total:1,lastPage:1,hasNext:false}}
  const filters={content_rating:'safe'}
  assert.equal(searchResult(valid,1,filters).items[0].contentRating,'safe')
  assert.throws(()=>searchResult(valid,2,filters))
  assert.throws(()=>searchResult(valid,1,{}))
  assert.throws(()=>searchResult({...valid,items:[]},1,filters))
  assert.throws(()=>searchResult({...valid,items:[{...valid.items[0],contentRating:'erotica'}]},1,filters))
})
