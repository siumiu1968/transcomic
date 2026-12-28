import assert from 'node:assert/strict'
import test, { after, before } from 'node:test'
import { chromium, type Browser, type Response } from 'playwright-core'
import { config } from './config.js'
import { ComixClient, fromComix, getComixStatus, verificationMessage } from './comix.js'

const originalAccessBlock = process.env.COMIX_ACCESS_BLOCKED
before(() => { delete process.env.COMIX_ACCESS_BLOCKED })
after(() => {
  if (originalAccessBlock === undefined) delete process.env.COMIX_ACCESS_BLOCKED
  else process.env.COMIX_ACCESS_BLOCKED = originalAccessBlock
})

function browserStub(options: { bootstrap?: () => Promise<void>; close?: () => Promise<void>; status?: number; body?: string; chapterStatus?: number; captcha?: boolean; url?:()=>string; ready?:()=>boolean; focus?:()=>void; selected?: boolean } = {}) {
  let closed = false
  let closeCalls = 0
  let mounted = 0
  const result = { items: [], meta: { page:1, lastPage:1, total:0, hasNext:false } }
  let response: ((r: Response) => void) | undefined
  const page = {
    isClosed: () => closed,
    goto: async () => ({ status: () => options.status ?? 200, ok: () => true }),
    url: () => options.url?.()??'https://comix.li/browse',
    on: (event:string,cb:(r:Response)=>void) => { if(event==='response')response=cb },
    off: (event:string,cb:(r:Response)=>void) => { if(event==='response'&&response===cb)response=undefined },
    close: async () => { closed = true },
    bringToFront: async () => {options.focus?.()},
    waitForResponse: async () => ({ ok:()=>true, status:()=>200, json:async()=>({result}) }),
    locator: () => ({ innerText: async () => options.body ?? '',count:async()=>options.ready?.()?1:0 }),
    waitForSelector: async () => {
      mounted += 1
      if(options.chapterStatus)response?.({status:()=>options.chapterStatus,url:()=>'https://comix.li/api/v1/manga/ab12/chapters?page=1',
        headers:()=>({'content-type':'application/json'}),json:async()=>({error:options.captcha?'captcha_required':'forbidden'})} as Response)
      if(options.selected)setImmediate(()=>{
        for(const [type,id,label] of [['author',125,'Ada'],['artist',516,'Jin'],['tag',12000,'Royalty']]){
          response?.({
            url:()=>`https://comix.li/api/v1/tags/by-ids?type=${type}`,ok:()=>true,status:()=>200,
            json:async()=>({result:[{id,label},{id:888,label:'Ignore an unrelated item'}]}),
          } as Response)
        }
      })
      await options.bootstrap?.()
    },
    evaluate: async () => undefined,
  }
  const browser = {
    isConnected: () => !closed,
    newContext: async () => ({ newPage: async () => page }),
    close: async () => { closeCalls += 1; closed = true; await options.close?.() },
  }
  return {
    browser: browser as unknown as Browser,
    result,
    closePage: () => { closed = true },
    closeCalls: () => closeCalls,
    mounted: () => mounted,
    listening: () => !!response,
  }
}

test('failed Comix bootstrap closes its browser and a retry mounts a fresh page', async (context) => {
  const failed = browserStub({ bootstrap: async () => { throw new Error('mount timed out') } })
  const recovered = browserStub()
  let launches = 0
  context.mock.method(chromium, 'launch', async () => launches++ === 0 ? failed.browser : recovered.browser)
  const client = new ComixClient()
  try {
    await assert.rejects(client.search('comic'), /^Error: Comix 暫時未能完成載入，請稍後再試$/)
    assert.equal(failed.closeCalls(), 1)
    assert.deepEqual(await client.search('comic'), recovered.result)
    assert.equal(launches, 2)
    assert.equal(recovered.mounted(), 1)
    assert.deepEqual(await client.search('another comic'), recovered.result)
    assert.equal(launches, 2, 'A successfully bootstrapped session should remain reusable')
  } finally {
    await client.close()
  }
})

test('shared links use source names even when they arrive after the titles, without leaking them into another search',async t=>{
  const stub=browserStub({selected:true})
  t.mock.method(chromium,'launch',async()=>stub.browser)
  const client=new ComixClient()
  try{
    const page=await client.search('A',1,{authors:'125',artists:'516',genres_in:'23,12000'})
    assert.deepEqual(page.labels,{author:{125:'Ada'},artist:{516:'Jin'},tag:{12000:'Royalty'}})
    assert.equal(stub.listening(),false)
    assert.equal((await client.search('A',1,{types:'manga'})).labels,undefined)
  }finally{await client.close()}
})

test('slow public searches recover from one network timeout with a fresh tab', async context => {
  const slow = browserStub({ bootstrap: async () => { throw Object.assign(new Error('timed out'),{name:'TimeoutError'}) } })
  const normal = browserStub()
  let launches = 0
  context.mock.method(chromium, 'launch', async () => launches++ === 0 ? slow.browser : normal.browser)
  const client = new ComixClient()
  try {
    assert.deepEqual(await client.search('comic'),normal.result)
    assert.equal(slow.closeCalls(),1)
    assert.equal(launches,2)
  } finally { await client.close() }
})

test('an interrupted catalogue connection retries only once before falling back', async context => {
  let launches = 0
  context.mock.method(chromium,'launch',async () => {
    launches++
    return browserStub({bootstrap:async()=>{throw new Error('page.goto: net::ERR_CONNECTION_RESET')}}).browser
  })
  const client = new ComixClient()
  try {
    await assert.rejects(client.discover(),/暫時未能完成載入/)
    assert.equal(launches,2)
  } finally { await client.close() }
})

test('closed Comix sessions are disposed before launching a replacement', async (context) => {
  const first = browserStub()
  const second = browserStub()
  let launches = 0
  context.mock.method(chromium, 'launch', async () => launches++ === 0 ? first.browser : second.browser)
  const client = new ComixClient()
  try {
    await client.search('comic')
    first.closePage()
    assert.deepEqual(await client.search('comic'), second.result)
    assert.equal(first.closeCalls(), 1, "disconnected browser disposed")
    assert.equal(launches, 2)
  } finally {
    await client.close()
  }
})

test('shutdown during browser launch closes the late browser instead of publishing it', async (context) => {
  const pending = browserStub()
  let resolveLaunch!: (browser: Browser) => void
  let launched!: () => void
  const launching = new Promise<void>((resolve) => { launched = resolve })
  context.mock.method(chromium, 'launch', () => {
    launched()
    return new Promise<Browser>((resolve) => { resolveLaunch = resolve })
  })
  const client = new ComixClient()
  const search = client.search('comic')
  await launching
  await client.close()
  resolveLaunch(pending.browser)
  await assert.rejects(search, /Comix 連線已關閉/)
  assert.equal(pending.closeCalls(), 1)
  assert.equal(pending.mounted(), 0)
})

test('a browser close error does not leave a failed Comix session reusable', async (context) => {
  const failed = browserStub({ close: async () => { throw new Error('browser already disconnected') } })
  const recovered = browserStub()
  let launches = 0
  context.mock.method(chromium, 'launch', async () => launches++ === 0 ? failed.browser : recovered.browser)
  const client = new ComixClient()
  try {
    await client.search('comic')
    await assert.rejects(client.close(), /browser already disconnected/)
    assert.deepEqual(await client.search('comic'), recovered.result)
    assert.equal(launches, 2)
  } finally {
    await client.close()
  }
})


test('an explicit local source pause prevents all new browser launches', async (context) => {
  let launches = 0
  context.mock.method(chromium, 'launch', async () => { launches += 1; return browserStub().browser })
  const client = new ComixClient()
  process.env.COMIX_ACCESS_BLOCKED = '1'
  try {
    assert.equal(getComixStatus().blocked, true)
    assert.match(getComixStatus().message ?? '', /已暫停來源存取/)
    await assert.rejects(client.search('comic'), /已暫停來源存取/)
    await assert.rejects(client.downloadSource('https://static.comix.to/test.webp'), /已暫停來源存取/)
    assert.equal(launches, 0)
  } finally {
    delete process.env.COMIX_ACCESS_BLOCKED
    await client.close()
  }
})

test('a verification page fails immediately without permanently blocking a later request', async (context) => {
  const challenge = browserStub({ body: 'Verify you are human' })
  const recovered = browserStub()
  let launches = 0
  context.mock.method(chromium, 'launch', async () => launches++ === 0 ? challenge.browser : recovered.browser)
  const client = new ComixClient()
  try {
    await assert.rejects(client.search('comic'), /需要存取驗證/)
    assert.equal(challenge.mounted(), 1, 'The document body is inspected once before failing')
    assert.equal(challenge.closeCalls(), 1)
    assert.deepEqual(await client.search('comic'), recovered.result)
  } finally {
    await client.close()
  }
})

test('official mirrors preserve path and query through a connection error and a temporary outage',async()=>{
  const calls:string[]=[]
  let disposed=0
  const path='/browse?q=a%20b&page=2'
  const response=await fromComix(path,async url=>{
    calls.push(url)
    if(calls.length===1)throw new Error('net::ERR_NAME_NOT_RESOLVED')
    return {status:()=>url.includes('.st/')?503:200,headers:()=>({}),dispose:async()=>{disposed++}}
  })
  assert.equal(response.status(),200)
  assert.equal(disposed,1)
  assert.deepEqual(calls,['li','st','ws'].map(tld=>'https://comix.'+tld+path))
})
test('a title refusal never switches mirrors and pauses only the same title across clients',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2018,0,1)})
  const calls:string[]=[]
  const request=async(url:string)=>{calls.push(url);return {status:()=>403,headers:()=>({})}}
  await assert.rejects(fromComix('/title/ab12-harbour',request),/403/)
  await assert.rejects(fromComix('/title/ab12/111-chapter-1',request),/403/)
  assert.equal(calls.length,1)
  assert.equal(getComixStatus().blocked,false)
  await fromComix('/title/cd34',async url=>{calls.push(url);return {status:()=>200,headers:()=>({})}})
  assert.equal(calls.length,2)
  t.mock.timers.tick(300_001)
  await assert.rejects(fromComix('/title/ab12',request),/403/)
  assert.equal(calls.length,3)
})
test('a refused chapter API stops the title while other searches remain available',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2019,0,1)})
  const denied=browserStub({chapterStatus:403}),normal=browserStub()
  let launches=0
  t.mock.method(chromium,'launch',async()=>++launches===1?denied.browser:normal.browser)
  const client=new ComixClient()
  try{
    await assert.rejects(client.book('ab12'),/403/)
    await assert.rejects(client.book('ab12',2),/403/)
    assert.equal(launches,1)
    assert.deepEqual(await client.search('comic'),normal.result)
    assert.equal(launches,2)
  }finally{await client.close()}
})
test('Comix human verification keeps its own visible tab without making further requests',async t=>{
  let ready=false,focus=0
  const stub=browserStub({chapterStatus:403,captcha:true,ready:()=>ready,focus:()=>{focus++}})
  const client=new ComixClient()
  const headless=config.browserHeadless
  t.mock.method(chromium,'launch',async()=>stub.browser)
  try{
    config.browserHeadless=false
    await assert.rejects(client.book('ab12'),{message:verificationMessage})
    assert.equal(stub.listening(),false)
    assert.equal(stub.closeCalls(),0)
    assert.deepEqual(await client.verificationState(false),{pending:true})
    assert.equal(focus,0)
    assert.deepEqual(await client.verificationState(true),{pending:true})
    assert.equal(focus,1)
    await assert.rejects(client.book('ab12'),{message:verificationMessage})
    assert.equal(stub.mounted(),1)
    ready=true
    assert.deepEqual(await client.verificationState(true),{pending:false,completed:true})
    assert.equal(focus,1)
    assert.equal(getComixStatus().blocked,false)
  }finally{config.browserHeadless=headless;await client.close()}
})
test('verification cannot focus a navigated tab or treat an expired request as completed',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,0,1)})
  let url='https://comix.li/title/ab12',focus=0
  const stub=browserStub({chapterStatus:403,captcha:true,url:()=>url,focus:()=>{focus++}})
  const client=new ComixClient()
  const headless=config.browserHeadless
  t.mock.method(chromium,'launch',async()=>stub.browser)
  try{
    config.browserHeadless=false
    await assert.rejects(client.book('ab12'),{message:verificationMessage})
    url='https://example.org/'
    assert.deepEqual(await client.verificationState(true),{pending:false})
    url='https://comix.li/title/ab12'
    await assert.rejects(client.book('ab12'),{message:verificationMessage})
    t.mock.timers.tick(16*60_000)
    assert.deepEqual(await client.verificationState(true),{pending:false})
    assert.equal(focus,0)
  }finally{config.browserHeadless=headless;await client.close()}
})
test('closed verification windows do not leave future requests stuck',async t=>{
  const stub=browserStub({chapterStatus:403,captcha:true})
  const client=new ComixClient()
  const headless=config.browserHeadless
  t.mock.method(chromium,'launch',async()=>stub.browser)
  try{
    config.browserHeadless=false
    await assert.rejects(client.book('ab12'),{message:verificationMessage})
    stub.closePage()
    assert.deepEqual(await client.verificationState(true),{pending:false})
  }finally{config.browserHeadless=headless;await client.close()}
})
test('a document can finish its own verification without a second goto or a mirror',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2018,9,1)})
  let navigations=0,waits=0
  const url='https://comix.li/title/xy56-title'
  const frame={url:()=>url}
  const response=(path:string,status:number,headers:Record<string,string>={},isDocument=true)=>({
    url:()=>path,frame:()=>frame,status:()=>status,ok:()=>status===200,headers:()=>({'content-type':'text/html',...headers}),
    request:()=>({isNavigationRequest:()=>isDocument}),
    text:async()=>'<script id="initial-data">'+JSON.stringify({queries:{[JSON.stringify(['manga','detail','xy56'])]:{
      hid:'xy56',title:'Sample',contentRating:'safe'
    }}})+'</script>'
  }) as unknown as Response
  let next:Response|undefined=response(url,200)
  let retry=''
  t.mock.method(chromium,'launch',async()=>{
    const stub=browserStub({url:()=>url})
    const ctx=await stub.browser.newContext()
    const page=await ctx.newPage()
    const listeners=new Set<(res:Response)=>void>()
    Object.assign(page,{
      mainFrame:()=>frame,
      on:(name:string,cb:(res:Response)=>void)=>{if(name==='response')listeners.add(cb)},
      off:(name:string,cb:(res:Response)=>void)=>{if(name==='response')listeners.delete(cb)},
      goto:async()=>{navigations++;return response(url,403,{'cf-mitigated':'challenge','retry-after':retry})},
      waitForEvent:async(name:string,options:{predicate:(f:unknown)=>boolean})=>{
        waits++
        assert.equal(name,'framenavigated')
        assert.equal(options.predicate({}),false)
        assert.equal(options.predicate(frame),false)
        if(!next)throw Object.assign(new Error('Timeout 10000ms exceeded'),{name:'TimeoutError'})
        for(const send of listeners){send(next);send(response(url,200,{},false))}
        assert.equal(options.predicate(frame),true)
        return frame
      }
    })
    return stub.browser
  })
  const client=new ComixClient()
  try{
    assert.equal((await client.book('xy56')).series.hid,'xy56')
    assert.equal(getComixStatus().blocked,false)
    for(next of [undefined,response('https://example.org/title/xy56-title',200),response(url+'-unrelated',200),
      response(url,403,{'cf-mitigated':'challenge'}),response(url,503)]){
      await assert.rejects(client.book('xy56'),/驗證/)
      assert.equal(getComixStatus().blocked,true)
      t.mock.timers.tick(300_001)
    }
    next=response(url,429,{'retry-after':'900'})
    await assert.rejects(client.book('xy56'),/已達上限/)
    t.mock.timers.tick(300_001)
    assert.equal(getComixStatus().blocked,true)
    t.mock.timers.tick(600_000)
    retry='900'
    await assert.rejects(client.book('xy56'),/驗證/)
    assert.equal(navigations,8)
    assert.equal(waits,7)
  }finally{await client.close()}
})
test('an interactive document waits for the original human verification tab, including history changes',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2018,11,1)})
  const target='https://comix.li/title/xy78-title'
  let url=target,ready=false,focus=0,navigations=0
  const stub=browserStub({url:()=>url,ready:()=>ready,focus:()=>{focus++}})
  const ctx=await stub.browser.newContext()
  const page=await ctx.newPage()
  Object.assign(page,{
    goto:async()=>{
      navigations++
      return {url:()=>target,status:()=>403,headers:()=>({'cf-mitigated':'challenge','content-type':'text/html'})}
    },
    waitForEvent:async()=>null
  })
  t.mock.method(chromium,'launch',async()=>stub.browser)
  const client=new ComixClient()
  const headless=config.browserHeadless
  try{
    config.browserHeadless=false
    await assert.rejects(client.book('xy78'),{message:verificationMessage})
    url=target+'?changed=1'
    assert.deepEqual(await client.verificationState(false),{pending:true})
    await assert.rejects(client.search('another'),{message:verificationMessage})
    assert.deepEqual(await client.verificationState(true),{pending:true})
    assert.equal(focus,1)
    assert.equal(navigations,1)
    ready=true
    assert.deepEqual(await client.verificationState(false),{pending:false,completed:true})
    ready=false
    await assert.rejects(client.book('xy78'),{message:verificationMessage})
    url=target+'-other'
    ready=true
    assert.deepEqual(await client.verificationState(true),{pending:false})
    assert.equal(focus,1)
    assert.equal(navigations,2)
  }finally{config.browserHeadless=headless;await client.close()}
})
test('a missing desktop falls back only at launch and never offers an invisible tab',async t=>{
  const headless=config.browserHeadless
  const stub=browserStub({chapterStatus:403,captcha:true})
  const client=new ComixClient()
  const modes:boolean[]=[]
  t.mock.method(chromium,'launch',async({headless}:{headless:boolean})=>{
    modes.push(headless)
    if(!headless)throw new Error('Missing X server or $DISPLAY')
    return stub.browser
  })
  try{
    config.browserHeadless=false
    await assert.rejects(client.book('ab12'),{message:verificationMessage})
    assert.deepEqual(modes,[false,true])
    assert.deepEqual(await client.verificationState(true),{pending:false})
  }finally{config.browserHeadless=headless;await client.close()}
})
test('verification and rate limits do not fail over and respect retry-after',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2019,4,1)})
  let calls=0
  for(const status of [403,429]){
    await assert.rejects(fromComix('/title/ef34',async()=>{
      calls++
      return {status:()=>status,headers:()=>({'retry-after':'900','cf-mitigated':status===403?'challenge':''})}
    }),/403|已達上限/)
    t.mock.timers.tick(300_001)
    assert.equal(getComixStatus().blocked,true)
    t.mock.timers.tick(600_000)
    assert.equal(getComixStatus().blocked,false)
  }
  assert.equal(calls,2)
})

test('a refused chapter list interrupts the DOM wait even when the detail page loaded',async context=>{
  // Keep the source cooldown local to this test.
  context.mock.timers.enable({apis:['Date'],now:Date.UTC(2020,0,1)})
  const stub=browserStub({chapterStatus:429})
  context.mock.method(chromium,'launch',async()=>stub.browser)
  const client=new ComixClient()
  try{
    await assert.rejects(client.book('ab12',13),/次數已達上限/)
    assert.equal(stub.mounted(),1)
    assert.equal(stub.listening(),false)
    assert.equal(stub.closeCalls(),1)
    assert.equal(getComixStatus().blocked,true)
  }finally{await client.close()}
})

test('a confirmed 403 fails fast and stops queued requests across catalog and image clients', async (context) => {
  const denied = browserStub({ status: 403 })
  let launches = 0
  context.mock.method(chromium, 'launch', async () => { launches += 1; return denied.browser })
  const catalog = new ComixClient()
  const media = new ComixClient()
  try {
    const first = catalog.search('comic')
    const queued = catalog.search('another comic')
    const results = await Promise.allSettled([first, queued])
    assert.ok(results.every((result) => result.status === 'rejected' && /Comix 暫時拒絕連線（403）/.test(String(result.reason))))
    await assert.rejects(media.downloadSource('https://static.comix.to/test.webp'), /Comix 暫時拒絕連線（403）/)
    assert.equal(denied.mounted(), 0, 'A denied page must never enter the 90-second mount wait')
    assert.equal(denied.closeCalls(), 1)
    assert.equal(launches, 1, 'Other queued clients must not open more browsers after a confirmed denial')
    assert.deepEqual(getComixStatus(), { blocked: true, message: 'Comix 暫時拒絕連線（403），請稍後再試或在原站確認存取權限' })
  } finally {
    await Promise.all([catalog.close(), media.close()])
  }
})
