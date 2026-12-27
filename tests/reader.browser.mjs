// Run after npm run build with BROWSER_EXECUTABLE_PATH pointing at Chromium.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { chromium } from 'playwright-core'
import sharp from 'sharp'

const bundle=/^\/transcomic\/(?:assets\/[\w.-]+\.(?:js|css|woff2))?$/
async function serveBundle(route,p){
  const file=p.slice('/transcomic/'.length)||'index.html'
  return route.fulfill({body:await readFile(new URL('../dist/'+file,import.meta.url)),
    contentType:({js:'text/javascript',css:'text/css',woff2:'font/woff2',html:'text/html'})[file.split('.').pop()]})
}

// Exercise the production React bundle, including off-screen memoized figures.
// No network requests, real accounts, reading history, or comic pages are used.
test('reader recovers after a source pause, reconnection and a failed prefetch',async t=>{
  const browser=await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE_PATH})
  t.after(()=>browser.close())
  const page=await browser.newPage()
  page.setDefaultTimeout(5000)
  const picture=await sharp({create:{width:80,height:120,channels:3,background:'white'}}).webp().toBuffer()
  const series={hid:'demo',title:'示例',alt_titles:''}
  const chapter={id:42,number:1,series_hid:series.hid}
  const pages=Array.from({length:20},(_,i)=>({
    position:i+1,width:80,height:120,originalUrl:'/transcomic/api/source-image?chapterId=42&position='+(i+1)
  }))
  const calls=[],marks=[],errors=[]
  let scenario='cooldown'
  page.on('pageerror',e=>errors.push(e.message))
  await page.addInitScript(()=>localStorage.setItem('transcomic:layout','"single"'))
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url()),p=url.pathname
    const json=(value,status=200,headers={})=>route.fulfill({json:value,status,headers:{'X-Transcomic-Scope':'demo',...headers}})
    if(url.origin!=='https://reader.test')return route.abort()
    if(bundle.test(p))return serveBundle(route,p)
    if(p==='/hermes-auth/me')return json({user:{uid:'demo',role:'super_admin'}})
    if(p==='/transcomic/api/library')return json({items:[],marks:[]})
    if(p==='/transcomic/api/translation-status')return json({premium:{allowed:true,automatic:true}})
    if(p==='/transcomic/api/chapters/42/pages')return json({series,chapter,pages})
    if(p==='/transcomic/api/books/demo')return json({book:{series,details:{},chapters:[chapter],complete:true}})
    if(p==='/transcomic/api/jobs')return json({items:[]})
    if(p==='/transcomic/api/reading'){marks.push(route.request().postDataJSON().page);return json({})}
    if(p==='/transcomic/api/source-image'){
      const position=Number(url.searchParams.get('position'))
      calls.push({position,at:Date.now()})
      if(scenario==='cooldown'&&calls.length===1)return json({error:'暫時無法讀取'},503,{'Retry-After':'1'})
      if(scenario==='offline'||scenario==='cooldown'&&position===2)return json({error:'暫時無法讀取'},503)
      return route.fulfill({body:picture,contentType:'image/webp',headers:{'X-Transcomic-Scope':'demo'}})
    }
    return route.fulfill({status:404})
  })
  const open=()=>page.goto('https://reader.test/transcomic/?book=demo&read=42')
  const ready=n=>page.locator('figure.page.ready[data-index="'+(n-1)+'"]').waitFor()
  await open()
  await page.locator('.page.error').waitFor()
  await page.evaluate(()=>window.dispatchEvent(new Event('online')))
  await ready(1)
  assert.ok(calls[1].at-calls[0].at>=1000)
  await page.locator('figure.page.error[hidden]').waitFor({state:'attached'})
  scenario='available'
  await page.getByRole('button',{name:'下一頁',exact:true}).click()
  await ready(2)
  await page.locator('figure.page.ready[hidden]').waitFor({state:'attached'})
  assert.deepEqual(calls.map(c=>c.position),[1,1,2,2,3])
  const range=await page.getByRole('slider').boundingBox()
  const y=range.y+range.height/2
  await page.mouse.move(range.x+8,y)
  await page.mouse.down()
  await page.mouse.move(range.x+range.width-8,y,{steps:15})
  assert.equal(calls.length,5)
  await page.mouse.up()
  await ready(20)
  assert.ok(!marks.some(p=>p>2&&p<20))
  scenario='offline'
  await open()
  await page.locator('.page.error').waitFor()
  await page.context().setOffline(true)
  await page.waitForFunction(()=>!navigator.onLine)
  scenario='available'
  await page.context().setOffline(false)
  await ready(1)
  assert.deepEqual(errors,[])
})

test('Android reader chapter navigation',async t=>{
  const browser=await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE_PATH})
  t.after(()=>browser.close())
  const page=await browser.newPage({hasTouch:true,isMobile:true,viewport:{width:390,height:844},userAgent:'TransComicAndroid/test'})
  page.setDefaultTimeout(5000)
  const picture=await sharp({create:{width:80,height:120,channels:3,background:'white'}}).webp().toBuffer()
  const series={hid:'demo',title:'示例',alt_titles:''}
  // The catalogue can be stale. The previous chapter actually has five pages.
  const chapters=[{id:42,number:2,page_count:3},{id:41,number:1,page_count:2}]
  const mark={...chapters[0],hid:series.hid,title:series.title,total:3,page:1,time:1}
  const home='http://127.0.0.1/transcomic/'
  let jobCalls=0
  await page.addInitScript(()=>localStorage.setItem('transcomic:layout',JSON.stringify(new URL(location.href).searchParams.get('layout')||'long')))
  await page.route('**/*',route=>{
    const url=new URL(route.request().url()),p=url.pathname
    const json=value=>route.fulfill({json:value,headers:{'X-Transcomic-Scope':'demo'}})
    if(url.origin!=='http://127.0.0.1')return route.abort()
    if(bundle.test(p))return serveBundle(route,p)
    if(p==='/hermes-auth/me')return json({user:{uid:'demo',role:'super_admin'}})
    if(p==='/transcomic/api/library')return json({items:[],marks:[mark]})
    if(p==='/transcomic/api/translation-status')return json({premium:{allowed:true,automatic:true}})
    if(p==='/transcomic/api/discover')return json({trending:[],updates:[],newTitles:[]})
    if(p==='/transcomic/api/jobs'){jobCalls++;return json({items:[]})}
    if(p==='/transcomic/api/books/demo')return json({book:{series,details:{},chapters,complete:true,refreshed:Date.now()}})
    if(p==='/transcomic/api/reading')return json({})
    if(p==='/transcomic/api/chapters/42/previews')return json({images:{}})
    const chapter=chapters.find(c=>p==='/transcomic/api/chapters/'+c.id+'/pages')
    if(chapter){
      const pages=Array.from({length:chapter.id===41?5:3},(_,i)=>({
        position:i+1,width:80,height:120,editVersion:'test',originalUrl:'/transcomic/api/media/original/'+chapter.id+'/'+(i+1)
      }))
      return json({series,chapter,pages})
    }
    if(p.startsWith('/transcomic/api/media/original/'))return route.fulfill({body:picture,contentType:'image/webp'})
    return route.fulfill({status:404})
  })
  const button=name=>page.getByRole('button',{name,exact:true})
  for(const layout of ['long','single','double'])await t.test('turning back opens the last page in '+layout,async()=>{
    await page.goto(home+'?book=demo&read=42&layout='+layout)
    await page.locator('.reader-body.'+layout+' .page.ready').first().waitFor()
    const recorded=page.waitForRequest(r=>r.url().endsWith('/api/reading')&&r.postDataJSON().id===41)
    await button('上一話').tap()
    assert.deepEqual((await recorded).postDataJSON(),{id:41,page:5})
    await page.locator('.page.ready[data-index="4"]').waitFor()
    assert.equal(await page.locator('dialog[open]').count(),0)
    await button('下一話').tap()
    await page.waitForURL(home+'?book=demo&read=42')
    await page.locator('.page.ready[data-index="0"]').waitFor()
    assert.equal(await page.getByRole('slider').inputValue(),'1')
  })
  await t.test('a long strip restores the same panel only for the matching account, chapter and page',async()=>{
    assert.equal(jobCalls,0)
    const key='transcomic:demo:reader:strip:demo'
    const view=page.locator('.reader-body.long')
    const ready=()=>page.locator('.page.ready[data-index="0"]').waitFor()
    const offset=()=>view.evaluate(el=>el.scrollTop)
    await page.goto(home+'?book=demo&read=42&layout=long')
    await ready()
    await view.evaluate(el=>{el.scrollTop=243})
    await page.waitForFunction(key=>JSON.parse(localStorage.getItem(key))?.v>.5,key)
    await page.reload()
    await ready()
    assert.ok(Math.abs(await offset()-243)<=2)
    await button('頁面目錄').tap()
    await button('第 1 頁').tap()
    await page.waitForFunction(()=>document.querySelector('transcomic-workspace').shadowRoot.querySelector('.reader-body').scrollTop===0)
    await page.reload()
    await ready()
    assert.equal(await offset(),0)
    for(const saved of [{id:41,page:1,v:.8},{id:42,page:2,v:.8},{id:42,page:1,v:7},null]){
      await page.goto(home)
      await page.evaluate(({key,saved})=>{
        localStorage.setItem('transcomic:other:reader:strip:demo',JSON.stringify({id:42,page:1,v:.8}))
        localStorage.setItem(key,JSON.stringify(saved))
      },{key,saved})
      await page.goto(home+'?book=demo&read=42&layout=long')
      await ready()
      assert.equal(await offset(),0)
    }
    assert.ok(jobCalls>0)
  })
  await t.test('missing previews never move a page under a finger',async()=>{
    await page.goto(home+'?book=demo&read=42&layout=single')
    await page.locator('.page.ready[data-index="0"]').waitFor()
    const requested=page.waitForRequest(/\/42\/previews\?/)
    let release
    const held=new Promise(resolve=>{release=resolve})
    await page.route(/\/42\/previews\?/,async route=>{
      await held
      await route.fulfill({json:{images:{}},headers:{'X-Transcomic-Scope':'demo'}})
    },{times:1})
    await button('頁面目錄').tap()
    await requested
    const target=button('第 2 頁')
    await page.locator('.reader-directory').evaluate(el=>Promise.allSettled(el.getAnimations({subtree:true}).map(a=>a.finished)))
    const before=await target.boundingBox()
    const response=page.waitForResponse(/\/42\/previews\?/)
    release()
    await (await response).finished()
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
    assert.deepEqual(await target.boundingBox(),before)
    await page.touchscreen.tap(before.x+before.width/2,before.y+before.height/2)
    await page.locator('.page.ready[data-index="1"]').waitFor()
    assert.equal(await page.getByRole('slider').inputValue(),'2')
  })
  await t.test('floating controls leave the comic in place and the selection label blocks taps',async()=>{
    await page.goto(home+'?book=demo&read=42&layout=long')
    const image=page.locator('.page.ready[data-index="0"] img')
    await image.waitFor()
    const frame=await image.boundingBox()
    for(const area of ['.reader-header','.reader-footer']){
      assert.equal(await page.locator(area).evaluate(el=>getComputedStyle(el).backgroundColor),'rgba(0, 0, 0, 0)')
    }
    await page.touchscreen.tap(195,422)
    await page.locator('.reader.immersive').waitFor()
    assert.deepEqual(await image.boundingBox(),frame)
    await page.touchscreen.tap(195,422)
    await page.locator('.reader:not(.immersive)').waitFor()
    assert.deepEqual(await image.boundingBox(),frame)
    await button('AI 修圖').tap()
    const select=button('選取第 1 頁修圖')
    await select.tap()
    await page.locator('.edit-header>b').tap()
    assert.equal(await select.getAttribute('aria-pressed'),'true')
    await button('取消').tap()
  })
  await t.test('the last chapter links to its catalogue even when resumed from home',async()=>{
    await page.goto(home)
    await page.locator('.resume button').tap()
    await button('返回目錄').tap()
    await page.waitForURL(home+'?book=demo')
    await page.locator('.chapter-heading').waitFor()
    await page.goBack()
    await page.locator('.resume button').tap()
    await button('返回').tap()
    await page.waitForURL(home)
  })
})
