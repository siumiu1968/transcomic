import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import { adjacentStrips, crossesCut, jointDialogue, missingLine, repairJoint, withJoinedNote } from './strip-dialogue.js'
import type { PageRow, TranslationResult } from './types.js'

const a={chapter_id:1,position:8,width:760,height:1500,status:'completed'} as PageRow
const b={...a,position:9}
const box={x:120,y:310,width:300,height:350}
const line={text:'WHERE DID ALL THE PEOPLE GO?',box,confidence:98,rows:[
  {...box,y:310,height:85},{...box,y:395,height:85},{...box,y:470,height:85},{...box,y:550,height:110},
]}
const top:TranslationResult={regions:[],notes:[{source:'WHERE DID ALL THE POMNK',position:'左下方',translation:'哪裏？'}]}
const bottom:TranslationResult={regions:[],notes:[{source:'PEOPLE GO?',position:'左上方',translation:'人呢？'}]}

test('only matching consecutive webtoon slices with a legible row bisected in ink qualify',async()=>{
  assert.equal(adjacentStrips(a,b),true)
  for(const change of [{width:500},{chapter_id:9},{status:'failed' as const},{position:12}])
    assert.equal(adjacentStrips(a,{...b,...change}),false)
  assert.equal(adjacentStrips({...a,height:1020},{...b,height:1020}),false)
  assert.equal(crossesCut(line),true)
  assert.equal(crossesCut({...line,rows:line.rows.filter((_,i)=>i!==2)}),false)
  assert.equal(crossesCut({...line,confidence:55}),false)
  assert.equal(crossesCut({...line,text:'Read early on test.example.com'}),false)
  const photo=await sharp({create:{width:410,height:800,channels:3,background:'white'}}).png().toBuffer()
  assert.deepEqual(await jointDialogue(photo,photo,async()=>{throw Error('blank gutter reached OCR')}),[])
})

test('unprinted fragments become one note, without duplicate translations or images',async()=>{
  const result=await repairJoint([line],top,bottom,'Test',[],async r=>{
    assert.equal(r.language,'zh-Hant-text')
    assert.deepEqual(r.lines,[line.text])
    assert.equal(r.image,undefined)
    return ['大家都去哪裏了？']
  })
  assert.deepEqual(result?.upper.notes,[{source:line.text,position:'左下方',translation:'大家都去哪裡了？'}])
  assert.deepEqual(result?.lower.notes,[])
  assert.equal(top.notes?.[0].translation,'哪裏？')
  assert.equal(missingLine(line,result!.upper,result!.lower),undefined)
  const s=withJoinedNote(result!.upper,9)
  assert.deepEqual(JSON.parse(withJoinedNote(JSON.parse(s),9)).joined,[9])
})

test('preserve complete sentences, unrelated notes, artwork and unverified translations',async()=>{
  const complete={regions:[],notes:[{...top.notes![0],source:'WHERE DID ALL THE',translation:'這裏所有的……'}]}
  assert.equal(missingLine(line,complete,bottom),undefined)
  const broken={regions:[],notes:[{source:'WHAT ARE',position:'左下方',translation:'這是甚麼？'}]}
  const tail={regions:[],notes:[{source:'YOU GOING TO DO?',position:'左上方',translation:'你打算怎麼辦？'}]}
  const rejoined=await repairJoint([{...line,text:'WHAT ARE YOU GOING TO DO?'}],broken,tail,'Comic',[],async()=>['你打算怎麼辦？'])
  assert.equal(rejoined?.upper.notes?.length,1)
  assert.equal(rejoined?.lower.notes?.length,0)
  const printed:TranslationResult={regions:[{id:1,kind:'speech',bubble:box,safe:{...box,y:920,height:60},
    source:'WHERE DID ALL THE',translation:'全部去了'}]}
  assert.equal(missingLine(line,printed,bottom),undefined)
  const unrelated={regions:[],notes:[{source:'Run!',translation:'快跑！',position:'左下方'}]}
  const result=await repairJoint([line],unrelated,bottom,'Comic',[],async()=>['大家都去哪裏了？'])
  assert.equal(result?.upper.notes?.[0].source,'Run!')
  for(const bad of [undefined,['Bad'],['#'],['~猜測'],['好','壞']])
    assert.equal(await repairJoint([line],top,bottom,'Comic',[],async()=>bad),undefined)
  assert.equal(await repairJoint([{...line,text:'WE CANNOT LEAVE THIS PLACE!'}],top,bottom,'Comic',[],async()=>['我們可以走了。']),undefined)
})
