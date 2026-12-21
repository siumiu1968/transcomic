import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Accounts,accountId } from './accounts.js'
import { Store } from './db.js'
import { defaultFreeModel } from './config.js'

const proxy={authMode:'proxy',trustedHeader:'x-admin',trustedValue:'gateway-test'}
const headers=(id:string)=>({'x-admin':'gateway-test','x-aulama-subject':'uid:'+id,'x-aulama-role':'super_admin'})

test('only verified highest admins with stable subjects get a private library',()=>{
  assert.equal(accountId({}, {...proxy,authMode:'off'},true),undefined)
  assert.equal(accountId({}, {...proxy,authMode:'off'},false),'development')
  for(const extra of [{'x-admin':'1'},{'x-aulama-role':'admin'},{'x-aulama-role':'premium'},{'x-aulama-role':''},
    {'x-aulama-subject':'uid:../x'}, {'x-aulama-subject':''},{'x-aulama-subject':['uid:one','uid:two']}]){
    assert.equal(accountId({...headers('one'),...extra},proxy,true),undefined)
  }
  assert.match(accountId(headers('alice'),proxy,true)!,/^[a-f0-9]{64}$/)
  assert.notEqual(accountId(headers('alice'),proxy,true),accountId(headers('bob'),proxy,true))
})

test('two private files start empty, never inherit a legacy shelf and can reuse the same translated page',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'tc-account-'))
  const store=new Store(root),accounts=new Accounts(root)
  t.after(()=>{accounts.close();store.db.close();fs.rmSync(root,{recursive:true})})
  store.upsertSeries({hid:'abc',title:'Harbour',altTitles:[],type:'manga',status:'releasing',originalLanguage:'en',poster:{},latestChapter:1,url:'/title/abc'})
  store.setSaved('abc',true)
  store.upsertChapters('abc',[{id:501,number:1,mangaId:1,volume:1,name:'',language:'en',url:'/title/abc/chapter-1'}])
  store.upsertPages(501,[{url:'https://example.org/501.webp',width:300,height:500}])
  const a=accountId(headers('a'),proxy,true)!,b=accountId(headers('b'),proxy,true)!
  const first=accounts.for(a),second=accounts.for(b)
  assert.deepEqual(first.items(store),[])
  assert.deepEqual(second.items(store),[])
  assert.equal(store.listSeries().length,1)
  first.save('abc',true)
  assert.equal(first.items(store).length,1)
  assert.equal(second.saved('abc'),false)
  assert.equal(first.progress(store,501,0),false)
  assert.equal(first.progress(store,501,2),false)
  assert.equal(first.progress(store,501,1),true)
  assert.equal(first.marks(store)[0].id,501)
  assert.deepEqual(second.marks(store),[])
  store.createJob({id:'j',chapter_id:501,model:defaultFreeModel,reasoning_effort:'low'})
  first.recordBatch([],[501,501])
  assert.equal(first.reused().length,1)
  assert.deepEqual(second.reused(),[])
  assert.equal(first.history().size,0)
  first.recordBatch([501],[])
  assert.deepEqual(first.reused(),[])
  first.follow('j',true)
  assert.equal(store.activeJobs([...first.history().keys()]),1)
  assert.deepEqual(store.listJobs(160,[...second.history().keys()]),[])
  second.follow('j',false)
  assert.equal(second.history().get('j'),false)
  assert.equal(store.listJobs(160,[...second.history().keys()])[0].id,'j')
  store.completePageTranslation(501,1,'result.webp','{"regions":[],"verified":true}',[],
    '[{"source":"ドサッ","position":"中間"}]')
  assert.equal(JSON.parse(store.listPages(501)[0].effects_json!)[0].source,'ドサッ')
  store.setChapterStatus(501,'completed')
  assert.equal(store.isComplete(501,root),false)
  fs.writeFileSync(path.join(root,'result.webp'),'fixture')
  assert.equal(store.isComplete(501,root),true)
  second.save('abc',true);first.save('abc',false)
  accounts.close()
  assert.equal(accounts.for(a).saved('abc'),false)
  assert.equal(accounts.for(a).marks(store)[0].page,1)
  assert.equal(accounts.for(b).items(store)[0].translated_count,1)
  assert.equal(accounts.for(b).marks(store).length,0)
  assert.equal(fs.readdirSync(path.join(root,'accounts')).length,2)
  store.upsertPages(501,[{url:'https://example.org/new.webp',width:300,height:500}])
  assert.equal(store.listPages(501)[0].effects_json,'')
  assert.equal(store.isComplete(501,root),false)
})
