import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import { inlineLettering, layoutLabels } from './inline-lettering.js'
import { plotEffects, type PlotEffect } from './plot-effects.js'

const notes=['船長，我們現在要去哪裏？','往南走，沿海岸線找個能靠岸的港口。','沙沙','咚！'].map(translation=>({position:'右上',source:'',translation}))

test('dialogue keeps the same size and position when old sound notes are hidden',()=>{
  for(const [w,h] of [[720,1350],[340,320],[1200,510],[320,80]]){
    const boxes=layoutLabels(notes,2,w,h,()=>0)
    assert.deepEqual(boxes,layoutLabels(notes.slice(0,2),2,w,h,()=>0))
    assert.deepEqual(boxes.map(b=>b.effect),[false,false])
    for(const [i,a] of boxes.entries()){
      assert.equal(a.lines.join(''),notes[i].translation)
      assert.ok(a.x>=0&&a.y>=0&&a.w+a.x<=w&&a.h+a.y<=h)
      for(const b of boxes.slice(i+1))assert.ok(a.x+a.w<=b.x||b.x+b.w<=a.x||a.y+a.h<=b.y||b.y+b.h<=a.y)
    }
  }
  const [label]=layoutLabels(notes.slice(0,1),1,850,1000,b=>b.x>400?1:0)
  assert.ok(label.x<=400&&label.y<500)
})

const clue:PlotEffect={essential:true,translation:'警報',bounds:[300,430,100,100],space:[405,450,70,60]}
test('only a short essential clue with a safe, nearby location qualifies',()=>{
  const invalid=[null,'上格右・沙沙',{translation:'砰'}, {...clue,essential:false},
    ...['人物旁的擬聲字樣：開門聲','開門聲','腳步聲','動作字','左邊・警報','佢哋','<b>','a',''].map(translation=>({...clue,translation})),
    ...[[1,2,3],[1,2,3,0],[-1,2,3,4],[1,999,3,4],[1.5,2,3,4],['0',0,90,70]].flatMap(box=>[{...clue,bounds:box},{...clue,space:box}])]
  assert.deepEqual(plotEffects([...invalid,clue,{...clue,space:[405,510,70,60]}]),[clue])
  for(const space of [[370,450,70,60],[410,450,10,10],[760,750,70,60]])
    assert.deepEqual(layoutLabels([{...clue,space}],0,1000,1000,()=>0),[])
  const [label]=layoutLabels([clue,clue],0,1000,1000,()=>0)
  assert.ok(label.effect&&label.size<=18)
  assert.deepEqual(label.lines,['警報'])
  assert.ok(label.x>=405&&label.x+label.w<=475&&label.y>=450&&label.y+label.h<=510)
  const [speech]=layoutLabels([notes[0]],1,1000,1000,()=>0)
  const blocked={...clue,bounds:[speech.x-110,speech.y,100,50],space:[speech.x,speech.y,70,60]}
  assert.deepEqual(layoutLabels([notes[0],blocked],1,1000,1000,()=>0),[speech])
})

test('ink, colour or insufficient room suppresses a clue instead of relocating it',async()=>{
  const raw=async (png:Buffer)=>sharp(png).removeAlpha().raw().toBuffer()
  const blank=await sharp({create:{width:1000,height:1000,channels:3,background:'white'}}).png().toBuffer()
  assert.ok((await raw(await inlineLettering(blank,[clue],0))).equals(await raw(blank)))
  const clean=await sharp(blank).composite([{input:Buffer.from('<svg width="100" height="100"><text x="2" y="65" font-size="55">!!</text></svg>'),left:300,top:430}]).png().toBuffer()
  const before=await raw(clean)
  const after=await raw(await inlineLettering(clean,[clue],0))
  let changed=0
  for(let i=0;i<before.length;i+=3)if(before[i]!==after[i]){
    const x=i/3%1000,y=Math.floor(i/3000)
    assert.ok(x>=405&&x<475&&y>=450&&y<510)
    changed++
  }
  assert.ok(changed>10&&changed<650)
  for(const [width,height,background] of [[1,70,'black'],[68,52,'#eee'],[68,52,'#ffcfda']] as const){
    const ink=await sharp(clean).composite([{input:{create:{width,height,channels:3,background}},top:450,left:440}]).png().toBuffer()
    assert.ok((await raw(await inlineLettering(ink,[clue],0))).equals(await raw(ink)))
  }
  assert.ok((await raw(await inlineLettering(clean,notes.slice(2),0))).equals(before))
})

test('inline labels are rendered over the page without resizing or changing the original',async()=>{
  const src=await sharp({create:{width:512,height:800,channels:3,background:'#678'}}).png().toBuffer()
  const input=Buffer.from(src)
  const png=await inlineLettering(input,[...notes,{source:'',position:'右下',translation:'<>&"'}],2)
  const {data,info}=await sharp(png).removeAlpha().raw().toBuffer({resolveWithObject:true})
  assert.equal(info.width,512);assert.equal(info.height,800)
  assert.ok(data.some(v=>v<70)&&data.some(v=>v>240))
  assert.deepEqual([...data.subarray(0,3)],[102,119,136])
  assert.deepEqual(src,input)
})
