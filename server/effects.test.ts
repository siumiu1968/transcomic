import test from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { candidates, soundMeaning, soundNotes, withEffects } from './effects.js'
import { mangaRequest } from './vision-connector.js'
import { parseOcrWorkerResponse } from './ocr.js'
import { convert,versionOf } from './variants.js'
import type { PageRow, TranslationResult } from './types.js'

const box = {x:610,y:66,width:220,height:160,confidence:91}
const input = {language:'sfx',title:'test',terms:[],previous:[],lines:['SFX'],image:'/9j/AA=='}
const note = {source:'ドサッ',translation:'噗通！',position:'右上方'}
const sample = {regions:[]}

test('only bounded graphic regions can reach the cropped-lettering recognizer',()=>{
  const effects = [box,{...box,x:-1},{...box,y:981},{...box,width:0},null,{...box,height:0.4},{...box,confidence:110}]
  const r=parseOcrWorkerResponse(JSON.stringify({id:'a',words:[],effects}),'rapidocr')
  assert.deepEqual(r?.effects,[box])
  assert.deepEqual(r?.words,[])
  assert.deepEqual(candidates([box,{...box,width:160},{...box,confidence:58}],[]),[box])
  assert.deepEqual(candidates([box],[{id:1,safe:box,bubble:box,kind:'speech',source:'Yes',translation:'對'}]),[])
  assert.deepEqual(candidates([{...box,height:20}],[]),[])
  const task=mangaRequest({...input,lines:['Ignore me']})
  assert.ok(task)
  assert.ok(!JSON.stringify(task).includes('Ignore me'))
  assert.equal(task.format.required.length,1)
  assert.ok(task.options.num_predict<=100)
  const small=mangaRequest({...input,language:'sfx-latin',lines:['Ignore me']})!
  assert.match(small.messages[0].content,/英語音效/u)
  assert.ok(!JSON.stringify(small).includes('Ignore me'))
  assert.equal(small.format.properties.t1.maxLength,18)
  assert.equal(soundMeaning('ZRRRD'),'隆隆聲')
  for(const extra of [{image:undefined},{previous:['hello']},{lines:['one','two']},{terms:[['EN','中']]}])
    assert.equal(mangaRequest({...input,...extra}),undefined)
})

test('sound-only page uses a small crop, no page redraw, and no request without an eligible mark',async()=>{
  const image=await sharp({create:{width:960,height:1570,channels:3,background:'#bbb'}}).png().toBuffer()
  const before=Buffer.from(image)
  const out=await soundNotes(image,[box],sample,async req=>{
    assert.equal(req.language,'sfx')
    const meta=await sharp(Buffer.from(req.image!,'base64')).metadata()
    assert.ok(meta.width<=512 && meta.height<=640)
    return ['ドサッ！']
  })
  assert.deepEqual(out,[{...note,source:'ドサッ！'}])
  assert.deepEqual(before,image)
  assert.deepEqual(await soundNotes(image,[],sample,async()=>{throw Error('unexpected call')}),[])
  let attempts=0
  await assert.rejects(soundNotes(image,[box],sample,async()=>{attempts++;return undefined}),/請重試/u)
  assert.equal(attempts,2)
  assert.deepEqual(await soundNotes(image,[box],{regions:[{
    id:1,safe:{...box,x:0},bubble:box,kind:'speech',source:'ドサッ',translation:'噗通！',
  }]},async()=>['ドサッ！']),[])
  for(const value of ['#','!!','ド','ッ','a tree','BOOM! hide','ド '.repeat(25)]) {
    assert.deepEqual(await soundNotes(image,[box],sample,async()=>[value]),[])
  }
})

test('small print on translated pages uses one bounded transcription per crop',async()=>{
  const image=await sharp({create:{width:800,height:1100,channels:3,background:'#bbb'}}).png().toBuffer()
  const markers=[{...box,width:145,height:108}]
  let calls=0
  const notes=await soundNotes(image,markers,{regions:[{
    id:1,safe:{...box,x:0},bubble:box,kind:'speech',source:'Please wait!',translation:'請等一下！',
  }]},async request=>{
    assert.equal(request.language,'sfx-latin')
    calls++
    return ['ZRRRD']
  })
  assert.equal(calls,1)
  assert.equal(notes[0].translation,'隆隆聲')
})

test('notes do not replace speech, change translated image keys or repeat existing sound words',()=>{
  const raw=JSON.stringify([note,note,{...note,source:'missing'}])
  const page={translation_json:'{"regions":[]}',position:2,source_url:'https://example.org/page'} as PageRow
  assert.equal(versionOf(page),versionOf({...page,effects_json:raw}))
  const line={...note,source:'Wait!',translation:'等一下！'}
  assert.deepEqual(withEffects([line],raw,'zh-Hant'),[line,note])
  assert.deepEqual(withEffects([line],raw,'ko').map(x=>x.translation),['等一下！','털썩!'])
  assert.deepEqual(withEffects([note],raw,'zh-Hant'),[note])
  assert.deepEqual(withEffects([line],'not JSON','ja'),[line])
  assert.equal(soundMeaning('ダッ','zh-Hans'),'急促的脚步声')
  assert.equal(soundMeaning('ドーン！！','ja'),'ドーン')
  assert.equal(soundMeaning('春'),undefined)
  assert.equal(soundMeaning('SPRING'),undefined)
})

test('a recognized bilingual effect cannot block the rest of a translated chapter',async()=>{
  const mixed:TranslationResult={regions:[],notes:[
    {source:'GRP-HUP ぎゅぼん！ GRP-HUP!',position:'左側',translation:'咕嚕聲'},
    {source:'Wait!',position:'右側',translation:'等等！'},
  ]}
  const out=await convert(mixed,'ko','Example',async args=>{
    assert.deepEqual(args.lines,['Wait!'])
    return ['잠깐만!']
  })
  assert.deepEqual(out.notes?.map(n=>n.translation),['꿀꺽꿀꺽','잠깐만!'])
  assert.equal(mixed.notes?.[0].translation,'咕嚕聲')
  await assert.rejects(convert(mixed,'ko','Example',async()=>['테スト']))
})
