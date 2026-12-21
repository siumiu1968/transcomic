import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import type { OcrWord } from './ocr.js'
import type { TranslationRegion, TranslationResult } from './types.js'
import { protectArtwork } from './lettering.js'
import { renderTranslationDetailed } from './renderer.js'

const row = { x: 320, y: 300, width: 200, height: 60 }
const word: OcrWord = { ...row, text:'HELLO', line:'r1', confidence:97, engine:'rapidocr' }
const region: TranslationRegion = {
  id:7, kind:'speech', source:'HELLO!', translation:'你好！', lines:[row],
  safe:{ x:318, y:298, width:204, height:64 }, bubble:{ x:306, y:286, width:228, height:88 },
}
function page(colour='#911515', extra='', halo=false) {
  const bg = halo ? '<rect x="315" y="295" width="210" height="70" fill="#dedff9"/><rect x="320" y="300" width="200" height="60" fill="white"/><defs><linearGradient id="fade"><stop stop-color="#9275c4"/><stop offset="1" stop-color="#ddceff"/></linearGradient></defs><rect x="327" y="301" width="186" height="2" fill="url(#fade)"/>' : ''
  const letters = Array.from({ length:5 },(_,i)=>'<rect x="'+(326+i*40)+'" y="308" width="22" height="43" fill="'+colour+'"/>').join('')
  return Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000"><rect width="1000" height="1000" fill="white"/><rect x="285" y="275" width="270" height="112" fill="none" stroke="#111" stroke-width="6"/>'+bg+letters+extra+'</svg>')
}
function copy(overrides:Partial<TranslationRegion>={}):TranslationResult {
  return { regions:[{ ...region,...overrides }] }
}

test('verified colour and soft emphasis survive typesetting inside the original bubble', async () => {
  for (const [colour,glow] of [['#911515',false],['#503391',true]] as const) {
    const img=page(colour,'',glow)
    const result=copy()
    const colours=await protectArtwork(img,result,[word])
    const ink = colours.get(7)?.ink
    assert.ok(ink && /^#[0-9a-f]{6}$/u.test(ink))
    if (!glow) assert.equal(ink,colour)
    assert.equal(colours.get(7)?.glow,glow)
    const out=await renderTranslationDetailed(img,result,{ocrWordsOverride:[word],colours})
    assert.equal(out.renderedRegions,1)
    const { data,info }=await sharp(out.image).removeAlpha().raw().toBuffer({resolveWithObject:true})
    assert.deepEqual([info.width,info.height],[1000,1000])
    const channel=(x:number,y:number,c=0)=>data[(y*1000+x)*3+c]
    assert.ok(channel(285,325)<45,'the frame must stay outside the cleanup area')
    assert.ok(channel(330,320)>232,'original stroke must be clear')
    let tintedPixels=0
    for(let y=291;y<369;y++)for(let x=310;x<530;x++) {
      const difference=channel(x,y)-channel(x,y,2)
      if (glow ? difference < -32 : difference > 40) tintedPixels++
    }
    assert.ok(tintedPixels>45,'the replacement should keep the original hue')
  }
})

test('mixed illustrations, coloured backgrounds and a frame crossing the margin stay in notes', async () => {
  for(const extra of [
    '<path d="M305 335h235" stroke="black" stroke-width="4"/>',
    '<path d="M330 334h180" stroke="black" stroke-width="4"/>',
    '<rect x="335" y="319" width="175" height="26" fill="#910505"/>',
    '<rect x="305" y="250" width="245" height="160" fill="#80cabb"/>',
    '<rect x="371" y="336" width="38" height="20" fill="#1515bb"/>',
    '<rect x="371" y="336" width="38" height="20" fill="#159115"/>',
    '<rect x="518" y="301" width="8" height="56" fill="#151542"/>',
  ]) {
    const t=copy(), styles=await protectArtwork(page('#981212',extra),t,[word])
    assert.equal(styles.size,0)
    assert.equal(t.regions.length,0)
    assert.equal(t.notes?.[0].translation,'你好！')
  }
})

test('no colour cleanup without exact OCR rows, a complete transcript and unique dialogue', async () => {
  for(const [overrides,words] of [
    [{},[]], [{},[{...word,confidence:64}]], [{},[{...word,x:350}]], [{},[word,word]],
    [{},[word,{...word,x:350,width:33,text:'HEY'}]],
    [{source:'NOT HELLO'},[word]], [{lines:[]},[word]], [{kind:'sfx'},[word]],
    [{kind:'narration'},[word]], [{lines:[row,row]},[word]],
  ] as [Partial<TranslationRegion>,OcrWord[]][]) {
    const result=copy(overrides)
    assert.equal((await protectArtwork(page(),result,words)).size,0)
    assert.equal(result.notes?.length,1)
  }
})

test('short lettering keeps its faint colour only in a verified clear bubble',async()=>{
  const input=Buffer.from(page('#49507f').toString().replaceAll('width="22"','width="4"'))
  const marked={...word,text:'HELLO!',line:'rapidocr:bubble:4'}
  const result=copy()
  assert.equal((await protectArtwork(input,result,[marked])).get(7)?.ink,'#49507f')
  assert.equal(result.regions.length,1)
  const interrupted=copy()
  const rule=Buffer.from(input.toString().replace('</svg>','<rect x="310" y="350" width="230" height="6" fill="black"/></svg>'))
  assert.equal((await protectArtwork(rule,interrupted,[marked])).size,0)
  assert.equal(interrupted.regions.length,0)
  assert.equal(interrupted.notes?.length,1)
})

test('monochrome bubbles keep the existing renderer without adding a colour plate', async () => {
  const result=copy()
  const colours=await protectArtwork(page('#111111'),result,[word])
  assert.equal(colours.size,0)
  assert.equal(result.regions.length,1)
  assert.equal(result.notes,undefined)
})
