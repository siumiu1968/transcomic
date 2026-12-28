/// <reference types="node" />
import assert from 'node:assert/strict'
import test, {type TestContext} from 'node:test'
import { withLegacyMarks } from './api'
const book={hid:'example',title:'Example',poster_url:''}
const legacy={example:{hid:'example',id:87,number:12,at:1000}}

const mark={hid:book.hid,id:101,number:12,page:3,total:9,time:1500,title:book.title,cover:''}
const page=(id:string):Promise<typeof import('./api')>=>import('./api.ts?document='+id)
const library=(scope:string)=>Response.json({items:scope==='a'?[book]:[],marks:scope==='a'?[mark]:[]},
  {headers:{'X-Transcomic-Scope':scope}})

function browser(t:TestContext){
  const redirects:string[]=[]
  const style={visibility:''}
  const storage=()=>{
    const data=new Map<string,string>()
    return {getItem:(k:string)=>data.get(k)??null,setItem:(k:string,v:string)=>data.set(k,v),removeItem:(k:string)=>data.delete(k)}
  }
  const globals={localStorage:storage(),sessionStorage:storage(),window:new EventTarget(),document:{documentElement:{style}},
    location:{pathname:'/transcomic/',search:'?book=example&read=101',replace:(url:string)=>redirects.push(url)}}
  for(const [key,value] of Object.entries(globals)){
    const original=Object.getOwnPropertyDescriptor(globalThis,key)
    Object.defineProperty(globalThis,key,{value,configurable:true})
    t.after(()=>{if(original)Object.defineProperty(globalThis,key,original);else Reflect.deleteProperty(globalThis,key)})
  }
  return {redirects,style}
}

test('old Translate progress opens the right chapter without inventing a page count', () => {
  const imported = withLegacyMarks([],[book],legacy)
  assert.deepEqual(imported,[{hid:'example',title:'Example',id:87,number:12,time:1000,page:1,total:0,cover:''}])
  assert.deepEqual(withLegacyMarks([],[],legacy),[])
  assert.deepEqual(withLegacyMarks([],[book],{example:{...legacy.example,hid:'different'}}),[])
  assert.deepEqual(withLegacyMarks([],[book],{example:{...legacy.example,id:'87'}}),[])
  const exact={...imported[0],page:3,total:9,id:101,time:1500}
  assert.deepEqual(withLegacyMarks([exact],[book],legacy),[exact])
})

test('a scope conflict hides the old library and rejects late replies, unlike a normal 409', async t=>{
  const {redirects,style}=browser(t)
  const client=await page('conflict')
  let finish!:(reply:Response)=>void
  let requests=0
  t.mock.method(globalThis,'fetch',async (url:string,init:RequestInit)=>{
    if(++requests===1)return library('a')
    assert.equal(new Headers(init.headers).get('X-Transcomic-Scope'),'a')
    if(url.endsWith('/library'))return new Promise<Response>(resolve=>{finish=resolve})
    return Response.json({error:url.endsWith('/jobs')?'工作已結束':'帳戶已變更，請重新載入。'},{status:409})
  })
  await client.api('/library')
  await assert.rejects(client.api('/jobs'),/工作已結束/)
  assert.deepEqual(client.readingMarks(),[mark])
  assert.deepEqual(redirects,[])
  const late=client.api('/library')
  await assert.rejects(client.api('/library/example',{method:'DELETE'}),/帳戶已變更/)
  assert.equal(style.visibility,'hidden')
  assert.deepEqual(redirects,['/transcomic/'])
  finish(library('a'))
  await assert.rejects(late,/帳戶已變更/)
  client.saveMark(mark)
  await assert.rejects(client.api('/reading',{method:'PUT'}),/帳戶已變更/)
  assert.deepEqual(client.readingMarks(),[])
  assert.equal(requests,4)
})

test('login preserves a chapter for the same reader only, and source choices stay private',async t=>{
  const {redirects}=browser(t)
  let account='a'
  t.mock.method(globalThis,'fetch',async ()=>library(account))
  localStorage.setItem('transcomic:group:example','"old"')
  const first=await page('first')
  const link='/transcomic/?book=example&read=101'
  assert.equal(first.accountReturnPath(),link)
  await first.api('/library')
  assert.equal(first.readLocal('group:example',''),'')
  first.writeLocal('group:example','preferred')
  first.writeLocal('catalogue','mangadex')
  first.writeLocal('reader:book:example',{layout:'double',rtl:false})
  first.writeLocal('reader:volume',true)
  assert.equal(first.accountReturnPath(),link)
  first.clearAccount()
  assert.deepEqual(first.readingMarks(),[])
  assert.equal(first.accountReturnPath(),'/transcomic/')
  const same=await page('same')
  await same.api('/library')
  assert.equal(same.readLocal('group:example',''),'preferred')
  assert.equal(same.readLocal('catalogue','comix'),'mangadex')
  assert.deepEqual(same.readLocal('reader:book:example',null),{layout:'double',rtl:false})
  assert.equal(same.readLocal('reader:book:other',null),null)
  assert.equal(same.readLocal('reader:volume',false),true)
  assert.equal(same.accountReturnPath(),link)
  assert.deepEqual(redirects,[])
  account='b'
  const switched=await page('switched')
  await assert.rejects(switched.api('/library'),/帳戶已變更/)
  assert.deepEqual(redirects,['/transcomic/'])
  const other=await page('other')
  assert.deepEqual(await other.api('/library'),{items:[],marks:[]})
  assert.equal(other.readLocal('group:example',''),'')
  assert.equal(other.readLocal('catalogue','comix'),'comix')
  assert.equal(other.readLocal('reader:book:example',null),null)
  assert.equal(other.readLocal('reader:volume',false),false)
  assert.deepEqual(other.readingMarks(),[])
})

test('account loss cancels a queued reading update before it can be sent',async t=>{
  browser(t)
  const client=await page('queued')
  const calls=t.mock.method(globalThis,'fetch',async ()=>library('a'))
  await client.api('/library')
  client.saveMark({...mark,page:4})
  client.clearAccount()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(calls.mock.callCount(),1)
  assert.deepEqual(client.readingMarks(),[])
})

test('only the latest unsynced page is resumed, and only in the same account',async t=>{
  browser(t)
  t.mock.timers.enable({apis:['setTimeout']})
  const client=await page('retry')
  const flush=()=>new Promise<void>(resolve=>setImmediate(resolve))
  const sent:number[]=[]
  let offline=true
  t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
    if(url.endsWith('/library'))return library('a')
    assert.equal(new Headers(init.headers).get('X-Transcomic-Scope'),'a')
    sent.push(JSON.parse(String(init.body)).page)
    if(offline)throw new TypeError('Failed to fetch')
    return Response.json({ok:true})
  })
  await client.api('/library')
  client.saveMark({...mark,page:4,time:2000})
  await flush()
  client.saveMark({...mark,page:6,time:2100})
  for(let i=0;i<2;i++){t.mock.timers.tick(900);await flush()}
  assert.deepEqual(sent,[4,6,6])
  await client.api('/library')
  assert.equal(client.readingMarks()[0].page,6)
  offline=false
  client.resumeReadingSync()
  client.resumeReadingSync()
  await flush()
  assert.deepEqual(sent,[4,6,6,6])
  offline=true
  client.saveMark({...mark,page:7,time:2200})
  await flush()
  client.clearAccount()
  t.mock.timers.tick(900)
  await flush()
  client.resumeReadingSync()
  await flush()
  assert.deepEqual(sent,[4,6,6,6,7])
})

test('restoring an old history entry as a different account never opens the previous chapter',async t=>{
  const {redirects}=browser(t)
  const original=Object.getOwnPropertyDescriptor(globalThis,'history')
  const entry={state:{transcomic:true},replaceState(state:{transcomic:boolean}){this.state=state}}
  Object.defineProperty(globalThis,'history',{value:entry,configurable:true})
  t.after(()=>{if(original)Object.defineProperty(globalThis,'history',original);else Reflect.deleteProperty(globalThis,'history')})
  let account='a'
  t.mock.method(globalThis,'fetch',async ()=>library(account))
  await (await page('initial')).api('/library')
  assert.equal(entry.state.transcomic,true)
  await (await page('reload')).api('/library')
  assert.deepEqual(redirects,[])
  account='b'
  await assert.rejects((await page('back')).api('/library'),/帳戶已變更/)
  assert.deepEqual(redirects,['/transcomic/'])
})
