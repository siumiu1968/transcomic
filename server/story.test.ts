import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import { noStoryText, distinctRows } from './story.js'
import { reusablePage } from './db.js'
import { protectArtwork, annotate } from './lettering.js'
import { lostNegation } from './local-dialogue.js'
import { localVision, narrative } from './local-vision.js'
import { mangaRequest } from './vision-connector.js'
import { sheetPrompt } from './premium.js'
import { buildOcrHints, type OcrDetection, type OcrWord } from './ocr.js'
import { bubbleLaugh, groupAnchorHints } from './translator.js'
import type { TranslationResult } from './types.js'

const box={x:200,y:250,width:300,height:100}
const word=(text:string,confidence=96,engine:OcrWord['engine']='rapidocr'):OcrWord=>({
  ...box,confidence,text,engine,line:'1',
})
const detection=(...words:OcrWord[]):OcrDetection=>({words,successfulEngines:['rapidocr','tesseract'],failedEngines:[]})

test('a confident laugh belongs to its bubble, never to the entire illustration', () => {
  const laugh = {...word('HAHA...'), line:'rapidocr:bubble:5'}
  const anchors = (words:OcrWord[]) => groupAnchorHints(distinctRows(buildOcrHints(words,1000,1000)))
  const result = bubbleLaugh(anchors([laugh]))
  assert.equal(result?.regions[0].translation,'哈哈……')
  assert.deepEqual(result?.regions[0].lines,[box])
  assert.equal(result?.engine,'ocr')
  assert.equal(bubbleLaugh(anchors([{...laugh,text:'HAHAHA!!'}]))?.regions[0].translation,'哈哈哈！！')
  for (const extra of [{line:'rapidocr:0'}, {confidence:71}, {text:'HAZARD'}, {text:'!!'}, {text:'GO!'}]) {
    assert.equal(bubbleLaugh(anchors([{...laugh,...extra}])),undefined)
  }
  for (const y of [358,780]) {
    assert.equal(bubbleLaugh(anchors([laugh,{...word('HELP!'),y}])),undefined)
  }
})

test('a cut frame cannot add a phantom letter to a verified short bubble',()=>{
  const marks={text:'y',box:{x:281,y:929,width:32,height:32},engine:'tesseract' as const,confidence:89}
  const laugh={text:'HAHA...',box,inBubble:true,engine:'rapidocr' as const,confidence:100}
  assert.deepEqual(distinctRows([laugh,marks]),[laugh])
  assert.deepEqual(distinctRows([marks]),[marks])
  for(const other of [{text:'I'},{text:'A'},{text:'あ'},{text:'y!'},{text:'yes'},
    {confidence:97},{box:{...box,y:620}},{engines:['rapidocr' as const]}]){
    assert.equal(distinctRows([laugh,{...marks,...other}]).length,2)
  }
})

test('only two active engines may skip art. Dialogue, cropped words, non-Latin text and numbers remain',()=>{
  assert.equal(noStoryText(detection()),true)
  assert.equal(noStoryText(detection(word('…!!'),word('SS',39,'tesseract'))),true)
  assert.equal(noStoryText({...detection(),successfulEngines:['tesseract']}),false)
  assert.equal(noStoryText({...detection(),successfulEngines:[]}),false)
  for(const s of ['I!','NO!','12','Wait!','急','どこ','말','a','HELP','the','OH']) {
    assert.equal(noStoryText(detection({...word(s),y:0,height:4})),false,s)
  }
  assert.equal(noStoryText(detection(word('MANGA.ORG'),word('MANGA',90,'tesseract'))),true)
  assert.equal(noStoryText(detection(word('MANGA.ORG'),{...word('Go!',95,'tesseract'),y:10})),false)
})

test('title credits and promotional footers never remove a neighbouring line of story',()=>{
  const sample=['Comic AuroraStudio','Original Novel Example','THAT DAY WAS LIKE ANY OTHER.','To Be Continued','All rights reserved.',
    'JOIN OUR DISCORD SERVER SO','YOU DON’T MISS ANY UPDATES:','READ THIS AT MANGA.ORG','MANGA.ORG','THE END!']
  const hints=sample.map((text,i)=>({text,box:{...box,y:i*90},confidence:98,engine:'rapidocr' as const}))
  assert.deepEqual(distinctRows(hints).map(h=>h.text),[sample[2],sample[3],sample[7],sample[9]])
  assert.equal(narrative('Comic AuroraStudio Original Novel Example'),false)
  for(const s of ['HUH...?','UGH!','AND...','WHY?','YOU...!'])assert.equal(narrative(s),true)
  assert.equal(lostNegation("I CAN'T WAIT LONG.",'我很快就會到。'),true)
  assert.equal(lostNegation("I CAN'T WAIT LONG.",'我可等不了太久。'),false)
  assert.equal(lostNegation("WHY DIDN'T I REALIZE IT UNTIL NOW?",'為何我現在才明白？'),false)
  assert.equal(lostNegation("YOU SURVIVED, DIDN'T YOU?",'你真的活下來了，對吧？'),false)
  assert.equal(lostNegation("YOU DIDN'T SURVIVE, DIDN'T YOU?",'你真的活下來了，對吧？'),true)
})

test('keep verified output but audit unverified legacy empty JSON once',()=>{
  const check=(translation_json:string)=>reusablePage({status:'completed',translated_path:'file.webp',translation_json})
  assert.equal(check('{"regions":[]}'),false)
  assert.equal(check('bad'),false)
  assert.ok(check('{"regions":[],"verified":true}'))
  assert.ok(check('{"regions":[],"skipped":"no-text"}'))
  assert.ok(check('{"regions":[{"id":1}]}'))
})

test('colored art, unsafe placements and sound effects become separate notes, scoped by region ID',async()=>{
  const image=await sharp(Buffer.from('<svg width="1000" height="1000"><rect width="1000" height="1000" fill="white"/><rect y="550" width="1000" height="300" fill="#008888"/></svg>')).png().toBuffer()
  const result:TranslationResult={regions:[1,2,3,4].map(id=>({id,safe:{...box,y:id===2?600:250},bubble:box,source:'text '+id,translation:'測試'+id,kind:id===3?'sfx':'speech'}))}
  await protectArtwork(image,result)
  assert.deepEqual(result.regions.map(r=>r.id),[1,4])
  annotate(result,[4])
  assert.deepEqual(result.regions.map(r=>r.id),[1])
  assert.deepEqual(result.notes?.map(n=>n.translation),['測試2','測試3','測試4'])
  const prompt=sheetPrompt({pages:[],width:784,height:1152})
  for(const term of ['curved baseline','gradual size changes','inside each balloon','preserve the artwork','Do not redraw']) assert.ok(prompt.includes(term))
})

test('private connector accepts bounded comic tasks only and never forwards a caller model, URL or system role',()=>{
  const input={title:'Example',lines:['HELP!'],language:'zh-Hant',image:'/9j/AA==',terms:[],previous:[],model:'untrusted',url:'untrusted',system:'untrusted'}
  const result=mangaRequest(input)
  assert.equal(result?.model,'qwen3.5:9b')
  assert.ok(!JSON.stringify(result).includes('untrusted'))
  assert.deepEqual(result?.format.required,['t1'])
  for(const invalid of [{language:'de'},{image:'xxx'},{title:'abc\n'},{lines:Array(81).fill('A')},{terms:[['a']]}])assert.equal(mangaRequest({...input,...invalid}),undefined)
  assert.equal(mangaRequest({...input,language:'ko'})?.messages[1].images,undefined)
})

test('failed vision can use verified text only for a high-confidence dialogue note',async t=>{
  const previous=process.env.TRANSCOMIC_VISION_SOCKET
  process.env.TRANSCOMIC_VISION_SOCKET='/test/unused.sock'
  t.after(()=>{if(previous===undefined)delete process.env.TRANSCOMIC_VISION_SOCKET
    else process.env.TRANSCOMIC_VISION_SOCKET=previous})
  const input=await sharp({create:{width:25,height:25,channels:3,background:'#efefef'}}).png().toBuffer()
  const calls:string[]=[]
  const dialogue={text:"IT'S FINALLY OVER.",box,confidence:100}
  const output=await localVision(input,[dialogue],undefined,async data=>{
    calls.push(data.language)
    if(data.image)return
    assert.deepEqual(data.lines,[dialogue.text])
    return ['終於結束了。']
  })
  assert.deepEqual(calls,['zh-Hant','zh-Hant-text'])
  assert.equal(output?.[0].text,'終於結束了。')
  assert.equal(output?.[0].side,true)
  const cut=await localVision(input,[{...dialogue,text:'THEN WHAT ARE',box:{...box,y:962,height:30}}],
    undefined,async()=>['那怎麼辦？'])
  assert.equal(cut?.[0].side,true)
  const short = await localVision(input, [{text:'OOPS!', box, inBubble:true},{text:'OOPS!', box}],
    undefined,async()=>['~哎呀！','~哎呀！'])
  assert.deepEqual(short?.map(r=>r.side),[false,true])
  const marks=await localVision(input,[
    {text:'茶',box,confidence:61},{text:'火',box,confidence:97},
    {text:'火！',box,confidence:68},{text:'あ',box,confidence:61},
  ],undefined,async()=>['茶','火','火！','啊'])
  assert.deepEqual(marks?.map(m=>m.text),['#','火','火！','啊'])
  for (const bad of [{...dialogue,confidence:67},{...dialogue,text:'Lettering: Sample'}]){
    assert.equal(await localVision(input,[bad],undefined,async data=>{assert.ok(data.image);return}),undefined)
  }
})
