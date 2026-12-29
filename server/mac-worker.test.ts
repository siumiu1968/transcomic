import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import test, { type TestContext } from 'node:test'
import { runInNewContext } from 'node:vm'
import { checkTarget, extractPages, sameTarget } from './chrome/archive.js'
import { macReadTtl } from './mac-relay.js'

const script=readFileSync(new URL('../mac/extension/worker.js',import.meta.url),'utf8').replace(/^import .*$/m,'')
const chapter=(n:number)=>'/title/ab-test/'+n+'-chapter-1'
function harness(t:TestContext){
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000})
  let attach!:(port:object)=>void,receive!:(msg:object)=>void
  const replies:unknown[]=[]
  const noop={addListener(){}}
  const tab={id:4,windowId:7,active:true,url:''}
  let windows=0
  const chrome={
    runtime:{id:'test',onInstalled:noop,onStartup:noop,onConnect:{addListener(f:typeof attach){attach=f}},getManifest:()=>({})},
    action:{onClicked:noop},
    windows:{create:async({url}:{url:string})=>{windows++;tab.url=url;return {tabs:[tab]}},update:async()=>{}},
    tabs:{get:async()=>({...tab}),update:async(_id:number,change:{url?:string})=>{
      if(change.url)tab.url=change.url
      return tab
    },sendMessage:async(_id:number,_message:{task:{position:number}}):Promise<unknown>=>({data:{image:'YQ=='}})},
    pageCapture:{saveAsMHTML:(_options:object,_callback:(file:Blob)=>void)=>{}},
  }
  runInNewContext(script,{chrome,checkTarget,sameTarget,extractPages,Date,setTimeout,clearTimeout})
  attach({name:'mac-reader',sender:{id:'test',url:'https://aulama.org/transcomic/mac.html',frameId:0,tab:{id:1}},
    onMessage:{addListener(f:typeof receive){receive=f}},onDisconnect:noop,
    postMessage(m:{kind:string;id:string;result:object}){if(m.kind==='reply')replies.push([m.id,structuredClone(m.result)])}})
  const page=(id:number,n:number,ttl=5500)=>receive({kind:'job',id:String(id),ttl,task:{op:'page',position:id,chapter:chapter(n)}})
  const tick=async(ms:number)=>{t.mock.timers.tick(ms);await setImmediate()}
  return {chrome,replies,page,tick,tab,windows:()=>windows}
}

for(const hung of ['message','archive','navigation']){
  test('Mac worker frees its queue after stalled '+hung+' without accepting a late result',async t=>{
    const h=harness(t)
    h.page(1,101)
    await setImmediate()
    const late=Promise.withResolvers<any>()
    const {tabs}=h.chrome
    const healthy=tabs.sendMessage
    const navigate=tabs.update
    if(hung==='message')tabs.sendMessage=()=>late.promise
    if(hung==='archive'){
      tabs.sendMessage=async()=>({data:{src:'https://example.invalid/page'}})
      h.chrome.pageCapture.saveAsMHTML=(_options,callback)=>{void late.promise.then(callback)}
    }
    if(hung==='navigation')tabs.update=()=>late.promise
    h.page(2,102)
    await setImmediate()
    tabs.sendMessage=healthy
    tabs.update=navigate
    h.page(3,103,9000)
    await h.tick(5499)
    assert.equal(h.replies.length,1)
    await h.tick(1)
    assert.deepEqual(h.replies,[['1',{image:'YQ=='}],['2',{error:'timeout'}],['3',{image:'YQ=='}]])
    late.resolve(hung==='archive'?new Blob(['unused']):{data:{image:'Yg=='}})
    await setImmediate()
    h.page(4,103)
    await setImmediate()
    assert.equal(h.windows(),1)
    assert.equal(h.tab.url,'https://comix.li'+chapter(103))
    assert.equal(h.replies.length,4)
    assert.deepEqual(h.replies.at(-1),['4',{image:'YQ=='}])
  })
}

for(const error of ['denied','rate','verification']){
  test('Mac worker preserves '+error+' even when a neighbouring page is unresponsive',async t=>{
    const h=harness(t)
    let calls=0
    h.chrome.tabs.sendMessage=async()=>{
      if(++calls===1)return new Promise(()=>{})
      return {error}
    }
    h.page(1,101)
    h.page(2,101,9000)
    await setImmediate()
    assert.deepEqual(h.replies[0],['1',{error}])
    await h.tick(5500)
    h.page(3,102)
    await setImmediate()
    assert.deepEqual(h.replies,[['1',{error}],['2',{error}],['3',{error}]])
    assert.equal(h.tab.url,'https://comix.li'+chapter(101))
    assert.equal(h.windows(),1)
  })
}

test('a slow job cannot fill the Mac worker with expired pages',async t=>{
  const h=harness(t)
  const healthy=h.chrome.tabs.sendMessage
  h.chrome.tabs.sendMessage=async()=>new Promise(()=>{})
  h.page(1,101)
  await setImmediate()
  for(let id=2;id<=8;id++)h.page(id,102,500)
  await h.tick(600)
  h.page(9,103,9000)
  h.chrome.tabs.sendMessage=healthy
  await h.tick(4900)
  assert.equal(h.replies.length,9)
  assert.deepEqual(h.replies.at(-1),['9',{image:'YQ=='}])
  assert.equal(h.windows(),1)
})

test('a timed-out verification probe must leave the source blocked',async t=>{
  const h=harness(t)
  h.chrome.tabs.sendMessage=async()=>({error:'verification'})
  h.page(1,101)
  await setImmediate()
  h.chrome.tabs.sendMessage=async()=>new Promise(()=>{})
  h.page(2,102)
  await setImmediate()
  await h.tick(5500)
  h.chrome.tabs.sendMessage=async()=>({error:'verification'})
  h.page(3,102)
  await setImmediate()
  assert.deepEqual(h.replies,[['1',{error:'verification'}],['2',{error:'timeout'}],['3',{error:'verification'}]])
  assert.equal(h.tab.url,'https://comix.li'+chapter(101))
})

test('a committed chapter is reused after Chrome loses the navigation acknowledgement',async t=>{
  const h=harness(t)
  h.page(1,101)
  await setImmediate()
  const navigate=h.chrome.tabs.update
  h.chrome.tabs.update=async(id,change)=>{
    await navigate(id,change)
    return new Promise(()=>{})
  }
  h.page(2,102)
  await setImmediate()
  h.page(3,102,9000)
  await h.tick(5500)
  assert.deepEqual(h.replies,[['1',{image:'YQ=='}],['2',{error:'timeout'}],['3',{image:'YQ=='}]])
  assert.equal(h.windows(),1)
  assert.equal(h.tab.url,'https://comix.li'+chapter(102))
})

test('a healthy Mac burst reads adjacent pages once and replies to each job once',async t=>{
  const h=harness(t)
  let reads=0
  h.chrome.tabs.sendMessage=async()=>{reads++;return {data:{image:'YQ=='}}}
  for(let id=1;id<=4;id++)h.page(id,101)
  await setImmediate()
  await h.tick(10_000)
  assert.equal(reads,4)
  assert.equal(h.windows(),1)
  assert.deepEqual(h.replies,[2,3,4,1].map(id=>[String(id),{image:'YQ=='}]))
})

test('a slow shared snapshot returns all paired pages within the original read deadline',async t=>{
  const h=harness(t)
  const pages=[48,49,50]
  const src=(n:number)=>'https://example.invalid/page/'+n
  const image=(n:number)=>Buffer.from(String(n)).toString('base64')
  const archive=['Content-Type: multipart/related; boundary="test"','',...pages.flatMap(n=>[
    '--test','Content-Type: image/webp','Content-Transfer-Encoding: base64','Content-Location: '+src(n),'',image(n),
  ]),'--test--'].join('\r\n')
  let captures=0
  h.chrome.tabs.sendMessage=async(_id,{task})=>({data:{src:src(task.position)}})
  h.chrome.pageCapture.saveAsMHTML=(_options,callback)=>{
    captures++
    setTimeout(()=>callback(new Blob([archive])),10_500)
  }
  pages.forEach((n,i)=>h.page(n,101,macReadTtl(21_000,true,i+1)))
  await setImmediate()
  await h.tick(5500)
  assert.deepEqual(h.replies,[])
  await h.tick(5000)
  assert.equal(captures,1)
  assert.deepEqual(h.replies,[49,50,48].map(n=>[String(n),{image:image(n)}]))
})

test('paired capture remains bounded by the original queue and retry deadlines',()=>{
  assert.deepEqual([1,2,3,4].map(slot=>macReadTtl(21_000,false,slot)),[5500,9000,12500,16000])
  assert.deepEqual([1,2,3,4].map(slot=>macReadTtl(21_000,true,slot)),[12000,14500,17000,19500])
  assert.equal(macReadTtl(21_000,true),20_200)
  assert.equal(macReadTtl(4_000,true,4),3200)
  assert.equal(macReadTtl(750,true,1),0)
})
