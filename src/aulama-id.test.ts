/// <reference types="node" />
import assert from 'node:assert/strict'
import test from 'node:test'
import { AulamaID } from './aulama-id'
const origin = 'https://site.example'

test('displays Aulama ID cropped pictures, linked photos and relative avatars', () => {
  const png = 'data:image/png;base64,bWFuZ2E='
  assert.equal(AulamaID.avatar({photo_url:png},origin),png)
  assert.equal(AulamaID.avatar({photoURL:'https://user.example/a.jpeg'},origin),'https://user.example/a.jpeg')
  assert.equal(AulamaID.avatar({picture:'/members/image.png'},origin),'/members/image.png')
  assert.equal(AulamaID.avatar({avatar_url:'/a/avatar.webp'},origin),'/a/avatar.webp')
  assert.equal(AulamaID.name({display_name:'  測試帳戶  ',name:'secondary'}),'測試帳戶')
  assert.equal(AulamaID.name({email:'user@example.com'}),'user')
})

test('untrusted photo sources and unauthenticated identity responses are discarded', () => {
  for (const photo_url of ['javascript:bad()', 'data:text/html,bad', 'data:image/svg+xml;base64,Zm9v',
    'data:image/jpg;base64,x"x', 'http://example.org/f', 'https://test@example.org/f','//example.org/a','https://example.org/\nsecret','https://example.org/'+'a'.repeat(2048),
    'data:image/png;base64,'+'A'.repeat(440001),'/\\example.org/a']) {
    assert.equal(AulamaID.avatar({photo_url},origin),'')
  }
  assert.equal(AulamaID.profile({role:'super_admin'}),undefined)
  assert.equal(AulamaID.profile({authenticated:false, user:{email:'user@example.com'}}),undefined)
  assert.equal(AulamaID.profile({email:'user@example.com'})?.email,'user@example.com')
  assert.equal(AulamaID.profile({user:{uid:'verified'}})?.uid,'verified')
})

test('identity can recover on reconnect without changing tabs or retaining a detached listener',async t=>{
  const tab=Object.assign(new EventTarget(),{setInterval,clearInterval,clearTimeout})
  const globals={window:tab,document:new EventTarget(),location:{origin}}
  for(const [key,value] of Object.entries(globals)){
    const original=Object.getOwnPropertyDescriptor(globalThis,key)
    Object.defineProperty(globalThis,key,{value,configurable:true})
    t.after(()=>{if(original)Object.defineProperty(globalThis,key,original);else Reflect.deleteProperty(globalThis,key)})
  }
  let requests=0
  const users:string[]=[]
  t.mock.method(globalThis,'fetch',async()=>{
    if(++requests===1)throw new TypeError('Failed to fetch')
    return Response.json({authenticated:true,user:{uid:'reader',photo_url:'/avatar.png'}})
  })
  const stop=AulamaID.watch(me=>users.push(String(me.uid)))
  try{
    await new Promise(resolve=>setImmediate(resolve))
    assert.deepEqual(users,[])
    tab.dispatchEvent(new Event('online'))
    await new Promise(resolve=>setImmediate(resolve))
    assert.deepEqual(users,['reader'])
  }finally{stop()}
  t.mock.method(Date,'now',()=>Date.parse('2100-01-01'))
  tab.dispatchEvent(new Event('online'))
  assert.equal(requests,2)
})

test('only the same verified provider account can supply a missing photo', () => {
  const me={uid:'matched', email:'member@example.invalid'}
  const photoURL='https://profile.example/avatar.png'
  assert.equal(AulamaID.matchedPhoto(me,{...me, photoURL},origin),photoURL)
  const photo_url = AulamaID.matchedPhoto(me,{...me,photoURL:'/profile.png'},'http://localhost')
  assert.equal(AulamaID.avatar({photo_url},'http://localhost'),'/profile.png')
  assert.equal(AulamaID.matchedPhoto(me,{email:'MEMBER@example.invalid',photoURL},origin),photoURL)
  assert.equal(AulamaID.matchedPhoto(me,{...me, uid:'someone-else',photoURL},origin),'')
  assert.equal(AulamaID.matchedPhoto(me,{...me, email:'another@example.invalid',photoURL},origin),'')
  assert.equal(AulamaID.matchedPhoto(me,{photoURL},origin),'')
})

test('a logout failure never reports a completed sign-out and permits retry', async t => {
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (path:string,init:RequestInit) => {
    assert.equal(path,'/hermes-auth/logout-session')
    assert.equal(init.method,'POST')
    assert.equal(init.credentials,'same-origin')
    return ++calls === 1 ? new Response('offline',{status:503}) : Response.json({ok:false})
  })
  await assert.rejects(AulamaID.signOut(),/未能登出/)
  await assert.rejects(AulamaID.signOut(),/未能登出/)
  assert.equal(calls,2)
})
