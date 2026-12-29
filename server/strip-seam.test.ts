import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import { pagePixels, sideRoom } from './balloons.js'
import { alignSeam, clippedDialogue, inspectSeam } from './strip-seam.js'

// Vector glyphs keep the same baseline and stroke crossings on every OS.
const glyphs='M0 13L10 -13L20 13M4 4H16 M30 13V-13H40Q54 -7 40 0Q54 13 40 13Z '+
  'M75 -8Q53 -24 53 0T75 8 M85 13V-13H95Q116 0 95 13Z'
const line=(y:number,wide=false)=>`<g transform="translate(${wide?290:347} ${y}) scale(1 .78)"
  stroke="#111" stroke-width="4" fill="none"><path d="${glyphs}"/>
  ${wide?'<path transform="translate(118 0)" d="'+glyphs+'"/>':''}</g>`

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
