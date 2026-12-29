// Run after npm run build with BROWSER_EXECUTABLE_PATH pointing at Chromium.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { chromium } from 'playwright-core'

const home='http://127.0.0.1/transcomic/'
const items=['冬夜','星光','夏日','遠方','霧雨','海岸'].map((title,i)=>({
  hid:'tc'+i,title,poster:{medium:'https://static.comix.to/'+i},latestChapter:1,status:'releasing',
}))
const marks=items.slice(0,3).map(({hid,title},i)=>({hid,title,id:41+i,number:1,page:3,total:10,time:Date.now()-i,cover:''}))
const poster=await readFile(new URL('../src/reading.webp',import.meta.url))

async function open(t,browser,{width=320,height=568,reduced=false,query='',stale=false,responses,cover,admin=false,android=true,mac=false}){
  const page=await browser.newPage({viewport:{width,height},isMobile:true,hasTouch:true,
    reducedMotion:reduced?'reduce':'no-preference',colorScheme:reduced?'light':'dark',
    userAgent:android?'Mozilla/5.0 (Android) TransComicAndroid/1.0':mac?'Mozilla/5.0 (Macintosh) Chrome/141.0':undefined,serviceWorkers:'block'})
  page.setDefaultTimeout(5000)
  const library=Promise.withResolvers(),refresh=Promise.withResolvers(),errors=[],queries=[]
  if(responses){
    await page.clock.install({time:new Date('2026-01-01T00:00:00Z')})
    await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'))
  }
  t.after(async()=>{library.resolve([]);refresh.resolve(200);await page.close();assert.deepEqual(errors,[])})
  page.on('pageerror',e=>errors.push(e.message))
  let reads=0
  await page.route('**/*',async route=>{
    const request=route.request(),url=new URL(request.url()),path=url.pathname
    if(request.method()!=='GET')errors.push(request.method()+' '+path)
    if(url.origin!==new URL(home).origin||request.method()!=='GET')return route.abort()
    const json=(body,status=200)=>route.fulfill({status,json:body,headers:{'X-Transcomic-Scope':'reader'}})
    if(path==='/transcomic/'||path==='/transcomic/logo-1954c1ff.png'||/^\/transcomic\/(assets|fonts)\/[\w.-]+\.(js|css|woff2|webp)$/.test(path)){
      const file=path.slice('/transcomic/'.length)||'index.html'
      return route.fulfill({body:await readFile(new URL('../dist/'+file,import.meta.url)),
        contentType:({js:'text/javascript',css:'text/css',woff2:'font/woff2',html:'text/html',webp:'image/webp',png:'image/png'})[file.split('.').pop()]})
    }
    if(path==='/hermes-auth/me')return json({user:{uid:'reader',name:'Reader',role:'super_admin',photo_url:'/avatar.png'}})
    const api=path.slice('/transcomic/api/'.length)
    if(api==='library')return json({items:[],marks:await library.promise})
    if(api==='translation-status')return json({premium:{allowed:admin}})
    if(api==='jobs'||api==='catalogue/chinese')return json({items:[]})
    if(api==='source-image')return cover?.(route,url)??route.fulfill({body:poster,contentType:'image/webp'})
    if(api==='discover'||api==='search'){
      queries.push(url.searchParams)
      if(++reads===2&&stale)return json({error:'更新失敗'},await refresh.promise)
      const flags=responses?responses[reads-1]:{stale:stale&&reads===1}
      const list=flags?items:[{...items[0],title:'更新後的書名'}]
      return api==='search'?json({items:list,meta:{page:1,lastPage:1,total:list.length},...flags}):
        json({trending:list,updates:list,newTitles:list,updated:Date.now(),...flags})
    }
    if(api.startsWith('books/')){
      const i=items.findIndex(item=>api==='books/'+item.hid)
      const series={...items[i],poster_url:items[i].poster.medium,chapter_count:1}
      return json({book:{series,details:{},complete:true,refreshed:Date.now(),
        chapters:[{id:41+i,series_hid:series.hid,number:1,status:'ready'}]}})
    }
    return route.fulfill({status:404})
  })
  if(stale||responses)library.resolve([])
  await page.goto(home+query)
  if(!responses)await page.getByRole('tablist',{name:'漫畫導覽'}).waitFor()
  await page.locator(responses?'.card':'.card img.loaded').first().waitFor()
  await page.evaluate(()=>document.fonts.ready)
  return {page,library,refresh,queries,reads:()=>reads}
}

// Compare screen coordinates after the browser has also restored its own scroll.
async function position(card){
  return card.evaluate(async el=>{
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
    await Promise.allSettled(el.getAnimations().map(a=>a.finished))
    const {x,y,width,height}=el.getBoundingClientRect()
    const hit=el.getRootNode().elementFromPoint(x+width/2,y+height/2)
    return {x,y,hit:el.contains(hit)}
  })
}

test('private verification only checks the connector and reloads the book once on completion',async t=>{
  const browser=await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE_PATH})
  t.after(()=>browser.close())
  const {page}=await open(t,browser,{responses:[{}],reduced:true,admin:true})
  const series={...items[0],poster_url:items[0].poster.medium}
  let reads=0,completed=false
  const focus=[]
  await page.route('**/api/comix/verification',route=>{
    const req=route.request()
    assert.equal(req.method(),'POST')
    assert.equal(req.headers()['x-transcomic-scope'],'reader')
    focus.push(req.postDataJSON().focus)
    return route.fulfill({json:completed?{pending:false,completed:true,mac:true}:{pending:true,mac:true}})
  })
  await page.route('**/api/books/tc0?*',route=>{
    if(new URL(route.request().url()).searchParams.has('local'))return route.fulfill({json:{book:null}})
    reads++
    if(!completed)return route.fulfill({status:503,json:{error:'Comix 需要人機驗證。'}})
    return route.fulfill({json:{book:{series,details:{},complete:true,refreshed:Date.now(),
      chapters:[{id:41,series_hid:series.hid,number:1,status:'ready'}]}}})
  })
  await page.locator('.card[data-hid=tc0]').first().tap()
  const button=page.getByRole('button',{name:'顯示驗證分頁'})
  await button.waitFor()
  const openSource=page.getByRole('link',{name:'開啟 Comix'})
  assert.equal(await openSource.getAttribute('target'),'_self')
  assert.equal(await openSource.getAttribute('href'),'https://comix.li/title/tc0')
  assert.equal(await page.getByRole('button',{name:'改用 Chrome'}).count(),0)
  assert.deepEqual(focus,[false])
  await button.tap()
  await button.waitFor()
  assert.deepEqual(focus,[false,true])
  const check=page.waitForResponse(r=>r.url().endsWith('/comix/verification'))
  await page.clock.fastForward(4100)
  await (await check).finished()
  assert.equal(reads,1)
  completed=true
  // WebView may receive onResume without any change in document visibility.
  await page.evaluate(()=>{for(let i=0;i<2;i++)window.dispatchEvent(new Event('transcomic:resume'))})
  await page.locator('.chapter-list .chapter').first().waitFor()
  await page.clock.fastForward(20_000)
  assert.equal(reads,2)
  assert.deepEqual(focus,[false,true,false,false])
  assert.equal(await button.count(),0)
})

test('switching to Chrome during a pending verification stops polling and keeps the selected title',async t=>{
  const browser=await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE_PATH})
  t.after(()=>browser.close())
  const {page}=await open(t,browser,{responses:[{}],admin:true,android:false,mac:true,width:1024,height:768})
  let reads=0,checks=0
  await page.route('**/api/comix/verification',route=>{
    checks++
    return route.fulfill({json:{pending:true}})
  })
  await page.route('**/api/books/tc0?*',route=>{
    if(new URL(route.request().url()).searchParams.has('local'))return route.fulfill({json:{book:null}})
    reads++
    return route.fulfill({status:503,json:{error:'Comix 需要人機驗證。'}})
  })
  await page.locator('.card[data-hid=tc0]').first().click()
  const alternative=page.getByRole('button',{name:'改用 Chrome'})
  await page.getByText(/請在 Mac 的 Chrome 開啟轉接/).waitFor()
  assert.equal(await page.getByRole('button',{name:/顯示驗證/}).count(),0)
  const relay=page.getByRole('link',{name:'開啟 Mac 轉接'})
  assert.equal(await relay.getAttribute('href'),'/transcomic/mac.html')
  assert.equal(await relay.getAttribute('target'),'_blank')
  await relay.focus()
  await page.keyboard.press('Tab')
  assert.equal(await alternative.evaluate(el=>el.getRootNode().activeElement===el&&getComputedStyle(el).outlineStyle==='solid'),true)
  await alternative.click()
  assert.equal(await page.getByRole('link',{name:'開啟 Comix'}).getAttribute('href'),'https://comix.li/title/tc0')
  await page.evaluate(()=>document.documentElement.dataset.transcomicChrome='1')
  const button=page.getByRole('button',{name:'從 Chrome 匯入目錄'})
  assert.equal(await button.getAttribute('data-comix-hid'),'tc0')
  await page.clock.fastForward(16_000)
  assert.deepEqual([reads,checks],[1,1])
})

test('Android never raises a remote desktop or treats a reconnected Mac as proof of verification',async t=>{
  const browser=await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE_PATH})
  t.after(()=>browser.close())
  const {page}=await open(t,browser,{responses:[{}],admin:true,reduced:true})
  let reads=0
  const checks=[]
  const states=[{pending:true},{pending:true,mac:true},{pending:false,completed:true},{pending:false,mac:true}]
  await page.route('**/api/comix/verification',route=>{
    checks.push(route.request().postDataJSON().focus)
    return route.fulfill({json:states.shift()})
  })
  await page.route('**/api/books/tc0?*',route=>{
    if(new URL(route.request().url()).searchParams.has('local'))return route.fulfill({json:{book:null}})
    if(++reads===1)return route.fulfill({status:503,json:{error:'Comix 需要人機驗證。'}})
    return route.fallback()
  })
  const poll=()=>page.evaluate(()=>window.dispatchEvent(new Event('transcomic:resume')))
  await page.locator('.card[data-hid=tc0]').first().tap()
  const notice=page.locator('.verify-comix')
  await notice.getByText(/請在 Mac 的 Chrome 開啟轉接/).waitFor()
  assert.equal(await notice.getByRole('button').count(),0)
  assert.equal(await notice.getByRole('link',{name:/Mac/}).count(),0)
  assert.equal(await notice.evaluate(el=>el.scrollWidth<=el.clientWidth&&el.getBoundingClientRect().right<=innerWidth),true)
  await poll()
  await notice.getByRole('button',{name:'顯示驗證分頁'}).waitFor()
  await poll()
  await notice.getByText(/已中斷/).waitFor()
  assert.equal(await notice.getByRole('button').count(),0)
  await poll()
  const retry=notice.getByRole('button',{name:'繼續載入'})
  await retry.waitFor()
  await page.clock.fastForward(12000)
  assert.equal(reads,1)
  assert.deepEqual(checks,[false,false,false,false])
  await retry.tap()
  await page.locator('.chapter-list .chapter').first().waitFor()
  assert.equal(reads,2)
})

test('a refused Android catalogue keeps saved chapters usable and picks up a completed import on return',async t=>{
  const browser=await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE_PATH})
  t.after(()=>browser.close())
  const {page}=await open(t,browser,{responses:[{}],admin:true})
  let local=0,reads=0,complete=false
  const series={...items[0],poster_url:items[0].poster.medium}
  await page.route('**/api/books/tc0?*',route=>{
    if(!new URL(route.request().url()).searchParams.has('local')){
      reads++
      return route.fulfill({status:503,json:{error:'Comix 需要在原站完成驗證（403）。'},headers:{'Retry-After':'300'}})
    }
    local++
    return route.fulfill({json:{book:{series,details:{},complete,refreshed:complete?Date.now():1,loadedPages:complete?3:1,
      chapterPages:{1:[3]},lastPage:3,chapters:(complete?[3,2,1]:[3,1]).map(number=>({number,id:number,series_hid:series.hid,status:'ready'}))}}})
  })
  await page.locator('.card[data-hid=tc0]').first().tap()
  const notice=page.locator('.verify-comix')
  await notice.waitFor()
  assert.match(await notice.innerText(),/驗證.*已儲存.*後可重試/)
  assert.equal(await page.getByRole('link',{name:/Chrome/}).count(),0)
  assert.equal(await notice.getByRole('link',{name:'開啟 Comix'}).getAttribute('target'),'_self')
  assert.equal(await page.getByRole('button',{name:'更新目錄'}).isDisabled(),true)
  assert.equal(await page.locator('.chapter-list .chapter').count(),2)
  await page.getByRole('button',{name:'章節排序'}).tap()
  assert.match(await page.locator('.chapter-list .chapter').first().innerText(),/第 1 話/)
  const search=page.getByRole('searchbox',{name:'搜尋章節'})
  await search.fill('2')
  await search.press('Enter')
  await search.clear()
  const cachedCheck=page.waitForResponse(r=>r.url().includes('/books/tc0?local=1'))
  await page.evaluate(()=>{for(let i=0;i<2;i++)window.dispatchEvent(new Event('transcomic:resume'))})
  await (await cachedCheck).finished()
  assert.deepEqual([local,reads],[2,1])
  await page.clock.fastForward(299_000)
  assert.equal(await notice.getByRole('button',{name:'重試'}).count(),0)
  await page.clock.fastForward(2000)
  await notice.getByRole('button',{name:'重試'}).waitFor()
  assert.equal(reads,1)
  complete=true
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')))
  await notice.waitFor({state:'hidden'})
  assert.equal(await page.locator('.chapter-list .chapter').count(),3)
  assert.equal(local,3)
  assert.equal(reads,1)
})

test('Android keeps the same comic under the finger when reading progress arrives late',async t=>{
  const browser=await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE_PATH})
  t.after(()=>browser.close())
  for(const scenario of [
    {name:'first row',y:290},
    {name:'native scroll anchoring on a lower row',y:670,row:1},
    {name:'reduced motion',y:350,width:360,height:640,reduced:true},
    {name:'detail back',y:350,width:360,height:640,back:'button'},
    {name:'system back on a scrolled lower row',y:680,width:360,height:640,row:1,column:1,back:'system',reduced:true},
    {name:'empty progress',y:290,empty:true},
    {name:'top of the home page',y:0},
    {name:'typing in the search field',y:140,typing:true},
  ])await t.test(scenario.name,async t=>{
    const {page,library}=await open(t,browser,scenario)
    const rail=page.locator('.carousel').nth(scenario.row??0)
    const card=rail.locator('.card').nth(scenario.column??0)
    if(scenario.column)await card.evaluate(el=>el.scrollIntoView({block:'nearest',inline:'start',behavior:'instant'}))
    await page.evaluate(y=>scrollTo({top:y,behavior:'instant'}),scenario.y)
    const target=scenario.typing?page.getByRole('searchbox'):card
    if(scenario.typing){
      await target.fill('冬夜')
      assert.equal(await target.evaluate(el=>el.closest('.searchbox').getAnimations().length),0)
    }
    const before=await position(target)
    if(scenario.y)assert.ok(before.hit)
    if(scenario.back){
      await card.tap()
      await page.locator('.detail-actions').waitFor()
    }
    const loaded=page.waitForResponse(r=>r.url().endsWith('/api/library'))
    library.resolve(scenario.empty?[]:marks)
    await (await loaded).finished()
    if(scenario.back){
      await page.getByRole('button',{name:'繼續第 1 話'}).waitFor()
      if(scenario.back==='system')await page.goBack()
      else await page.locator('.detail-back button').tap()
      await rail.locator('.card[data-returned]').waitFor()
    }
    if(!scenario.empty)await page.locator('.resume').waitFor()
    const after=await position(target)
    assert.equal(await page.locator('.resume>button').count(),scenario.empty?0:3)
    if(!scenario.y)assert.equal(await page.evaluate(()=>scrollY),0)
    else {
      assert.ok(Math.abs(before.y-after.y)<=1,'card moved from '+before.y+' to '+after.y)
      assert.equal(after.x,before.x)
      assert.ok(after.hit)
    }
  })
})

test('returning to a recent partial shelf resumes the interrupted full catalogue request',async t=>{
  const browser=await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE_PATH})
  t.after(()=>browser.close())
  const {page,queries,refresh}=await open(t,browser,{
    reduced:true,stale:true,responses:[{stale:true,updated:Date.parse('2026-01-01T00:00:00Z')}],
  })
  assert.equal(await page.locator('.card-name').first().textContent(),'冬夜')
  assert.equal(queries.length,2)
  const tabs=page.locator('.nav button,.tc-dock [role=tab]')
  await tabs.nth(1).evaluate(el=>el.click())
  await page.locator('.title-line').waitFor()
  refresh.resolve(503)
  await tabs.first().evaluate(el=>el.click())
  await page.getByText('更新後的書名',{exact:true}).first().waitFor()
  assert.deepEqual(queries.map(q=>q.get('snapshot')),['1',null,'1'])
  assert.equal(await page.locator('.saved-note').count(),0)
})

test('Background refresh distinguishes access errors from a temporary outage',async t=>{
  const browser=await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE_PATH})
  t.after(()=>browser.close())
  for(const [query,status] of [['',403],['?q=winter',401],['',503]])await t.test(String(status),async t=>{
    const {page,refresh,reads}=await open(t,browser,{query,stale:true})
    refresh.resolve(status)
    const error=status===503?page.locator('.saved-note'):page.getByRole('alert').filter({hasText:'暫時未能核實漫畫權限'})
    await error.waitFor()
    if(status===503)assert.ok(await page.locator('.card').count())
    else {
      assert.equal(await page.locator('.card,.saved-note').count(),0)
      await page.evaluate(()=>window.dispatchEvent(new Event('online')))
      await position(error)
    }
    assert.equal(reads(),2)
    await error.getByRole('button',{name:status===503?'重新連接':'重試'}).tap()
    await error.waitFor({state:'detached'})
    await page.locator('.card').first().waitFor()
    assert.equal(reads(),3)
    assert.equal(await error.count(),0)
  })
})

test('visible covers self-heal without an online event and respect refusals, cooldowns and unmount',async t=>{
  const browser=await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE_PATH})
  t.after(()=>browser.close())
  const calls=Array(items.length).fill(0)
  const {page}=await open(t,browser,{query:'?q=winter',responses:[{}],reduced:true,width:390,height:780,cover:(route,url)=>{
    const id=Number(url.searchParams.get('url').split('/').at(-1))
    const count=++calls[id]
    if((id===0&&count===1)||id===4)return route.fulfill({status:503})
    if(id===1&&count===1)return route.fulfill({status:429,headers:{'Retry-After':'30'}})
    if(id===2)return route.fulfill({status:403})
    if(id===3&&!url.searchParams.has('retry'))return route.fulfill({body:'broken',contentType:'image/webp'})
  }})
  const card=id=>page.locator('.card[data-hid="tc'+id+'"]')
  for(const id of [0,1,2,4])await card(id).locator('.cover-fallback').waitFor()
  await card(3).locator('img.loaded').waitFor()
  await page.clock.fastForward(4999)
  assert.equal(calls[0],1)
  await page.clock.fastForward(1)
  await card(0).locator('img.loaded').waitFor()
  await page.evaluate(()=>window.dispatchEvent(new Event('online')))
  await page.clock.fastForward(24_999)
  assert.deepEqual(calls.slice(0,4),[2,1,1,2])
  await page.clock.fastForward(1)
  await card(1).locator('img.loaded').waitFor()
  assert.equal(calls[1],2)
  await page.getByRole('tab',{name:'我的書庫'}).evaluate(el=>el.click())
  await page.locator('.title-line').waitFor()
  const before=calls.slice()
  await page.clock.fastForward(120_000)
  assert.deepEqual(calls,before)
})

test('a grid resumes once after the paired Mac confirms the challenge, leaving plain 403s untouched',async t=>{
  const browser=await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE_PATH})
  t.after(()=>browser.close())
  const loads=Array(items.length).fill(0)
  let checks=0
  const {page}=await open(t,browser,{query:'?q=winter',responses:[{}],admin:true,reduced:true,width:390,height:780,cover:(route,url)=>{
    const id=Number(url.searchParams.get('url').split('/').at(-1))
    loads[id]++
    if(id===2)return route.fulfill({status:403})
    if(checks<2)return route.fulfill({status:503,headers:{'X-Transcomic-Verification':'mac'},json:{error:'Comix 需要人機驗證。'}})
  }})
  await page.route('**/api/comix/verification',route=>{
    assert.equal(route.request().method(),'POST')
    assert.equal(route.request().headers()['x-transcomic-scope'],'reader')
    assert.deepEqual(route.request().postDataJSON(),{focus:false})
    return route.fulfill({headers:{'X-Transcomic-Scope':'reader'},json:{mac:true,pending:++checks===1,completed:checks===2}})
  })
  await page.locator('.card[data-hid="tc2"] .cover-fallback').waitFor()
  for(let i=1;i<=2;i++){
    const checked=page.waitForEvent('requestfinished',req=>req.url().endsWith('/comix/verification'))
    await page.clock.fastForward(3000)
    await checked
    assert.equal(checks,i)
    if(i===1)assert.deepEqual(loads,[1,1,1,1,1,1])
  }
  for(const id of [0,1,3,4,5])await page.locator('.card[data-hid="tc'+id+'"] img.loaded').waitFor()
  await page.clock.fastForward(120_000)
  assert.deepEqual(loads,[2,2,1,2,2,2])
  assert.equal(checks,2)
})

test('Cached HTTP 200 lists recover only when the server allows another read',async t=>{
  const browser=await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE_PATH})
  t.after(()=>browser.close())
  for(const [name,query,responses] of [
    ['discover across a tab switch','',[{cached:true,retryAfter:20}]],
    ['search after a stale snapshot','?q=winter',[{stale:true},{cached:true,retryAfter:20}]],
    ['mixed stale and unavailable search pages','?q=winter',[{stale:true,cached:true,retryAfter:20}]],
    ['no retry hint','?q=winter',[{cached:true}]],
  ])await t.test(name,async t=>{
    const {page,queries}=await open(t,browser,{query,responses,reduced:true})
    const note=page.locator('.saved-note')
    await note.getByRole('button',{name:'重新連接'}).waitFor()
    if(!query){
      const tabs=page.locator('.nav button,.tc-dock [role=tab]')
      await tabs.nth(1).evaluate(el=>el.click())
      await page.locator('.title-line').waitFor()
      await tabs.first().evaluate(el=>el.click())
      await note.waitFor()
    }
    await page.evaluate(()=>window.dispatchEvent(new Event('online')))
    await page.clock.fastForward(19_999)
    assert.equal(queries.length,responses.length)
    assert.equal(queries[0].get('snapshot'),'1')
    assert.equal(await page.locator('.card-name').first().textContent(),'冬夜')
    assert.equal(await page.getByRole('alert').count(),0)
    await page.clock.fastForward(1)
    if(responses.at(-1).retryAfter){
      await page.getByText('更新後的書名',{exact:true}).first().waitFor()
      assert.equal(await note.count(),0)
      assert.equal(queries.at(-1).get('recover'),'1')
      assert.equal(queries.at(-1).has('snapshot')||queries.at(-1).has('refresh'),false)
    }
    await page.clock.fastForward(120_000)
    assert.equal(queries.length,responses.length+Number(!!responses.at(-1).retryAfter))
  })
})
