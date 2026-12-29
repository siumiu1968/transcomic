import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { chromium } from 'playwright-core'

const script=readFileSync(new URL('../mac/extension/reader.js',import.meta.url),'utf8')
const book={op:'book',hid:'a12',page:1,query:''}
const url='/title/a12-test/314-chapter-1.5'
const pages={op:'pages',chapter:{url,id:314}}
const image={op:'page',chapter:url,position:2}
const origin='https://comix.li'

test('Mac reader stays idle until addressed by its own worker, never reads a different title or chapter',()=>{
  type Listener=(m:object,s:object,r:(d:unknown)=>void)=>boolean
  let listener:Listener|undefined
  const top={}
  const context={
    window:top,top,location:{origin,pathname:url},
    chrome:{runtime:{id:'reader',onMessage:{addListener:(fn:Listener)=>{listener=fn}}}},
    document:{querySelector(){throw Error('must not inspect unrelated pages')}},
  }
  runInNewContext(script,{...context,window:{}})
  runInNewContext(script,{...context,location:{origin:'https://other.invalid',pathname:url}})
  assert.equal(listener,undefined)
  runInNewContext(script,context)
  const send=(task:unknown,kind='read',sender:object={id:'reader'})=>{
    let reply
    const accepted=listener!({kind,task},sender,r=>{reply=structuredClone(r)})
    if(reply)assert.equal(accepted,true)
    return reply
  }
  assert.equal(send(pages,'other'),undefined)
  assert.equal(send(pages,'read',{id:'other'}),undefined)
  assert.equal(send(pages,'read',{id:'reader',tab:{id:5}}),undefined)
  assert.equal(send({op:'cover'}),undefined)
  assert.equal(send(null),undefined)
  for(const task of [book,{...pages,chapter:{url,id:99}},
    {...image,chapter:url.replace('a12','a13')},{...image,chapter:'/title/a12/315-chapter-1.5'},
    {...image,chapter:url+'?extra=1'},{...image,chapter:'/title/a12-%2f/314-chapter-1.5'},
    {...image,position:0},{...image,position:1001},{...image,position:1.5}]){
    assert.deepEqual(send(task),{error:'invalid'})
  }
})

// Only run the browser fixture with a local browser binary. Everything is
// fulfilled from memory and DNS resolution is disabled for the test profile.
const binary=process.env.BROWSER_EXECUTABLE_PATH||chromium.executablePath()
test('Mac reader uses only rendered catalogue and page data and stops at verification',{
  skip:!existsSync(binary)&&'Set BROWSER_EXECUTABLE_PATH for the isolated Chrome fixture',
},async t=>{
  const browser=await chromium.launch({executablePath:binary,args:['--host-resolver-rules=MAP * ~NOTFOUND']})
  t.after(()=>browser.close())
  const tab=await browser.newPage({serviceWorkers:'block',offline:true})
  await tab.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<!DOCTYPE html><body></body>'}))
  await tab.addInitScript({content:"window.chrome={runtime:{id:'fixture',onMessage:{addListener:listener=>{window.send=message=>new Promise(resolve=>listener(message,{id:'fixture'},resolve))}}}};\n"+script})
  const send=(task:object,kind='read')=>tab.evaluate(m=>(window as any).send(m),{kind,task})
  const row=(id:number,n:number)=>'<div class="mchap-item">'+
    '<a class="mchap-row__primary" href="/title/a12-test/'+id+'-chapter-'+n+'">'+
    '<span class="mchap-row__name">測試</span></a><span class="mchap-row__group">測試組</span></div>'
  const heading='<h1>測試作品</h1><div hidden>MANHWA SAFE 2001 FINISHED EN</div><div id="meta">MANGA PORNOGRAPHIC 2022 RELEASING JA</div>'+
    '<div class="mpage__description"><strong>故事簡介</strong><span hidden>hidden</span></div><a href="'+url+'">Start reading</a>'
  const rows=Array.from({length:20},(_,i)=>row(i+500,21-i)).join('')
  await tab.goto(origin+'/title/a12-test')
  await tab.setContent(heading+'<div class="mpage__chapters"><input inputmode="numeric">'+
    '<section>'+rows+'</section><p>Showing 1 to 20 of 23 items</p>'+
    '<nav aria-label="Pagination"><button aria-current="page">1</button>'+
    '<button onclick="this.previousSibling.removeAttribute(\'aria-current\');this.setAttribute(\'aria-current\',\'page\');window.clicks=(window.clicks||0)+1">2</button></nav></div>')
  const next={...book,page:2}
  assert.deepEqual(await send(next,'probe'),{data:true})
  assert.equal(await tab.evaluate(()=>(window as any).clicks),undefined)
  const first=await send(book)
  assert.equal(first.data.title,'測試作品')
  assert.equal(first.data.first,url)
  assert.equal(first.data.links.length,20)
  assert.equal(first.data.total,23)
  assert.equal(first.data.type,'manga')
  assert.equal(first.data.contentRating,'pornographic')
  assert.equal(first.data.year,2022)
  assert.equal(first.data.status,'releasing')
  assert.equal(first.data.originalLanguage,'ja')
  assert.equal(first.data.synopsis,'故事簡介')
  await tab.locator('#meta').evaluate(el=>el.innerHTML='<span>MANHWA</span><span>SUGGESTIVE</span><span>ON HIATUS</span><span>KO</span>')
  assert.equal((await send(book)).data.status,'on_hiatus')
  await tab.locator('#meta').evaluate(el=>el.textContent='OTHER PORNOGRAPHIC FINISHED JA')
  assert.equal((await send(book)).data.year,undefined)
  await tab.locator('#meta').evaluate(el=>el.textContent='MANGA 2002 RELEASING JA')
  await tab.locator('.mpage__description').evaluate(el=>el.innerHTML='<div>OTHER PORNOGRAPHIC FINISHED JA</div>')
  assert.equal((await send(book)).data.contentRating,undefined)
  assert.deepEqual(await send(next),{error:'loading'})
  assert.deepEqual(await send(next),{error:'loading'})
  assert.equal(await tab.evaluate(()=>(window as any).clicks),1)
  await tab.locator('p').evaluate(el=>{el.textContent='Showing 21 to 23 of 23 items'})
  assert.deepEqual(await send(next),{error:'loading'})
  await tab.locator('section').evaluate((node,body)=>node.innerHTML=body,row(314,1.5)+row(315,1.5)+row(316,0))
  const result=await send(next)
  assert.equal(result.data.links.length,3)
  assert.deepEqual(result.data.links[0],{href:url,group:'測試組',name:'測試',official:false})
  assert.equal((await send({...book,query:'1.5'})).data.links.length,2)
  assert.equal((await send({...book,query:'0'})).data.links.length,1)
  assert.deepEqual(await send({...book,query:'1e2'}),{error:'invalid'})
  const missing={...book,query:'765'}
  await tab.locator('input').evaluate(input=>input.addEventListener('input',()=>{(window as any).inputs=((window as any).inputs||0)+1}))
  assert.deepEqual(await send(missing),{error:'loading'})
  assert.equal(await tab.locator('input').inputValue(),'765')
  assert.deepEqual(await send(missing),{error:'loading'})
  assert.equal(await tab.evaluate(()=>(window as any).inputs),1)
  await tab.locator('section').evaluate(el=>el.textContent='')
  assert.deepEqual(await send(missing),{error:'loading'})
  await tab.locator('section').evaluate(el=>{el.textContent='No results';el.setAttribute('aria-busy','true')})
  assert.deepEqual(await send(missing),{error:'loading'})
  await tab.locator('section').evaluate(el=>el.removeAttribute('aria-busy'))
  assert.deepEqual(await send(missing),{data:{title:'測試作品',page:1,total:0,links:[]}})
  assert.deepEqual(await send(book),{error:'loading'})
  assert.equal(await tab.locator('input').inputValue(),'')
  await tab.locator('section').evaluate((node,body)=>node.innerHTML=body,row(314,1.5)+row(315,1.5)+row(316,0))
  assert.equal((await send(next)).data.total,23)
  await tab.locator('section a').first().evaluate(el=>el.setAttribute('href','/title/a99/314-chapter-1.5'))
  assert.deepEqual(await send(next),{error:'invalid'})
  await tab.goto(origin+url)
  const reader='<div class="rpage-page" data-page="1" style="aspect-ratio: 8 / 12"></div>'+
    '<div class="rpage-page" data-page="2" style="aspect-ratio: 8 / 14"><canvas width="8" height="14"></canvas></div>'
  for(const [label,error] of [['Just a moment...','verification'],['Too many requests','rate'],['Access denied','denied']]){
    await tab.setContent('<h1>'+label+'</h1>')
    assert.deepEqual(await send(image),{error})
    assert.deepEqual(await send(pages,'probe'),{error})
  }
  await tab.setContent(reader+'<dialog open><button onclick="window.clicked=1">Verify</button></dialog>')
  assert.deepEqual(await send(image),{error:'verification'})
  assert.deepEqual(await send(pages,'probe'),{error:'verification'})
  assert.equal(await tab.evaluate(()=>(window as any).clicked),undefined)
  await tab.locator('dialog').evaluate(el=>el.insertAdjacentHTML('beforebegin','<h1 role="alert">403 Forbidden</h1>'))
  assert.deepEqual(await send(image),{error:'verification'})
  await tab.locator('[role=alert]').evaluate(el=>el.remove())
  await tab.locator('dialog').evaluate(el=>el.remove())
  assert.deepEqual(await send(image,'probe'),{data:true})
  assert.deepEqual(await send(pages),{data:{sizes:[[8,12],[8,14]]}})
  // Simulate Chromium suspending a background tab. No timer, focus or user
  // input is required to resume an image that loads in a later message.
  await tab.evaluate(()=>{
    Object.defineProperty(document,'visibilityState',{value:'hidden'})
    Object.defineProperty(document,'hidden',{value:true})
    document.querySelector('.rpage-page')!.scrollIntoView=()=>{(window as any).scrolled=true}
  })
  const waiting={...image,position:1}
  assert.deepEqual(await send(waiting,'peek'),{error:'loading'})
  assert.equal(!!await tab.evaluate(()=>(window as any).scrolled),false)
  assert.equal((await send(image,'peek')).data.height,14)
  assert.deepEqual(await send(waiting),{error:'loading'})
  assert.equal(await tab.evaluate(()=>(window as any).scrolled),true)
  await tab.locator('[data-page="1"]').evaluate(el=>el.innerHTML='<canvas width="8" height="12"></canvas>')
  assert.equal((await send(waiting)).data.height,12)
  await tab.locator('[data-page="1"]').evaluate(el=>el.innerHTML='')
  const {data}=await send(image)
  assert.equal(data.contentType,'image/png')
  assert.equal(data.width,8)
  assert.equal(data.height,14)
  assert.ok(data.image.startsWith('iVBORw0KGgo'))
  await tab.locator('canvas').evaluate(el=>{(el as HTMLCanvasElement).toDataURL=()=>{throw new DOMException('not permitted','SecurityError')}})
  assert.deepEqual(await send(image),{error:'invalid'})
  await tab.locator('canvas').evaluate(el=>{
    const img=new Image(8,14)
    el.replaceWith(img)
    Object.defineProperties(img,{naturalWidth:{value:8},naturalHeight:{value:14},currentSrc:{value:'https://rxn.test.site/hi/page_2'}})
  })
  assert.deepEqual(await send(image),{data:{src:'https://rxn.test.site/hi/page_2',width:8,height:14}})
  await tab.locator('[data-page="2"]').evaluate(el=>el.setAttribute('data-page','4'))
  assert.deepEqual(await send(pages),{error:'invalid'})
})
