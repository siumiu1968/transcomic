import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import { pagePixels } from './balloons.js'
import { seamPaper } from './seam-paper.js'
import { inspectSeam } from './strip-seam.js'

// Fixed vector letters with a separate final period below the cut.
const glyphs='M0 13L10 -13L20 13M4 4H16 M30 13V-13H40Q54 -7 40 0Q54 13 40 13Z '+
  'M75 -8Q53 -24 53 0T75 8 M85 13V-13H95Q116 0 95 13Z'
async function pages(extra='',paper='#f8eced',ink='#231e20'){
  const svg=Buffer.from(`<svg width="800" height="3056">
    <defs><radialGradient id="pink"><stop offset=".9" stop-color="${paper}"/><stop offset="1" stop-color="#c69e9e"/></radialGradient></defs>
    <rect width="800" height="3056" fill="#c69e9e"/>
    <g transform="translate(0 1528)"><ellipse cx="400" cy="0" rx="159" ry="193" fill="url(#pink)"/>
    <g transform="translate(275 2) scale(1.045 1.5)" stroke="${ink}" stroke-width="4" fill="none">
    <path d="${glyphs}"/><path transform="translate(118 0)" d="${glyphs}"/></g>
    <circle cx="521" cy="20" r="4" fill="${ink}"/>${extra}</g></svg>`)
  return Promise.all([0,1].map(async i=>({position:i+1,width:800,height:1528,blank:false,
    image:await sharp(svg).extract({left:0,top:1528*i,width:800,height:1528}).png().toBuffer()})))
}

test('a verified soft pink crossing replaces the full line and its period once, on the specified side',async()=>{
  const [a,b]=await pages()
  const seam=await inspectSeam(a,b)
  assert.ok(seam?.ref.cut?.length&&!seam.target)
  const before=Buffer.concat(await Promise.all([pagePixels(a.image),pagePixels(b.image)]))
  for(const owner of [1,2]){
    const result=await seamPaper(a,b,owner,'請等一下！')
    assert.ok(result)
    const after=Buffer.concat(await Promise.all(result.map(pagePixels)))
    assert.equal(after.length,before.length)
    let min=800,max=0,count=0
    for(let y=-1528;y<1528;y++)for(let x=0;x<800;x++){
      const i=((1528+y)*800+x)*4
      if(Math.abs(y)>92||Math.abs(x-400)>(Math.abs(y)>44?96:136)){
        if(before.readUInt32LE(i)!==after.readUInt32LE(i))assert.fail('changed artwork outside verified area')
      }else if(after[i+1]<200){
        assert.ok(owner===1?y< -12:y>12)
        min=Math.min(min,x);max=Math.max(max,x);count++
      }
    }
    assert.ok(count>200&&Math.abs(min+max-800)<5)
    assert.deepEqual([...after.subarray((1548*800+521)*4,(1548*800+521)*4+4)],[248,236,237,255])
  }
})

test('only dark warm brown ink can exceed the neutral colour range',async()=>{
  const [a,b]=await pages('',undefined,'#99594f')
  const result=await seamPaper(a,b,2,'請等一下！')
  assert.ok(result)
  const lower=await pagePixels(result[1])
  let brown=0
  for(let i=0;i<92*800*4;i+=4)
    if(Math.abs(lower[i]-153)<6&&Math.abs(lower[i+1]-89)<6&&Math.abs(lower[i+2]-79)<6)brown++
  assert.ok(brown>200)
  for(const ink of ['#4f5999','#59994f','#a5594f']){
    const [x,y]=await pages('',undefined,ink)
    assert.equal(await seamPaper(x,y,2,'測試'),undefined,ink)
  }
})

test('uncertain background, other lettering and changed geometry leave both pages untouched',async()=>{
  for(const extra of ['<circle cx="400" cy="68" r="3"/>','<rect x="265" y="0" width="6" height="1"/>',
    '<rect x="300" y="-80" width="90" height="10" fill="#dee5e6"/>',
    '<path d="M340 0H461" stroke="#c43430" stroke-width="4"/>']){
    const [a,b]=await pages(extra)
    assert.equal(await seamPaper(a,b,2,'測試'),undefined,extra)
  }
  const [a,b]=await pages()
  const [,white]=await pages('','#fff')
  for(const text of ['','上緣・測試','測試\n重複','佢哋','字'.repeat(80)])
    assert.equal(await seamPaper(a,b,2,text),undefined,text)
  const seam=await inspectSeam(a,b)
  assert.ok(seam?.ref.cut)
  for(const changed of [white,{...b,position:4},{...b,width:810},{...b,adjusted:true},{...b,image:Buffer.from('x')},
    {...b,seams:[{...seam.ref,cut:seam.ref.cut.slice(1)}]},{...b,seams:[{...seam.ref,owner:2}]}])
    assert.equal(await seamPaper(a,changed,1,'測試'),undefined)
  assert.equal(await seamPaper(a,b,3,'測試'),undefined)
})
