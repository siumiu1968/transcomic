import assert from 'node:assert/strict'
import { sourcePause } from './gpt-errors.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { Store } from './db.js'
import { GptBatch } from './gpt-batch.js'
import { imageSettings } from './image-api.js'
import { ImageJobs } from './image-jobs.js'
import { PremiumStore } from './premium.js'

function setup(t:TestContext,paired=false){
  const root=mkdtempSync(path.join(tmpdir(),'tc-owner-'))
  const store=new Store(root)
  const settings=imageSettings({TRANSCOMIC_IMAGE_API_KEY:'fixture',TRANSCOMIC_IMAGE_SECONDARY_KEY:'image',
    TRANSCOMIC_IMAGE_MAX_REQUESTS:'80',TRANSCOMIC_IMAGE_MAX_EDITS:'12',TRANSCOMIC_IMAGE_UNTIL:'2099-02-03T00:00:00Z'})!
  const images=new ImageJobs(store,new PremiumStore(root),settings)
  const scope=new AsyncLocalStorage<string>()
  const seen:[number,string|undefined][]=[]
  const source={
    prepare:async(id:number)=>{
      seen.push([id,scope.getStore()])
      throw Error('offline') // Stop before any model work and leave a retryable job.
    },
    original:async()=>assert.fail('no image expected'),
  }
  const start=()=>new GptBatch(store,root,source,images,settings,undefined,{chapters:paired?2:1,requests:1},
    {current:()=>scope.getStore(),run:(account,fn)=>scope.run(account,fn),connected:()=>paired})
  store.upsertSeries({hid:'test',title:'Test',altTitles:[],url:'/title/test',type:'manga',originalLanguage:'en',
    status:'releasing',poster:{},latestChapter:3})
  store.upsertChapters('test',[1,2,3].map(n=>({id:n,number:n,mangaId:10,volume:1,name:'',language:'en',url:'/test/'+n})))
  for(const n of [1,2,3])store.upsertPages(n,[{url:'https://example.org/1.webp',width:680,height:920}])
  const batch=start()
  t.after(async()=>{await batch.stop();store.db.close();rmSync(root,{recursive:true,force:true})})
  return {batch,start,store,scope,seen,source}
}

test('a slow or disconnected Mac holds only its own queued chapters, even at the attempt limit',async t=>{
  const {batch,scope,seen,source}=setup(t,true)
  let release!:()=>void
  const gate=new Promise<void>(r=>{release=r})
  source.prepare=async id=>{
    seen.push([id,scope.getStore()])
    if(id===1)await gate
    throw Error('Comix 無法連接這部 Mac，請確認 Chrome 已開啟轉接。')
  }
  const [first,next]=scope.run('owner-A',()=>batch.enqueue([1,2])).jobs
  first.attempts=8
  const [other]=scope.run('owner-B',()=>batch.enqueue([3])).jobs
  try{
    await new Promise<void>(r=>setImmediate(r))
    assert.deepEqual(seen,[[1,'owner-A'],[3,'owner-B']])
    assert.equal(other.status,'queued')
    assert.equal(next.status,'queued')
  }finally{release()}
  await batch.idle()
  assert.equal(first.status,'queued')
  assert.equal(first.attempts,8)
  assert.equal(other.attempts,0)
  assert.ok(first.retry_at>Date.now())
  assert.equal(seen.length,2)
})

test('temporary Mac disconnects delay only the owner’s unsent source work',()=>{
  const pause=sourcePause(Error('Comix 無法連接這部 Mac，請確認 Chrome 已開啟轉接。'))
  assert.equal(pause?.shared,false)
  assert.ok(pause&&pause.delay>0)
  assert.equal(sourcePause(Error('Comix 拒絕存取（403）'))?.shared,true)
  assert.equal(sourcePause(Error('圖片服務連線中斷，未有自動重送。')),undefined)
})

test('a queued chapter uses its submitter’s reader, never the preceding job or a joining account',async t=>{
  const {batch,scope,seen}=setup(t)
  scope.run('owner-A',()=>batch.enqueue([1]))
  const accepted=scope.run('owner-B',()=>batch.enqueue([2]))
  const joined=scope.run('owner-C',()=>batch.enqueue([2]))
  batch.enqueue([3])
  await batch.idle()
  assert.deepEqual(seen,[[1,'owner-A'],[2,'owner-B'],[3,'']])
  assert.deepEqual(joined.joined,[2])
  const recent=batch.recent(new Map([[accepted.jobs[0].id,false]]))
  assert.doesNotMatch(JSON.stringify({accepted,joined,recent}),/owner-[ABC]|account_id/)
})

test('restart restores queued readers and isolates legacy jobs without an owner',async t=>{
  const {batch,scope,store,start,seen}=setup(t)
  scope.run('owner-A',()=>batch.enqueue([1,2]))
  await batch.stop()
  seen.length=0
  store.db.exec("UPDATE gpt_jobs SET retry_at=0; DELETE FROM gpt_job_owners WHERE job_id IN (SELECT id FROM gpt_jobs WHERE chapter_id=2)")
  const restored=scope.run('unrelated',start)
  try{
    await restored.idle()
    assert.deepEqual(seen,[[1,'owner-A'],[2,'']])
  }finally{await restored.stop()}
})

test('an authorised single-page retry binds the reader for a pre-migration job',async t=>{
  const {batch,scope,store,seen}=setup(t)
  const {id}=batch.enqueue([1]).jobs[0]
  await batch.idle()
  store.db.exec("UPDATE gpt_jobs SET status='review'; DELETE FROM gpt_job_owners; INSERT INTO gpt_problems SELECT id,1,'review' FROM gpt_jobs")
  seen.length=0
  scope.run('owner-A',()=>batch.enqueue([2]))
  scope.run('owner-B',()=>batch.retryPage(id,1))
  await batch.idle()
  assert.deepEqual(seen,[[2,'owner-A'],[1,'owner-B']])
})
