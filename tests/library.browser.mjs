// Run after npm run build with BROWSER_EXECUTABLE_PATH pointing at Chromium.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { chromium } from 'playwright-core'

test('Android bundles the original versioned Anime navigation assets unchanged',async()=>{
  for(const [file,digest] of [
    ['public/assets/anime-glisse-nav-e3e30a4dffe0.js','e3e30a4dffe011acd211b513e666c4b8a9a5fa24903d822414acea7198e94db0'],
    ['src/anime-glisse-nav-fc721839e2bd.css','fc721839e2bd9c09d311908e9e5abad9592183384676ce9d295369fc20157a7b'],
  ]){
    assert.equal(createHash('sha256').update(await readFile(new URL('../'+file,import.meta.url))).digest('hex'),digest)
  }
})

test('Android shelf return, account isolation and independent save retries',async t=>{
  const browser=await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE_PATH})
  t.after(()=>browser.close())
  const page=await browser.newPage({viewport:{width:320,height:568},isMobile:true,hasTouch:true,
    userAgent:'Mozilla/5.0 (Android) TransComicAndroid/1.0',serviceWorkers:'block'})
  page.setDefaultTimeout(5000)
  const home='http://127.0.0.1/transcomic/'
  const books=['Moon Z','Moon A','Sun'].map((title,i)=>({hid:'tc'+i,title,alt_titles:'',poster_url:'',
    source_language:'en',synopsis:'為了尋找失落的王國，他們踏上一段旅程。',chapter_count:1,translated_count:0}))
  const errors=[],writes=[]
  let account='first',saved=true,failWrite=false,failCatalogue=false
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url()),path=url.pathname
    if(url.origin!==new URL(home).origin)return route.abort()
    const json=(body,status=200)=>route.fulfill({status,json:body,headers:{'X-Transcomic-Scope':account}})
    if(path==='/transcomic/'||/^\/transcomic\/(assets|fonts)\/[\w.-]+\.(js|css|woff2)$/.test(path)){
      const file=path.slice('/transcomic/'.length)||'index.html'
      return route.fulfill({body:await readFile(new URL('../dist/'+file,import.meta.url)),
        contentType:({js:'text/javascript',css:'text/css',woff2:'font/woff2',html:'text/html'})[file.split('.').pop()]})
    }
    if(path==='/hermes-auth/me')return json({user:{uid:account,name:account,role:'super_admin',photo_url:'/avatar.png'}})
    if(path==='/transcomic/api/discover')return json({trending:[],updates:[],newTitles:[],updated:Date.now()})
    if(path==='/transcomic/api/library')return json({items:books.filter(b=>saved||b.hid!=='tc1'),marks:[]})
    if(path==='/transcomic/api/translation-status')return json({premium:{allowed:true,automatic:true}})
    if(path==='/transcomic/api/jobs')return json({items:[],active:123})
    if(path==='/transcomic/api/catalogue/chinese')return json({items:[]})
    if(path==='/transcomic/api/books/tc1'){
      if(failCatalogue)return json({error:'目錄暫時無法更新。'},503)
      return json({book:{series:books[1],saved,details:{},complete:true,refreshed:Date.now(),
        chapters:[{id:42,number:1,series_hid:'tc1',status:'ready'}]}})
    }
    if(path==='/transcomic/api/library/tc1'){
      writes.push(req.method())
      if(failWrite)return json({error:'連線中斷。'},503)
      saved=req.method()==='POST'
      return json({ok:true})
    }
    return route.fulfill({status:404})
  })
  const shelf=page.locator('.nav a,.nav button,.tc-dock [role=tab]').filter({hasText:'我的書庫'})
  const search=page.getByRole('searchbox',{name:'搜尋書庫'})
  const sort=page.getByRole('combobox',{name:'書庫排序'})
  const cards=page.locator('.book-grid .card')
  const back=page.locator('.detail-back button')
  const save=page.locator('.detail-actions .secondary')
  const feedback=page.locator('.save-feedback [role=alert]')
  const catalogue=page.getByRole('alert').filter({hasText:'目錄暫時無法更新'})
  await page.goto(home)
  await page.getByRole('button',{name:/first · Aulama ID/}).waitFor()
  await shelf.tap()
  await search.fill('Moon')
  await sort.tap()
  await page.getByRole('option',{name:'按書名'}).tap()
  for(const method of ['native','back','dock']){
    await cards.first().tap()
    await save.waitFor()
    assert.equal(page.url(),home+'?view=library&book=tc1')
    if(method==='native')await page.goBack()
    else if(method==='back')await back.tap()
    else await shelf.tap()
    await search.waitFor()
    assert.equal(await search.inputValue(),'Moon')
    assert.equal(await sort.textContent(),'按書名')
    assert.deepEqual(await cards.evaluateAll(els=>els.map(el=>el.dataset.hid)),['tc1','tc0'])
  }
  await page.goBack()
  await page.locator('.splash').waitFor()
  assert.equal(page.url(),home)
  await shelf.tap()
  await search.waitFor()
  assert.equal(await search.inputValue(),'Moon')
  assert.equal(await page.evaluate(()=>[location.href,JSON.stringify(history.state),JSON.stringify(localStorage),
    JSON.stringify(sessionStorage)].some(value=>value.includes('Moon'))),false)
  account='second'
  await page.evaluate(()=>window.dispatchEvent(new Event('aulama:check-session')))
  await page.getByRole('button',{name:/second · Aulama ID/}).waitFor()
  await shelf.tap()
  assert.equal(await search.inputValue(),'')
  assert.equal(await sort.textContent(),'最近更新')

  await page.goto(home+'?view=library&book=tc1')
  await page.getByRole('tablist',{name:'漫畫導覽'}).waitFor()
  await save.waitFor()
  const depth=await page.evaluate(()=>history.length)
  failWrite=true
  await save.tap()
  await feedback.waitFor()
  assert.match(await feedback.textContent(),/未能移出書庫/)
  const box=await feedback.boundingBox(),dock=await page.locator('.dock-slot,.nav').boundingBox()
  assert.ok(box.y>=0&&box.y+box.height<=dock.y)
  failCatalogue=true
  await page.getByRole('button',{name:'更新目錄'}).tap()
  await catalogue.waitFor()
  await feedback.waitFor()
  failWrite=false
  await feedback.getByRole('button',{name:'重試'}).tap()
  await page.getByRole('button',{name:'加入書庫',exact:true}).waitFor()
  assert.equal(await feedback.count(),0)
  assert.equal(await catalogue.count(),1)
  failCatalogue=false
  await catalogue.getByRole('button',{name:'重試'}).tap()
  await catalogue.waitFor({state:'detached'})
  assert.deepEqual(writes,['DELETE','DELETE'])
  failWrite=true
  await save.tap()
  await feedback.waitFor()
  assert.match(await feedback.textContent(),/未能加入書庫/)
  await page.getByRole('button',{name:'已翻譯',exact:true}).tap()
  await feedback.waitFor()
  failWrite=false
  await feedback.getByRole('button',{name:'重試'}).tap()
  await page.getByRole('button',{name:'已加入書庫',exact:true}).waitFor()
  assert.deepEqual(writes,['DELETE','DELETE','POST','POST'])
  await back.tap()
  await search.waitFor()
  assert.equal(page.url(),home+'?view=library')
  assert.equal(await page.evaluate(()=>history.length),depth)
  assert.deepEqual(errors,[])

  const tabs=page.getByRole('tablist',{name:'漫畫導覽'}).getByRole('tab')
  await tabs.nth(1).focus()
  await page.keyboard.press('ArrowLeft')
  await page.waitForURL(home)
  assert.equal(await tabs.first().getAttribute('aria-selected'),'true')
  assert.equal(await tabs.first().evaluate(el=>getComputedStyle(el).outlineStyle),'solid')
  await tabs.nth(1).tap()
  await search.waitFor()
  assert.equal(await tabs.nth(1).evaluate(el=>getComputedStyle(el).outlineStyle),'none')
  const tabBar=page.getByRole('tablist',{name:'漫畫導覽'})
  const badge=page.locator('.dock-slot b')
  await badge.waitFor()
  assert.equal(await badge.textContent(),'99+')
  await page.getByRole('tab',{name:/翻譯進度.*123 話處理中/}).waitFor()
  for(const width of [320,390,800]){
    await page.setViewportSize({width,height:Math.max(568,width+240)})
    const rect=await badge.boundingBox()
    assert.ok(rect.x+rect.width<=width)
    assert.ok(await tabBar.evaluate((bar,bottom)=>{
      return bar.matches('.glisse-preview-bar:not(.is-mobile)')&&[...bar.querySelectorAll('.lg-tab,.lg-tab-copy')].every(el=>{
        const box=el.getBoundingClientRect()
        const icon=el.querySelector('svg').getBoundingClientRect()
        const label=el.querySelector('.lg-tab-label').getBoundingClientRect()
        return box.height>=44&&icon.width>0&&icon.left>=box.left&&icon.right<label.left&&
          label.right<=box.right&&label.top>bottom&&Math.abs(icon.y+icon.height/2-label.y-label.height/2)<1
      })
    },rect.y+rect.height))
  }
  const start=await tabs.nth(1).boundingBox(),end=await tabs.first().boundingBox()
  await page.mouse.move(start.x+start.width/2,start.y+22)
  await page.mouse.down()
  await page.mouse.move(end.x+end.width/2,start.y+22,{steps:6})
  assert.ok(await tabBar.evaluate(bar=>bar.hasAttribute('data-lifted')))
  const lens=page.locator('.tc-dock .glisse-preview-bar[data-painted-glass]')
  if(await page.locator('.tc-dock .reference-nav-canvas').count())await lens.waitFor()
  await page.mouse.up()
  await page.waitForURL(home)
  await lens.waitFor({state:'detached'})
  await page.setViewportSize({width:320,height:568})
  await tabs.nth(1).tap()
  await search.waitFor()
  // WebView can enlarge text without increasing the width of a tab.
  const root=page.locator('.tc.android')
  await root.evaluate(el=>el.style.fontSize='28px')
  const countBox=await badge.boundingBox()
  assert.ok(await tabs.evaluateAll((buttons,bottom)=>buttons.every(el=>
    el.scrollWidth<=el.clientWidth&&el.querySelector('.lg-tab-label').getBoundingClientRect().top>=bottom
  ),countBox.y+countBox.height))
  // The normal controls must work while Anime's module is offline.
  let interrupted=true,hits=0
  await page.route(/\/anime-glisse-nav-[\w-]+\.js(?:\?.*)?$/,r=>{
    hits++
    return interrupted?r.abort('internetdisconnected'):r.fallback()
  })
  await page.reload()
  const fallback=page.locator('.nav button')
  await fallback.first().tap()
  assert.ok(await fallback.evaluateAll(buttons=>buttons.length===3&&buttons.every(el=>
    getComputedStyle(el).flexDirection==='row'&&el.clientHeight>=44&&el.scrollWidth<=el.clientWidth)))
  await page.waitForURL(home)
  await fallback.last().tap()
  await page.waitForURL(home+'?view=jobs')
  await fallback.nth(1).tap()
  await search.waitFor()
  await search.fill('Moon')
  interrupted=false
  await page.evaluate(()=>{
    window.dispatchEvent(new Event('online'))
    window.dispatchEvent(new Event('online'))
  })
  await tabs.nth(1).waitFor()
  assert.equal(await tabs.nth(1).getAttribute('aria-selected'),'true')
  assert.equal(await search.inputValue(),'Moon')
  assert.equal(await fallback.count(),0)
  assert.equal(hits,2)
  assert.deepEqual(writes,['DELETE','DELETE','POST','POST'])
  assert.deepEqual(errors,[])
})

test('Android tabs load independently and resume after a long outage without replaying any writes',async t=>{
  const browser=await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE_PATH})
  t.after(()=>browser.close())
  const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,
    userAgent:'Mozilla/5.0 (Android) TransComicAndroid/1.0',serviceWorkers:'block'})
  page.setDefaultTimeout(6000)
  const home='http://127.0.0.1/transcomic/'
  const entry={hid:'aa1',title:'冬夜',poster_url:'',alt_titles:'',chapter_count:1}
  const errors=[],writes=[]
  let libraries=0,permissions=0,accounts=0,feeds=0,full=0,books=0
  await page.clock.install({time:new Date('2026-01-01T00:00:00Z')})
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'))
  page.on('pageerror',error=>errors.push(error.message))
  await page.route('**/*',async route=>{
    const request=route.request(),url=new URL(request.url()),path=url.pathname
    if(url.origin!==new URL(home).origin)return route.abort()
    if(request.method()!=='GET')writes.push(path)
    const json=(body,status=200,headers={})=>route.fulfill({status,json:body,headers:{'X-Transcomic-Scope':'same',...headers}})
    const fail=(error,seconds)=>json({error},503,seconds?{'Retry-After':String(seconds)}:{})
    if(path==='/transcomic/'||/^\/transcomic\/(assets|fonts)\/[\w.-]+\.(js|css|woff2)$/.test(path)){
      const file=path.slice('/transcomic/'.length)||'index.html'
      return route.fulfill({body:await readFile(new URL('../dist/'+file,import.meta.url)),
        contentType:({js:'text/javascript',css:'text/css',woff2:'font/woff2',html:'text/html'})[file.split('.').pop()]})
    }
    if(path==='/hermes-auth/me')return ++accounts<3?fail('稍後連接'):json({user:{uid:'same',role:'super_admin',photo_url:'/avatar.png',name:'Reader'}})
    if(path==='/transcomic/api/library'){
      if(++libraries===1)return // leave pending until its deadline
      if(libraries<5)return fail('等候書庫 '+libraries,libraries===2?45:0)
      return json({items:[entry],marks:[]})
    }
    if(path==='/transcomic/api/translation-status'){
      if(++permissions===1)return
      return json({premium:{allowed:true,automatic:true}})
    }
    if(path==='/transcomic/api/discover'){
      if(++feeds===1)return fail('暫時沒有書目')
      return json({trending:[entry],updates:[],newTitles:[],updated:Date.now()})
    }
    if(path==='/transcomic/api/jobs'){
      if(url.searchParams.has('full')&&++full<3)return fail('翻譯進度稍後重試 '+full,25)
      return json({items:[]})
    }
    if(path==='/transcomic/api/books/aa1'){
      if(++books<3)return fail('等候目錄 '+books)
      return json({book:{series:entry,details:{},complete:true,refreshed:Date.now(),
        chapters:[{id:32,number:1,series_hid:'aa1',status:'ready'}]}})
    }
    return route.fulfill({status:404})
  })
  const tick=ms=>page.clock.fastForward(ms)
  const see=text=>page.getByText(text,{exact:true}).first().waitFor()
  const tabs=page.getByRole('tablist',{name:'漫畫導覽'}).getByRole('tab')
  const tab=async n=>{await tabs.nth(n).evaluate(button=>button.click())}
  const online=value=>page.evaluate(value=>Object.defineProperty(navigator,'onLine',{configurable:true,value})&&null,value)
  await page.goto(home)
  await see('暫時沒有書目')
  await tick(5000)
  await see('人氣漫畫')
  await tabs.last().waitFor()
  assert.deepEqual([libraries,permissions],[1,1])
  await tab(1)
  await page.locator('.title-line h1').waitFor()
  assert.equal(await page.getByText('書庫還未有漫畫').count(),0)
  await tab(2)
  await see('翻譯進度稍後重試 1')
  const access=page.waitForResponse(/\/api\/translation-status$/)
  await tick(12_000)
  await page.getByRole('button',{name:'Reader · Aulama ID'}).waitFor()
  await page.evaluate(()=>window.dispatchEvent(new Event('online')))
  await (await access).finished()
  await tab(0)
  await see('人氣漫畫')
  await tab(2)
  await see('翻譯進度稍後重試 1')
  await tick(12_999)
  assert.equal(full,1)
  await tick(1)
  await see('翻譯進度稍後重試 2')
  await tick(25_000)
  await see('未有翻譯紀錄')
  await tab(1)
  await see('連線逾時。')
  await tick(5000)
  await see('等候書庫 2')
  const renewed=page.waitForResponse(/\/api\/translation-status$/)
  await page.getByRole('alert').getByRole('button',{name:'重試'}).evaluate(button=>button.click())
  await (await renewed).finished()
  assert.equal(libraries,2)
  await page.evaluate(()=>window.dispatchEvent(new Event('online')))
  await tick(44_999)
  assert.equal(libraries,2)
  await tick(1)
  await see('等候書庫 3')
  await online(false)
  await tick(180_000)
  assert.equal(libraries,3)
  await online(true) // WebView missed the network event
  await tick(8000)
  await see('等候書庫 4')
  await tick(60_000)
  await page.locator('.book-grid .card').evaluate(button=>button.click())
  for(let n=1;n<3;n++){
    await see('等候目錄 '+n)
    await tick(15_000)
  }
  await page.locator('.chapter-heading').waitFor()
  await tick(180_000)
  assert.deepEqual([libraries,feeds,books,permissions],[5,2,3,3])
  assert.deepEqual(writes,[])
  assert.deepEqual(errors,[])

  // No live service. The first job starts, but its POST never returns to
  // the reader. Only a receipt from the same account may confirm it.
  const ids=[],lookups=[]
  await page.emulateMedia({reducedMotion:'reduce'})
  await page.route(/\/api\/premium\/batch$/,route=>{
    assert.equal(route.request().method(),'POST')
    const id=route.request().headers()['x-transcomic-request']
    assert.match(id,/^[0-9a-f-]{36}$/)
    ids.push(id)
    if(ids.length===2)return route.abort('failed')
  })
  const receipt=/\/api\/premium\/submissions\/[0-9a-f-]+$/
  await page.route(receipt,route=>{
    const req=route.request()
    assert.equal(req.method(),'GET')
    assert.equal(req.headers()['x-transcomic-scope'],'same')
    lookups.push(req.url().split('/').pop())
    return route.fulfill({headers:{'X-Transcomic-Scope':'same'},status:ids.length===1?200:404,
      json:ids.length===1?{jobs:[{id:'received'}],joined:[],reused:[]}:{error:'missing'}})
  })
  const press=name=>page.getByRole('button',{name,exact:true}).evaluate(button=>button.click())
  const send=async()=>{
    await press('翻譯全套')
    const post=page.waitForRequest(/\/api\/premium\/batch$/)
    await press('開始翻譯')
    await post
  }
  await send()
  await tick(20_000)
  await see('已加入翻譯 1 話。')
  assert.equal(ids.length,1)
  assert.deepEqual(lookups,[ids[0]])
  const missing=page.waitForResponse(receipt)
  await send()
  await (await missing).finished()
  // Let fetch deliver the mocked body before advancing the virtual timer.
  await page.evaluate(()=>null)
  const secondLookup=page.waitForResponse(receipt)
  await tick(1200)
  await (await secondLookup).finished()
  const dialog=page.getByRole('dialog',{name:'翻譯全套'})
  await dialog.getByText(/確認是否已提交/).waitFor()
  assert.equal(await dialog.getByRole('button',{name:'開始翻譯'}).count(),0)
  await dialog.getByRole('button',{name:'返回',exact:true}).evaluate(button=>button.click())
  await tick(60_000)
  assert.equal(ids.length,2)
  assert.notEqual(ids[0],ids[1])
  assert.deepEqual(lookups,[ids[0],ids[1],ids[1]])
  assert.deepEqual(errors,[])
})
