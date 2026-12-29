import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { Store } from './db.js'
import { LibraryMedia } from './media.js'
import { parseChapter } from './catalog.js'
import type { ComicSource } from './comix.js'

const sourceUrl='https://comix.ws/title/ab12-harbour/201-chapter-3#page=1'
const picture=(background='red')=>sharp({create:{width:60,height:90,channels:3,background}}).webp().toBuffer()
function fixture(t:TestContext,downloadSource:ComicSource['downloadSource']){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'tc-media-'))
  const store=new Store(root)
  t.after(()=>{store.db.close();fs.rmSync(root,{recursive:true,force:true})})
  store.upsertSeries({hid:'ab12',title:'Harbour',altTitles:[],url:'/title/ab12',type:'manga',originalLanguage:'en',status:'releasing',poster:{},latestChapter:3})
  store.upsertChapters('ab12',[parseChapter('ab12',{href:'/title/ab12-harbour/201-chapter-3'})!])
  store.upsertPages(201,[{width:60,height:90,url:sourceUrl}])
  const media=new LibraryMedia(root,store,{downloadSource} as ComicSource)
  const saved=()=>store.getPage(201,1)!.original_path
  return {root,store,media,saved,file:()=>path.join(root,saved())}
}

test('cover recovery repairs a nonempty invalid WebP atomically and keeps a valid replacement',async t=>{
  const url='https://comix.ws/images/covers/21/3a/213a54c1362076bc19cfde4c6c6f95f52f630550@280.jpg'
  let calls=0
  const {root,media}=fixture(t,async()=>{
    calls++
    return {body:await picture(),contentType:'image/webp'}
  })
  const original=await media.cover(url)
  const dir=path.join(root,'covers')
  const saved=path.join(dir,fs.readdirSync(dir)[0])
  fs.writeFileSync(saved,'not an image')
  const both=await Promise.all([media.cover(url,true),media.cover(url,true)])
  assert.deepEqual(both,[original,original])
  assert.deepEqual(fs.readFileSync(saved),original)
  assert.deepEqual(await media.cover(url,true),original)
  assert.equal(fs.readdirSync(dir).length,1)
  assert.equal(calls,2)
})

test('a waiting Mac never shares an in-flight cover failure with another account',async t=>{
  const url='https://comix.li/images/covers/21/3a/213a54c1362076bc19cfde4c6c6f95f52f630550@280.jpg'
  const {root,store}=fixture(t,async()=>{throw Error()})
  const pending=Promise.withResolvers<never>()
  let scope='A',calls=0
  const source={current:()=>scope,async downloadSource(){
    if(++calls===1)return pending.promise
    return {body:await picture(),contentType:'image/webp'}
  }} as ComicSource
  const media=new LibraryMedia(root,store,source)
  const first=assert.rejects(media.cover(url),/驗證/)
  while(!calls)await new Promise<void>(resolve=>setImmediate(resolve))
  scope='B'
  const second=media.cover(url)
  pending.reject(Error('驗證'))
  await first
  assert.ok((await second).length)
  assert.equal(calls,2)
})

test('an empty or truncated canonical cache file does not poison the next read',async t=>{
  const image=await picture()
  let calls=0
  const {media,root,file,saved}=fixture(t,async()=>{
    calls++
    return {body:image,contentType:'image/webp'}
  })
  await media.original(201,1)
  assert.equal(media.hasOriginal(saved()),true)
  assert.equal(media.hasOriginal(root),false)
  assert.equal(media.hasOriginal('../elsewhere.webp'),false)
  fs.writeFileSync(file(),Buffer.alloc(0))
  assert.equal(media.hasOriginal(saved()),false)
  assert.deepEqual(await media.original(201,1),image)
  fs.writeFileSync(file(),image.subarray(0,image.length-8))
  const [first,second]=await Promise.all([media.original(201,1,true),media.original(201,1,true)])
  assert.deepEqual(first,image)
  assert.deepEqual(second,image)
  assert.deepEqual(fs.readFileSync(file()),image)
  assert.deepEqual(await media.original(201,1,true),image)
  assert.equal(calls,3)
})

test('only the damaged original is repaired, even when its header looks valid',async t=>{
  const image=await picture()
  const broken=Buffer.from(image)
  broken.fill(0,20)
  let calls=0
  const {media,store,root,file}=fixture(t,async()=>{
    calls++
    return {body:image,contentType:'image/webp'}
  })
  store.updatePage(201,1,{original_path:'import.webp',translated_path:'translated.webp',status:'completed'})
  fs.writeFileSync(file(),broken)
  fs.writeFileSync(path.join(root,'translated.webp'),'retain')
  assert.equal(media.hasOriginal('import.webp'),true)
  assert.deepEqual(await media.original(201,1,true),image)
  assert.equal(calls,1)
  assert.deepEqual(fs.readFileSync(path.join(root,'import.webp')),broken)
  assert.deepEqual(fs.readFileSync(file()),image)
  assert.equal(fs.readFileSync(path.join(root,'translated.webp'),'utf8'),'retain')
  assert.equal(store.getPage(201,1)?.translated_path,'translated.webp')
  assert.equal(store.getPage(201,1)?.status,'completed')
})

test('an outage or invalid download cannot replace the existing bytes',async t=>{
  const image=await picture()
  let calls=0
  const pause=new Error('Comix 暫停')
  const {media,file,saved}=fixture(t,async()=>{
    if(++calls===2)throw pause
    return {body:calls===1?image:image.subarray(0,image.length-5),contentType:'image/webp'}
  })
  await media.original(201,1)
  const before=saved(),bad=image.subarray(0,image.length-12)
  fs.writeFileSync(file(),bad)
  await assert.rejects(media.original(201,1,true),e=>e===pause)
  await assert.rejects(media.original(201,1,true))
  assert.equal(saved(),before)
  assert.deepEqual(fs.readFileSync(file()),bad)
})

test('a valid replacement written at the same path during recovery is preserved',async t=>{
  const image=await picture(),fresh=await picture('green')
  let calls=0
  const {media,file}=fixture(t,async()=>{
    if(++calls===2)fs.writeFileSync(file(),fresh)
    return {body:image,contentType:'image/webp'}
  })
  await media.original(201,1)
  fs.writeFileSync(file(),Buffer.alloc(0))
  assert.deepEqual(await media.original(201,1,true),fresh)
  assert.deepEqual(fs.readFileSync(file()),fresh)
  assert.equal(calls,2)
})

test('a filesystem error is isolated to its page without starting a download',async t=>{
  let calls=0
  const {media,store,root}=fixture(t,async()=>{calls++;throw Error('unexpected download')})
  fs.writeFileSync(path.join(root,'not-a-directory'),'retain')
  const filename='not-a-directory/page.webp'
  store.updatePage(201,1,{original_path:filename})
  assert.equal(media.hasOriginal(filename),false)
  await assert.rejects(media.original(201,1,true),{code:'ENOTDIR'})
  assert.equal(calls,0)
})

test('an imported page wins a race with a retry, and a replaced source is never served',async t=>{
  const fresh=await picture('blue'),other=await picture()
  let calls=0
  const {media,store,root,file,saved}=fixture(t,async()=>{
    if(++calls===1){
      fs.writeFileSync(path.join(root,'new.webp'),fresh)
      store.updatePage(201,1,{original_path:'new.webp'})
    }else store.upsertPages(201,[{width:60,height:90,url:'https://example.org/different.webp'}])
    return {body:other,contentType:'image/webp'}
  })
  store.updatePage(201,1,{original_path:'old.webp'})
  fs.writeFileSync(file(),Buffer.alloc(0))
  assert.deepEqual(await media.original(201,1,true),fresh)
  assert.equal(saved(),'new.webp')
  store.upsertPages(201,[{width:60,height:90,url:'https://example.org/replacement.webp'}])
  await assert.rejects(media.original(201,1,true),/章節已更新/)
  assert.equal(saved(),'')
  assert.deepEqual(fs.readFileSync(path.join(root,'new.webp')),fresh)
})
