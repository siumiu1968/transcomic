/// <reference types="node" />
import assert from 'node:assert/strict'
import test, {type TestContext} from 'node:test'
import { AccessCheckError, api, ConnectionError, sourcePage, SourceWait } from './api'
import { loadPageImage, readerRetryAfter } from './reading'

const flush=()=>new Promise<void>(resolve=>setImmediate(resolve))
const source='/transcomic/api/source-image?chapterId=42&position=3'
const metadata='/chapters/42/pages'
const version='da18e1b3-a55d-405c-86e0-ab6d6273b0a0'
const cached='/transcomic/api/media/original/42/3'
const batch='/transcomic/api/premium/batch/42/2?v='+version

function browser(t:TestContext,globals:Record<string,unknown>){
  for(const [key,value] of Object.entries(globals)){
    const previous=Object.getOwnPropertyDescriptor(globalThis,key)
    Object.defineProperty(globalThis,key,{configurable:true,value})
    t.after(()=>{if(previous)Object.defineProperty(globalThis,key,previous);else Reflect.deleteProperty(globalThis,key)})
  }
}

function pendingFetch(t:TestContext){
  const signals:AbortSignal[]=[]
  t.mock.method(globalThis,'fetch',(_url:string,{signal}:RequestInit)=>{
    assert.ok(signal)
    signals.push(signal)
    return new Promise<Response>((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))
  })
  return signals
}

test('GET survives a dropped connection and a broken JSON body within a single retry budget',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  let calls=0
  t.mock.method(globalThis,'fetch',async()=>{
    if(++calls===1)throw new TypeError('Failed to fetch')
    if(calls===2)return new Response('{"items":',{headers:{'content-type':'application/json'}})
    return Response.json({items:[1]})
  })
  const result=api('/library')
  for(const delay of [450,1250]){await flush();t.mock.timers.tick(delay)}
  assert.deepEqual(await result,{items:[1]})
  assert.equal(calls,3)
})

test('book verification remembers the source deadline without treating it as a lost login or network error',async t=>{
  const now=Date.UTC(2026,1,1)
  t.mock.timers.enable({apis:['Date'],now})
  const fetch=t.mock.method(globalThis,'fetch',async()=>Response.json({error:'Comix 需要在原站完成驗證（403）。'},
    {status:503,headers:{'Retry-After':'300'}}))
  await assert.rejects(api('/books/ab12?page=1'),e=>e instanceof SourceWait&&e.until===now+300_000)
  assert.equal(fetch.mock.callCount(),1)
})

test('loss of a reply never resubmits a mutation or continues a cancelled read',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const fetch=t.mock.method(globalThis,'fetch',async()=>{throw new TypeError('Failed to fetch')})
  for(const method of ['POST','PUT','DELETE']){
    await assert.rejects(api('/premium/batch',{method}),ConnectionError)
  }
  const ctrl=new AbortController()
  const stopped=assert.rejects(api('/library',{signal:ctrl.signal}),{name:'AbortError'})
  await flush()
  ctrl.abort()
  await stopped
  t.mock.timers.tick(5000)
  assert.equal(fetch.mock.callCount(),4)
})

test('a lost or stalled paid request is reconciled by account and UUID, without a second submission',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const client:typeof import('./api')=await import('./api.ts?receipt=one')
  const headers={'X-Transcomic-Scope':'one'}
  const result={jobs:[{id:'accepted'}],reused:[],joined:[]}
  let posts=0,reads=0,id=''
  const ids=new Set<string>()
  t.mock.method(globalThis,'fetch',async (url:string,init:RequestInit)=>{
    if(url.endsWith('/library'))return Response.json({items:[]},{headers})
    const h=new Headers(init.headers)
    assert.equal(h.get('X-Transcomic-Scope'),'one')
    if(init.method==='POST'){
      assert.equal(url,'/transcomic/api/premium/batch')
      id=h.get('X-Transcomic-Request')!
      assert.match(id,/^[\da-f-]{36}$/)
      assert.ok(!ids.has(id))
      ids.add(id)
      if(++posts===1)throw new TypeError('network')
      if(posts===2)return new Promise((_,reject)=>init.signal!.addEventListener('abort',()=>reject(init.signal!.reason),{once:true}))
      if(posts===3)return Response.json({error:'暫時無法處理'},{status:502,headers})
      return Response.json({},{headers})
    }
    assert.equal(url,'/transcomic/api/premium/submissions/'+id)
    assert.equal(init.body,undefined)
    assert.equal(init.cache,'no-store')
    assert.equal(h.has('X-Transcomic-Request'),false)
    return ++reads===1?Response.json({error:'pending'},{status:404,headers}):Response.json(result,{headers})
  })
  await client.api('/library')
  for(const delay of [900,20_000,0,0]){
    const response=client.api('/premium/batch',{method:'POST',body:'{}'})
    await flush()
    if(delay)t.mock.timers.tick(delay)
    assert.deepEqual(await response,result)
  }
  assert.deepEqual([posts,reads],[4,5])
})

test('unknown submissions remain unconfirmed and paid, denied or invalid actions do not replay',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const client:typeof import('./api')=await import('./api.ts?receipt=unknown')
  const headers={'X-Transcomic-Scope':'one'}
  browser(t,{window:new EventTarget(),navigator:{onLine:true}})
  let posts=0,reads=0
  t.mock.method(globalThis,'fetch',async (url:string,init:RequestInit)=>{
    if(url.endsWith('/library'))return Response.json({items:[]},{headers})
    if(init.method==='POST'){
      ++posts
      if(posts===1||posts===2)throw new TypeError('dropped')
      if(posts===3)return Response.json({error:'未啟用自動圖片翻譯或額度已到期。'},{headers,status:503})
      if(posts===4)return Response.json({error:'已到達上限'},{headers,status:422})
      return Response.json({error:'invalid session'},{headers,status:403})
    }
    return Response.json({error:'unavailable'},{headers,status:++reads<=2?404:403})
  })
  await client.api('/library')
  const submit=()=>client.api('/premium/chapters/42/corrections',{method:'POST'})
  const lost=assert.rejects(submit(),client.UnconfirmedSubmission)
  await flush()
  t.mock.timers.tick(900)
  await lost
  await assert.rejects(submit(),client.AccessCheckError)
  await assert.rejects(submit(),/未啟用/)
  await assert.rejects(submit(),/已到達/)
  await assert.rejects(submit(),client.AccessCheckError)
  t.mock.timers.tick(600_000)
  assert.deepEqual([posts,reads],[5,3])
})

test('an interrupted image retains its version and a departed page cancels further loads',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const urls:string[]=[]
  t.mock.method(globalThis,'fetch',async (url:string)=>{
    urls.push(url)
    if(urls.length===1)throw new TypeError('Failed to fetch')
    return new Response('png',{headers:{'Content-Type':'image/png'}})
  })
  const image={naturalWidth:800,removeAttribute(){}} as unknown as HTMLImageElement
  const ctrl=new AbortController()
  const loading=loadPageImage(image,batch,ctrl.signal,false)
  await flush()
  t.mock.timers.tick(500)
  await flush()
  assert.equal(urls[0],batch)
  assert.ok(urls[1].startsWith(batch+'&retry='))
  image.onload!(new Event('load'))
  await loading
  const next=assert.rejects(loadPageImage(image,batch,ctrl.signal,true),{name:'AbortError'})
  await flush()
  ctrl.abort()
  await next
  t.mock.timers.tick(60_000)
  assert.equal(urls.length,3)
})

test('a hung image decode has a deadline and only one cache repair attempt',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const fetch=t.mock.method(globalThis,'fetch',async()=>new Response('webp',{headers:{'Content-Type':'image/webp'}}))
  const img={removeAttribute(){}} as unknown as HTMLImageElement
  const stopped=assert.rejects(loadPageImage(img,cached,new AbortController().signal,false),/圖片/)
  await flush()
  for(const delay of [8000,500,8000]){
    t.mock.timers.tick(delay)
    await flush()
  }
  await stopped
  assert.equal(fetch.mock.callCount(),2)
})

test('a visible image that moves off screen during backoff does not make another request',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  let visible=true
  const fetch=t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:503}))
  const ctrl=new AbortController()
  const ended=loadPageImage({} as HTMLImageElement,cached,ctrl.signal,false,()=>visible).catch(error=>error)
  await flush()
  visible=false
  t.mock.timers.tick(500)
  await flush()
  assert.equal(fetch.mock.callCount(),1)
  assert.ok((await ended) instanceof ConnectionError)
})

test('a source image recovers after a transient 503 and releases its blob URL once decoded',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const requests:string[]=[],drawn:string[]=[]
  const revoke=t.mock.method(URL,'revokeObjectURL')
  t.mock.method(globalThis,'fetch',async (url:string,init:RequestInit)=>{
    requests.push(url)
    assert.equal(init.credentials,'same-origin')
    assert.match(new Headers(init.headers).get('Accept')??'',/image\/webp/)
    if(requests.length===1)return Response.json({error:'圖片暫時無法取得'},{status:503})
    return new Response('webp',{headers:{'Content-Type':'image/webp'}})
  })
  const img={set src(url:string){drawn.push(url)},naturalWidth:600,removeAttribute(){}} as unknown as HTMLImageElement
  const loaded=loadPageImage(img,source,new AbortController().signal,false)
  await flush()
  assert.deepEqual(requests,[source])
  assert.deepEqual(drawn,[])
  t.mock.timers.tick(500)
  await flush()
  assert.equal(requests.length,2)
  assert.ok(requests[1].startsWith(source+'&retry='))
  assert.equal(drawn.length,1)
  assert.match(drawn[0],/^blob:/)
  assert.equal(revoke.mock.callCount(),0)
  img.onload!(new Event('load'))
  await loaded
  assert.equal(revoke.mock.callCount(),1)
  assert.deepEqual(revoke.mock.calls[0].arguments,drawn)
})

test('cancelled and timed-out source downloads abort the fetch without queuing a duplicate',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const signals=pendingFetch(t)
  const img={} as HTMLImageElement
  const ctrl=new AbortController()
  const left=assert.rejects(loadPageImage(img,source,ctrl.signal,false),{name:'AbortError'})
  ctrl.abort()
  await left
  assert.ok(signals[0].aborted)
  const timeout=assert.rejects(loadPageImage(img,source,new AbortController().signal,false),/逾時/)
  t.mock.timers.tick(24_000)
  await timeout
  assert.ok(signals[1].aborted)
  t.mock.timers.tick(60_000)
  await flush()
  assert.equal(signals.length,2)
})

test('a hung page list stops at 18 seconds and hands off to reader recovery without a second fetch',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  t.mock.method(AbortSignal,'timeout',(ms:number)=>{
    const ctrl=new AbortController()
    setTimeout(()=>ctrl.abort(new DOMException('Timed out','TimeoutError')),ms)
    return ctrl.signal
  })
  const signals=pendingFetch(t)
  const ended=api(metadata).catch(error=>error)
  t.mock.timers.tick(17_999)
  assert.equal(signals.length,1,'chapter metadata needs a bounded request signal')
  assert.equal(signals[0].aborted,false)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(signals[0].aborted,true)
  t.mock.timers.tick(5000)
  await flush()
  assert.equal(signals.length,1)
  assert.ok((await ended) instanceof ConnectionError)
})

test('a transient gateway failure still gets the short retry for chapter metadata',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const replies=[new Response('Bad gateway',{status:502}),Response.json({pages:[{position:1}]})]
  const fetch=t.mock.method(globalThis,'fetch',async()=>replies.shift()!)
  const result=api(metadata)
  await flush()
  assert.equal(fetch.mock.callCount(),1)
  t.mock.timers.tick(450)
  assert.deepEqual(await result,{pages:[{position:1}]})
  assert.equal(fetch.mock.callCount(),2)
})

test('seconds, HTTP dates and explicit source refusals defer to the reader without immediate retries',async t=>{
  const now=Date.UTC(2026,0,1)
  t.mock.timers.enable({apis:['setTimeout','Date'],now})
  const replies=[
    Response.json({error:'來源暫停'},{status:503,headers:{'Retry-After':'120'}}),
    new Response('Unavailable',{status:503,headers:{'Retry-After':new Date(now+85_000).toUTCString()}}),
    Response.json({error:'來源拒絕存取'},{status:503})
  ]
  const fetch=t.mock.method(globalThis,'fetch',async()=>replies.shift()!)
  const image=()=>loadPageImage({} as HTMLImageElement,source,new AbortController().signal,false)
  const waiting=(until:number)=>(error:unknown)=>error instanceof SourceWait&&error.until===until
  await assert.rejects(image(),waiting(now+120_000))
  await assert.rejects(api(metadata),waiting(now+85_000))
  await assert.rejects(image(),waiting(0))
  t.mock.timers.tick(180_000)
  await flush()
  assert.equal(fetch.mock.callCount(),3)
})

test('authentication failures cannot be treated as image cooldowns or trigger background retries',async t=>{
  const events=new EventTarget()
  browser(t,{window:events})
  const check=t.mock.fn()
  events.addEventListener('aulama:check-session',check)
  const replies=[401,403].map(status=>new Response(null,{status,headers:{'Retry-After':'8'}}))
  const fetch=t.mock.method(globalThis,'fetch',async()=>replies.shift()!)
  for(const foreground of [true,false]){
    await assert.rejects(loadPageImage({} as HTMLImageElement,source,new AbortController().signal,false,()=>foreground),AccessCheckError)
  }
  assert.equal(check.mock.callCount(),2)
  assert.equal(fetch.mock.callCount(),2)
})

test('a page response from another account is rejected before using a WebP body or a retry deadline',async t=>{
  const replace=t.mock.fn()
  browser(t,{document:{documentElement:{style:{}}},location:{replace}})
  for(const status of [200,503]){
    const client:typeof import('./api')=await import('./api.ts?scope='+status)
    const fetch=t.mock.method(globalThis,'fetch',async (url:string,init:RequestInit)=>{
      if(url.endsWith('/library'))return Response.json({items:[]},{headers:{'X-Transcomic-Scope':'first'}})
      assert.equal(new Headers(init.headers).get('X-Transcomic-Scope'),'first')
      return new Response('body',{status,headers:{'X-Transcomic-Scope':'other','Content-Type':'image/webp','Retry-After':'4'}})
    })
    await client.api('/library')
    await assert.rejects(client.sourcePage(source,new AbortController().signal),/帳戶已變更/)
    assert.equal(fetch.mock.callCount(),2)
    fetch.mock.restore()
  }
  assert.equal(replace.mock.callCount(),2)
})

test('a source URL outside the exact chapter image route never gets account headers',async t=>{
  const fetch=t.mock.method(globalThis,'fetch',async()=>new Response())
  const lettering=batch.replace('/batch/','/lettering/')
  for(const url of ['https://example.com'+source,source+'&url=/private',source+'#extra',source+'&retry=x','/transcomic/api/jobs',
    'https://example.com'+cached,cached+'?url=other',cached+'?retry=1&retry=2',cached+'/../4',batch+'&extra=x',
    lettering+'&layout=4&layout=4',lettering+'&layout=4&url=other',lettering+'&layout=40',lettering+'&layout=x',
    '/transcomic/api/premium/'+version+'/result','/transcomic/api/premium/batch','/transcomic/api/media/private/42/3']){
    await assert.rejects(sourcePage(url,new AbortController().signal),/無效頁面/)
    await assert.rejects(loadPageImage({} as HTMLImageElement,url,new AbortController().signal,false),/無效頁面/)
  }
  assert.equal(fetch.mock.callCount(),0)
})

test('only recoverable outages and timed rate limits schedule another read',()=>{
  assert.equal(readerRetryAfter(new ConnectionError()),0)
  assert.equal(readerRetryAfter(new SourceWait('Comix 請求次數已達上限，請稍後再試。',123)),123)
  for(const error of [new AccessCheckError(),new Error('無效圖片'),new SourceWait('找不到章節',0),
    new SourceWait('Comix 暫時拒絕提供此頁圖片（403）。',123),new SourceWait('Comix 需要人機驗證。',123)]){
    assert.equal(readerRetryAfter(error),undefined)
  }
})

test('cached originals, saved translations and manual edits accept only image bodies',async t=>{
  let type='image/jpeg',body='jpeg'
  const fetch=t.mock.method(globalThis,'fetch',async()=>new Response(body,{headers:{'Content-Type':type}}))
  const signal=new AbortController().signal
  const lettering=batch.replace('/batch/','/lettering/')
  for(const url of [cached,cached+'?retry=1',batch,lettering,lettering+'&layout=2',lettering+'&layout=3&retry=2',
    '/transcomic/api/media/translated/42/3?lang=zh-Hans&retry=3','/transcomic/api/premium/'+version+'/pages/2?retry=4']){
    assert.equal((await sourcePage(url,signal)).size,4)
  }
  for(type of ['text/html','application/json','image/svg+xml']){
    await assert.rejects(sourcePage(cached,signal),/圖片內容無效/)
  }
  type='image/png'
  body=''
  await assert.rejects(sourcePage(cached,signal),/圖片內容無效/)
  assert.equal(fetch.mock.callCount(),12)
})

test('queued image probes are serial, skip departed pages and stop at a persistent failure',async t=>{
  const calls:string[]=[]
  let release!:()=>void
  const held=new Promise<void>(resolve=>{release=resolve})
  t.mock.method(globalThis,'fetch',async (url:string)=>{
    calls.push(url)
    await held
    return new Response(null,{status:404})
  })
  const ctrl=new AbortController()
  let visible=true
  const read=(url:string,here?:()=>boolean)=>loadPageImage({} as HTMLImageElement,url,ctrl.signal,true,here).catch(e=>e)
  const first=read(cached),second=read(source,()=>visible),third=read(batch)
  await flush()
  assert.equal(calls.length,1)
  visible=false
  release()
  const failures=await Promise.all([first,second,third])
  assert.equal(calls.length,2)
  assert.ok(calls[0].startsWith(cached+'?retry='))
  assert.ok(calls[1].startsWith(batch+'&retry='))
  assert.ok(failures[1] instanceof ConnectionError)
  for(const i of [0,2])assert.equal(readerRetryAfter(failures[i]),undefined)
})
