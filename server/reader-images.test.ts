import { strict as assert } from 'node:assert'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { chromium, type Browser } from 'playwright-core'
import { ComixClient, getComixStatus } from './comix.js'

const chapterUrl='/title/site1-harbour/101-chapter-1'
function reader() {
  const events=new EventEmitter()
  let position=1, mounted=0, retries=0
  const sources=['https://rxn.example.site/hi/one','https://1xx.example.site/hi/two']
  const status=[503,200]
  const image=()=>({currentSrc:sources[position-1],complete:true,naturalWidth:status[position-1]===200?800:0})
  const row={
    querySelector:(selector:string)=>selector==='img'?image():selector==='.rpage-page__retry'&&!image().naturalWidth?{}:null,
    classList:{contains:(name:string)=>name==='is-errored'&&!image().naturalWidth},
  }
  const loaded=Buffer.from('cached page')
  const respond=(src:string,code:number)=>events.emit('response',{
    url:()=>src,status:()=>code,ok:()=>code===200,request:()=>({resourceType:()=>'image'}),
    headers:()=>({'content-type':code===200?'image/webp':'application/octet-stream',...(code===429?{'retry-after':'700'}:{})}),
    body:async()=>loaded,
  })
  const element={
    first:()=>element,count:async()=>1,waitFor:async()=>{},innerText:async()=>'',
    locator:()=>({isVisible:async()=>true,click:async()=>{retries++;respond(image().currentSrc,status[position-1])}}),
    scrollIntoViewIfNeeded:async()=>{
      respond('https://rxn.example.site/hi/other',403)
      respond(image().currentSrc,status[position-1])
    },
    evaluate:async(fn:(el:typeof row)=>unknown)=>fn(row),
  }
  const page=Object.assign(events,{
    isClosed:()=>false,close:async()=>{},url:()=>'https://comix.li'+chapterUrl,
    locator:(sel:string)=>{
      const n=sel.match(/data-page="(\d+)"/)?.[1]
      if(n)position=Number(n)
      return element
    },
    waitForFunction:async(fn:Function,n:number)=>{
      const value=runInNewContext('('+fn.toString()+')(n)',{document:{querySelector:()=>row},n})
      if(!value)throw Object.assign(Error('still waiting'),{name:'TimeoutError'})
      return {jsonValue:async()=>value,dispose:async()=>{}}
    }
  })
  const browser={
    isConnected:()=>true,close:async()=>{},
    newContext:async()=>({newPage:async()=>{mounted++;return page}})
  } as unknown as Browser
  return {browser,loaded,status,mounted:()=>mounted,retries:()=>retries}
}

test('a terminal image error releases the next page without discarding the reader or mistaking another image for a block',async t=>{
  const r=reader()
  t.mock.method(chromium,'launch',async()=>r.browser)
  const c=new ComixClient()
  t.after(()=>c.close())
  const page=(n:number)=>c.downloadSource('',{chapterUrl,pagePosition:n})
  const first=assert.rejects(page(1),/Comix 圖片/)
  const next=page(2)
  await first
  assert.deepEqual((await next).body,r.loaded)
  assert.equal(r.mounted(),1)
  assert.equal(getComixStatus().blocked,false)
  r.status[0]=200
  assert.deepEqual((await page(1)).body,r.loaded)
  assert.equal(r.retries(),1)
  assert.equal(r.mounted(),1)
})

test('only the requested reader image can trigger a refusal, which expires and allows a fresh attempt',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2021,1,1)})
  const r=reader()
  r.status[0]=403
  t.mock.method(chromium,'launch',async()=>r.browser)
  const c=new ComixClient()
  t.after(()=>c.close())
  const load=()=>c.downloadSource('',{chapterUrl,pagePosition:1})
  await assert.rejects(load(),/403/)
  await assert.rejects(load(),/403/)
  assert.equal(r.mounted(),1)
  assert.equal(r.retries(),0)
  assert.deepEqual((await c.downloadSource('',{chapterUrl,pagePosition:2})).body,r.loaded)
  assert.equal(getComixStatus().blocked,false)
  t.mock.timers.tick(300_001)
  r.status[0]=200
  assert.deepEqual((await load()).body,r.loaded)
  assert.equal(r.mounted(),1)
  assert.equal(r.retries(),1)
})

test('an image rate limit stops queued requests until Retry-After, including requests for other pages',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2022,1,1)})
  const r=reader()
  r.status[0]=429
  t.mock.method(chromium,'launch',async()=>r.browser)
  const c=new ComixClient()
  t.after(()=>c.close())
  const page=(n:number)=>c.downloadSource('',{chapterUrl,pagePosition:n})
  await Promise.all([assert.rejects(page(1),/次數已達上限/),assert.rejects(page(2),/次數已達上限/)])
  t.mock.timers.tick(699_000)
  await assert.rejects(page(2),/次數已達上限/)
  assert.equal(r.mounted(),1)
  t.mock.timers.tick(1001)
  assert.deepEqual((await page(2)).body,r.loaded)
})
