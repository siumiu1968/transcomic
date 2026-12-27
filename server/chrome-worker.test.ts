import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { checkTarget, extractPages, sameTarget } from './chrome/archive.js'

const script=(name:string)=>readFileSync(new URL('./chrome/'+name,import.meta.url),'utf8')
const href='/title/ab12-sample/123-chapter-1'
function signal(){
  const handlers=new Set<(...args:any[])=>unknown>()
  return {
    addListener:(handler:(...args:any[])=>unknown)=>handlers.add(handler),
    removeListener:(handler:(...args:any[])=>unknown)=>handlers.delete(handler),
    fire:(...args:unknown[])=>[...handlers].map(callback=>callback(...args)),
    count:()=>handlers.size,
  }
}

function harness(chapter=0,src='https://lov.example.site/hi/example'){
  const onMessage=signal(),onConnect=signal(),onRemoved=signal(),onUpdated=signal()
  const messages:Record<string,unknown>[]=[],closed:number[]=[]
  const path=chapter?href:'/title/ab12'
  const url='https://comix.li'+path
  let archives=0
  const chrome={
    runtime:{onMessage,onConnect},
    tabs:{onRemoved,onUpdated,create:async(req:{url:string})=>{assert.equal(req.url,url);return {id:17}},
      get:async()=>({url,active:true}),remove:async(id:number)=>{closed.push(id)},update:async()=>{}},
    pageCapture:{saveAsMHTML:async({tabId}:{tabId:number})=>{
      archives++
      assert.equal(tabId,17)
      return new Blob([['Content-Type: multipart/related; boundary="test"','','--test','Content-Type: text/html','','Private content','--test',
        'Content-Type: image/webp','Content-Transfer-Encoding: base64','Content-Location: '+src,'','YQ==','--test--'].join('\r\n')])
    }},
  }
  const port={sender:{tab:{id:9,windowId:1},url:'https://aulama.org/transcomic/?book=ab12',frameId:0},name:'import',
    onDisconnect:signal(),onMessage:signal(),postMessage:(m:Record<string,unknown>)=>{
      messages.push(m)
      if(m.ack)queueMicrotask(()=>port.onMessage.fire({ack:m.ack}))
    }}
  runInNewContext(script('worker.js').replace(/^import .*$/m,''),{
    chrome,checkTarget,extractPages,sameTarget,crypto,clearTimeout,
    setTimeout:(handler:()=>void,delay:number)=>setTimeout(handler,delay).unref(),
  })
  onConnect.fire(port)
  port.onMessage.fire({hid:'ab12',path,page:1,chapter})
  const send=(m:Record<string,unknown>,id=17):Promise<any>=>new Promise(resolve=>{
    if(!onMessage.fire(m,{url,frameId:0,tab:{id}},resolve).includes(true))resolve(undefined)
  })
  return {send,messages,closed,onMessage,onUpdated,src,archives:()=>archives}
}

test('only an explicit TransComic click can start a Chrome import and the extension cannot access cookies',()=>{
  const manifest=JSON.parse(script('manifest.json'))
  assert.deepEqual(manifest.permissions,['pageCapture'])
  assert.deepEqual(manifest.host_permissions,['https://comix.li/*'])
  assert.equal(manifest.externally_connectable,undefined)
  assert.deepEqual(manifest.content_scripts.flatMap((s:{matches:string[]})=>s.matches),['https://aulama.org/transcomic/*','https://comix.li/title/*'])
  for(const f of ['workspace.js','worker.js','source.js','archive.js'])
    assert.doesNotMatch(script(f),/document\.cookie|chrome\.cookies|webRequest|\bfetch\s*\(|XMLHttpRequest/)
  assert.match(script('workspace.js'),/!event.isTrusted/)
})

test('Chrome can return a multi-page catalogue in order without accessing any image archives',async()=>{
  const h=harness()
  await new Promise(r=>setImmediate(r))
  assert.equal(await h.send({kind:'ready'},18),undefined)
  assert.equal((await h.send({kind:'ready'})).page,1)
  const links=Array.from({length:20},(_,i)=>({href:'/title/ab12/'+(500+i)+'-chapter-1',group:'A'}))
  assert.equal((await h.send({kind:'catalogue',links,total:21,page:1,title:'Sample'})).ok,true)
  assert.equal(h.closed.length,0)
  await h.send({kind:'catalogue',links:[{href,group:'B'}],total:21,page:2,title:'Sample'})
  assert.deepEqual(h.messages.map(m=>m.kind),['catalogue','catalogue','end'])
  assert.deepEqual(h.closed,[17])
  assert.equal(h.archives(),0)
  assert.equal(h.onMessage.count(),0)
})

test('a Chrome chapter transfer excludes all other resources and closes only the requested tab',async()=>{
  const h=harness(123)
  await new Promise(r=>setImmediate(r))
  assert.equal((await h.send({kind:'sizes',sizes:[[32,40]]})).ok,true)
  assert.equal((await h.send({kind:'images',images:[h.src],start:1})).ok,true)
  assert.deepEqual(h.messages.map(m=>m.kind),['sizes','page','end'])
  assert.equal(h.messages[1].image,'YQ==')
  assert.doesNotMatch(JSON.stringify(h.messages),/private|https?:/i)
  assert.deepEqual(h.closed,[17])
  assert.equal(h.archives(),1)
})

test('leaving a source tab or sending a foreign image stops the transfer',async()=>{
  const h=harness(123)
  await new Promise(r=>setImmediate(r))
  h.onUpdated.fire(17,{url:'https://comix.li/title/other'})
  assert.equal(h.messages[0]?.kind,'error')
  assert.equal(h.onMessage.count(),0)
  assert.equal(h.archives(),0)
  assert.deepEqual(h.closed,[])
  const k=harness(123)
  await new Promise(r=>setImmediate(r))
  await k.send({kind:'sizes',sizes:[[32,40]]})
  await k.send({kind:'images',images:['https://unrelated.example/image.webp'],start:1})
  assert.equal(k.archives(),0)
  assert.equal(k.messages[1]?.kind,'error')
})

test('Chrome imports the current reader hosts only from the selected chapter archive',async()=>{
  for(const host of ['rxn.example.site','1xx.example.site','rxn.kkplayer.wtf','1xx.kkplayer.wtf','wyr.example.site']){
    const h=harness(123,'https://'+host+'/hi/abc_12-3?version=1')
    await new Promise(r=>setImmediate(r))
    await h.send({kind:'sizes',sizes:[[32,40]]})
    await h.send({kind:'images',images:[h.src],start:1})
    assert.deepEqual(h.messages.map(m=>m.kind),['sizes','page','end'],host)
    assert.equal(h.messages[1]?.image,'YQ==')
  }
  for(const src of ['https://rxn.example.site.fake/hi/x','https://rxn.example.wtf/hi/x','https://rxn.example.site/not-page/x',
    'http://1xx.example.site/hi/x','https://rxn.example.site@fake.site/hi/x','https://other.example.site/hi/x']){
    const h=harness(123,src)
    await new Promise(r=>setImmediate(r))
    await h.send({kind:'sizes',sizes:[[32,40]]})
    await h.send({kind:'images',images:[src],start:1})
    assert.equal(h.archives(),0,src)
    assert.equal(h.messages[1]?.kind,'error')
  }
})
