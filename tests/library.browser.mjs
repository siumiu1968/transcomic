// Run after npm run build with BROWSER_EXECUTABLE_PATH pointing at Chromium.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { chromium } from 'playwright-core'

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
    if(path==='/transcomic/api/jobs'||path==='/transcomic/api/catalogue/chinese')return json({items:[]})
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
  // A stale or interrupted lazy import must not strand all three tabs.
  await page.route(/\/AndroidDock-[\w-]+\.js$/,r=>r.abort())
  await page.reload()
  const fallback=page.locator('.nav button')
  await fallback.first().tap()
  await page.waitForURL(home)
  await fallback.last().tap()
  await page.waitForURL(home+'?view=jobs')
  await fallback.nth(1).tap()
  await search.waitFor()
})
