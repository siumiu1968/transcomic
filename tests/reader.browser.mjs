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

async function androidReader(t){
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
  return {page,home,picture,series,chapters,get jobCalls(){return jobCalls}}
}

test('a cold strip starts visible reads first, fills around slow pages and cancels on a jump',async t=>{
  const {page,home,series,chapters}=await androidReader(t)
  const pages=Array.from({length:20},(_,i)=>({
    position:i+1,width:80,height:360,originalUrl:'/transcomic/api/source-image?chapterId=42&position='+(i+1)
  }))
  const picture=await sharp({create:{width:80,height:360,channels:3,background:'white'}}).webp().toBuffer()
  const headers={'X-Transcomic-Scope':'demo'}
  await page.addInitScript(()=>{
    Object.defineProperty(navigator,'connection',{value:{effectiveType:'4g',downlink:10}})
    const request=window.fetch
    window.reads=[]
    window.fetch=(url,options)=>{
      if(String(url).includes('/source-image?')){
        const position=Number(new URL(url,location.href).searchParams.get('position'))
        window.reads.push({position,signal:options.signal,scope:options.headers['X-Transcomic-Scope']})
      }
      return request(url,options)
    }
  })
  await page.route('**/chapters/42/pages',route=>route.fulfill({json:{series,chapter:chapters[0],pages},headers}))
  let release
  const held=new Promise(resolve=>{release=resolve})
  await page.route('**/source-image?*',async route=>{
    const params=new URL(route.request().url()).searchParams
    const position=Number(params.get('position'))
    if(position<=2)await held
    if(position===3&&!params.has('retry'))return route.fulfill({status:503,json:{error:'圖片暫時無法取得'},headers})
    return route.fulfill({body:picture,contentType:'image/webp',headers})
  })
  const ready=n=>page.locator('.page.ready[data-index="'+(n-1)+'"]').waitFor({state:'attached'})
  const jump=n=>page.locator('.page[data-index="'+(n-1)+'"]').evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}))
  const reads=()=>page.evaluate(()=>window.reads.map(r=>r.position))
  try{
    await page.goto(home+'?book=demo&read=42')
    await ready(6)
    assert.deepEqual(await reads(),[1,2,3,4,5,6])
    await ready(3)
    assert.deepEqual(await reads(),[1,2,3,4,5,6,3])
    await jump(12)
    await ready(12)
    assert.equal(await page.evaluate(()=>window.reads.slice(0,2).every(r=>r.signal.aborted)),true)
    const from=(await reads()).length
    await jump(9)
    await ready(9)
    await ready(8)
    const reversed=(await reads()).slice(from).filter(n=>n<=9)
    assert.deepEqual(reversed.slice(0,3),[9,8,7])
    assert.equal(await page.evaluate(()=>window.reads.every(r=>r.scope==='demo')),true)
    await jump(1)
    await page.waitForFunction(()=>window.reads.some(r=>r.position===1&&!r.signal.aborted))
    await page.getByRole('button',{name:'上一話',exact:true}).tap()
    await page.waitForURL(home+'?book=demo&read=41')
    await ready(5)
    await page.waitForFunction(()=>window.reads.filter(r=>r.position===1).every(r=>r.signal.aborted))
  }finally{release()}
})

test('an offscreen failure gets one idle retry, never on access refusal or a server cooldown',async t=>{
  const {page,home}=await androidReader(t)
  await page.clock.install({time:new Date('2026-01-01T00:00:00Z')})
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'))
  const image=/\/media\/original\/42\/2(?:\?|$)/
  const failed=()=>page.locator('.page.error[hidden]').waitFor({state:'attached'})
  let response
  const calls=[]
  await page.route(image,route=>{
    calls.push(route.request().url())
    return route.fulfill(response)
  })
  const open=async()=>{
    calls.length=0
    await page.goto(home+'?book=demo&read=42&layout=single')
    await failed()
    assert.equal(calls.length,1)
  }
  response={status:503,json:{error:'圖片暫時無法取得'}}
  await open()
  await page.clock.fastForward(1199)
  assert.equal(calls.length,1)
  const retried=page.waitForResponse(image)
  await page.clock.fastForward(1)
  await retried
  await failed()
  await page.clock.fastForward(120_000)
  assert.equal(calls.length,2)
  assert.match(calls[1],/\?retry=\d+$/)
  for(response of [
    {status:401},{status:403},
    {status:503,json:{error:'Comix 拒絕存取（403）'}},
    {status:429,headers:{'Retry-After':'60'},json:{error:'稍後再試'}}
  ]){
    await open()
    await page.clock.fastForward(30_000)
    assert.equal(calls.length,1)
  }
})

test('Android reader chapter navigation',async t=>{
  const fixture=await androidReader(t)
  const {page,home}=fixture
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
    assert.equal(fixture.jobCalls,0)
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
    assert.ok(fixture.jobCalls>0)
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

test('a cold open can be dismissed before permissions arrive, without loading art or sending progress',async t=>{
  const {page,home}=await androidReader(t)
  const activity=[]
  page.on('request',r=>{if(/\/media\/|\/reading$/.test(r.url()))activity.push(r.url())})
  await page.route(/\/api\/translation-status$/,()=>{})
  for(const key of [true,false,'outage']){
    if(key==='outage')await page.route(/\/api\/translation-status$/,r=>r.fulfill({status:503,json:{error:'正在等候權限'}}))
    await page.goto(home+'?book=demo&read=42')
    if(key==='outage')await page.getByText('正在等候權限').waitFor()
    const back=page.getByRole('button',{name:'返回',exact:true})
    await back.waitFor()
    if(key)await page.keyboard.press('Escape')
    else await back.tap()
    await page.waitForURL(home+'?book=demo')
    await page.locator('.chapter-heading').waitFor()
  }
  assert.deepEqual(activity,[])
})

test('cold reader keeps one manifest across a shelf outage, then repairs incomplete metadata',async t=>{
  const {page,home,series,chapters}=await androidReader(t)
  const errors=[],activity=[]
  let libraries=0,requests=0
  const route=/\/chapters\/42\/pages$/
  page.on('pageerror',e=>errors.push(e.message))
  page.on('request',r=>{if(/\/media\/|\/reading$/.test(r.url()))activity.push(r.url())})
  await page.clock.install({time:new Date('2026-01-01T00:00:00Z')})
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'))
  await page.route(/\/api\/library$/,r=>++libraries===1?
    r.fulfill({status:523,json:{error:'等候書庫恢復'}}):r.fallback())
  await page.route(route,r=>{
    requests++
    if(requests===2)return r.fulfill({json:{series,chapter:chapters[1],pages:[null]}})
    if(requests===3)return r.fulfill({json:{series,chapter:chapters[0],pages:[{position:2}]}})
    return r.fallback()
  })
  const open=()=>page.goto(home+'?book=demo&read=42')
  await open()
  await page.getByText('等候書庫恢復').waitFor()
  await page.getByRole('button',{name:'返回',exact:true}).waitFor()
  assert.deepEqual(activity,[])
  await page.clock.fastForward(5000)
  await page.locator('figure.ready').first().waitFor()
  assert.deepEqual([libraries,requests],[2,1])
  await open()
  await page.getByText('漫畫頁面資料未完整，正在重新載入。').waitFor()
  const failed=page.waitForResponse(route)
  await page.clock.fastForward(8000)
  await (await failed).finished()
  await page.evaluate(()=>null)
  await page.clock.fastForward(25000)
  await page.locator('figure.ready').first().waitFor()
  assert.equal(requests,4)
  assert.deepEqual(errors,[])
})

test('a slow running chapter refresh completes without overlapping polls, and a temporary outage heals',async t=>{
  const {page,home,series,chapters}=await androidReader(t)
  const manifest=/\/chapters\/42\/pages$/
  let calls=0,delayed
  const pages=[{position:1,width:80,height:120,originalUrl:'/transcomic/api/media/original/42/1'}]
  const payload=premiumBusy=>({series,chapter:{...chapters[0],premiumBusy},pages})
  await page.clock.install({time:new Date('2026-01-01T00:00:00Z')})
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'))
  const tick=ms=>page.clock.fastForward(ms)
  await page.route(manifest,route=>{
    if(++calls===2){delayed=route;return}
    if(calls===3)return route.fulfill({status:503,json:{error:'稍後再試'},headers:{'Retry-After':'25'}})
    return route.fulfill({json:payload(calls===1)})
  })
  await page.goto(home+'?book=demo&read=42&layout=single')
  const first=page.locator('.page.ready[data-index="0"]')
  await first.waitFor()
  const request=page.waitForRequest(manifest)
  await tick(5000)
  await request
  await tick(11_000)
  assert.equal(calls,2)
  const served=page.waitForResponse(manifest)
  await delayed.fulfill({json:payload(true)})
  await (await served).finished()
  await page.evaluate(()=>null)
  const failed=page.waitForResponse(manifest)
  await tick(6000)
  await (await failed).finished()
  await page.evaluate(()=>null)
  await tick(24_999)
  assert.equal(calls,3)
  await first.waitFor()
  const recovered=page.waitForResponse(manifest)
  await tick(1000)
  await (await recovered).finished()
  await tick(120_000)
  assert.equal(calls,4)
  await first.waitFor()
})

test('reader resumes the manifest and the visible image only when the private connector confirms completion',async t=>{
  const {page,home,series,chapters,picture}=await androidReader(t)
  const url='/transcomic/api/source-image?chapterId=42&position=1'
  const rows={series,chapter:chapters[0],pages:[{position:1,width:80,height:120,originalUrl:url}]}
  const blocked=route=>route.fulfill({status:503,json:{error:'Comix 需要人機驗證。'}})
  let checks=0,manifests=0,pages=0
  await page.route('**/api/comix/verification',route=>{
    assert.equal(route.request().postDataJSON().focus,false)
    return route.fulfill({json:++checks%2?{pending:true,mac:true}:{pending:false,completed:true,mac:true}})
  })
  await page.route('**/chapters/42/pages',route=>++manifests===1?blocked(route):route.fulfill({json:rows}))
  await page.route(/\/source-image\?chapterId=42&position=1/,route=>++pages===1?blocked(route):route.fulfill({body:picture,contentType:'image/webp'}))
  await page.clock.install({time:new Date('2026-01-01T00:00:00Z')})
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'))
  await page.goto(home+'?book=demo&read=42&layout=single')
  await page.locator('.reader-waiting-content .verify-comix button').waitFor()
  assert.deepEqual([manifests,pages,checks],[1,0,1])
  const resume=()=>page.evaluate(()=>{for(let i=0;i<2;i++)window.dispatchEvent(new Event('transcomic:resume'))})
  await resume()
  await page.locator('.page-state .verify-comix button').waitFor()
  assert.deepEqual([manifests,pages,checks],[2,1,3])
  await resume()
  await page.locator('.page.ready').waitFor()
  await resume()
  await page.clock.fastForward(5000)
  assert.deepEqual([manifests,pages,checks],[2,2,4])
})

test('Android recovers a chapter and its visible image without any reader input',async t=>{
  const {page,home,series,chapters,picture}=await androidReader(t)
  const manifest=/\/chapters\/42\/pages$/,source=/\/source-image\?chapterId=42&position=1/
  const onePage={series,chapter:chapters[0],pages:[{
    position:1,width:80,height:120,originalUrl:'/transcomic/api/source-image?chapterId=42&position=1'
  }]}
  const posted=[],errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  page.on('request',r=>{if(r.method()!=='GET'&&!r.url().endsWith('/api/reading'))posted.push(r.url())})
  await page.clock.install({time:new Date('2026-01-01T00:00:00Z')})
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'))
  const open=()=>page.goto(home+'?book=demo&read=42&layout=single')
  const tick=ms=>page.clock.fastForward(ms)
  const pause=(route,reason,seconds=15)=>route.fulfill({status:503,json:{error:reason},headers:{'Retry-After':String(seconds)}})
  const ready=()=>page.locator('.page.ready').waitFor()
  const hidden=value=>page.evaluate(value=>{
    Object.defineProperty(document,'hidden',{configurable:true,value})
    document.dispatchEvent(new Event('visibilitychange'))
  },value)
  let chapterCalls=0,imageCalls=0
  await page.route(manifest,route=>++chapterCalls<=4?pause(route,'章節稍後再試 '+chapterCalls):route.fulfill({json:onePage}))
  await page.route(source,route=>++imageCalls<=4?pause(route,'圖片稍後再試 '+imageCalls):route.fulfill({body:picture,contentType:'image/webp'}))
  await open()
  for(const text of ['章節稍後再試','圖片稍後再試']){
    for(let n=1;n<=4;n++){
      await page.getByText(text+' '+n,{exact:true}).waitFor()
      if(n===1){
        await tick(14_999)
        assert.equal(text.startsWith('章節')?chapterCalls:imageCalls,1)
      }
      await tick(120_000)
    }
  }
  await ready()
  await tick(600_000)
  assert.deepEqual([chapterCalls,imageCalls],[5,5])

  // A cooldown may expire while the document is hidden and offline. Even
  // without another online event, a usable link must wake the failed image.
  await page.route(source,route=>pause(route,'等候來源'),{times:1})
  await open()
  await page.getByText('等候來源').waitFor()
  await hidden(true)
  await page.evaluate(()=>Object.defineProperty(navigator,'onLine',{configurable:true,value:false}))
  await tick(20_000)
  await hidden(false)
  await tick(90_000)
  assert.equal(imageCalls,5)
  await page.evaluate(()=>Object.defineProperty(navigator,'onLine',{configurable:true,value:true}))
  await tick(120_000)
  await ready()
  assert.equal(imageCalls,6)

  // A refusal from the source can be wrapped by the service as a timed 503.
  await page.route(source,route=>pause(route,'Comix 拒絕存取（403）'),{times:1})
  await open()
  await page.getByText('Comix 拒絕存取（403）').waitFor()
  await tick(600_000)
  await hidden(true)
  await hidden(false)
  await tick(120_000)
  assert.equal(imageCalls,6)
  assert.deepEqual(posted,[])
  assert.deepEqual(errors,[])
})

test('Android times out hung reads, then backs off cached page probes until the service returns',async t=>{
  const {page,home,picture}=await androidReader(t)
  await page.clock.install({time:new Date('2026-01-01T00:00:00Z')})
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'))
  const manifest=/\/chapters\/42\/pages$/,image=/\/media\/original\/42\/1(?:\?|$)/
  const open=()=>page.goto(home+'?book=demo&read=42&layout=single')
  const tick=ms=>page.clock.fastForward(ms)
  const failed=()=>page.locator('.page.error').first().waitFor()
  let chapters=0,images=0
  // Leave the first request of each kind unresolved until the reader aborts it.
  await page.route(manifest,route=>{if(++chapters>1)return route.fallback()})
  await page.route(image,route=>{
    if(++images===1)return
    if(images<5)return route.fulfill({status:503,body:'Unavailable'})
    return route.fallback()
  })
  const started=page.waitForRequest(manifest)
  await open()
  await started
  await tick(18_000)
  await page.getByText('漫畫頁面載入逾時。').waitFor()
  const first=page.waitForRequest(image)
  await tick(8_000)
  await first
  await tick(24_000)
  await failed()
  for(const delay of [8_000,25_000,60_000,60_000]){
    const before=images
    await tick(delay-1)
    assert.equal(images,before)
    const response=page.waitForResponse(image)
    await tick(1)
    await response
    if(images<5)await failed()
  }
  await page.locator('.page.ready[data-index="0"]').waitFor()
  assert.deepEqual([chapters,images],[2,5])

  for(const status of [403,404]){
    const before=images
    await page.route(image,route=>route.fulfill({status,body:'not a picture',contentType:'image/webp'}),{times:1})
    await open()
    await failed()
    await tick(600_000)
    await page.evaluate(()=>window.dispatchEvent(new Event('online')))
    await tick(120_000)
    assert.equal(images,before)
    assert.equal(await page.locator('.page.ready[data-index="0"]').count(),0)
  }

  // Let the browser decode the actual bytes. A truncated WebP gets one repair
  // request. An equally broken repair must not turn into continuous polling.
  await page.clock.resume()
  for(const repair of [true,false]){
    const requests=[]
    await page.route(image,route=>{
      requests.push(route.request().url())
      const body=repair&&requests.length===2?picture:picture.subarray(0,12)
      return route.fulfill({body,contentType:'image/webp'})
    },{times:2})
    const before=images
    await open()
    if(repair)await page.locator('.page.ready[data-index="0"]').waitFor()
    else await failed()
    await tick(600_000)
    await page.evaluate(()=>window.dispatchEvent(new Event('online')))
    await tick(120_000)
    assert.equal(requests.length,2)
    assert.match(requests[1],/\?retry=\d+$/)
    assert.equal(images,before)
    assert.equal(await page.locator('.page.ready[data-index="0"]').count(),Number(repair))
  }
})

test('directory previews recover without reopening or retrying absent and forbidden images',async t=>{
  const {page,home,picture}=await androidReader(t)
  await page.clock.install({time:new Date('2026-01-01T00:00:00Z')})
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'))
  const previews=/\/42\/previews\?/
  const calls=[]
  let status=503
  await page.route(previews,route=>{
    calls.push(new URL(route.request().url()).searchParams.get('pages'))
    if(status===0)return route.abort('failed')
    if(status!==200)return route.fulfill({status,headers:{'Retry-After':'20'},json:{error:'暫時未能載入'}})
    return route.fulfill({json:{images:{1:picture.toString('base64')}}})
  })
  const open=async()=>{
    await page.goto(home+'?book=demo&read=42&layout=single')
    await page.locator('.page.ready[data-index="0"]').waitFor()
    const reply=page.waitForResponse(previews)
    await page.getByRole('button',{name:'頁面目錄',exact:true}).tap()
    await (await reply).finished()
  }
  const wake=()=>page.evaluate(()=>window.dispatchEvent(new Event('online')))
  await open()
  status=0
  await wake()
  await page.clock.fastForward(19_999)
  assert.deepEqual(calls,['1,2,3'])
  // Lose the next response and both short transport retries.
  for(const delay of [1,1000,2000]){
    const dropped=page.waitForEvent('requestfailed',r=>previews.test(r.url()))
    await page.clock.fastForward(delay)
    await dropped
  }
  status=200
  await page.clock.runFor(50)
  await page.clock.fastForward(20_000)
  await page.locator('.page-list img.loaded[data-page="1"]').waitFor()
  await wake()
  await page.clock.fastForward(120_000)
  assert.deepEqual(calls,Array(5).fill('1,2,3'))
  for(status of [401,403,404]){
    const before=calls.length
    await open()
    await page.clock.fastForward(120_000)
    await wake()
    await page.clock.fastForward(120_000)
    assert.equal(calls.length,before+1)
  }
})

test('directory previews follow the visible batch, pause in the background and cancel on close',async t=>{
  const {page,home,picture,series,chapters}=await androidReader(t)
  await page.clock.install({time:new Date('2026-01-01T00:00:00Z')})
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'))
  await page.setViewportSize({width:544,height:1024})
  const previews=/\/42\/previews\?/,calls=[]
  const pages=Array.from({length:120},(_,n)=>({position:n+1,width:80,height:120,
    originalUrl:'/transcomic/api/media/original/42/'+(n+1)}))
  await page.route(/\/42\/pages$/,r=>r.fulfill({json:{series,chapter:chapters[0],pages}}))
  await page.route(previews,route=>{
    const ids=new URL(route.request().url()).searchParams.get('pages').split(',').map(Number)
    calls.push(ids)
    if(calls.length===1)return route.fulfill({status:503,json:{error:'忙碌中'}})
    if(ids.includes(1))return
    return route.fulfill({json:{images:{120:picture.toString('base64')}}})
  })
  const hidden=value=>page.evaluate(value=>{
    Object.defineProperty(document,'hidden',{configurable:true,value})
    document.dispatchEvent(new Event('visibilitychange'))
  },value)
  await page.goto(home+'?book=demo&read=42&layout=single')
  await page.locator('.page.ready[data-index="0"]').waitFor()
  const reply=page.waitForResponse(previews)
  await page.getByRole('button',{name:'頁面目錄',exact:true}).tap()
  await (await reply).finished()
  const list=page.locator('.page-list')
  await list.evaluate(el=>new Promise(resolve=>{
    const observer=new IntersectionObserver(([entry])=>{
      if(entry.isIntersecting){observer.disconnect();resolve()}
    },{root:el})
    observer.observe(el.querySelector('img[data-page="120"]'))
    el.scrollTop=el.scrollHeight
  }))
  await hidden(true)
  await page.clock.fastForward(120_000)
  assert.equal(calls.length,1)
  await hidden(false)
  await page.locator('.page-list img.loaded[data-page="120"]').waitFor()
  assert.ok(calls.slice(1).flat().every(n=>n>90))
  assert.ok(calls.every(group=>group.length<=20))
  const started=page.waitForRequest(previews)
  await list.evaluate(el=>{el.scrollTop=0})
  await started
  const cancelled=page.waitForEvent('requestfailed',r=>previews.test(r.url()))
  await page.getByRole('button',{name:'關閉',exact:true}).tap()
  await page.clock.runFor(600)
  await cancelled
  await list.waitFor({state:'detached'})
  const before=calls.length
  await page.clock.fastForward(120_000)
  assert.equal(calls.length,before)
})
