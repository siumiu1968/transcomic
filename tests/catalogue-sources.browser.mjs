// Run after vite build. All HTTP responses, including images, stay in this fixture.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test, { after, before } from 'node:test'
import { chromium } from 'playwright-core'

const home='http://127.0.0.1/transcomic/'
const manga='12345678-1234-1234-1234-123456789abc'
const release='33445566-0000-1111-2222-333344445555'
const original='https://mangadex.org/title/'+manga
const chapterUrl='https://mangadex.org/chapter/'+release
const cover='https://uploads.mangadex.org/covers/'+manga+'/'+release+'.png.512.jpg'
const comix={hid:'tc1',title:'冬夜',poster:{medium:'https://static.comix.to/1'},latestChapter:1,status:'releasing'}
const dex={...comix,hid:'mdx1234567890abcdef1234',title:'星光',url:original,poster:{medium:cover}}
const chapter={id:80_000_000_000_001,series_hid:dex.hid,number:1,group:'Sora / Moon',source_url:chapterUrl,page_count:1,status:'ready'}
const atsu={...dex,hid:'ats1234567890abcdef1234',url:'https://atsu.moe/manga/jRidO',poster:{medium:'https://cdn.atsu.moe/static/posters/yZ9yqlvHZc9JCmbH-large.avif'}}
const atsuChapter={...chapter,id:70_000_000_000_001,series_hid:atsu.hid,source_url:'https://atsu.moe/read/jRidO/NzJ9BDTU',group:'Snow'}
const dot={...dex,hid:'dot1234567890abcdef1234',url:'https://mangadot.net/manga/41',poster:{medium:'https://mangadot.net/uploads/4b177e850b17c341b700fee6.webp'}}
const dotChapter={...chapter,id:60_000_000_000_001,series_hid:dot.hid,source_url:'https://mangadot.net/chapter/3673680?source=user',group:'Star'}
const titles={comix,mangadex:dex,atsumaru:atsu,mangadot:dot}
const poster=await readFile(new URL('../src/reading.webp',import.meta.url))
let browser
before(async()=>{browser=await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE_PATH})})
after(async()=>browser?.close())

async function open(t,{width=1360,height=860,android=false,touch=false,query='',library=[],admin=true,motion=false,labels,waitForPreviewLabel}={}){
  const page=await browser.newPage({viewport:{width,height},isMobile:touch,hasTouch:touch,serviceWorkers:'block',
    reducedMotion:motion?'no-preference':'reduce',colorScheme:android?'dark':'light',userAgent:android?'Mozilla/5.0 (Android) TransComicAndroid/1.0':undefined})
  page.setDefaultTimeout(5000)
  const calls=[],errors=[],account={scope:'reader'}
  const paused=Promise.withResolvers()
  t.after(async()=>{paused.resolve();await page.close();assert.deepEqual(errors,[])})
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',async route=>{
    const request=route.request(),url=new URL(request.url()),path=url.pathname
    if(url.origin!==new URL(home).origin)return route.abort()
    const json=(body,status=200)=>route.fulfill({status,json:body,headers:{'X-Transcomic-Scope':account.scope}})
    if(path==='/transcomic/'||path==='/transcomic/logo-1954c1ff.png'||/^\/transcomic\/(?:assets|fonts)\/[\w.-]+\.(?:js|css|woff2|webp)$/.test(path)){
      const file=path.slice('/transcomic/'.length)||'index.html'
      return route.fulfill({body:await readFile(new URL('../dist/'+file,import.meta.url)),
        contentType:({js:'text/javascript',css:'text/css',woff2:'font/woff2',html:'text/html',webp:'image/webp',png:'image/png'})[file.split('.').pop()]})
    }
    if(path==='/hermes-auth/me')return json({user:{uid:account.scope,name:'Reader',role:'super_admin',photo_url:'/avatar.png'}})
    if(!path.startsWith('/transcomic/api/'))return route.fulfill({status:404})
    calls.push(url)
    const api=path.slice('/transcomic/api/'.length)
    if(api==='reading'&&request.method()==='PUT')return json({ok:true})
    if(api==='catalogue/chinese'&&labels)return labels(request.postDataJSON(),json,route)
    if(request.method()!=='GET')errors.push(request.method()+' '+api)
    if(api==='library')return json({items:library.map(({hid,title,status,poster})=>({hid,title,status,poster_url:poster.medium,chapter_count:1})),marks:[]})
    if(api==='jobs')return json({items:[]})
    if(api==='translation-status')return admin==='offline'?json({error:'服務暫時無法連線'},503):json({premium:{allowed:admin,automatic:admin}})
    if(api==='source-image')return route.fulfill({body:poster,contentType:'image/webp'})
    if(api==='discover'||api==='search'){
      const q=url.searchParams.get('q'),source=url.searchParams.get('source')
      if(q==='slow'&&!source)await paused.promise
      if(q==='offline')return json({error:'MangaDex 暫時拒絕存取。'},503)
      const list=q==='empty'?[]:[q==='wrong'?comix:titles[source??'comix']]
      if(labels&&list.length)list[0]={...list[0],title:'Star',originalTitle:'Star',localizing:true}
      return api==='search'?json({items:list,meta:{page:Number(url.searchParams.get('page')),lastPage:3,total:3}}):
        json({trending:list,updates:list,newTitles:list,updated:Date.now(),defaultRatings:admin?'safe,suggestive,erotica,pornographic':'safe,suggestive'})
    }
    for(const [details,row] of [[dex,chapter],[atsu,atsuChapter],[dot,dotChapter]]){
      const series={...details,poster_url:details.poster.medium,chapter_count:1}
      if(labels)Object.assign(series,{originalTitle:'Star',synopsis:'A traveller.',localizing:true,sourceDigest:'digest'})
      if(api==='books/'+details.hid&&waitForPreviewLabel){
        if(url.searchParams.has('local'))return json({book:null,preview:{...series,title:'Star',synopsis:'',sourceDigest:''}})
        await waitForPreviewLabel
      }
      if(api==='books/'+details.hid)return json({book:{series,details,complete:true,refreshed:Date.now(),chapters:[row]}})
      if(api==='chapters/'+row.id+'/pages')return json({chapter:row,series,pages:[{position:1,width:640,height:960,
        originalUrl:'/transcomic/api/source-image?chapterId='+row.id+'&position=1',translatedUrl:null}]})
    }
    errors.push('unexpected '+api)
    return route.fulfill({status:404})
  })
  await page.goto(home+query)
  const picker=page.getByRole('combobox',{name:'漫畫來源'})
  const card=item=>page.locator('.card[data-hid="'+item.hid+'"]').first()
  const choose=async name=>{
    const select=element=>touch?element.tap():element.click()
    await select(picker)
    await select(page.getByRole('option',{name,exact:true}))
    await picker.filter({hasText:name}).waitFor()
  }
  return {page,picker,card,choose,calls,account,paused}
}

test('a lost title reply and an interrupted synopsis poll recover without submitting twice',async t=>{
  const queries=[]
  const {page,card}=await open(t,{width:390,height:850,android:true,touch:true,query:'?source=mangadot&q=star',
    labels({ids,details,poll},json,route){
      queries.push({ids,details,poll})
      if(queries.length===1)return route.abort()
      if(queries.length===4)return json({error:'暫時無法連線'},503)
      return json({items:[{hid:dot.hid,title:'星光',originalTitle:'Star',pending:details&&!poll,
        ...(details&&poll&&{synopsis:'一名旅人。',sourceDigest:'digest'})}]})
    }})
  await card(dot).getByText('星光',{exact:true}).waitFor({timeout:9000})
  assert.equal(await card(dot).getAttribute('title'),'星光\nStar')
  await card(dot).tap()
  await page.locator('.synopsis-text').getByText('一名旅人。',{exact:true}).waitFor({timeout:10000})
  assert.deepEqual(queries,[[false,false],[false,true],[true,false],[true,true],[true,true]]
    .map(([details,poll])=>({ids:[dot.hid],details,poll})))
})

test('a late preview reply cannot replace the translated MangaDot synopsis',async t=>{
  const preview=Promise.withResolvers(),releasePreview=Promise.withResolvers(),queries=[]
  t.after(()=>{preview.resolve();releasePreview.resolve()})
  const {page}=await open(t,{query:'?source=mangadot&book='+dot.hid,waitForPreviewLabel:preview.promise,
    async labels({ids,details,poll},json){
      queries.push({ids,details,poll})
      const item={hid:dot.hid,title:'星光',originalTitle:'Star',pending:false}
      if(queries.length===1){
        preview.resolve()
        await releasePreview.promise
        return json({items:[{...item,synopsis:'',sourceDigest:''}]})
      }
      return json({items:[{...item,synopsis:'一名旅人。',sourceDigest:'digest'}]})
    }})
  const synopsis=page.locator('.synopsis-text')
  await synopsis.getByText('一名旅人。',{exact:true}).waitFor()
  const lateReply=page.waitForResponse(r=>r.url().endsWith('/catalogue/chinese'))
  releasePreview.resolve()
  await (await lateReply).finished()
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
  assert.equal(await synopsis.textContent(),'一名旅人。')
  assert.deepEqual(queries,Array.from({length:2},()=>({ids:[dot.hid],details:true,poll:false})))
})

test('source selection retains search, discards unsupported filters and keeps book history and credits',async t=>{
  const {page,picker,card,calls,choose}=await open(t,{query:'?q=sky&page=3&types=manga&authors=34&content_rating=safe'})
  await card(comix).waitFor()
  await page.locator('.searchbox .submit').focus()
  await page.keyboard.press('Tab')
  assert.ok(await picker.evaluate(el=>el.matches(':focus-visible')&&getComputedStyle(el).outlineStyle==='solid'))
  await picker.press('Enter')
  await picker.press('ArrowDown')
  await picker.press('Escape')
  assert.equal(await picker.getAttribute('aria-expanded'),'false')
  await picker.press('Enter')
  await picker.press('ArrowDown')
  await picker.press('Enter')
  await card(dex).locator('img.loaded').waitFor()
  assert.equal(await card(comix).count(),0)
  assert.ok(await picker.evaluate(el=>el.matches(':focus-visible')))
  const result=page.url()
  const params=calls.findLast(url=>url.pathname.endsWith('/search')).searchParams
  assert.deepEqual(Object.fromEntries(params),{q:'sky',source:'mangadex',page:'1',content_rating:'safe',snapshot:'1'})
  assert.ok(calls.some(url=>url.searchParams.get('url')===cover))
  assert.equal(await page.getByRole('searchbox',{name:/MangaDex/}).inputValue(),'sky')
  await page.getByRole('button',{name:/篩選/}).click()
  assert.equal(await page.locator('.search-field').count(),2)
  await page.getByRole('combobox',{name:'排序方式'}).click()
  assert.equal(await page.getByRole('option',{name:/最多瀏覽/}).count(),0)
  await page.keyboard.press('Escape')
  await page.getByRole('button',{name:/內容分級/}).click()
  assert.equal(await page.getByRole('checkbox').count(),4)
  assert.equal(await page.getByRole('checkbox',{checked:true}).count(),1)
  assert.equal(await page.getByRole('checkbox',{name:'安全'}).isChecked(),true)
  await page.keyboard.press('Escape')
  await page.getByRole('button',{name:/^篩選/}).click()
  await card(dex).click()
  await page.locator('.chapter').first().waitFor()
  assert.equal(await page.locator('.source-link').getAttribute('href'),original)
  assert.match(await page.locator('.chapter').first().textContent(),/Sora \/ Moon/)
  assert.equal(await page.getByRole('combobox',{name:'翻譯組'}).count(),1)
  await page.locator('.chapter').first().click()
  await page.locator('.reader-header').waitFor()
  assert.match(await page.locator('.reader-title').textContent(),/MangaDex.*Sora \/ Moon/)
  const detailCalls=calls.filter(url=>url.pathname.endsWith('/books/'+dex.hid))
  assert.ok(detailCalls.length>=2)
  assert.ok(detailCalls.every(url=>url.searchParams.get('content_rating')==='safe'))
  assert.equal(calls.find(url=>url.pathname.endsWith('/chapters/'+chapter.id+'/pages'))?.searchParams.get('content_rating'),'safe')
  await page.getByRole('button',{name:'閱讀設定'}).click()
  assert.equal(await page.getByRole('link',{name:'MangaDex'}).getAttribute('href'),chapterUrl)
  assert.match(await page.getByRole('dialog').textContent(),/Sora \/ Moon/)
  assert.doesNotMatch(await page.getByRole('dialog').textContent(),/Chrome|Comix/)
  await page.keyboard.press('Escape')
  await page.goBack()
  await page.locator('.detail-back .back').click()
  await card(dex).waitFor()
  assert.equal(page.url(),result)
  await choose('Comix')
  await card(comix).waitFor()
  assert.equal(await card(dex).count(),0)
  assert.equal(await page.getByRole('searchbox',{name:/Comix/}).inputValue(),'sky')
  await page.goBack()
  await card(dex).waitFor()
  assert.equal(page.url(),result)
})

test('source changes are independent of old responses, links and error states',async t=>{
  const {page,picker,card,choose,paused,calls}=await open(t)
  await card(comix).waitFor()
  await picker.dblclick()
  assert.equal(await picker.getAttribute('aria-expanded'),'false')
  assert.equal(await picker.evaluate(el=>getComputedStyle(el).outlineStyle),'none')
  const search=async term=>{
    const input=page.locator('.searchbox input')
    await input.fill(term)
    await input.press('Enter')
  }
  const pending=page.waitForRequest(r=>r.url().includes('q=slow'))
  await search('slow')
  await pending
  await choose('MangaDex')
  await card(dex).waitFor()
  paused.resolve()
  await search(original+'/'+'test-'.repeat(35)+'?from=other')
  await card(dex).waitFor()
  assert.equal(new URL(page.url()).searchParams.get('q'),original)
  assert.equal(calls.findLast(url=>url.pathname.endsWith('/search')).searchParams.get('q'),original)
  await search('empty')
  await page.getByText('找不到這套漫畫').waitFor()
  assert.doesNotMatch(await page.locator('.main').textContent(),/Comix/)
  await search('offline')
  await page.getByRole('alert').waitFor()
  assert.doesNotMatch(await page.locator('.main').textContent(),/Chrome|Comix|驗證/)
  await search('wrong')
  await page.getByText('書目來源不符，請重試。').waitFor()
  assert.equal(await card(comix).count(),0)
})

test('same title, different releases: returning to Atsumaru reopens the same result and chapter',async t=>{
  const {page,picker,card,choose,calls}=await open(t,{width:390,height:844,touch:true,query:'?source=mangadex&q=sky&sort=chapter_updated_at:desc'})
  await card(dex).waitFor()
  await choose('Atsumaru')
  await card(atsu).locator('img.loaded').waitFor()
  assert.equal(await card(dex).count(),0)
  const search=calls.findLast(url=>url.pathname.endsWith('/search')).searchParams
  assert.deepEqual(Object.fromEntries(search),{q:'sky',source:'atsumaru',page:'1',snapshot:'1'})
  assert.ok(calls.some(url=>url.searchParams.get('url')===atsu.poster.medium))
  await page.getByRole('button',{name:'下一頁'}).tap()
  await card(atsu).waitFor()
  const result=page.url()
  assert.equal(new URL(result).searchParams.get('page'),'2')
  for(let visit=0;visit<2;visit++){
    await card(atsu).tap()
    const row=page.locator('.chapter').first()
    await row.waitFor()
    assert.equal(await page.locator('.source-link').getAttribute('href'),atsu.url)
    assert.equal(new URL(page.url()).searchParams.get('book'),atsu.hid)
    assert.match(await row.textContent(),/Snow/)
    await row.tap()
    await page.locator('.reader-header').waitFor()
    assert.equal(new URL(page.url()).searchParams.get('read'),String(atsuChapter.id))
    await page.getByRole('button',{name:'閱讀設定'}).tap()
    assert.equal(await page.getByRole('link',{name:'Atsumaru'}).getAttribute('href'),atsuChapter.source_url)
    assert.doesNotMatch(await page.getByRole('dialog').textContent(),/Chrome|Comix|MangaDex/)
    await page.keyboard.press('Escape')
    await page.goBack()
    await page.locator('.detail-back .back').tap()
    await card(atsu).waitFor()
    assert.equal(page.url(),result)
    assert.equal(await picker.textContent(),'Atsumaru')
  }
  await page.goto(home)
  await card(atsu).waitFor()
  await page.locator('.filter-toggle').tap()
  assert.equal(await page.getByRole('combobox',{name:'排序方式'}).textContent(),'最新上架')
  assert.equal(await page.locator('.search-field').count(),2)
  const input=page.getByRole('searchbox',{name:/Atsumaru/})
  await input.fill(atsu.url)
  await input.press('Enter')
  await card(atsu).waitFor()
  assert.equal(new URL(page.url()).searchParams.get('q'),atsu.url)
})

test('MangaDot opens its own cover, title and reader release from a pasted link',async t=>{
  const {page,card,choose,calls}=await open(t,{width:390,height:844,touch:true,android:true})
  await card(comix).waitFor()
  await choose('MangaDot')
  await card(dot).locator('img.loaded').waitFor()
  assert.ok(calls.some(url=>url.searchParams.get('url')===dot.poster.medium))
  const input=page.getByRole('searchbox',{name:/MangaDot/})
  await input.fill(dot.url+'?ref=test')
  await input.press('Enter')
  await page.locator('.search-results .card').first().waitFor()
  assert.equal(new URL(page.url()).searchParams.get('q'),dot.url)
  assert.equal(calls.findLast(url=>url.pathname.endsWith('/search')).searchParams.get('source'),'mangadot')
  await card(dot).tap()
  const row=page.locator('.chapter').first()
  await row.waitFor()
  assert.equal(await page.locator('.source-link').getAttribute('href'),dot.url)
  assert.match(await row.textContent(),/Star/)
  await row.tap()
  await page.locator('.reader-header').waitFor()
  assert.equal(new URL(page.url()).searchParams.get('read'),String(dotChapter.id))
  await page.getByRole('button',{name:'閱讀設定'}).tap()
  assert.equal(await page.getByRole('link',{name:'MangaDot'}).getAttribute('href'),dotChapter.source_url)
  assert.doesNotMatch(await page.getByRole('dialog').textContent(),/Chrome|Comix|MangaDex|Atsumaru/)
})

test('an explicit two-rating selection survives a source change and resets to the verified admin default',async t=>{
  const {page,card,choose,calls}=await open(t,{width:768,height:1024,touch:true,query:'?source=mangadot'})
  const selected=async()=>{
    await page.locator('.filter-toggle').tap()
    await page.getByRole('button',{name:/內容分級/}).tap()
    return page.getByRole('checkbox',{checked:true}).allTextContents()
  }
  const ratings=['安全','暗示性','情色','色情']
  await card(dot).waitFor()
  assert.deepEqual(await selected(),ratings)
  for(const name of ratings.slice(2))await page.getByRole('checkbox',{name,exact:true}).tap()
  await page.keyboard.press('Escape')
  await page.getByRole('button',{name:'套用篩選'}).tap()
  await page.locator('.search-results .card').first().waitFor()
  await choose('Atsumaru')
  await card(atsu).waitFor()
  const searches=calls.filter(url=>url.pathname.endsWith('/search'))
  assert.deepEqual(searches.map(url=>url.searchParams.get('content_rating')),['safe,suggestive','safe,suggestive'])
  assert.deepEqual(await selected(),ratings.slice(0,2))
  await page.keyboard.press('Escape')
  await page.getByRole('button',{name:'重設篩選'}).tap()
  await page.locator('.splash').waitFor()
  assert.equal(new URL(page.url()).searchParams.has('content_rating'),false)
  assert.deepEqual(await selected(),ratings)
  assert.ok(calls.filter(url=>url.pathname.endsWith('/discover')).every(url=>!url.searchParams.has('content_rating')))
})

test('without verified admin access the first click during entry opens the filter and only two ratings are selected',async t=>{
  const {page,card}=await open(t,{admin:false,motion:true,query:'?source=mangadot'})
  await card(dot).waitFor()
  await page.locator('.filter-toggle').click()
  await page.getByRole('button',{name:/內容分級/}).click()
  assert.deepEqual(await page.getByRole('checkbox',{checked:true}).allTextContents(),['安全','暗示性'])
})

test('a pasted MangaDot link switches by title, and the feed supplies ratings while translation status is offline',async t=>{
  const {page,card,choose,calls}=await open(t,{admin:'offline',query:'?source=mangadot'})
  await card(dot).waitFor()
  await page.locator('.filter-toggle').click()
  await page.getByRole('button',{name:/內容分級/}).click()
  assert.equal(await page.getByRole('checkbox',{checked:true}).count(),4)
  await page.keyboard.press('Escape')
  await page.locator('.filter-toggle').click()
  const input=page.getByRole('searchbox',{name:/MangaDot/})
  await input.fill(dot.url)
  await input.press('Enter')
  await page.locator('.search-results .card').first().waitFor()
  await choose('Atsumaru')
  await card(atsu).waitFor()
  assert.equal(calls.findLast(url=>url.pathname.endsWith('/search')).searchParams.get('q'),dot.title)
})

test('a mixed library credits each edition and returns to the chosen catalogue',async t=>{
  const {page,card,picker}=await open(t,{query:'?view=library&source=atsumaru',library:[comix,dex,atsu,dot]})
  for(const [item,name] of [[comix,'Comix'],[dex,'MangaDex'],[atsu,'Atsumaru'],[dot,'MangaDot']]){
    await card(item).waitFor()
    assert.ok((await card(item).locator('.card-meta').textContent()).startsWith(name))
  }
  await card(dex).click()
  await page.locator('.chapter').first().waitFor()
  assert.equal(await page.locator('.source-link').getAttribute('href'),original)
  await page.locator('.detail-back .back').click()
  await page.locator('.title-line').waitFor()
  await page.getByRole('link',{name:'探索',exact:true}).click()
  await card(atsu).waitFor()
  assert.equal(await picker.textContent(),'Atsumaru')
  assert.equal(await card(dex).count(),0)
})

for(const [label,width,height,android] of [['Android',320,640,true],['phone',390,844,false],['tablet',768,1024,false]]){
  test(label+' remembers the catalogue per account, including shelf and tab navigation',async t=>{
    const {page,picker,card,choose,calls,account}=await open(t,{touch:true,width,height,android})
    await card(comix).waitFor()
    const fit=async()=>{
      assert.ok((await picker.boundingBox()).height>=44)
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
      assert.ok(await picker.evaluate(el=>el.firstChild.scrollWidth<=el.firstChild.clientWidth))
    }
    await fit()
    await choose('MangaDex')
    await card(dex).waitFor()
    await fit()
    assert.equal(await page.locator('.quick-titles').count(),0)
    assert.equal(await picker.evaluate(el=>getComputedStyle(el).outlineStyle),'none')
    await page.locator('.see-all').first().tap()
    await page.locator('.search-head').waitFor()
    await fit()
    assert.equal(new URL(page.url()).searchParams.get('source'),'mangadex')
    await page.locator('.search-head .back').tap()
    await page.locator('.splash').waitFor()
    const nav=page.locator('.nav a,.nav button,.tc-dock [role=tab]')
    await nav.nth(1).tap()
    await page.locator('.title-line').waitFor()
    await nav.first().tap()
    await card(dex).waitFor()
    const feeds=()=>calls.filter(url=>url.pathname.endsWith('/discover')).map(url=>url.searchParams.get('source'))
    assert.deepEqual(feeds(),[null,'mangadex'])
    await page.goto(home)
    await card(dex).waitFor()
    assert.deepEqual(feeds(),[null,'mangadex','mangadex'])
    account.scope='other'
    await page.goto(home)
    await card(comix).waitFor()
    assert.equal(await card(dex).count(),0)
    assert.equal(await picker.textContent(),'Comix')
    await page.getByRole('searchbox').fill('星光')
    await choose('MangaDex')
    await card(dex).waitFor()
    await fit()
    assert.equal(new URL(page.url()).searchParams.get('q'),'星光')
  })
}
