import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { browsePath } from './catalog.js'

const script=readFileSync(new URL('../mac/extension/browse.js',import.meta.url),'utf8')
const origin='https://comix.li'
const task={op:'search',query:'summer',page:1,path:browsePath('summer',1)}
const binary=process.env.BROWSER_EXECUTABLE_PATH||chromium.executablePath()
test('Mac search ignores other senders, frames, unrelated pages and operations',()=>{
  type Listener=(message:object,sender:object,reply:(v:unknown)=>void)=>boolean
  let listener:Listener|undefined
  const top={},location={origin,pathname:'/browse',href:origin+task.path}
  const context={window:top,top,location,URL,
    chrome:{runtime:{id:'search',onMessage:{addListener:(fn:Listener)=>{listener=fn}}}},
    document:{querySelectorAll(){assert.fail('unrequested access')}},
  }
  runInNewContext(script,{...context,window:{}})
  runInNewContext(script,{...context,location:{...location,origin:'https://other.invalid'}})
  runInNewContext(script,{...context,location:{...location,pathname:'/'}})
  assert.equal(listener,undefined)
  runInNewContext(script,context)
  const send=(query:object,kind='read',sender:object={id:'search'})=>{
    let result
    listener!({kind,task:query},sender,data=>{result=structuredClone(data)})
    return result
  }
  assert.equal(send(task,'read',{id:'other'}),undefined)
  assert.equal(send(task,'read',{id:'search',tab:{id:1}}),undefined)
  assert.equal(send(task,'unknown'),undefined)
  assert.equal(send({op:'discover'}),undefined)
  for(const wrong of [{page:2},{query:'other'},{path:task.path+'&page=1'},{filters:{content_rating:'safe'}},
    {path:'https://other.invalid/browse'},{path:task.path+'&authors=3'},{path:task.path+'#other'}]){
    assert.deepEqual(send({...task,...wrong}),{error:'invalid'})
  }
})

const fixture=(chosen=['safe','suggestive'])=>'<div class="list-wrap">'+
  '<div class="filter-top"><input type="search" value="summer">'+
  '<button class="filter-adv-toggle" aria-expanded="false">Advanced filters</button></div>'+
  '<div class="fdrop" hidden><label class="fdrop__label">CONTENT RATING</label>'+
  '<button class="fdrop__btn" aria-expanded="false">Safe + 1</button>'+
  '<div class="fdrop__list" hidden>'+['Safe','Suggestive','Erotica','Pornographic'].map(r=>
    '<button role="option" aria-selected="'+chosen.includes(r.toLowerCase())+'">'+r+'</button>').join('')+'</div></div>'+
  '<div class="list-toolbar"><span class="list-count">0 items</span></div>'+
  '<div class="list-grid"></div><div aria-label="Loading">Loading</div></div>'+
  '<script>window.clicks=[];document.querySelectorAll("button[aria-expanded]").forEach(button=>button.onclick=()=>{'+
  'clicks.push(button.className);const node=button.nextElementSibling||document.querySelector(".fdrop");'+
  'queueMicrotask(()=>{node.hidden=!node.hidden;button.setAttribute("aria-expanded",String(!node.hidden))})})</script>'
const row=(id:number)=>'<div class="lrow"><a class="lrow__poster" href="/title/example'+id+'">'+
  '<img loading="lazy" width="120" height="180" src="/images/covers/00/01/000123456789abcd@280.jpg"></a>'+
  '<a class="lrow__title-link" href="/title/example'+id+'"><h3 class="lrow__title">書名 '+id+'</h3></a>'+
  '<span class="lrow__type">MANGA</span><span class="lrow__year">2022</span>'+
  '<span class="lrow__status">FINISHED</span><span class="lrow__ch">CH. 1.5</span>'+
  '<span class="lrow__rating">8.2</span><p class="lrow__desc">簡介<span hidden>unrelated</span></p></div>'
const nav='<nav aria-label="Pagination"><button aria-current="page">2</button></nav>'
test('Mac search checks visible filters, page number, accurate totals, and actual empty state offline',{
  skip:!existsSync(binary)&&'Set BROWSER_EXECUTABLE_PATH for the isolated Chrome fixture',
},async t=>{
  const browser=await chromium.launch({executablePath:binary,args:['--host-resolver-rules=MAP * ~NOTFOUND']})
  t.after(()=>browser.close())
  const page=await browser.newPage({serviceWorkers:'block',offline:true})
  await page.route('**/*',route=>route.request().resourceType()==='document'
    ?route.fulfill({contentType:'text/html',body:'<!doctype html><body></body>'}):route.abort())
  await page.addInitScript({content:'window.chrome={runtime:{id:"search",onMessage:{addListener:f=>{window.send=m=>new Promise(resolve=>f(m,{id:"search"},resolve))}}}};\n'+script})
  const send=(task:object,kind='read')=>page.evaluate(m=>(window as any).send(m),{task,kind})
  const clicks=()=>page.evaluate(()=>(window as any).clicks)
  await page.goto(origin+task.path.replace('&page=1',''))
  await page.setContent(fixture())
  assert.deepEqual(await send(task),{error:'loading'})
  await page.locator('[aria-label="Loading"]').evaluate(el=>{el.outerHTML='<div class="list-empty">No comics match your filters.</div>'})
  assert.deepEqual(await send(task,'probe'),{data:true})
  assert.deepEqual(await clicks(),[])
  assert.deepEqual(await send(task),{data:{items:[],selectedRatings:['safe','suggestive'],meta:{page:1,total:0,lastPage:1,hasNext:false}}})
  assert.deepEqual(await clicks(),['filter-adv-toggle','fdrop__btn','fdrop__btn','filter-adv-toggle'])
  await page.locator('.list-empty').evaluate(el=>{el.outerHTML='<div class="list-empty">Network error</div>'})
  assert.deepEqual(await send(task),{error:'invalid'})
  const firstPage=Array.from({length:28},(_,i)=>row(100+i)).join('')
  await page.setContent(fixture().replace('0 items','1,037 items').replace('<div aria-label="Loading">Loading</div>',nav.replace('>2<','>1<'))
    .replace('class="list-grid">','class="list-grid">'+firstPage))
  const first=await send(task)
  assert.deepEqual(first.data.meta,{page:1,total:1037,lastPage:38,hasNext:true})
  assert.equal(first.data.items.length,28)
  assert(!first.data.items.some((item:object)=>'contentRating' in item))
  await page.locator('.lrow__title-link').last().evaluate(el=>el.setAttribute('href','/title/example100'))
  assert.deepEqual(await send(task),{error:'invalid'})
  await page.locator('.lrow__title-link').last().evaluate(el=>el.setAttribute('href','/title/example200-%2f'))
  assert.deepEqual(await send(task),{error:'invalid'})
  await page.locator('.lrow').last().evaluate(el=>el.remove())
  assert.deepEqual(await send(task),{error:'loading'})
  const next={...task,page:2,path:browsePath(task.query,2)}
  await page.goto(origin+next.path)
  await page.setContent(fixture().replace('0 items','30 items').replace('<div aria-label="Loading">Loading</div>',nav)
    .replace('class="list-grid">','class="list-grid">'+row(1)+row(2)+'<div hidden>'+row(3)+'</div>'))
  assert.deepEqual(await send(task),{error:'invalid'})
  const result=await send(next)
  assert.deepEqual(result.data.meta,{page:2,total:30,lastPage:2,hasNext:false})
  assert.equal(result.data.items.length,2)
  assert.deepEqual(result.data.items[0],{hid:'example1',url:'/title/example1',title:'書名 1',poster:{medium:origin+'/images/covers/00/01/000123456789abcd@280.jpg'},
    type:'manga',year:2022,status:'finished',latestChapter:1.5,altTitles:[],originalLanguage:'',rating:8.2,synopsis:'簡介'})
  assert(!JSON.stringify(result).includes('unrelated'))
  await page.locator('[aria-current]').evaluate(el=>{el.textContent='1'})
  assert.deepEqual(await send(next),{error:'invalid'})
  const single={...task,filters:{content_rating:'safe'},path:browsePath(task.query,1,{content_rating:'safe'})}
  await page.goto(origin+single.path)
  const grid='<a class="card" href="/title/example4"><span class="card__title">書名</span><span class="card__ch">Ch.9</span></a>'
  await page.setContent(fixture(['safe']).replace('0 items','1 item').replace('<div aria-label="Loading">Loading</div>',grid))
  assert.equal((await send(single)).data.items[0].contentRating,'safe')
  await page.locator('[role=option]').last().evaluate(el=>el.setAttribute('aria-selected','true'))
  assert.deepEqual(await send(single),{error:'invalid'})
  const before=await clicks()
  for(const [error,label] of [['verification','Verify you are human'],['denied','Access denied'],['rate','Too many requests']]){
    await page.evaluate(s=>document.title=s,label)
    assert.deepEqual(await send(single),{error})
  }
  await page.evaluate(()=>{document.title='Access denied';document.body.insertAdjacentHTML('afterbegin','<dialog open>Security verification</dialog>')})
  assert.deepEqual(await send(single),{error:'verification'})
  assert.deepEqual(await clicks(),before)
})
