import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'

const script=readFileSync(new URL('../mac/extension/control.js',import.meta.url),'utf8')
const scope='a'.repeat(64)
const response=(status:number,value:object={})=>({
  status,ok:status>=200&&status<300,headers:{get:()=>scope},json:async()=>value,
})
async function setup(t:TestContext,legacy=false,firstBudget=44_200){
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000})
  const state={dataset:{},textContent:''}
  const elements={state,detail:{},toggle:{onclick:(_event:object)=>{}},focus:{}}
  const events:Record<string,()=>void>={}
  const window={addEventListener:(event:string,f:()=>void)=>{events[event]=f}}
  const document={title:'Mac 轉接 · TransComic',getElementById:(id:keyof typeof elements)=>elements[id]}
  let receive!:(msg:object)=>void
  const channel={onDisconnect:{addListener(){}},disconnect(){},postMessage(){},
    onMessage:{addListener(f:typeof receive){receive=f;queueMicrotask(()=>receive({kind:'ready',covers:true}))}}}
  const chrome={runtime:{connect:()=>channel},storage:{local:{get:async()=>({account:scope}),set:async()=>{}}}}
  const pending=Promise.withResolvers<ReturnType<typeof response>>()
  let poll=0
  const uploads=new Map<string,{signal:AbortSignal;finish:(status:number)=>void}>()
  const calls:string[]=[]
  const page=(id:string)=>({id,task:{op:'page'},ttl:5500,...(legacy?{}:{uploadTtl:id==='48'?firstBudget:44_200})})
  const fetch=async(url:string,{signal}:{signal:AbortSignal})=>{
    const key=url.split('/').at(-1)!
    if(key==='status')return response(200,{available:true})
    if(key==='disconnect')return response(204)
    if(key==='poll'){
      poll++
      if(poll===1)return response(200,{...page('48'),others:[page('49'),page('50')]})
      if(poll===2)return pending.promise
      if(poll===3)return response(200,page('51'))
      return new Promise(()=>{})
    }
    calls.push(key)
    return new Promise((resolve,reject)=>{
      uploads.set(key,{signal,finish:status=>resolve(response(status))})
      signal.addEventListener('abort',()=>reject(Error('cancelled')),{once:true})
    })
  }
  const abort={any:AbortSignal.any.bind(AbortSignal),timeout(ms:number){
    const controller=new AbortController()
    setTimeout(()=>controller.abort(),ms)
    return controller.signal
  }}
  runInNewContext(script,{top:window,window,document,location:{href:'https://aulama.org/transcomic/mac.html'},chrome,crypto,
    AbortController,AbortSignal:abort,fetch,Uint8Array,atob,Date,setTimeout,clearTimeout,setInterval(){},clearInterval(){}})
  await setImmediate()
  const reply=(id:string)=>receive({kind:'reply',id,result:{image:'YQ=='}})
  const tick=async(ms:number)=>{t.mock.timers.tick(ms);await setImmediate()}
  return {state,reply,tick,calls,uploads,pending,events,pause:()=>elements.toggle.onclick({isTrusted:true})}
}

test('a single paired upload failure never aborts its neighbours or resends a reply',async t=>{
  const h=await setup(t)
  for(const id of ['48','49','50'])h.reply(id)
  h.uploads.get('48')!.finish(204)
  h.uploads.get('49')!.finish(503)
  await setImmediate()
  assert.equal(h.uploads.get('50')!.signal.aborted,false)
  h.uploads.get('50')!.finish(410)
  h.reply('49')
  await setImmediate()
  assert.deepEqual(h.calls,['48','49','50'])
  assert.equal(h.state.textContent,'已連線')
})

test('a reply uses the remaining paired upload window, including time already spent reading',async t=>{
  const h=await setup(t)
  await h.tick(4000)
  h.reply('48')
  const signal=h.uploads.get('48')!.signal
  await h.tick(40_199)
  assert.equal(signal.aborted,false)
  await h.tick(1)
  assert.equal(signal.aborted,true)
  assert.equal(h.state.textContent,'已連線')
  h.reply('49')
  assert.deepEqual(h.calls,['48'])
})

test('the earliest paired upload deadline does not abort a later sibling on the same connection',async t=>{
  const h=await setup(t,false,28_000)
  h.reply('48')
  h.reply('49')
  await h.tick(28_000)
  assert.equal(h.uploads.get('48')!.signal.aborted,true)
  assert.equal(h.uploads.get('49')!.signal.aborted,false)
  h.uploads.get('49')!.finish(204)
  h.reply('50')
  assert.deepEqual(h.calls,['48','49','50'])
  assert.equal(h.state.textContent,'已連線')
})

test('a legacy reply retains its original 24 second timeout',async t=>{
  const h=await setup(t,true)
  h.reply('48')
  await h.tick(23_999)
  assert.equal(h.uploads.get('48')!.signal.aborted,false)
  await h.tick(1)
  assert.equal(h.uploads.get('48')!.signal.aborted,true)
})

for(const reason of [401,403,409,'pause','pagehide']){
  test('paired uploads stop on '+reason,async t=>{
    const h=await setup(t)
    h.reply('48')
    h.reply('49')
    if(reason==='pause')await h.pause()
    else if(reason==='pagehide')h.events.pagehide()
    else h.uploads.get('48')!.finish(Number(reason))
    await setImmediate()
    assert.equal(h.uploads.get('49')!.signal.aborted,true)
    h.reply('50')
    assert.deepEqual(h.calls,['48','49'])
  })
}

test('an old worker reply cannot cross an HTTP reconnect even on the same account',async t=>{
  const h=await setup(t)
  h.reply('48')
  h.pending.reject(Error('lost poll'))
  await setImmediate()
  assert.equal(h.uploads.get('48')!.signal.aborted,true)
  h.reply('49')
  await h.tick(1000)
  h.reply('50')
  h.reply('51')
  assert.deepEqual(h.calls,['48','51'])
})
