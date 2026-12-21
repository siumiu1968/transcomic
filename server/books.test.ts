import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { Store } from './db.js'
import { Books } from './books.js'
import { LibraryMedia } from './media.js'
import { parseChapter, type BookPage } from './catalog.js'
import { type ComicSource } from './comix.js'
import type { SourceSeries } from './types.js'

const series:SourceSeries = { hid:'ab12',title:'Harbour',altTitles:['海港'],url:'/title/ab12',type:'manga',originalLanguage:'en',status:'releasing',poster:{},latestChapter:3 }
function makePage(n:number,total=41):BookPage {
  return {series,page:n,lastPage:Math.ceil(total/20),sourceCount:total,complete:total<=20,
    chapters:[parseChapter(series.hid,{href:'/title/ab12-harbour/'+(200+n)+'-chapter-'+(4-n)})!]}
}
function setup(t:TestContext,overrides:Partial<ComicSource>={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'tc-books-'))
  const store=new Store(root)
  t.after(()=>{store.db.close();fs.rmSync(root,{recursive:true,force:true})})
  const source={book:async (_:string,p=1)=>makePage(p),...overrides} as ComicSource
  return {store,root,books:new Books(store,source,root),media:new LibraryMedia(root,store,source)}
}

test('legacy covers must match a stored series before the connector or cache is used',async t=>{
  const url='https://static.comix.to/1234/i/a/ab/abcdef1234567.jpg'
  const image=await sharp({create:{width:80,height:120,channels:3,background:'white'}}).jpeg().toBuffer()
  let calls=0
  const {store,media}=setup(t,{downloadSource:async raw=>{
    calls++
    assert.equal(raw,url)
    return {body:image,contentType:'image/jpeg'}
  }})
  await assert.rejects(media.cover(url),/網域/)
  store.upsertSeries({...series,poster:{large:url}})
  for (const invalid of [url+'?v=1',url.replace('1234/','9999/'),url.replace('/i/','/other/'),url.replace('.to/', '.to.example/')]) {
    await assert.rejects(media.cover(invalid),/網域/)
  }
  assert.equal(calls,0)
  const result=await media.cover(url)
  assert.equal((await sharp(result).metadata()).format,'webp')
  assert.deepEqual(await media.cover(url),result)
  assert.equal(calls,1)
  store.upsertSeries(series)
  await assert.rejects(media.cover(url),/網域/)
})

test('only a verified complete catalogue permits a whole-series request',async t=>{
  const {books,store}=setup(t)
  const a=await books.load(series.hid)
  assert.equal(a.complete,false)
  assert.equal(a.saved,false)
  assert.equal(store.listSeries().length,0)
  store.setSaved(series.hid,true)
  assert.equal(books.record(makePage(3)).nextPage,2)
  assert.equal(books.record(makePage(2),'2').complete,false)
  const done=await books.load(series.hid,2)
  assert.equal(done.saved,true)
  assert.equal(done.complete,true)
  assert.equal(done.nextPage,null)
  assert.equal(done.chapters.length,3)
  const changed=books.record(makePage(1,42))
  assert.equal(changed.complete,false)
  assert.equal(changed.loadedPages,1)
  store.setSaved(series.hid,false)
  assert.equal(store.listSeries().length,0)
  assert.equal(books.info(series.hid)?.chapters.length,3)
})

test('legacy library entries stay saved, duplicate chapters prefer completed translations',t=>{
  const {store,books}=setup(t)
  store.upsertSeries(series)
  store.upsertChapters(series.hid,makePage(1).chapters)
  store.upsertPages(201,[{width:20,height:60,url:'https://comix.ws/title/ab12/201-chapter-3#page=1'}])
  store.updatePage(201,1,{status:'completed',translation_json:'{"regions":[]}',translated_path:'saved.webp'})
  store.setChapterStatus(201,'completed')
  const other={...makePage(1),chapters:[parseChapter(series.hid,{href:'/title/ab12/403-chapter-3',official:true})!]}
  const b=books.record(other)
  assert.equal(b.saved,true)
  assert.deepEqual(b.chapters.map(c=>c.id),[201])
  assert.equal(b.series.translated_count,1)
})
test('rejects cross-series chapter links, wrong response pages and empty lookups',async t=>{
  const {books,store}=setup(t,{book:async(_hid,_page,q)=>q?{...makePage(1),chapters:[]}:makePage(2)})
  const p=makePage(1)
  p.chapters[0]!.url='/title/wrong/201-chapter-3'
  assert.throws(()=>books.record(p),/不屬於/)
  await assert.rejects(books.load(series.hid),/不同作品或目錄頁/)
  await assert.rejects(books.load(series.hid,1,'99'),/找不到指定章節/)
  assert.equal(store.listSeries().length,0)
})
test('search joins identical concurrent requests and labels offline fallback only',async t=>{
  let calls=0
  const {books}=setup(t,{search:async()=>{if(++calls>1)throw Error('offline');return {items:[series],meta:{page:1}}}})
  const [a,b]=await Promise.all([books.search('Harbour',1),books.search('harbour',1)])
  assert.equal(calls,1)
  assert.deepEqual(a,b)
  assert.equal(a.cached,undefined)
  assert.equal((await books.search('Harbour',1,true)).cached,true)
  await assert.rejects(books.search('Harbour',2),/offline/)
})
test('expired shelves and exact search pages display immediately while one refresh is pending',async t=>{
  let calls=0
  let finish: ()=>void=()=>{}
  const pending=new Promise<void>(done=>{finish=done})
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const {books}=setup(t,{
    discover:async()=>({trending:[series],updates:[],newTitles:[]}),
    search:async()=>{if(++calls>1)await pending;return {items:[series],meta:{page:2}}}
  })
  await books.discover()
  await books.search('Harbour',2)
  assert.equal(books.snapshot('discover'),undefined)
  assert.equal(books.snapshot({query:'Harbour',page:2}),undefined)
  now+=16*60_000
  const first=books.search('Harbour',2)
  const second=books.search('harbour',2)
  assert.equal(books.snapshot('discover')?.stale,true)
  const stored=books.snapshot({query:'HARBOUR',page:2})
  assert.ok(stored?.stale && 'items' in stored && stored.items[0]?.hid===series.hid)
  assert.equal(books.snapshot({query:'Harbour',page:1}),undefined)
  assert.equal(books.snapshot({query:'Harbour II',page:2}),undefined)
  finish()
  await Promise.all([first,second])
  assert.equal(calls,2)
  assert.equal(books.snapshot({query:'Harbour',page:2}),undefined)
})

test('offline matching checks alternate titles without returning unrelated books',async t=>{
  let fail=false
  const {books}=setup(t,{discover:async()=>{if(fail)throw Error('offline');return {trending:[series],updates:[series],newTitles:[]}},search:async()=>{throw Error('offline')}})
  await books.discover()
  fail=true
  assert.equal((await books.discover(true)).cached,true)
  const local=await books.search('海港',1)
  assert.equal(local.cached,true)
  assert.deepEqual(local.items,[series])
  await assert.rejects(books.search('unknown',1),/offline/)
})
test('reader checks page dimensions and can reopen a cached page with no source',async t=>{
  let calls=0
  const image=await sharp({create:{width:60,height:90,channels:3,background:'white'}}).webp().toBuffer()
  const {store,books,media}=setup(t,{downloadSource:async()=>{calls++;return {body:image,contentType:'image/webp'}}})
  books.record(makePage(1))
  const url='https://comix.ws/title/ab12/201-chapter-3#page=1'
  store.upsertPages(201,[{width:100,height:90,url}])
  await assert.rejects(media.original(201,1),/尺寸不符/)
  assert.equal(store.listPages(201)[0]?.original_path,'')
  store.upsertPages(201,[{width:60,height:90,url}])
  assert.equal(await media.preview(201,1),undefined)
  const [left,right]=await Promise.all([media.original(201,1),media.original(201,1)])
  assert.deepEqual(left,right)
  assert.deepEqual(await media.original(201,1),image)
  const [a,b]=await Promise.all([media.preview(201,1),media.preview(201,1)])
  assert.ok(a)
  assert.deepEqual(a,b)
  assert.deepEqual(await media.preview(201,1),b)
  const thumb=await sharp(a).metadata()
  assert.equal(thumb.format,'webp')
  assert.equal(thumb.width,60)
  assert.equal(thumb.height,90)
  assert.equal(await media.preview(201,2),undefined)
  assert.deepEqual(await media.previews(201,[1,2]),{1:a.toString('base64')})
  assert.equal(calls,2)
  await assert.rejects(media.cover('https://example.org/cover.png'),/網域/)
})

test('search jump goes straight to the required source pages and maintains a complete six-column grid',async t=>{
  const seen:number[]=[]
  const titles=Array.from({length:267},(_,i)=>({...series,hid:'id'+i}))
  const {books}=setup(t,{search:async (_q,n=1)=>{
    seen.push(n)
    return {items:titles.slice((n-1)*28,n*28),meta:{total:267,lastPage:10,page:n,hasNext:n<10}}
  }})
  const eighth=await books.results('Harbour',8)
  assert.deepEqual(seen,[7])
  assert.deepEqual(eighth.items,titles.slice(168,192))
  assert.equal(eighth.meta.lastPage,12)
  const last=await books.results('Harbour',12)
  assert.deepEqual(seen,[7,10])
  assert.equal(last.meta.hasNext,false)
  const all=[]
  for(let n=1;n<=12;n++){
    const result=await books.results('Harbour',n)
    assert.equal(result.items.length,n===12?3:24)
    assert.equal(result.meta.hasNext,n<12)
    all.push(...result.items)
  }
  assert.deepEqual(all,titles)
  assert.equal(seen.length,10)
})
