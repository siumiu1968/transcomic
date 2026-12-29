import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import { reviewSpread, type DirectPage } from './gpt-direct.js'

const context={number:1,terms:[],story:{summary:'',terms:[],chapters:[]}}
const script=[['右方・才能回到家裏。']]
async function fixture(position=2){
  const width=360,height=780,owner=3-position
  const [image,before,after]=await Promise.all(['white','pink','grey'].map(background=>
    sharp({create:{width,height,channels:3,background}}).jpeg().toBuffer()))
  const published={version:'locked-version',image,lines:['下方・只有明天']}
  const edge={image,upper:1,lower:2,fixed:true,clean:true,owner,published}
  const page:DirectPage={position,width,height,image,blank:false,seams:[edge],remainderProof:{before,after}}
  return {page,edge,before,after}
}

test('a remainder review checks the visible sentence across both strips but reports only the requested side',async()=>{
  for(const position of [1,2]){
    const {page,edge,before,after}=await fixture(position)
    const report=position===1?{kind:'pass',problem:''}:{kind:'missing',problem:'仍缺少句末。'}
    const send:typeof fetch=async(_,init)=>{
      const {input,instructions,text:{format:{name,schema}}}=JSON.parse(String(init?.body))
      assert.equal(name,'review_spread')
      assert.deepEqual(schema.properties.pages.items.properties.position.enum,[position])
      assert.match(instructions,/complete original meaning exactly once/)
      assert.match(instructions,/split character/)
      assert.match(instructions,/independent short balloon/)
      assert.doesNotMatch(instructions,/intentionally empty|blank half|matching published crop for the full translation/)
      const parts=input[0].content
      assert.equal(parts.length,7)
      assert.deepEqual(JSON.parse(parts[1].text).script,[{at:'右方',text:'才能回到家裏。'}])
      assert.deepEqual(JSON.parse(parts[4].text).joinedProof,
        {upper:1,lower:2,owner:edge.owner,checkedLines:[{at:'下方',text:'只有明天'}]})
      assert.doesNotMatch(JSON.stringify(input),/locked-version/)
      assert.ok(parts[5].image_url.endsWith(before.toString('base64')))
      assert.ok(parts[6].image_url.endsWith(after.toString('base64')))
      const pages=[{position,...report,line:0,bounds:[]}]
      return Response.json({status:'completed',output:[{content:[{type:'output_text',text:JSON.stringify({pages})}]}]})
    }
    const result=await reviewSpread([page],[page.image],context,'fixture',send,script)
    assert.equal(result.pages[0].kind,report.kind)
    assert.equal(result.pages[0].problem,report.problem)
  }
})

test('ambiguous evidence, invalid target scripts and conflicting continuation modes fail before review',async()=>{
  const {page,edge,after}=await fixture()
  let calls=0
  const send:typeof fetch=async()=>{calls++;throw Error('unexpected request')}
  const reject=(pages:DirectPage[],lines?:string[][],previous?:{image:Buffer;problem:string})=>
    assert.rejects(reviewSpread(pages,pages.map(p=>p.image),context,'fixture',send,lines,previous),/校對資料不符/)
  for(const lines of [undefined,[[]],[['上方・…！']],[['上方・BACK']],[['上方・佢走咗。']],[['上方・他还没回来。']],[...script,...script]])
    await reject([page],lines)
  for(const invalid of [{owner:2},{owner:3},{upper:0,owner:0},{lower:3},{published:undefined},{fixed:false},{clean:false},{aligned:true},
    {published:{...edge.published,version:''}}])
    await reject([{...page,seams:[{...edge,...invalid}]}],script)
  await reject([{...page,adjusted:true}],script)
  await reject([{...page,seams:[edge,edge]}],script)
  await reject([{...page,remainderProof:{before:Buffer.alloc(0),after}}],script)
  await reject([page],script,{image:page.image,problem:'舊報告'})
  await reject([{...page,continuationProof:page.remainderProof}],[[]])
  await reject([{...page,remainderProof:undefined,continuationProof:page.remainderProof}],script)
  const other={...page,position:1,remainderProof:undefined}
  await reject([page,other],script)
  await reject([other,page],script)
  assert.equal(calls,0)
})
