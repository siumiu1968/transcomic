/// <reference types="node" />
import assert from 'node:assert/strict'
import test, {type TestContext} from 'node:test'
import { AccessCheckError, api, ConnectionError, sourcePage, SourceWait } from './api'
import { loadPageImage } from './reading'

const flush=()=>new Promise<void>(resolve=>setImmediate(resolve))
const source='/transcomic/api/source-image?chapterId=42&position=3'
const metadata='/chapters/42/pages'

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

test('an interrupted image retains its version and a departed page cancels further loads',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const urls:string[]=[]
  const src='/transcomic/api/premium/batch/42/2?v=version'
  const image={
    set src(url:string){urls.push(url)},naturalWidth:800,
    removeAttribute(){},onerror:null,onload:null
  } as unknown as HTMLImageElement
  const ctrl=new AbortController()
  const loading=loadPageImage(image,src,ctrl.signal,false)
  image.onerror!(new Event('error'))
  await flush()
  t.mock.timers.tick(500)
  await flush()
  assert.equal(urls[0],src)
  assert.ok(urls[1].startsWith(src+'&retry='))
  image.onload!(new Event('load'))
  await loading
  const next=assert.rejects(loadPageImage(image,src,ctrl.signal,true),{name:'AbortError'})
  image.onerror!(new Event('error'))
  await flush()
  ctrl.abort()
  await next
  t.mock.timers.tick(60_000)
  assert.equal(urls.length,3)
})

test('a hanging image cannot leave the spinner on screen forever',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  let requests=0
  const img={set src(_url:string){requests++},removeAttribute(){}} as unknown as HTMLImageElement
  const stopped=assert.rejects(loadPageImage(img,'/image',new AbortController().signal,false),/圖片/)
  for(const delay of [15_000,500,15_000,1500,15_000]){
    t.mock.timers.tick(delay)
    await flush()
  }
  await stopped
  assert.equal(requests,3)
})

test('a visible image that moves off screen during backoff does not make another request',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  let visible=true,requests=0
  const img={set src(_url:string){requests++},removeAttribute(){}} as unknown as HTMLImageElement
  const ctrl=new AbortController()
  const ended=loadPageImage(img,'/image',ctrl.signal,false,()=>visible).catch(error=>error)
  img.onerror!(new Event('error'))
  await flush()
  visible=false
  t.mock.timers.tick(500)
  await flush()
  assert.equal(requests,1)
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
  for(const url of ['https://example.com'+source,source+'&url=/private',source+'#extra',source+'&retry=x','/transcomic/api/jobs']){
    await assert.rejects(sourcePage(url,new AbortController().signal),/無效頁面/)
  }
  assert.equal(fetch.mock.callCount(),0)
})
