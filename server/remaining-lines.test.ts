import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import type { DirectPage, StoryContext } from './gpt-direct.js'
import { remainingLines } from './remaining-lines.js'

async function fixture(upper=false){
  const image=await sharp({create:{width:90,height:160,channels:3,background:'white'}}).jpeg().toBuffer()
  const position=upper?7:8,joined=Buffer.from('joined')
  const page:DirectPage={position,image,width:90,height:160,blank:false,
    remainderProof:{before:Buffer.from('full-original'),after:joined},seams:[{
    upper:7,lower:8,owner:upper?8:7,image:Buffer.from('original'),fixed:true,
    published:{version:'saved',image:Buffer.from('protected'),lines:['下方・不可以！']},
  }]}
  const context:StoryContext={number:5,position,terms:[['Aria','亞里亞']],story:{summary:'',terms:[],chapters:[]},
    edges:[{image:Buffer.from('reference'),side:upper?'previous':'next'}],model:'gpt-5.4-mini'}
  const answer={position,seam:'supplement',supplementLine:upper?2:1,certain:true,complete:true,
    visible:[upper?'否則就來不及了。':'除非他趕到，'],
    lines:upper?['右中・亞里亞！','下緣・除非他趕到，']:['上緣・否則就來不及了。','右中・亞里亞！'],
    names:[{source:'Aria',choice:'亞里亞'}]}
  const calls:string[]=[]
  const run=(change:object={})=>remainingLines(page,joined,context,'fixture',async(_url,init)=>{
    calls.push(String(init?.body))
    return Response.json({status:'completed',usage:{input_tokens:52,output_tokens:13},
      output:[{content:[{type:'output_text',text:JSON.stringify({pages:[{...answer,...change}]})}]}]})
  })
  return {page,calls,run,answer}
}

for(const above of [false,true])test('missing clause on the '+(above?'upper':'lower')+' strip keeps the finished neighbor read-only',async()=>{
  const {page,run,calls,answer}=await fixture(above)
  // The saved script is complete, but the printed balloon contains only part.
  page.seams![0].published!.lines=['上方・除非他趕到，否則就來不及了。']
  const before=JSON.stringify(page)
  const {inputTokens,outputTokens,pages}=await run()
  assert.deepEqual([inputTokens,outputTokens,calls.length],[52,13,1])
  assert.deepEqual(pages,[{position:page.position,kind:'letter',lines:answer.lines,effects:[],journal:[],
    previousCut:above?'none':'continuation',nextCut:above?'continuation':'none'}])
  assert.equal(JSON.stringify(page),before)
  const body=JSON.parse(calls[0])
  assert.equal(body.model,'gpt-5.4-mini')
  assert.deepEqual(body.text.format.schema.properties.pages.items.properties.position.enum,[page.position])
  const images=body.input[0].content.filter((v:{type:string})=>v.type==='input_image')
  assert.equal(images.length,4)
  for(const [i,label] of ['full-original','joined','reference'].entries())
    assert.ok(images[i+1].image_url.endsWith(Buffer.from(label).toString('base64')))
  assert.match(body.instructions,above?/LOWER half of joined is protected.*下緣/:/UPPER half of joined is protected.*上緣/)
  assert.match(body.instructions,/1-based index/)
  assert.match(body.instructions,/actually printed in the shared balloon/)
  assert.match(body.instructions,/Never use vernacular Cantonese/)
  const duplicate=above?'下緣・除非他趕到，否則就來不及了。':'上緣・除非他趕到，否則就來不及了。'
  assert.equal((await run({lines:[duplicate],supplementLine:1,names:[]})).pages[0].kind,'unclear')
  assert.equal((await run({supplementLine:above?1:2})).pages[0].kind,'unclear')
})

test('already covered seam keeps only the independent reply and accepts a blank saved script',async()=>{
  const {page,run}=await fixture()
  page.seams![0].published!.lines=[]
  const {pages}=await run({seam:'covered',supplementLine:0,lines:['右中・亞里亞！']})
  assert.equal(pages[0].kind,'letter')
  assert.deepEqual(pages[0].lines,['右中・亞里亞！'])
})

test('unverified supplements, duplicated text and a conflicting spelling never produce a draft',async()=>{
  const {run}=await fixture()
  for(const change of [
    {complete:false},{certain:false},{seam:'unclear'},{position:7},{visible:[]},{lines:[]},{lines:[null]},
    {supplementLine:0},{supplementLine:2},{seam:'covered'},{lines:['上緣・亞莉！'],names:[{source:'Aria',choice:'亞莉'}]},
    ...['下緣・我知道了！','上緣・我冇去。','上緣・不可以…','上緣・除非他趕到！','上緣・除非他趕到，否則就來不及了！','上緣・亞里亞？',
      '上緣・去・吧','上緣・Go!','上緣・<原文>','上緣・謝謝\n你','別去'].map(line=>({lines:[line,'右中・亞里亞！']})),
  ]){
    const result=await run(change)
    assert.deepEqual(result,{inputTokens:52,outputTokens:13,pages:[{position:8,kind:'unclear',lines:[],effects:[]}]},JSON.stringify(change))
  }
})

test('absent or inconsistent published evidence does not trigger a model request',async()=>{
  const {page,run,calls}=await fixture()
  const edge=page.seams![0]
  for(const seams of [[],[edge,edge],[{...edge,fixed:false}],[{...edge,owner:page.position}],[{...edge,published:undefined}]]){
    page.seams=seams
    assert.equal((await run()).pages[0].kind,'unclear')
  }
  page.seams=[edge]
  for(const proof of [undefined,{before:Buffer.alloc(0),after:Buffer.from('joined')},{before:Buffer.from('full-original'),after:Buffer.from('stale')}]){
    page.remainderProof=proof
    assert.equal((await run()).pages[0].kind,'unclear')
  }
  assert.deepEqual(calls,[])
})
