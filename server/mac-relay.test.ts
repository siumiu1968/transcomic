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
const device=randomUUID()
const headers={'Sec-Fetch-Site':'same-origin','X-Transcomic-Scope':'A','X-Transcomic-Device':device}
function fixture(t:TestContext){
  let calls=0
  const other={async book(){calls++;throw Error('未配對')},async close(){}} as unknown as ComicSource
  const relay=new MacRelay(other,{getChapter:()=>undefined} as unknown as Store,()=>undefined)
  const app=express()
  app.use(express.json())
  app.use((req,res,next)=>{res.locals.accountId=req.get('owner')||'A';relay.run(res.locals.accountId,next)})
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
  return {relay,post,run,poll,calls:()=>calls}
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
  assert.deepEqual(await state,{pending:true})
  const denied=assert.rejects(run(()=>relay.book('ab')),/上限/)
  await send({error:'rate'})
  await denied
  await post('disconnect')
  await poll()
  await assert.rejects(run(()=>relay.book('ab')),/上限/)
  assert.equal(calls(),0)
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
