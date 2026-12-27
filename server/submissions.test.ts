import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import test, { type TestContext } from 'node:test'
import express, { type ErrorRequestHandler } from 'express'
import { SubmissionReceipts } from './submissions.js'

const routes=['/batch','/jobs/example/retry-page','/chapters/42/corrections','/translate']
type Submit=Parameters<SubmissionReceipts['submit']>[0]

// Use real HTTP disconnects, without loading any translation provider or database.
async function fixture(t:TestContext,action:Submit,receipts=new SubmissionReceipts()){
  const app=express()
  app.use(express.json())
  app.use((req,res,next)=>{
    const account=req.get('X-Test-Account')
    if(account!=='one'&&account!=='two'){res.sendStatus(403);return}
    res.locals.accountId=account
    next()
  })
  app.get('/submissions/:id',receipts.lookup)
  app.post(routes,receipts.submit(action))
  const failed:ErrorRequestHandler=(_err,_req,res,_next)=>{res.sendStatus(500)}
  app.use(failed)
  const server=app.listen(0,'127.0.0.1')
  t.after(()=>{server.close();server.closeAllConnections()})
  await once(server,'listening')
  const address=server.address()
  assert.ok(address&&typeof address!=='string')
  const base='http://127.0.0.1:'+address.port
  const post=(id?:string,path=routes[0],account='one',signal?:AbortSignal)=>fetch(base+path,{
    method:'POST',signal,headers:{'X-Test-Account':account,'Content-Type':'application/json',
      ...(id===undefined?{}:{'X-Transcomic-Request':id})},
    body:JSON.stringify({instruction:'private test instruction'}),
  })
  const get=(id:string,account='one')=>fetch(base+'/submissions/'+id,{headers:{'X-Test-Account':account}})
  return {post,get}
}

test('each operation returns the exact original success JSON to its own account only',async t=>{
  const {post,get}=await fixture(t,(req,res,accepted)=>{
    const entry={id:res.locals.accountId+'-job',status:'queued'}
    accepted(req.path==='/translate'?200:202,{jobs:[entry],reused:[1],premium:{remaining:null}})
    entry.status='running'
  })
  for(const path of routes){
    const id=randomUUID()
    const first=await post(id,path)
    assert.equal(first.status,path==='/translate'?200:202)
    const json=await first.text()
    assert.equal(json,JSON.stringify({jobs:[{id:'one-job',status:'queued'}],reused:[1],premium:{remaining:null}}))
    assert.equal((await get(id,'two')).status,404)
    assert.equal((await get(id,'denied')).status,403)
    const other=await post(id,path,'two')
    assert.equal(await (await get(id,'two')).text(),await other.text())
    assert.equal(await (await get(id.toUpperCase())).text(),json)
    assert.equal(await (await get(id)).text(),json)
  }
})

test('losing the POST socket while work is in flight never unlocks a second submission',async t=>{
  let calls=0
  const started=Promise.withResolvers<void>(),closed=Promise.withResolvers<void>()
  const proceed=Promise.withResolvers<void>(),saved=Promise.withResolvers<void>()
  t.after(()=>proceed.resolve())
  const {post,get}=await fixture(t,async(_req,res,accepted)=>{
    calls++
    res.once('close',()=>closed.resolve())
    started.resolve()
    await proceed.promise
    accepted(202,{ok:true})
    saved.resolve()
  })
  const id=randomUUID(),ctrl=new AbortController()
  const lost=assert.rejects(post(id,'/translate','one',ctrl.signal),{name:'AbortError'})
  await started.promise
  ctrl.abort()
  await Promise.all([lost,closed.promise])
  assert.equal((await get(id)).status,404)
  assert.equal((await post(id.toUpperCase())).status,409)
  proceed.resolve()
  await saved.promise
  assert.deepEqual(await (await get(id)).json(),{ok:true})
  assert.equal((await post(id,'/translate')).status,409)
  assert.equal(calls,1)
})

test('untracked clients keep working and invalid, rejected or failed requests have no receipts',async t=>{
  let calls=0
  const {post,get}=await fixture(t,(req,res,accepted)=>{
    calls++
    if(req.path==='/translate')throw new Error('unavailable')
    if(req.path==='/batch'){res.sendStatus(422);return}
    accepted(202,{ok:true})
  })
  const id=randomUUID()
  for(const bad of ['bad',id.slice(0,14)+'1'+id.slice(15),id.slice(0,19)+'0'+id.slice(20)]){
    assert.equal((await post(bad)).status,400)
    assert.equal((await get(bad)).status,404)
  }
  assert.equal((await post(id,routes[1],'denied')).status,403)
  assert.equal(calls,0)
  assert.equal((await post(id)).status,422)
  assert.equal((await get(id)).status,404)
  assert.equal((await post(id,'/translate')).status,500)
  assert.equal((await get(id)).status,404)
  for(let n=0;n<2;n++)assert.deepEqual(await (await post(undefined,routes[1])).json(),{ok:true})
  assert.equal(calls,4)
})

test('bounded storage expires after five minutes, keeping duplicate protection even when the reply cannot fit',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const answer={message:'收到'}
  const size=Buffer.byteLength(JSON.stringify(answer))
  const {post,get}=await fixture(t,(_req,_res,accepted)=>accepted(200,answer),new SubmissionReceipts(2,size))
  const a=randomUUID(),b=randomUUID(),c=randomUUID()
  assert.equal((await post(a)).status,200)
  assert.equal((await post(b)).status,200)
  assert.equal((await get(b)).status,404)
  assert.equal((await post(b)).status,409)
  assert.equal((await post(c)).status,429)
  t.mock.timers.tick(299_999)
  assert.deepEqual(await (await get(a)).json(),answer)
  t.mock.timers.tick(1)
  assert.equal((await get(a)).status,404)
  assert.equal((await post(c)).status,200)
  assert.deepEqual(await (await get(c)).json(),answer)
})
