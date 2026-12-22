import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { Store } from './db.js'
import { Books } from './books.js'
import { type ComicSource } from './comix.js'
import { checkedCatalogue, ChapterImport, ImportError } from './chrome-import.js'
import { extractPages, checkTarget, sameTarget } from './chrome/archive.js'

const link=(id:number,group?:string)=>({href:'/title/ab12-book/'+id+'-chapter-1',group})
const catalogue={page:1,total:3,title:'Harbour',links:[link(101,'North'),{...link(102,'South'),official:true},link(103)]}
function setup(t:TestContext){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'tc-chrome-'))
  const store=new Store(root)
  t.after(()=>{store.db.close();fs.rmSync(root,{recursive:true,force:true})})
  const books=new Books(store,{} as ComicSource,root)
  const book=books.record(checkedCatalogue(store,'ab12',catalogue))
  let busy=false
  const incoming=new ChapterImport(store,root,()=>busy)
  const begin=(id=101,count=2)=>incoming.begin('owner',id,{path:link(id).href,sizes:Array.from({length:count},()=>[32,40])})
  return {store,root,books,book,begin,incoming,block:()=>{busy=true}}
}
const webp=(background='white')=>sharp({create:{width:32,height:40,channels:3,background}}).webp().toBuffer()

test('all release IDs survive, whole book and library counts stay unique',t=>{
  const {book,books,store}=setup(t)
  assert.equal(book.complete,true)
  assert.deepEqual(book.chapters.map(c=>c.id),[102])
  assert.equal(store.getSeries('ab12')?.chapter_count,1)
  store.setSaved('ab12',true)
  assert.equal(store.listSeries()[0]?.chapter_count,1)
  assert.deepEqual(book.editions.map(c=>[c.id,c.group]),[[103,'Unknown Group'],[102,'South'],[101,'North']])
  assert.deepEqual(books.info('ab12')!.editions,book.editions)
  const bad=[{page:2},{title:''},{total:2},{first:'/title/other/99-chapter-1'},
    {links:[link(101),link(101),link(102)]},{links:[link(104),link(102),link(105,'x\ny')]},
    {links:[link(104),link(102),{href:'/title/ab12/%2e%2e'}]}]
  for(const values of bad)assert.throws(()=>checkedCatalogue(store,'ab12',{...catalogue,...values}),ImportError)
  assert.throws(()=>checkedCatalogue(store,'xy12',{...catalogue,links:catalogue.links.map(r=>({...r,href:r.href.replace('ab12','xy12')}))}),/已更新/)
  assert.equal(store.getChapter(104),undefined)
})

test('chapter transfer requires ownership, known URL, complete and ordered image bytes',async t=>{
  const {store,root,incoming,begin}=setup(t)
  assert.throws(()=>incoming.begin('owner',101,{path:link(102).href,sizes:[[32,40]]}),ImportError)
  assert.throws(()=>begin(999),ImportError)
  const token=begin(),data=await webp()
  assert.throws(()=>begin(102),/正在進行/)
  assert.throws(()=>incoming.begin('other',101,{path:link(101).href,sizes:[[32,40]]}),/正在進行/)
  await assert.rejects(incoming.append('other',token,1,data),ImportError)
  incoming.cancel('other',token)
  await assert.rejects(incoming.append('owner',token,2,data),ImportError)
  assert.deepEqual(await incoming.append('owner',token,1,data),{received:1,complete:false})
  assert.equal(store.listPages(101).length,0)
  await assert.rejects(incoming.append('owner',token,2,Buffer.from('denied')),ImportError)
  assert.deepEqual(fs.readdirSync(path.join(root,'incoming-chapters')),[])
  assert.equal(store.listPages(101).length,0)
  const cancel=begin()
  incoming.cancel('owner',cancel)
  await assert.rejects(incoming.append('owner',cancel,1,data),/取消/)
  const badSize=incoming.begin('owner',101,{path:link(101).href,sizes:[[30,40]]})
  await assert.rejects(incoming.append('owner',badSize,1,data),ImportError)
  assert.equal(store.listPages(101).length,0)
})

test('repeating the identical edition retains every file and translation and never affects another group',async t=>{
  const {store,root,books,incoming,begin}=setup(t)
  const first=await webp(),second=await webp('red')
  const importPages=async(b:Buffer)=>{
    const token=begin()
    await incoming.append('owner',token,1,first)
    return incoming.append('owner',token,2,b)
  }
  assert.deepEqual(await importPages(second),{received:2,complete:true})
  store.updatePage(101,1,{translated_path:'translated.webp',translation_json:'{"regions":[]}',status:'completed'})
  const original=store.listPages(101)
  assert.equal(books.info('ab12')!.chapters[0].id,101)
  assert.equal(store.getChapter(101)?.page_count,2)
  assert.deepEqual(fs.readFileSync(path.join(root,original[1].original_path)),second)
  assert.deepEqual(await importPages(second),{received:2,complete:true})
  await assert.rejects(importPages(first),/已更新/)
  assert.deepEqual(store.listPages(101),original)
  assert.equal(store.listPages(102).length,0)
  assert.equal(fs.readdirSync(path.join(root,'media','101','original')).length,1)
})

test('an active translation prevents commit, interrupted transfers leave no partial files',async t=>{
  const {block,begin,incoming,store,root}=setup(t)
  const token=begin(),data=await webp()
  await incoming.append('owner',token,1,data)
  block()
  await assert.rejects(incoming.append('owner',token,2,data),/翻譯/)
  assert.equal(store.listPages(101).length,0)
  assert.deepEqual(fs.readdirSync(path.join(root,'incoming-chapters')),[])
  assert.throws(()=>begin(),ImportError)
})

test('only the selected chapter and exact MHTML image locations can be shared',()=>{
  const request={hid:'ab12',chapter:101,path:link(101).href,page:1}
  assert.equal(checkTarget(request),true)
  assert.equal(checkTarget({...request,path:'/title/ab12',chapter:0}),true)
  for(const change of [{path:'/title/ab12',chapter:0,page:-1},{chapter:102},{hid:'xx'}, {path:request.path+'?private'}, {path:'/title/ab12-%2e/101-chapter-1'}])
    assert.equal(checkTarget({...request,...change}),false)
  assert.equal(sameTarget('https://comix.li'+link(101).href,request),true)
  for(const u of ['https://comix.li'+link(102).href,'https://comix.li.example'+request.path,'https://user@comix.li'+request.path])
    assert.equal(sameTarget(u,request),false)
  const image=(type:string,src:string,body:string)=>['--part','Content-Type: '+type,'Content-Transfer-Encoding: base64','Content-Location: '+src,'',body].join('\r\n')
  const a='https://images.example/a',b='https://images.example/b'
  const text=['Content-Type: multipart/related;\r\n boundary="part"','',image('text/html',a,'c2VjcmV0'),image('image/webp',a,'YQ=='),image('image/webp',b,'Yg=='),image('image/png',b+'2','c2VjcmV0'),'--part--'].join('\r\n')
  assert.deepEqual([...extractPages(text,[b,a])],[[1,'YQ=='],[0,'Yg==']])
  assert.throws(()=>extractPages('denied',[a]))
  assert.equal(extractPages(text,[a+'-other']).size,0)
})
