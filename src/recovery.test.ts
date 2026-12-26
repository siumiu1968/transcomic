/// <reference types="node" />
import assert from 'node:assert/strict'
import test from 'node:test'
import { api, ConnectionError } from './api'
import { loadPageImage } from './reading'

const flush=()=>new Promise<void>(resolve=>setImmediate(resolve))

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
  for(const delay of [30_000,500,30_000,1500,30_000]){
    t.mock.timers.tick(delay)
    await flush()
  }
  await stopped
  assert.equal(requests,3)
})
