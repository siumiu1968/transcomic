import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import { inlineLettering, soundLabels, matchDialogue } from './inline-lettering.js'
import { balloons, pagePixels, wrapDialogue } from './balloons.js'
import { plotEffects, type PlotEffect } from './plot-effects.js'

const notes=['船長，我們現在要去哪裏？','往南走，沿海岸線找個能靠岸的港口。','沙沙','咚！'].map(translation=>({position:'右上',source:'',translation}))

test('fallback replaces the original glyphs only inside the evidence-backed room',async()=>{
  const svg=Buffer.from(`<svg width="620" height="800"><rect width="620" height="800" fill="#bcd"/>
    <ellipse cx="455" cy="150" rx="144" ry="127" fill="white" stroke="#222" stroke-width="4"/>
    <text x="455" y="140" text-anchor="middle" font-size="29" fill="#801010">THE CAPTAIN</text>
    <text x="455" y="180" text-anchor="middle" font-size="29" fill="#801010">IS HERE</text>
    </svg>`)
  const before=await pagePixels(svg)
  const [target]=balloons(before,620,800)
  assert.ok(target.color)
  assert.equal(await inlineLettering(svg,notes.slice(0,2),2,true),undefined)
  const partial=await inlineLettering(svg,[notes[0],{...notes[1],position:'左下'}],2)
  assert.ok((await pagePixels(partial)).equals(before))
  assert.equal(await inlineLettering(svg,[{...notes[0],position:'左下'}],1,true),undefined)
  const result=await inlineLettering(svg,[notes[0]],1,true)
  assert.ok(result)
  const after=await pagePixels(result)
  const {room}=target
  assert.equal(after.length,before.length)
  let added=0,cleared=0
  for(let k=0;k<after.length;k+=4){
    if(before.readUInt32LE(k)===after.readUInt32LE(k))continue
    const x=k/4%620,y=Math.floor(k/2480)
    assert.ok(x>=room.x&&x<room.x+room.width&&y>=room.y&&y<room.y+room.height)
    if(before[k+1]<90&&after[k+1]>240)cleared++
    if(before[k+1]>240&&after[k+1]<90)added++
  }
  assert.ok(cleared>200&&added>200)
  assert.ok((await pagePixels(svg)).equals(before))
})

test('two linked paragraphs require both translations and a unique spatial mapping',async()=>{
  const src=Buffer.from(`<svg width="620" height="800"><rect width="620" height="800" fill="#abc"/>
    <rect x="160" y="24" width="300" height="460" rx="80" fill="white" stroke="#222" stroke-width="4"/>
    <text x="310" y="142" text-anchor="middle" font-size="27">UPSTAIRS</text>
    <text x="310" y="348" text-anchor="middle" font-size="27">DOWNSTAIRS</text></svg>`)
  const targets=balloons(await pagePixels(src),620,800)
  assert.equal(targets.length,2)
  const top={...notes[0],position:'上方'},bottom={...notes[1],position:'下方'}
  assert.deepEqual(matchDialogue([bottom,top],targets,620,800),[targets[1],targets[0]])
  assert.equal(await inlineLettering(src,[top],1,true),undefined)
  assert.ok(await inlineLettering(src,[bottom,top],2,true))
  assert.equal(await inlineLettering(src,[top,{...bottom,translation:'文字'.repeat(160)}],2,true),undefined)
})

test('relative upper and lower cues can address a linked pair near either edge without guessing across the page',()=>{
  const pair=(y:number,x:number,link=0)=>[0,1].map(i=>{
    const ink={x,y:y+i*200,width:120,height:38}
    return {ink,room:ink,linked:link,rows:[ink],paper:[255,255,255,255]}
  })
  const top={...notes[0],position:'上方'},bottom={...notes[1],position:'下方'}
  for(const y of [9,1160]){
    const targets=pair(y,360)
    assert.deepEqual(matchDialogue([top,bottom],targets,800,1440),targets)
    assert.deepEqual(matchDialogue([bottom,top],targets,800,1440),[targets[1],targets[0]])
    const placement=[{...top,position:'左上'},{...bottom,position:'左下'}]
    assert.ok(!matchDialogue(placement,pair(y,612),800,1440).every(Boolean))
    assert.ok(!matchDialogue([top,{...bottom,position:'下方旁白'}],targets,800,1440).every(Boolean))
    assert.ok(!matchDialogue([top,bottom],[targets[0],{...targets[1],linked:1}],800,1440).every(Boolean))
  }
})

test('a clipped lower line cannot erase an unrelated complete balloon, including in a legacy edition',async()=>{
  const svg=Buffer.from(`<svg width="400" height="800"><rect width="400" height="800" fill="white"/>
    <ellipse cx="200" cy="520" rx="110" ry="100" fill="white" stroke="black" stroke-width="3"/>
    <text x="200" y="530" text-anchor="middle" font-size="25">OTHER LINE</text>
    <text x="200" y="810" font-size="31" text-anchor="middle">ABCDEF</text></svg>`)
  const note=[{source:'',position:'下方',translation:'這一句在接縫處。'}]
  const pixels=await pagePixels(svg)
  assert.equal(balloons(pixels,400,800).length,1)
  assert.equal(await inlineLettering(svg,note,1,true),undefined)
  const legacy=await pagePixels(await inlineLettering(svg,note,1))
  assert.ok(pixels.equals(legacy))
  for(let y=492;y<542;y++){
    const a=(y*400+118)*4,b=a+164*4
    assert.ok(pixels.subarray(a,b).equals(legacy.subarray(a,b)))
  }
})

test('hatching and hair at either edge do not block an unrelated complete balloon',async()=>{
  for(const [top,ink,depth] of [[false,'white',52],[true,'#bcd',18]] as const){
    const y=top?280:520,edge=top?0:800-depth
    const svg=Buffer.from(`<svg width="400" height="800"><rect width="400" height="800" fill="white"/>
      <ellipse cx="200" cy="${y}" rx="110" ry="100" fill="white" stroke="black" stroke-width="3"/>
      <text x="200" y="${y+10}" text-anchor="middle" font-size="25">OTHER LINE</text>
      <rect x="120" y="${edge}" width="160" height="${depth}" fill="${ink}"/>
      ${Array.from({length:6},(_,i)=>`<rect x="${150+i*16}" y="${edge}" width="3" height="${depth}"/>`).join('')}
      </svg>`)
    const note=[{source:'',position:top?'上方':'下方',translation:'還能去哪裡？'}]
    const result=await inlineLettering(svg,note,1,true)
    assert.ok(result)
    const before=await pagePixels(svg),after=await pagePixels(result)
    assert.ok(!before.equals(after))
    const a=edge*400*4,b=a+depth*400*4
    assert.ok(before.subarray(a,b).equals(after.subarray(a,b)))
  }
})

test('line breaks keep punctuation, complete words and every script character',()=>{
  const sentence='……我被軟禁在這裡，還能去哪兒？'
  const lines=wrapDialogue(sentence,216,36)
  assert.equal(lines.join(''),sentence)
  assert.ok(lines.at(-2)?.endsWith('，'))
  const long='我也是以不潔之血玷污這個國家神聖血脈的女人。'
  const split=wrapDialogue(long,288,36)
  assert.equal(split.join(''),long)
  assert.ok(split.some(s=>s.includes('神聖')))
})

test('hiding old sound notes leaves the in-balloon lettering unchanged',async()=>{
  const page=Buffer.from(`<svg width="620" height="800"><rect width="620" height="800" fill="#bcd"/>
    <ellipse cx="455" cy="150" rx="144" ry="127" fill="white" stroke="black" stroke-width="4"/>
    <text x="455" y="160" text-anchor="middle" font-size="29">GO!</text></svg>`)
  const translated=await inlineLettering(page,[notes[0]],1,true)
  assert.ok(translated)
  const legacy=await inlineLettering(page,[notes[0],...notes.slice(2)],1)
  assert.ok((await pagePixels(legacy)).equals(await pagePixels(translated)))
})

const clue:PlotEffect={essential:true,translation:'警報',bounds:[300,430,100,100],space:[405,450,70,60]}
test('only a short essential clue with a safe, nearby location qualifies',()=>{
  const invalid=[null,'上格右・沙沙',{translation:'砰'}, {...clue,essential:false},
    ...['人物旁的擬聲字樣：開門聲','開門聲','腳步聲','動作字','左邊・警報','佢哋','<b>','a',''].map(translation=>({...clue,translation})),
    ...[[1,2,3],[1,2,3,0],[-1,2,3,4],[1,999,3,4],[1.5,2,3,4],['0',0,90,70]].flatMap(box=>[{...clue,bounds:box},{...clue,space:box}])]
  assert.deepEqual(plotEffects([...invalid,clue,{...clue,space:[405,510,70,60]}]),[clue])
  for(const space of [[370,450,70,60],[410,450,10,10],[760,750,70,60]])
    assert.deepEqual(soundLabels([{...clue,space}],1000,1000),[])
  const [label]=soundLabels([clue,clue],1000,1000)
  assert.ok(label.size<=18)
  assert.equal(label.text,'警報')
  assert.ok(label.x>=405&&label.x+label.w<=475&&label.y>=450&&label.y+label.h<=510)
  assert.deepEqual(soundLabels([clue],1000,1000,[{x:405,y:450,w:70,h:60}]),[])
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

test('unmatched dialogue never generates a new caption on top of the original',async()=>{
  const src=await sharp({create:{width:512,height:800,channels:3,background:'#678'}}).png().toBuffer()
  const input=Buffer.from(src)
  const png=await inlineLettering(input,[...notes,{source:'',position:'右下',translation:'<>&"'}],2)
  const {data,info}=await sharp(png).removeAlpha().raw().toBuffer({resolveWithObject:true})
  assert.equal(info.width,512);assert.equal(info.height,800)
  assert.ok(data.equals(await sharp(src).removeAlpha().raw().toBuffer()))
  assert.deepEqual([...data.subarray(0,3)],[102,119,136])
  assert.deepEqual(src,input)
})
