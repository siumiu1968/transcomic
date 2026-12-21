/// <reference types="node" />
import assert from 'node:assert/strict'
import test from 'node:test'
import { coverSources, loadCover, queueCover } from './covers'
import { AccessCheckError, api } from './api'

const small='https://comix.ws/images/covers/21/3a/213a54c1362076bc19cfde4c6c6f95f52f630550@280.jpg'
const large=small.replace('@280','')

test('only distinct same-site image requests are made for a series',()=>{
  assert.deepEqual(coverSources('https://example.org/file.jpg'),[])
  assert.deepEqual(coverSources(undefined,small),coverSources(small,small))
  assert.equal(coverSources(small,large).length,2)
  assert.equal(coverSources('https://static.comix.to/1234/i/a/ab/abcdef1234567.jpg')[0]?.startsWith('/transcomic/api/source-image?url='),true)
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
