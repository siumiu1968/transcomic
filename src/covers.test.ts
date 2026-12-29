/// <reference types="node" />
import assert from 'node:assert/strict'
import test from 'node:test'
import { coverSources, drawCover, loadCover, queueCover, readCover } from './covers'
import { AccessCheckError, api, ConnectionError } from './api'

const small='https://comix.ws/images/covers/21/3a/213a54c1362076bc19cfde4c6c6f95f52f630550@280.jpg'
const large=small.replace('@280','')

test('only distinct same-site image requests are made for a series',()=>{
  assert.deepEqual(coverSources('https://example.org/file.jpg'),[])
  assert.deepEqual(coverSources(undefined,small),coverSources(small,small))
  assert.equal(coverSources(small,large).length,2)
  assert.equal(coverSources('https://static.comix.to/1234/i/a/ab/abcdef1234567.jpg')[0]?.startsWith('/transcomic/api/source-image?url='),true)
  const mdx='https://uploads.mangadex.org/covers/12345678-1234-1234-1234-123456789abc/12345678-1234-1234-1234-123456789def.png.512.jpg'
  assert.deepEqual(coverSources(mdx),['/transcomic/api/source-image?url='+encodeURIComponent(mdx)])
  assert.deepEqual(coverSources(mdx+'?redirect=1',mdx.replace('.org/','.org.example.test/')),[])
  const atsu='https://cdn.atsu.moe/static/posters/yZ9yqlvHZc9JCmbH-large.avif'
  assert.deepEqual(coverSources(atsu),['/transcomic/api/source-image?url='+encodeURIComponent(atsu)])
  assert.deepEqual(coverSources(atsu.replace('/posters/','/pages/'),atsu.replace('.moe/','.moe.example.test/')),[])
})

test('bursts leave capacity for chapters and cancellation skips waiting covers',async()=>{
  const gates: Array<()=>void>=[]
  const visited: number[]=[]
  const controllers=Array.from({length:12},()=>new AbortController())
  const jobs=controllers.map(({signal},i)=>queueCover(signal,()=>new Promise<void>(done=>{
    visited.push(i)
    gates.push(done)
  })))
  await Promise.resolve()
  assert.deepEqual(visited,[0,1,2,3,4,5])
  const cancelled=assert.rejects(jobs[7],{name:'AbortError'})
  controllers[7].abort()
  await cancelled
  for(const release of gates) {
    release()
    await new Promise<void>(resolve=>setImmediate(resolve))
  }
  await Promise.allSettled(jobs)
  assert.deepEqual(visited,[0,1,2,3,4,5,6,8,9,10,11])
})

test('a failed cached size is retried before using the alternate poster',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const urls=coverSources(small,large)
  const calls:string[]=[]
  const pending=loadCover(urls,new AbortController().signal,async url=>{
    calls.push(url)
    if(url===urls[0]) throw new Error('502')
  })
  for(let i=0;i<2;i++){
    await new Promise<void>(resolve=>setImmediate(resolve))
    t.mock.timers.tick(2000)
  }
  await pending
  assert.deepEqual(calls,[urls[0],urls[0],urls[1]])
})

test('catalogue GET recovers from a gateway restart without replaying changes or app errors',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  let calls=0
  t.mock.method(globalThis,'fetch',async (path:string)=>{
    calls++
    if (path.endsWith('/offline')) return Response.json({error:'offline'},{status:503})
    return calls===2 ? Response.json({items:['ok']}) : new Response('gateway',{status:502})
  })
  const result=api('/search?q=test')
  await new Promise<void>(resolve=>setImmediate(resolve))
  t.mock.timers.tick(600)
  assert.deepEqual(await result,{items:['ok']})
  await assert.rejects(api('/translate',{method:'POST'}),/連接漫畫服務/)
  await assert.rejects(api('/offline'),/offline/)
  assert.equal(calls,4)
})

test('a temporary identity gateway error can recover on a preview GET but never resubmits a job',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  let calls=0
  t.mock.method(globalThis,'fetch',async ()=>{
    calls++
    if(calls===2)return Response.json({images:{}})
    if(calls===4)return Response.json({error:'已處理'},{status:500})
    return new Response('gateway',{status:500,headers:{'Content-Type':'text/html'}})
  })
  const result=api('/chapters/42/previews?pages=1,2')
  await new Promise<void>(resolve=>setImmediate(resolve))
  t.mock.timers.tick(600)
  assert.deepEqual(await result,{images:{}})
  await assert.rejects(api('/premium/batch',{method:'POST'}),/連接漫畫服務/)
  await assert.rejects(api('/library'),/已處理/)
  assert.equal(calls,4)
})

test('a denied comic request asks the shared identity service to check without assuming sign-out or replaying',async t=>{
  const original=Object.getOwnPropertyDescriptor(globalThis,'window')
  const events=new EventTarget()
  Object.defineProperty(globalThis,'window',{configurable:true,value:events})
  t.after(()=>{if(original)Object.defineProperty(globalThis,'window',original);else Reflect.deleteProperty(globalThis,'window')})
  let checks=0,calls=0
  events.addEventListener('aulama:check-session',()=>checks++)
  t.mock.method(globalThis,'fetch',async()=>{
    calls++
    if(calls===3)return Object.defineProperty(new Response('sign in'), 'redirected', {value:true})
    return Response.json({error:'denied'},{status:calls===1?401:403})
  })
  for(const path of ['/library','/premium/batch','/feed']){
    await assert.rejects(api(path,{method:path==='/premium/batch'?'POST':'GET'}),
      e=>e instanceof AccessCheckError&&e.message.includes('核實')&&!e.message.includes('登入'))
  }
  assert.equal(calls,3);assert.equal(checks,3)
})

test('an unmounted card stops retrying while offline',async()=>{
  const controller=new AbortController()
  let count=0
  const job=loadCover(coverSources(small),controller.signal,async()=>{
    count++
    throw new Error('offline')
  })
  await new Promise<void>(resolve=>setImmediate(resolve))
  controller.abort()
  await assert.rejects(job,{name:'AbortError'})
  assert.equal(count,1)
})

test('cover reads stop on refusal and wait for the proxy before trying another size',async t=>{
  const urls=coverSources(small,large)
  const signal=new AbortController().signal
  const replies=[
    new Response(null,{status:403}),
    new Response(null,{status:401}),
    Response.json({error:'Comix 暫時拒絕提供此頁圖片（403）。'},{status:503,headers:{'Retry-After':'50'}}),
    new Response(null,{status:503,headers:{'cf-mitigated':'challenge'}}),
    new Response('<html>login</html>',{headers:{'Content-Type':'text/html'}}),
    new Response(null,{status:429,headers:{'Retry-After':'30'}}),
  ]
  const calls:string[]=[]
  t.mock.method(globalThis,'fetch',async (url:string)=>{
    calls.push(url)
    return replies.shift()
  })
  const run=()=>loadCover(urls,signal,async url=>{await readCover(url,signal)})
  for(let i=0;i<5;i++)await assert.rejects(run(),AccessCheckError)
  const start=Date.now()
  await assert.rejects(run(),e=>e instanceof ConnectionError&&Number(e.retryAt)>=start+30_000)
  await assert.rejects(readCover(small,signal))
  assert.deepEqual(calls,Array(6).fill(urls[0]))
})

test('covers share a passive Mac verification check and resume once only after completion',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const urls=coverSources(small,large)
  const paths:string[]=[]
  let checks=0
  const tick=async()=>{
    await new Promise<void>(resolve=>setImmediate(resolve))
    t.mock.timers.tick(3000)
    await new Promise<void>(resolve=>setImmediate(resolve))
  }
  t.mock.method(globalThis,'fetch',async (url:string,options:RequestInit)=>{
    if(url.endsWith('/comix/verification')){
      assert.equal(options.body,JSON.stringify({focus:false}))
      assert.equal(options.method,'POST')
      return Response.json({mac:true,pending:++checks===1,completed:checks===2})
    }
    paths.push(url)
    if(checks===2)return new Response('ok',{headers:{'content-type':'image/webp'}})
    return Response.json({error:'Comix 需要人機驗證。'},{status:503,headers:{'X-Transcomic-Verification':'mac'}})
  })
  const run=(signal:AbortSignal)=>loadCover(urls,signal,async url=>{await readCover(url,signal)})
  const leaving=new AbortController()
  const cancelled=assert.rejects(run(leaving.signal),{name:'AbortError'})
  const loaded=Promise.all([run(new AbortController().signal),run(new AbortController().signal)])
  await tick()
  assert.equal(checks,1)
  assert.equal(paths.length,3)
  leaving.abort()
  await cancelled
  await tick()
  await loaded
  assert.equal(checks,2)
  assert.deepEqual(paths,Array(5).fill(urls[0]))
})

test('closed, disconnected or cancelled Mac verification never replays the source image',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const replies=[{pending:false,mac:true},{pending:false,completed:true},{pending:true,mac:true}]
  let calls=0
  t.mock.method(globalThis,'fetch',async (url:string)=>{
    if(url.endsWith('/comix/verification'))return Response.json(replies.shift())
    calls++
    return Response.json({error:'Comix 需要人機驗證。'},{status:503,headers:{'X-Transcomic-Verification':'mac'}})
  })
  for(let i=0;i<3;i++){
    const controller=new AbortController(),signal=controller.signal
    const stopped=assert.rejects(loadCover(coverSources(small,large),signal,async url=>{await readCover(url,signal)}),
      i===2?{name:'AbortError'}:AccessCheckError)
    await new Promise<void>(resolve=>setImmediate(resolve))
    t.mock.timers.tick(3000)
    await new Promise<void>(resolve=>setImmediate(resolve))
    if(i===2)controller.abort()
    await stopped
    assert.equal(calls,i+1)
  }
  t.mock.timers.tick(18000)
  assert.equal(replies.length,0)
})

test('a missing cover uses the other size while a damaged one gets only one verification',async t=>{
  const urls=coverSources(small,large)
  const signal=new AbortController().signal
  const calls:string[]=[]
  t.mock.method(globalThis,'fetch',async (url:string)=>{
    calls.push(url)
    return url===urls[0]?new Response(null,{status:404}):new Response('broken',{headers:{'Content-Type':'image/webp'}})
  })
  const img={
    set src(_src:string){ queueMicrotask(()=>this.onerror?.()) },
    onerror:null as null|(()=>void),
    removeAttribute(){},
  }
  await assert.rejects(loadCover(urls,signal,async url=>{
    await drawCover(img as unknown as HTMLImageElement,url,signal)
  }))
  assert.equal(calls.length,3)
  assert.deepEqual(calls.slice(0,2),urls)
  assert.equal(calls[2].split('&retry=')[0],urls[1])
  assert.match(calls[2],/&retry=\d+$/)
})
