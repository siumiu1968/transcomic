import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { allowedOperation, connectorServer, LinkedSource } from './bridge.js'
import { SourcePause, type ComicSource } from './comix.js'

test('the reader receives the actual upstream cooldown across the private connector',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tc-wait-'))
  const sock=path.join(dir,'test.sock')
  const until=Date.now()+700_000
  const server=connectorServer({
    downloadSource:async()=>{throw new SourcePause('Comix 請求次數已達上限，請稍後再試。',until)}
  } as unknown as ComicSource)
  t.after(()=>{server.close();fs.rmSync(dir,{recursive:true,force:true})})
  server.listen(sock)
  await once(server,'listening')
  const c=new LinkedSource(sock)
  await assert.rejects(c.downloadSource('',{chapterUrl:'/title/ab12/42-chapter-1',pagePosition:1}),
    e=>e instanceof SourcePause&&e.until===until&&e.message.includes('次數已達上限'))
})

test('private connector rejects arbitrary destinations, mismatched identifiers and unbounded requests',()=>{
  assert.equal(allowedOperation({op:'discover',filters:{content_rating:'safe,suggestive,erotica,pornographic'}}),true)
  assert.equal(allowedOperation({op:'discover',filters:{content_rating:'unknown'}}),false)
  assert.equal(allowedOperation({op:'verification',focus:false}),true)
  assert.equal(allowedOperation({op:'verification',focus:'true' as unknown as boolean}),false)
  assert.equal(allowedOperation({...{url:'https://example.org'},op:'verification',focus:true}),false)
  const valid='/title/ab12-harbour/41-chapter-0.5'
  assert.equal(allowedOperation({op:'pages',chapter:{id:41,url:valid}}),true)
  assert.equal(allowedOperation({op:'pages',chapter:{id:40,url:valid}}),false)
  assert.equal(allowedOperation({op:'page',chapter:valid,position:0}),false)
  const legacy='https://static.comix.to/1234/i/a/ab/abcdef1234567.jpg'
  assert.equal(allowedOperation({op:'cover',url:legacy}),true)
  assert.equal(allowedOperation({op:'cover',url:legacy+'?src=other'}),false)
  assert.equal(allowedOperation({op:'cover',url:'https://static.comix.to/test.jpg'}),false)
  assert.equal(allowedOperation({op:'cover',url:'https://comix.ws/account'}),false)
  assert.equal(allowedOperation({op:'cover',url:'https://example.com/file.jpg'}),false)
  assert.equal(allowedOperation({op:'page',chapter:'https://example.com/',position:1}),false)
  assert.equal(allowedOperation({op:'book',hid:'ab12',page:1,query:'hello'}),false)
  assert.equal(allowedOperation({op:'search',query:'x'.repeat(101),page:1}),false)
  assert.equal(allowedOperation({op:'search',query:'海港',page:1}),true)
  assert.equal(allowedOperation({op:'search',query:'',page:1}),false)
  assert.equal(allowedOperation({op:'search',query:'',page:1,filters:{types:'manhwa'}}),true)
  assert.equal(allowedOperation({op:'search',query:'海港',page:1,filters:{types:'manga&x=y'}}),false)
  assert.equal(allowedOperation({op:'suggest',type:'artist',text:'R'}),true)
  assert.equal(allowedOperation({op:'suggest',type:'author',text:' '}),false)
  assert.equal(allowedOperation({op:'suggest',type:'tag',text:'a'.repeat(81)}),false)
})
test('rapid verification clicks only bring the original tab forward once',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,0,1)})
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tc-verify-'))
  const sock=path.join(dir,'test.sock')
  let raised=0
  const server=connectorServer({
    verificationState:async(focus:boolean)=>{if(focus)raised++;return {pending:true}},
  } as unknown as ComicSource)
  t.after(()=>{server.close();fs.rmSync(dir,{recursive:true,force:true})})
  server.listen(sock)
  await once(server,'listening')
  const cli=new LinkedSource(sock)
  const calls=await Promise.all([true,true,false,true].map(focus=>cli.verificationState(focus)))
  assert.ok(calls.every(c=>c.pending))
  assert.equal(raised,1)
  t.mock.timers.tick(2_000)
  await cli.verificationState(true)
  assert.equal(raised,2)
})
test('connector only forwards the selected comic operation and never leaks underlying errors',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tc-link-'))
  const sock=path.join(dir,'test.sock')
  const calls:unknown[]=[]
  const server=connectorServer({
    verificationState:async(focus:boolean)=>({pending:focus,privateDetail:'not for the caller'}),
    search:async(q:string,p:number,f:object)=>{calls.push([q,p,f]);return {items:[],meta:{page:p}}},
    suggest:async(type:string,text:string)=>{calls.push([type,text]);return [{id:'9',label:text}]},
    downloadSource:async(u:string,o:unknown)=>{calls.push([u,o]);return {body:Buffer.from('image'),contentType:'image/webp'}},
    book:async()=>{throw Error('Comix 需要人機驗證。')},
    discover:async()=>{throw Error('private details')},
  } as unknown as ComicSource)
  t.after(()=>{if(server.listening)server.close();fs.rmSync(dir,{recursive:true,force:true})})
  server.listen(sock)
  await once(server,'listening')
  const cli=new LinkedSource(sock)
  assert.deepEqual(await cli.verificationState(true),{pending:true})
  assert.deepEqual(await cli.verificationState(false),{pending:false})
  assert.equal((await cli.search('海港',3)).meta.page,3)
  await cli.search('',2,{types:'manga'})
  assert.deepEqual(await cli.suggest('author','Ada'),[{id:'9',label:'Ada'}])
  const page={chapterUrl:'/title/ab12/41-chapter-1',pagePosition:2}
  const image=await cli.downloadSource('https://not-forwarded.invalid/',page)
  assert.equal(image.body.toString(),'image')
  assert.deepEqual(calls,[['海港',3,undefined],['',2,{types:'manga'}],['author','Ada'],['',page]])
  await assert.rejects(cli.discover(),/暫時未能提供內容/)
  await assert.rejects(cli.downloadSource('https://example.org/'),/不完整/)
  const fallbackCalls:string[]=[]
  const interactive=new LinkedSource(sock,{
    book:async()=>{fallbackCalls.push('book');return {}},
    discover:async()=>{fallbackCalls.push('discover');return {}},
    downloadSource:async()=>{fallbackCalls.push('cover');return {}},
  } as unknown as ComicSource)
  await interactive.discover()
  await interactive.downloadSource('https://static.comix.to/1234/i/a/ab/abcdef1234567.jpg')
  await assert.rejects(interactive.book('ab12'),/人機驗證/)
  assert.deepEqual(fallbackCalls,['discover','cover'])
  server.close()
  await once(server,'close')
  await interactive.book('ab12')
  assert.deepEqual(fallbackCalls,['discover','cover','book'])
  await assert.rejects(interactive.verificationState(true),/離線/)
  await assert.rejects(cli.search('test'),/離線/)
})
