import test,{type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {Store} from './db.js'
import {ChineseBooks,bookModel,catalogueSettings,translateBooks} from './chinese-books.js'

test('catalogue and image budgets can be enabled independently and share the expiry',()=>{
  const env={TRANSCOMIC_IMAGE_API_KEY:'test',TRANSCOMIC_IMAGE_UNTIL:'2027-01-01T00:00:00Z',
    TRANSCOMIC_IMAGE_MAX_REQUESTS:'0',TRANSCOMIC_CATALOG_MAX_REQUESTS:'75'}
  assert.equal(catalogueSettings(env)?.limit,75)
  const managed={...env,TRANSCOMIC_IMAGE_UNTIL:'never',TRANSCOMIC_CATALOG_MAX_REQUESTS:'provider'}
  assert.equal(catalogueSettings(managed)?.limit,null)
  assert.equal(catalogueSettings({...managed,TRANSCOMIC_IMAGE_UNTIL:''}),undefined)
  assert.equal(catalogueSettings({...managed,TRANSCOMIC_CATALOG_MAX_REQUESTS:'0'}),undefined)
  assert.equal(catalogueSettings({...env,TRANSCOMIC_IMAGE_UNTIL:'invalid'}),undefined)
  assert.equal(catalogueSettings({...env,TRANSCOMIC_CATALOG_MAX_REQUESTS:'0',TRANSCOMIC_IMAGE_MAX_REQUESTS:'17'}),undefined)
})

const book={hid:'ab1',title:'Moon City',synopsis:'A lost traveller.'}
function setup(t:TestContext,limit=5) {
  const root=mkdtempSync(join(tmpdir(),'tc-title-'))
  const store=new Store(root)
  t.after(()=>{store.db.close();rmSync(root,{recursive:true,force:true})})
  const calls:Parameters<typeof translateBooks>[0][]=[]
  const create=()=>new ChineseBooks(store,{key:'test',end:Date.now()+120000,limit,until:'period'},async tasks=>{
    calls.push(tasks)
    return {books:tasks.map(b=>({title:b.existing||'月之城',synopsis:b.synopsis?'迷路的旅人。':''})),input:10,output:11}
  })
  return {create,calls,store}
}
test('a background catalogue recovery never queues title work and still shows existing translations',async t=>{
  const {create,calls}=setup(t),catalogue=create()
  const card=catalogue.card(book,false,false)
  assert.equal('localizing' in card&&card.localizing,undefined)
  catalogue.request([book.hid])
  await catalogue.idle()
  assert.equal(calls.length,0)
  catalogue.card(book)
  catalogue.request([book.hid])
  await catalogue.idle()
  assert.equal(catalogue.card(book,false,false).title,'月之城')
  assert.equal(calls.length,1)
})
test('listing and polling are free, explicit card requests batch and a second account uses the same result',async t=>{
  const {create,calls}=setup(t),catalogue=create()
  for(let i=0;i<24;i++)catalogue.card({...book,hid:'ab'+i})
  catalogue.poll(['ab1'])
  await catalogue.idle()
  assert.equal(calls.length,0)
  catalogue.request(['ab1','ab2','ab1','unseen'])
  catalogue.request(['ab1'])
  await catalogue.idle()
  assert.deepEqual(calls.map(g=>g.map(v=>[v.hid,v.synopsis])),[[['ab1',''],['ab2','']]])
  const other=create()
  assert.equal(other.card(book).title,'月之城')
  other.request(['ab1'])
  await other.idle()
  assert.equal(calls.length,1)
  assert.equal(other.original('月之城'),book.title)
})
test('opening a book requests the introduction only once, source changes invalidate only the changed part',async t=>{
  const {create,calls}=setup(t),catalogue=create()
  catalogue.card(book)
  catalogue.request([book.hid])
  await catalogue.idle()
  catalogue.card(book,true)
  catalogue.request([book.hid],true)
  catalogue.request([book.hid],true)
  await catalogue.idle()
  assert.equal(calls[1][0].existing,'月之城')
  assert.equal(catalogue.card(book,true).synopsis,'迷路的旅人。')
  assert.equal(catalogue.card(book).title,'月之城')
  assert.equal(create().card(book,true).synopsis,'迷路的旅人。')
  const changed={...book,synopsis:'Different introduction'}
  assert.equal(catalogue.card(changed,true).synopsis,changed.synopsis)
  catalogue.request([book.hid],true)
  await catalogue.idle()
  assert.equal(calls.length,3)
  assert.equal(calls[2][0].existing,'月之城')
  assert.equal(catalogue.card({...book,title:'Another book'}).title,'Another book')
})
test('empty previews and failed updates preserve a matching introduction only',async t=>{
  const {create,calls,store}=setup(t),catalogue=create()
  catalogue.card(book,true)
  catalogue.card({...book,synopsis:''},true)
  catalogue.request([book.hid],true)
  await catalogue.idle()
  assert.equal(calls[0][0].synopsis,book.synopsis)
  const changed={...book,synopsis:'A new story.'}
  const retry=new ChineseBooks(store,{key:'test',end:Date.now()+120000,limit:5,until:'period'},async()=>{
    return {books:[{title:'月之城',synopsis:''}],input:10,output:0}
  })
  retry.card(changed,true)
  retry.request([book.hid],true)
  await retry.idle()
  assert.equal(retry.card(changed,true).synopsis,changed.synopsis)
  assert.equal(retry.card(book,true).synopsis,'迷路的旅人。')
  assert.equal(retry.card({...book,synopsis:''},true).synopsis,'')
})
test('free Chinese originals, no invented synopsis, and shared budget on restart',async t=>{
  const {create,calls}=setup(t,1),c=create()
  assert.equal(c.card({hid:'tx',title:'魔法书'}).title,'魔法書')
  assert.equal(c.card({hid:'aa',title:'One Piece'}).title,'海賊王')
  c.card({...book,synopsis:''},true)
  c.request(['ab1'],true)
  await c.idle()
  const d=create()
  d.card({...book,hid:'ab2'})
  d.request(['ab2'])
  await d.idle()
  assert.equal(calls.length,1)
  assert.equal(d.pending('ab2'),false)
  assert.equal(d.card({...book,synopsis:''},true).synopsis,'')
})
test('Luna validates structured ids and does not allow a fabricated introduction',async()=>{
  const input={...book,digest:'',existing:'',synopsis:''}
  const reply=(id:number):typeof fetch=>async(_url,options)=>{
    const req=JSON.parse(String(options!.body))
    assert.equal(req.model,bookModel);assert.equal(req.store,false)
    assert.deepEqual(req.reasoning,{effort:'none'})
    assert.equal(req.text.format.strict,true)
    const text=JSON.stringify({books:[{id,title:'月亮城',synopsis:'杜撰內容'}]})
    return Response.json({status:'completed',output:[{content:[{type:'output_text',text}]}]})
  }
  assert.equal((await translateBooks([input],'test',reply(0))).books[0].synopsis,'')
  await assert.rejects(translateBooks([input],'test',reply(1)),/核對/)
})
test('a link labelled title is not a synopsis, even after a restart or another search',async t=>{
  const {create,calls}=setup(t)
  const link={...book,synopsis:'[title](https://example.org/title/203)'}
  const first=create()
  assert.equal(first.card(link,true).synopsis,'')
  first.request([link.hid],true)
  await first.idle()
  assert.equal(calls[0][0].synopsis,'')
  const another=create()
  assert.equal(another.card(link,true).title,'月之城')
  another.request([link.hid],true)
  await another.idle()
  assert.equal(calls.length,1)
  another.card({...book,synopsis:'A lost traveller. '+link.synopsis},true)
  another.request([book.hid],true)
  await another.idle()
  assert.equal(calls[1][0].existing,'月之城')
  assert.match(calls[1][0].synopsis,/lost traveller/)
})
