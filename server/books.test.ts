import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { Store } from './db.js'
import { Books } from './books.js'
import { allRatings, baseRatings } from './filters.js'
import { ChineseBooks } from './chinese-books.js'
import { LibraryMedia } from './media.js'
import { parseChapter, type BookPage } from './catalog.js'
import { SourcePause, type ComicSource } from './comix.js'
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

test('the first grouped import reindexes legacy pages but keeps their chapter data',t=>{
  const {books}=setup(t)
  for(const n of [1,2,3])books.record(makePage(n))
  assert.equal(books.info(series.hid)?.complete,true)
  const page=(n:number)=>{
    const data=makePage(n)
    data.chapters[0].group='Harbour'
    return books.record(data,'',true)
  }
  const first=page(1)
  assert.equal(first.nextPage,2)
  assert.equal(first.editions.length,3)
  assert.equal(first.complete,false)
  assert.equal(page(2).nextPage,3)
  const last=page(3)
  assert.equal(last.imported,true)
  assert.equal(last.complete,true)
  assert.ok(last.editions.every(c=>c.group==='Harbour'))
})

test('job sources follow the exact saved edition and only decorate the given account rows',t=>{
  const {books}=setup(t)
  const data=makePage(1,2)
  const poster={large:'https://comix.li/images/covers/a.jpg',medium:'https://comix.li/images/covers/m.jpg'}
  data.series={...series,poster}
  data.chapters[0].group='Harbour'
  data.chapters.push(parseChapter(series.hid,{href:'/title/ab12-harbour/202-chapter-3',group:'Moon'})!)
  books.record(data)
  const job={series_hid:series.hid,chapter_id:202,id:'shared-202'}
  assert.deepEqual(books.withJobDetails([]),[])
  assert.deepEqual(books.withJobDetails([job]),[{...job,group:'Moon',poster_url:poster.large,poster_medium:poster.medium}])
  const rows=books.withJobDetails([job,{...job,chapter_id:201},{...job,series_hid:'other'},{...job,chapter_id:203}])
  assert.equal(rows[2].poster_url,undefined)
  assert.deepEqual(rows.map(j=>j.group),['Moon','Harbour',undefined,undefined])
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
const expanded = {content_rating:allRatings}
const standard = {content_rating:baseRatings}
const dotTitle = {...series,hid:'dot1234567890abcdef1234',url:'https://mangadot.net/manga/41',contentRating:'erotica'}
function dotBooks(t:TestContext,overrides:Partial<ComicSource>) {
  const {root,store,books}=setup(t,overrides)
  return {store,root,books:new Books(store,books.source,root,{
    name:'mangadot',
    titleUrl:hid=>hid===dotTitle.hid?dotTitle.url:undefined,
    validate:items=>items.forEach(item=>assert.equal(item.hid,dotTitle.hid)),
    validChapter:()=>false,
  })}
}
test('rating selections isolate concurrent shelves, previews, search snapshots and stale fallbacks',async t=>{
  let now=Date.now(),offline=false,shelves=0,searches=0
  t.mock.method(Date,'now',()=>now)
  const {books,root}=dotBooks(t,{
    discover:async filters=>{
      if(offline)throw Error('offline')
      shelves++
      return {trending:filters?.content_rating===allRatings?[dotTitle]:[],updates:[],newTitles:[]}
    },
    search:async(_q,page=1,filters)=>{
      if(offline)throw Error('offline')
      searches++
      return {items:filters?.content_rating===allRatings?[{...dotTitle,title:'Search title'}]:[],meta:{page}}
    },
  })
  const [all,base,implicit]=await Promise.all([books.discover(false,expanded),books.discover(false,standard),books.discover()])
  assert.equal(shelves,2)
  assert.deepEqual(all.trending,[dotTitle])
  assert.deepEqual(base.trending,[])
  assert.deepEqual(base,implicit)
  const file=path.join(root,'catalog-v2/mangadot/discover.json')
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')).trending,[])
  assert.equal(books.preview(dotTitle.hid,'',1,expanded)?.title,dotTitle.title)
  assert.equal(books.preview(dotTitle.hid,'',1,{}),undefined)
  await Promise.all([books.search('',1,false,expanded),books.search('',1),books.search('',1,false,standard)])
  assert.equal(searches,2)
  assert.equal(books.preview(dotTitle.hid,'',1,expanded)?.title,'Search title')
  assert.equal(books.preview(dotTitle.hid,'',2,expanded),undefined)
  assert.equal(books.preview(dotTitle.hid,'',1,standard),undefined)
  now+=16*60_000
  offline=true
  const shelf=books.snapshot('discover',expanded)
  assert.ok(shelf&&'trending' in shelf&&shelf.trending[0].hid===dotTitle.hid)
  const saved=books.snapshot({query:'',page:1},expanded)
  assert.ok(saved&&'items' in saved&&saved.items[0].hid===dotTitle.hid)
  assert.equal(books.snapshot({query:'',page:1},standard),undefined)
  assert.deepEqual((await books.discover()).trending,[])
  assert.deepEqual((await books.discover(false,expanded)).trending,[dotTitle])
  assert.deepEqual((await books.search('海港',1,false,expanded)).items,[dotTitle])
  await assert.rejects(books.search('海港',1,false,standard),/offline/)
  fs.writeFileSync(file,JSON.stringify(all))
  assert.equal(books.snapshot('discover'),undefined)
  await assert.rejects(books.discover(),/offline/)
})
test('restricted detail requests cannot join broader requests, read excluded books or revoke the other selection',async t=>{
  const requests:string[]=[]
  const {books,store,root}=dotBooks(t,{
    book:async(_hid,_page,_query,filters)=>{
      requests.push(filters?.content_rating??baseRatings)
      return {...makePage(1,1),series:dotTitle,chapters:[]}
    },
    search:async()=>{throw Error('offline')},
  })
  const hid=dotTitle.hid
  await Promise.all([
    books.load(hid,1,'',false,expanded),
    assert.rejects(books.load(hid),/分級/),
  ])
  assert.deepEqual(requests,[allRatings,baseRatings])
  assert.equal(books.info(hid,standard),undefined)
  assert.equal(books.info(hid,expanded)?.details.hid,hid)
  await assert.rejects(books.load(hid,1,'',true,standard),/分級/)
  await assert.rejects(books.load(hid),/分級/)
  assert.equal((await books.load(hid,1,'',false,expanded)).series.hid,hid)
  assert.equal(requests.length,2)
  new Books(store,books.source,root).record({...makePage(1),series:{...series,contentRating:'erotica'}})
  const local=await books.search('Harb',1,false,expanded)
  assert.deepEqual(local.items.map(item=>[item.hid,item.contentRating]),[[hid,'erotica']])
  await assert.rejects(books.search('Harb',1),/offline/)
  await assert.rejects(books.search('Harb',1,false,{...expanded,sort:'title:asc'}),/offline/)
})
test('unrated legacy entries from external catalogues require a new rating before use',async t=>{
  let calls=0
  const {books,store}=dotBooks(t,{
    book:async()=>{
      calls++
      return {...makePage(1,1),series:{...dotTitle,contentRating:'safe'},chapters:[]}
    },
    search:async()=>{throw Error('offline')},
  })
  store.upsertSeries(dotTitle)
  assert.equal(books.info(dotTitle.hid,expanded),undefined)
  await assert.rejects(books.search('Harbour',1,false,expanded),/offline/)
  assert.equal((await books.load(dotTitle.hid)).details.contentRating,'safe')
  assert.equal(calls,1)
})
test('cached lists advertise only transient failures and never persist the retry delay',async t=>{
  let now=Date.now(),failure:Error|undefined
  t.mock.method(Date,'now',()=>now)
  const {books}=setup(t,{
    discover:async()=>{if(failure)throw failure;return {trending:[series],updates:[],newTitles:[]}},
    search:async()=>{if(failure)throw failure;return {items:[series],meta:{page:1}}},
  })
  await books.discover()
  await books.results('Harbour',1)
  now+=16*60_000
  for(const [error,delay] of [
    [Object.assign(Error('slow upstream'),{name:'TimeoutError'}),5],
    [Object.assign(Error('unavailable'),{status:503}),5],
    [Error('Comix 暫時未能完成載入，請稍後再試'),5],
    [new SourcePause('Comix 請求次數已達上限，請稍後再試。',now+24_001),25],
    [new SourcePause('Comix 暫時拒絕連線（403）',now+60_000),undefined],
    [new SourcePause('已暫停來源存取',0),undefined],
    [Error('Comix 需要人機驗證。'),undefined],
    [Error('Comix 搜尋頁碼不符，請重試。'),undefined],
  ] as const){
    failure=error
    const lists=[await books.discover(),await books.results('Harbour',1),await books.results('海港',1)]
    for(const list of lists){
      assert.equal(list.cached,true)
      assert.equal(list.retryAfter,delay,error.message)
      assert.equal(('trending' in list?list.trending:list.items)[0]?.hid,series.hid)
    }
  }
  const snapshot=await books.results('Harbour',1,false,true)
  assert.equal(snapshot.stale,true)
  assert.equal(snapshot.retryAfter,undefined)
  failure=undefined
  for(const result of [await books.discover(),await books.results('Harbour',1)]){
    assert.equal(result.cached,undefined)
    assert.equal(result.retryAfter,undefined)
    assert.equal(result.updated,now)
  }
})

test('a split search uses the longer cooldown, respects refusals and reuses healthy pages',async t=>{
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const failures=new Map<number,Error>(),calls:number[]=[]
  const {books}=setup(t,{search:async(_query,n=1)=>{
    calls.push(n)
    if(failures.has(n))throw failures.get(n)
    return {items:Array.from({length:28},(_,i)=>({...series,hid:'h'+n+'b'+i})),meta:{page:n,total:56}}
  }})
  const grid=()=>books.results('Harbour',2)
  await grid()
  now+=16*60_000
  failures.set(1,new Error('HTTP 503'))
  failures.set(2,new SourcePause('Comix 請求次數已達上限。',now+90_000))
  assert.equal((await grid()).retryAfter,90)
  failures.set(1,new Error('Comix 需要人機驗證。'))
  assert.equal((await grid()).retryAfter,undefined)
  failures.delete(1)
  assert.equal((await grid()).retryAfter,90)
  calls.length=0
  now+=90_000
  failures.clear()
  const recovered=await grid()
  assert.equal(recovered.items.length,24)
  assert.equal(recovered.cached,undefined)
  assert.deepEqual(calls,[2])
})
test('a valid local import wins even if the outstanding source request fails or returns a different page',async t=>{
  const image=await sharp({create:{width:60,height:90,channels:3,background:'white'}}).webp().toBuffer()
  const other=await sharp({create:{width:60,height:90,channels:3,background:'red'}}).webp().toBuffer()
  const {store,root,books,media}=setup(t,{downloadSource:async(_,opts)=>{
    const n=opts!.pagePosition!
    const file='imported-'+n+'.webp'
    fs.writeFileSync(path.join(root,file),image)
    store.updatePage(201,n,{original_path:file})
    if(n===1)throw Error('temporary outage')
    return {body:other,contentType:'image/webp'}
  }})
  books.record(makePage(1))
  store.upsertPages(201,[1,2].map(n=>({width:60,height:90,url:'https://comix.ws/title/ab12/201-chapter-3#page='+n})))
  for(const n of [1,2]){
    assert.deepEqual(await media.original(201,n),image)
    assert.equal(store.getPage(201,n)?.original_path,'imported-'+n+'.webp')
  }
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

const catalogueOptions={key:'test',until:'period',end:Infinity,limit:null,edits:0,imageKey:'test'}
test('filters split search pages but a shared work only needs one translation',async t=>{
  const calls:string[]=[],translated:string[]=[]
  const all=Array.from({length:80},(_,i)=>({...series,hid:'b'+i,title:'Harbour '+i}))
  const {books,store}=setup(t,{search:async(q,n=1,f={})=>{
    calls.push(q+'-'+f.types+'-'+n)
    const hits=f.types==='manga'?all.slice(0,54):all.slice(26)
    return {items:hits.slice((n-1)*28,n*28),meta:{total:hits.length,page:n,lastPage:2}}
  }})
  const c=new ChineseBooks(store,catalogueOptions,async tasks=>{
    translated.push(...tasks.map(t=>t.hid))
    return {books:tasks.map(t=>({title:'海港'+t.hid,synopsis:''})),input:2,output:3}
  })
  const a={types:'manga',genres_in:'7,6'},b={types:'manhwa'}
  const run=(f:typeof b)=>books.results('C',1,false,false,f)
  const [first,second,same]=await Promise.all([run(a),run(b),run({...a,genres_in:'6,7'})])
  assert.deepEqual(first.items,same.items)
  assert.equal(second.items[0].hid,'b26')
  c.pretranslate('C',first,books,a)
  c.pretranslate('C',second,books,b)
  await c.idle()
  assert.deepEqual(calls.sort(),['C-manga-1','C-manga-2','C-manhwa-1','C-manhwa-2'])
  assert.equal(translated.length,80)
  assert.equal(new Set(translated).size,80)
  assert.deepEqual((await books.results('C',2,false,false,a)).items,all.slice(24,48))
  assert.deepEqual((await books.results('C',2,false,false,b)).items,all.slice(50,74))
  assert.equal(calls.length,4)
})

test('a filtered result opens its saved synopsis across a page boundary, without making up a book or calling the source again',async t=>{
  let calls=0
  const titles=Array.from({length:63},(_,i)=>({...series,hid:'b'+i,title:'Harbour '+i,synopsis:'A traveller at night.'}))
  const {books,store}=setup(t,{search:async(_q,n=1)=>{
    calls++
    return {items:titles.slice((n-1)*28,n*28),meta:{total:63,page:n,lastPage:3}}
  },book:async()=>{throw Error('Comix 暫時拒絕連線（403）')}})
  const filters={types:'manhwa',content_rating:'erotica',authors:'51'}
  await books.results('C',2,false,false,filters)
  const c=new ChineseBooks(store,catalogueOptions,async tasks=>({
    books:tasks.map(()=>({title:'海港',synopsis:'旅人在夜裡來到港口。'})),input:3,output:3,
  }))
  c.pretranslate('C',await books.results('C',2,false,false,filters),books,filters)
  await c.idle()
  await assert.rejects(books.load('b28'),/403/)
  assert.equal(books.preview('b23','c',2,filters),undefined)
  assert.equal(books.preview('b24','c',2,filters)?.title,'Harbour 24')
  assert.equal(books.preview('b27','c',2,filters)?.title,'Harbour 27')
  assert.equal(books.preview('b47','c',2,filters)?.title,'Harbour 47')
  assert.equal(books.preview('b48','c',2,filters),undefined)
  const preview=books.preview('b28','C',2,filters)!
  assert.equal(preview.title,'Harbour 28')
  assert.equal(c.card(preview,true).synopsis,'旅人在夜裡來到港口。')
  assert.equal(books.preview('b28','C',2,{}),undefined)
  assert.equal(books.preview('b28','C',1,filters),undefined)
  assert.equal(books.preview('b28','different',2,filters),undefined)
  assert.equal(books.preview('b28','C',0,filters),undefined)
  assert.equal(books.info('b28'),undefined)
  assert.equal(c.pending('b28'),false)
  assert.equal(calls,2)
})

test('category-only browsing translates the visible results without scanning the whole catalogue',async t=>{
  let calls=0,translated=0
  const {books,store}=setup(t,{search:async()=>{
    calls++
    return {items:Array.from({length:28},(_,i)=>({...series,hid:'z'+i})),meta:{page:1,total:5000}}
  }})
  const c=new ChineseBooks(store,catalogueOptions,async tasks=>{
    translated+=tasks.length
    return {books:tasks.map(()=>({title:'海港',synopsis:''})),input:1,output:2}
  })
  const filters={types:'manga'}
  c.pretranslate('',await books.results('',1,false,false,filters),books,filters)
  await c.idle()
  assert.equal(calls,1)
  assert.equal(translated,24)
})

test('the full selection can show the standard shelf during its first refresh without treating it as current',async t=>{
  const title={...dotTitle,contentRating:'safe'}
  const pending=Promise.withResolvers<void>()
  let calls=0
  const {books}=dotBooks(t,{discover:async filters=>{
    calls++
    const all=filters?.content_rating===allRatings
    if(all)await pending.promise
    return {trending:[all?dotTitle:title],updates:[],newTitles:[]}
  }})
  const original=await books.discover(false,standard)
  const loading=books.discover(false,expanded)
  const first=books.snapshot('discover',expanded)
  assert.deepEqual(first,{...original,stale:true})
  assert.equal(books.preview(title.hid,'',1,expanded)?.contentRating,'safe')
  assert.equal(books.snapshot({query:'',page:1},expanded),undefined)
  assert.equal(books.snapshot('discover',{content_rating:'erotica,pornographic'}),undefined)
  assert.equal(books.preview(title.hid,'',1,{content_rating:'erotica'}),undefined)
  pending.resolve()
  assert.deepEqual((await loading).trending,[dotTitle])
  assert.equal(books.snapshot('discover',expanded),undefined)
  assert.equal(books.preview(title.hid,'',1,expanded)?.contentRating,'erotica')
  assert.equal(calls,2)
})

test('a partial shelf must contain validated non-empty shelf rows, never search results',async t=>{
  const {books,root}=dotBooks(t,{discover:async()=>{throw Error('offline')}})
  const file=path.join(root,'catalog-v2/mangadot/discover.json')
  for(const data of [
    {trending:[],updates:[],newTitles:[]},
    {trending:[dotTitle],updates:[],newTitles:[]},
    {items:[],trending:[dotTitle],updates:[],newTitles:[]},
    {items:[{...dotTitle,contentRating:'safe'}]},
  ]){
    fs.writeFileSync(file,JSON.stringify({...data,updated:Date.now()}))
    assert.equal(books.snapshot('discover',expanded),undefined)
    assert.equal(books.preview(dotTitle.hid,'',1,expanded),undefined)
    await assert.rejects(books.discover(false,expanded),/offline/)
  }
})

test('the old standard shelf is a fallback only for the full selection',async t=>{
  let offline=false
  const title = {...dotTitle,contentRating:'safe'}
  const {books}=dotBooks(t,{discover:async()=>{
    if (offline) throw Error('offline')
    return {trending:[title],updates:[],newTitles:[]}
  }})
  const original=await books.discover(false,standard)
  t.mock.method(Date,'now',()=>original.updated+16*60_000)
  offline=true
  assert.deepEqual(books.snapshot('discover',expanded),{...original,stale:true})
  assert.equal(books.snapshot('discover',{content_rating:'safe'}),undefined)
  const saved=await books.discover(false,expanded)
  assert.equal(saved.cached,true)
  assert.deepEqual(saved.trending,[title])
  await assert.rejects(books.discover(false,{content_rating:'erotica'}),/offline/)
})

test('offline results respect selected ratings and never silently discard filters',async t=>{
  let online=true
  const {books,store}=setup(t,{
    search:async()=>{
      if(!online)throw Error('offline')
      return {items:[{...series,contentRating:'erotica'}],meta:{page:1,total:1}}
    },
    book:async()=>({...makePage(1),series:{...series,contentRating:'erotica'}}),
  })
  const f={content_rating:'erotica'}
  await books.load(series.hid,1,'',false,f)
  assert.equal(books.allowsChapter(series.hid,standard),false)
  assert.equal(books.allowsChapter(series.hid,expanded),true)
  await books.search('Harbour',1,false,f)
  online=false
  assert.equal((await books.search('Harbour',1,true,f)).cached,true)
  await assert.rejects(books.search('Harbour',1),/offline/)
  store.upsertSeries({...series,hid:'ac45'})
  assert.deepEqual((await books.search('Harbour',1)).items.map(x=>x.hid),['ac45'])
  await assert.rejects(books.search('Harbour',1,false,{types:'manga'}),/offline/)
})

test('page one alone translates all 12 result screens, including the source overflow, and reuses work across keywords and restarts',async t=>{
  const requests:string[]=[],translated:string[]=[]
  const titles=Array.from({length:267},(_,i)=>({...series,hid:'id'+i,title:'ABC '+i,synopsis:i?'A traveller.':''}))
  const {books,store}=setup(t,{search:async(q,n=1)=>{
    requests.push(q+n)
    const hits=q==='C'?titles:titles.slice(112,124)
    return {items:hits.slice((n-1)*28,n*28),meta:{page:n,total:hits.length,lastPage:Math.ceil(hits.length/28)}}
  }})
  const create=()=>new ChineseBooks(store,catalogueOptions,async tasks=>{
    translated.push(...tasks.map(t=>t.hid))
    return {books:tasks.map(t=>({title:'海港'+t.hid,synopsis:t.synopsis?'旅人。':''})),input:10,output:20}
  })
  const c=create()
  const first=await books.results('C',1)
  assert.equal(first.meta.lastPage,12)
  c.pretranslate('C',first,books)
  c.pretranslate('C',first,books)
  assert.deepEqual(requests,['C1'])
  assert.equal(translated.length,0)
  c.pretranslate('A',await books.results('A',1),books)
  await c.idle()
  assert.deepEqual(requests,['C1','A1',...Array.from({length:9},(_,i)=>'C'+(i+2))])
  assert.deepEqual(translated.slice(0,20),titles.slice(0,20).map(x=>x.hid))
  assert.equal(translated.length,267)
  assert.equal(new Set(translated).size,267)
  const restarted=create()
  const last=await books.results('C',12)
  assert.deepEqual(last.items.map(x=>restarted.card(x).title),['海港id264','海港id265','海港id266'])
  assert.equal(restarted.card(last.items[2],true).synopsis,'旅人。')
  restarted.pretranslate('B',await books.results('B',1),books)
  restarted.pretranslate('C',first,books)
  await restarted.idle()
  assert.equal(translated.length,267)
})
test('overlapping searches, a live poll and a detail view share one pending work, then only a changed synopsis needs translation',async t=>{
  const original={...series,title:'ABC',synopsis:'Moonlight.'}
  const {books,store}=setup(t,{search:async()=>({items:[original],meta:{total:1}})})
  const first=await books.results('C',1)
  const calls:string[][]=[]
  let finish!:()=>void
  const blocked=new Promise<void>(resolve=>{finish=resolve})
  const c=new ChineseBooks(store,catalogueOptions,async tasks=>{
    calls.push(tasks.map(t=>t.existing+'|'+t.synopsis))
    await blocked
    return {books:tasks.map(t=>({title:t.existing||'海港',synopsis:'夜色。'})),input:10,output:20}
  })
  c.pretranslate('C',first,books)
  c.pretranslate('B',await books.results('B',1),books)
  c.card(original,true);c.request([original.hid],true);c.request([original.hid])
  assert.equal(c.poll([original.hid])[0].pending,true)
  finish()
  await c.idle()
  assert.deepEqual(calls,[['|Moonlight.']])
  c.pretranslate('A',{...first,items:[{...original,synopsis:'At night.'}]},books)
  await c.idle()
  assert.deepEqual(calls,[['|Moonlight.'],['海港|At night.']])
})
test('long searches respect backpressure, skip a failed page, and stop at the source access gate',async t=>{
  const fetched:number[]=[],translated:string[]=[]
  const {books,store}=setup(t,{search:async(_q,n=1)=>{
    fetched.push(n)
    if(n===4)throw Error('temporary missing page')
    if(n===22)throw Error('Comix 暫時拒絕連線（403）')
    return {items:Array.from({length:28},(_,i)=>({...series,hid:'x'+n+'b'+i})),meta:{total:700,page:n,lastPage:25}}
  }})
  const first=await books.results('long',1)
  const c=new ChineseBooks(store,catalogueOptions,async tasks=>{
    await new Promise<void>(resolve=>setImmediate(resolve))
    translated.push(...tasks.map(t=>t.hid))
    return {books:tasks.map(()=>({title:'海港',synopsis:''})),input:1,output:2}
  })
  c.pretranslate('long',first,books)
  await c.idle()
  assert.equal(fetched.at(-1),22)
  assert.equal(new Set(translated).size,560)
  assert.equal(translated.length,560)
  assert.equal(c.card({...series,hid:'x21b27'}).title,'海港')
})
test('a catalogue-sized fuzzy search does not crawl hundreds of pages or displace the visible results',async t=>{
  const pages:number[]=[]
  const {books}=setup(t,{search:async(_q,n=1)=>{
    pages.push(n)
    return {items:[series],meta:{page:n,total:17164,lastPage:613}}
  }})
  const visible=await books.results('harbour',1)
  for await(const _ of books.searchPages('harbour',visible.meta.total))assert.fail('unexpected background fetch')
  assert.deepEqual(pages,[1])
  assert.equal(books.preview(series.hid,'harbour',1,{})?.hid,series.hid)
})

test('no background source work after stop, on stale snapshots, expired settings or quota exhaustion',async t=>{
  const fetched:number[]=[]
  const {books,store}=setup(t,{search:async(_q,n=1)=>{
    fetched.push(n)
    return {items:[{...series,hid:'ab'+n}],meta:{page:n,total:100}}
  }})
  const first=await books.results('C',1)
  const disabled=new ChineseBooks(store,{...catalogueOptions,end:0})
  disabled.pretranslate('C',first,books)
  const stopped=new ChineseBooks(store,catalogueOptions)
  stopped.pretranslate('C',{...first,stale:true},books)
  assert.equal(stopped.pending('ab1'),false)
  stopped.pretranslate('C',first,books)
  await stopped.stop()
  const exhausted=new ChineseBooks(store,{...catalogueOptions,limit:0})
  exhausted.pretranslate('C',first,books)
  await exhausted.idle()
  assert.deepEqual(fetched,[1])
  assert.equal(exhausted.pending('ab1'),false)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM catalogue_usage').get()?.n,0)
})

test('track the actual source pages separately from the start shortcut, lookups and other editions',async t=>{
  const pages:number[]=[]
  const firstChapterUrl='/title/ab12-harbour/900-chapter-0'
  const {books,store}=setup(t,{book:async(_hid,page=1,q)=>{
    pages.push(page)
    const numbers=q?[Number(q)]:page===1?[256,255,255]:page===43?[1,0]:[255,254.5,254]
    return {...makePage(page,847),series:{...series,firstChapterUrl},
      chapters:numbers.map((n,i)=>parseChapter(series.hid,{href:'/title/ab12-harbour/'+(page*1000+100+i+(q?90:0))+'-chapter-'+n})!)}
  }})
  const first=await books.load(series.hid)
  assert.deepEqual(first.chapters.map(c=>c.number),[256,255,0])
  assert.deepEqual(first.chapterPages,{1:[256,255]})
  assert.equal(first.lastPage,43)
  const early=await books.load(series.hid,43)
  assert.equal(early.nextPage,2)
  assert.deepEqual(early.chapterPages,{1:[256,255],43:[1,0]})
  assert.deepEqual((await books.load(series.hid,1,'117')).chapterPages,early.chapterPages)
  await books.load(series.hid,43)
  assert.deepEqual(pages,[1,43,1])
  const next=await books.load(series.hid,2)
  assert.deepEqual(next.chapterPages?.[2],[255,254.5,254])
  assert.equal(next.chapters.filter(c=>c.number===255).length,1)
  assert.equal(next.complete,false)
  assert.equal(next.nextPage,3)
  assert.equal(books.info(series.hid)?.chapters.find(c=>c.number===117)?.id,1190)
  assert.equal(store.getChapter(900)?.number,0)
})
test('legacy partial state is rebuilt without deleting pages and changed totals invalidate both ends',async t=>{
  const {books,store}=setup(t)
  books.record(makePage(1))
  books.record(makePage(3))
  store.upsertPages(203,[{width:40,height:40,url:'https://comix.ws/title/ab12/203-chapter-1#page=1'}])
  store.db.prepare("UPDATE book_state SET catalogue=json_remove(catalogue,'$.chapterPages') WHERE hid=?").run(series.hid)
  const legacy=books.info(series.hid)!
  assert.equal(legacy.refreshed,0)
  assert.equal(legacy.nextPage,1)
  assert.equal(legacy.complete,false)
  assert.deepEqual((await books.load(series.hid)).chapterPages,{1:[3]})
  books.record(makePage(3))
  const changed=books.record(makePage(1,52))
  assert.deepEqual(changed.chapterPages,{1:[3]})
  assert.equal(changed.loadedPages,1)
  assert.equal(store.listPages(203).length,1)
})
