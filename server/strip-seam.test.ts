import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import { balloons, pagePixels, sideRoom } from './balloons.js'
import { alignSeam, clippedDialogue, continuationPaper, inspectSeam } from './strip-seam.js'

// Vector glyphs keep the same baseline and stroke crossings on every OS.
const glyphs='M0 13L10 -13L20 13M4 4H16 M30 13V-13H40Q54 -7 40 0Q54 13 40 13Z '+
  'M75 -8Q53 -24 53 0T75 8 M85 13V-13H95Q116 0 95 13Z'
const line=(y:number,wide=false)=>`<g transform="translate(${wide?290:347} ${y}) scale(1 .78)"
  stroke="#111" stroke-width="4" fill="none"><path d="${glyphs}"/>
  ${wide?'<path transform="translate(118 0)" d="'+glyphs+'"/>':''}</g>`

test('continuation paper restores only the measured lettering, respecting outlines, tint and the protected half',async()=>{
  for(const kind of ['upper','lower','no frame','no line','art','open','extra','texture']){
    const bottom=kind!=='lower'
    const svg=Buffer.from(`<svg width="800" height="1600">
      <defs><linearGradient id="pink"><stop stop-color="#fff2ef"/><stop offset="1" stop-color="#fee8f5"/></linearGradient></defs>
      <rect width="800" height="1600" fill="white"/>
      <ellipse cx="400" cy="800" rx="174" ry="220" fill="url(#pink)" stroke="${kind==='no frame'?'none':'#d89991'}" stroke-width="3"/>
      ${kind==='no line'?'':line(767).replace('#111','#ec7789')}
      ${line(833,true).replace('#111','#ec7789')}
      ${kind==='art'?'<rect x="360" y="761" width="91" height="37"/>':''}
      ${kind==='open'?'<rect x="220" y="745" width="22" height="14" fill="white"/>':''}
      ${kind==='extra'?'<circle cx="260" cy="701" r="5"/>':''}
      ${kind==='texture'?'<path d="M250 770 H549" stroke="#777" stroke-width="2"/>':''}
    </svg>`)
    const image=await sharp(svg).extract({left:0,top:bottom?0:800,width:800,height:800}).png().toBuffer()
    const page={width:800,height:800,position:bottom?1:2,image,blank:false}
    const result=await continuationPaper(page,bottom)
    if(kind!=='upper'&&kind!=='lower'){assert.equal(!!result,false,kind);continue}
    assert.ok(result,kind)
    const before=await pagePixels(image),after=await pagePixels(result)
    const at=bottom?767:33
    assert.equal(after.length,before.length)
    let changed=0
    for(let i=0;i<after.length;i+=4){
      if(after[i+1]===before[i+1])continue
      const x=i/4%800,y=Math.floor(i/3200)
      assert.ok(x>260&&x<540&&Math.abs(y-at)<20)
      assert.ok(after[i+1]>=228)
      changed++
    }
    assert.ok(changed>200)
  }
})

async function linked(kind:'long'|'short'|'marks',flip=false,dot=false){
  const other=kind==='long'?-310:306
  const crossing=kind==='long'?[-34,0,34,68].map(y=>line(y,y===0)).join(''):kind==='short'?line(6):
    Array.from({length:9},(_,i)=>`<rect x="${350+i*12}" y="-14" width="4" height="30"/>`).join('')
  const svg=Buffer.from(`<svg width="800" height="3200"><rect width="800" height="3200" fill="#f3cba1"/>
    <g transform="translate(0 1600) scale(1 ${flip?-1:1})">
    <ellipse cx="400" cy="${other}" rx="153" ry="175"/><ellipse cx="400" cy="0" rx="180" ry="220"/>
    <ellipse cx="400" cy="${other}" rx="149" ry="171" fill="white"/><ellipse cx="400" cy="0" rx="176" ry="216" fill="white"/>
    ${line(other)}${crossing}${dot?'<rect x="320" y="105" width="1" height="1" fill="#ddd"/>':''}
    </g></svg>`)
  const [a,b]=await Promise.all([0,1].map(async i=>({position:i+5,width:800,height:1600,blank:false,
    image:await sharp(svg).extract({left:0,top:i*1600,width:800,height:1600}).png().toBuffer()})))
  const seam=await inspectSeam(a,b)
  assert.ok(seam?.target?.linked)
  return {a,b,seam}
}

test('a clipped line in a linked balloon can use the adjacent white paper on either side',async()=>{
  for(const kind of ['long','short'] as const)for(const flip of [false,true]){
    const {a,b,seam}=await linked(kind,flip)
    const {depth,target}=seam
    assert.ok(target)
    const room=sideRoom(target,depth)
    if(kind==='long')assert.ok((room.height-6)/target.ink.height<.73)
    else assert.equal(target.rows.length,1)
    assert.equal(seam.ref.owner,flip?5:6)
    const before=Buffer.concat(await Promise.all([pagePixels(a.image),pagePixels(b.image)]))
    assert.ok(await alignSeam(a,b,seam))
    const after=Buffer.concat(await Promise.all([pagePixels(a.image),pagePixels(b.image)]))
    assert.equal(after.length,before.length)
    for(const p of [a,b])assert.equal(await clippedDialogue({...p,seams:[seam.ref]},p.image),false)
    const {x,width}=target.room,cut=1600
    // Other lobe, outline and illustrated pixels must be bit-identical.
    let moved=0
    for(let y=0;y<3200;y++){
      const offset=y*800*4
      if(before.subarray(offset,offset+3200).equals(after.subarray(offset,offset+3200)))continue
      assert.ok(Math.abs(y-cut)<155)
      for(let col=0;col<800;col++){
        const off=offset+col*4
        if(before.readUInt32LE(off)===after.readUInt32LE(off))continue
        assert.ok(col>=x&&col<x+width)
        if(after[off]<170){assert.ok(flip?y<cut-4:y>=cut+4);moved++}
      }
    }
    assert.ok(moved>250)
  }
})

test('a single pale dot prevents extending into art, and parallel marks are not a linked word',async()=>{
  for(const kind of ['long','marks'] as const){
    const {a,b,seam}=await linked(kind,false,kind==='long')
    const original=[a.image,b.image]
    assert.equal(await alignSeam(a,b,seam),false)
    assert.equal(a.image,original[0]);assert.equal(b.image,original[1])
  }
})

async function caption(flip=false,extra='',lines=line(5,true)+line(40,true)+line(75,true)){
  const svg=Buffer.from(`<svg width="800" height="3200"><rect width="800" height="3200" fill="#f3cba1"/>
    <g transform="${flip?'translate(800 1600) scale(-1 -1)':'translate(0 1600)'}">
      <rect x="150" y="-120" width="700" height="328" stroke="#111" stroke-width="4" fill="white"/>
      <g transform="translate(70 0)">${lines}</g>${extra}
    </g></svg>`)
  return Promise.all([0,1].map(async i=>({position:i+5,width:800,height:1600,blank:false,
    image:await sharp(svg).extract({left:0,top:i*1600,width:800,height:1600}).png().toBuffer()})))
}

test('a caption cropped by one page margin can reunite a row of cut letters inside its original frame',async()=>{
  for(const flip of [false,true]){
    const [a,b]=await caption(flip)
    const seam=await inspectSeam(a,b,true)
    assert.ok(seam?.target)
    assert.equal(seam.ref.owner,flip?5:6)
    assert.deepEqual((await inspectSeam(a,b))?.target,seam.target)
    // Ordinary single-page lettering must still reject an open margin.
    assert.deepEqual(balloons(seam.data,800,seam.depth*2),[])
    const before=Buffer.concat(await Promise.all([pagePixels(a.image),pagePixels(b.image)]))
    assert.ok(await alignSeam(a,b,seam))
    for(const p of [a,b])assert.equal(await clippedDialogue({...p,seams:[seam.ref]},p.image),false)
    const after=Buffer.concat(await Promise.all([pagePixels(a.image),pagePixels(b.image)]))
    const room=seam.target.room
    let moved=0
    for(let y=0;y<3200;y++){
      const offset=y*800*4
      if(before.subarray(offset,offset+3200).equals(after.subarray(offset,offset+3200)))continue
      assert.ok(y>=1600-seam.depth+room.y&&y<1600-seam.depth+room.y+room.height)
      for(let x=0;x<800;x++){
        const i=offset+x*4
        if(before.readUInt32LE(i)===after.readUInt32LE(i))continue
        assert.ok(x>=room.x&&x<room.x+room.width)
        if(after[i]<170){assert.ok(flip?y<1596:y>=1604);moved++}
      }
    }
    assert.ok(moved>250)
  }
})

test('incomplete frames, ornaments and unrelated lines cannot be moved on open paper',async()=>{
  const dots=Array.from({length:10},(_,i)=>`<circle cx="${330+i*32}" cy="0" r="10"/>`).join('')
  const rings=`<g fill="none" stroke="black" stroke-width="4">${dots}</g>`
  const hatch=Array.from({length:10},(_,i)=>`<path d="M${330+i*32} 13 l10 -26" stroke="black" stroke-width="4"/>`).join('')
  for(const [extra,lines] of [
    ['<rect x="375" y="-122" width="8" height="4" fill="#f3cba1"/>'],
    ['<rect x="148" y="60" width="4" height="7" fill="#f3cba1"/>'],
    ['<rect x="620" y="206" width="20" height="4" fill="#f3cba1"/>'],
    ['<rect x="790" y="60" width="10" height="7"/>'],
    [dots,''],[hatch,''],[dots,line(35,true)],[rings,''],
    ['',line(-18,true)+line(18,true)]
  ]){
    const [a,b]=await caption(false,extra,lines)
    const seam=await inspectSeam(a,b,true)
    assert.equal(seam?.target,undefined)
    if(seam)assert.equal(await alignSeam(a,b,seam),false)
  }
})

async function tintedPair(flip=false,extra='',text=line(-30)+line(4,true)+line(38,true)+line(72)){
  const svg=Buffer.from(`<svg width="800" height="3200"><rect width="800" height="3200" fill="#77695e"/>
    <g transform="translate(0 1600) scale(1 ${flip?-1:1})">
      <ellipse cx="400" cy="24" rx="182" ry="244" fill="#fae9d3" stroke="black" stroke-width="5"/>
      ${text.replaceAll('#111','#665528')}${extra}
    </g></svg>`)
  return Promise.all([0,1].map(async i=>({position:i+3,width:800,height:1600,blank:false,
    image:await sharp(svg).extract({left:0,top:i*1600,width:800,height:1600}).png().toBuffer()})))
}

test('a clipped paragraph on uniform tinted paper stays inside its outline with its original colour',async()=>{
  for(const flip of [false,true]){
    const [a,b]=await tintedPair(flip)
    const before=Buffer.concat(await Promise.all([pagePixels(a.image),pagePixels(b.image)]))
    const seam=await inspectSeam(a,b)
    assert.ok(seam?.target)
    assert.equal(seam.ref.owner,flip?3:4)
    assert.deepEqual(seam.target.paper,[250,233,211,255])
    assert.ok(await alignSeam(a,b,seam))
    const after=Buffer.concat(await Promise.all([pagePixels(a.image),pagePixels(b.image)]))
    for(const p of [a,b])assert.equal(await clippedDialogue({...p,seams:[seam.ref]},p.image),false)
    const {x,y,width,height}=seam.target.room
    const top=1600-seam.depth+y
    let moved=0
    for(let i=0;i<after.length;i+=4){
      if(before.readUInt32LE(i)===after.readUInt32LE(i))continue
      const row=Math.floor(i/3200),col=(i/4)%800
      assert.ok(row>=top&&row<top+height&&col>=x&&col<x+width)
      assert.ok(after[i]<=250&&after[i+2]<=211)
      if(after[i]<165){assert.ok(flip?row<1596:row>=1604);moved++}
    }
    assert.ok(moved>250)
  }
})

test('tinted art, an open outline or unconnected lines are never moved as a split balloon',async()=>{
  for(const [extra,text] of [
    ['<rect x="245" y="110" width="310" height="9" fill="#ead0a4"/>'],
    ['<rect x="210" y="-6" width="22" height="12" fill="#77695e"/>'],
    ['<rect x="398" y="-224" width="9" height="10" fill="#77695e"/>'],
    ['',line(-25,true)+line(25,true)],
    ['',line(5,true)]
  ]){
    const [a,b]=await tintedPair(false,extra,text)
    const seam=await inspectSeam(a,b,true)
    assert.equal(seam?.target,undefined)
    if(seam)assert.equal(await alignSeam(a,b,seam),false)
  }
})
