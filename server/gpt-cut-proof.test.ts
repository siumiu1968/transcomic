import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import type { DirectPage, StoryContext } from './gpt-direct.js'
import { joinedCut, proofread, translatePanels } from './gpt-lettering.js'
import type { Seam } from './strip-seam.js'

async function fixture(){
  const width=320,height=520
  const image=await sharp({create:{width,height,channels:3,background:'#fff'}}).jpeg().toBuffer()
  const edge:Seam={image,upper:6,lower:7,cut:[2,3,40,12]}
  const previous:Seam={image,upper:5,lower:6,owner:5,fixed:true,reviewOnly:true,
    published:{version:'protected-version',lines:['下方・快走！'],image}}
  const pages:DirectPage[]=[6,7].map(position=>({position,image,width,height,blank:false,seams:[edge]}))
  const context:StoryContext={story:{summary:'',terms:[],chapters:[]},terms:[],number:1,
    edges:[{side:'previous',joined:true,image},{side:'next',joined:true,image}]}
  return {pages,context,edge,previous}
}

function row(position:number,...lines:string[]){
  return {position,kind:lines.length?'letter':'art',lines,effects:[],decisions:[],seam:'none'}
}

function mock<T extends {position:number}>(draft:{pages:T[];crossing?:{place:string;translation:string}},reject?:number){
  const requests:string[]=[]
  const request:typeof fetch=async(_,init)=>{
    requests.push(String(init?.body))
    const result=requests.length===1?draft:{pages:draft.pages.map(({position})=>({position,complete:position!==reject,changes:[]}))}
    return Response.json({status:'completed',output:[{content:[{type:'output_text',text:JSON.stringify(result)}]}]})
  }
  return {request,requests}
}

function inspect(raw:string){
  const {instructions,text,input}=JSON.parse(raw)
  const labels=input[0].content.flatMap((item:{type:string;text:string})=>item.type==='input_text'?[JSON.parse(item.text)]:[])
  return {instructions,schema:text.format.schema.properties,labels}
}

test('draft and proof separate the inner cut from outer references and unfinished speech',async()=>{
  const {pages,context}=await fixture()
  const {request,requests}=mock({pages:[row(6,'上方・他回來了。'),row(7,'下方・我想……')],
    crossing:{place:'upper',translation:'而且不只孩子。'}})
  const draft=await translatePanels(pages,context,'fixture',request,true)
  const proof=await proofread(pages,draft.pages,context,'fixture',request)
  assert.deepEqual(proof.pages.map(p=>[p.kind,p.lines,p.previousCut,p.nextCut]),[
    ['letter',['上方・他回來了。','下緣・而且不只孩子。'],'none','owner'],
    ['letter',['下方・我想……'],'continuation','none'],
  ])
  assert.equal(requests.length,2)
  assert.ok(inspect(requests[0]).schema.crossing)
  for(const raw of requests){
    const {schema,labels,instructions}=inspect(raw)
    assert.deepEqual(schema.pages.items.properties.position.enum,[6,7])
    assert.deepEqual(labels[1].joinedOriginal,{upper:6,lower:7,boundary:520,width:320,height:1040})
    assert.deepEqual(labels.slice(-2),[
      {referenceOnly:'previous',targetPosition:6,neighborPosition:5,joined:true},
      {referenceOnly:'next',targetPosition:7,neighborPosition:8,joined:true},
    ])
    assert.match(instructions,/unfinished clause/)
  }
})

test('decoration and punctuation stay untouched only if the joint proof confirms both halves',async()=>{
  const {pages,context}=await fixture()
  for(const reject of [undefined,6,7]){
    const {request,requests}=mock({pages:[row(6),row(7,'下方・不行！')],crossing:{place:'decoration',translation:''}},reject)
    const draft=await translatePanels(pages,context,'fixture',request,true)
    const proof=await proofread(pages,draft.pages,context,'fixture',request)
    assert.deepEqual(proof.pages.map(p=>p.kind),reject?['unclear','unclear']:['art','letter'])
    assert.deepEqual(proof.pages.map(p=>p.lines),[[],['下方・不行！']])
    for(const raw of requests){
      assert.match(inspect(raw).instructions,/nonverbal breath/)
      assert.match(inspect(raw).instructions,/meaningful interjection/)
    }
  }
})

test('a protected previous translation and an original next join never become requested pages',async()=>{
  const {pages,context,previous}=await fixture()
  const single=[{...pages[0],seams:[previous]}]
  context.edges=context.edges?.slice(1)
  for(const reject of [undefined,6]){
    const {request,requests}=mock({pages:[{...row(6),previousCut:'none',nextCut:'none'}]},reject)
    const draft=await translatePanels(single,context,'fixture',request,true)
    const proof=await proofread(single,draft.pages,context,'fixture',request)
    assert.deepEqual(proof.pages.map(p=>[p.position,p.kind,p.lines]),[[6,reject?'unclear':'art',[]]])
    for(const raw of requests){
      const {schema,labels}=inspect(raw)
      assert.deepEqual(schema.pages.items.properties.position.enum,[6])
      assert.equal(schema.crossing,undefined)
      assert.deepEqual(labels.at(-2),{publishedEdge:5,checkedLines:['下方・快走！']})
      assert.deepEqual(labels.at(-1),{referenceOnly:'next',targetPosition:6,neighborPosition:7,joined:true})
      assert.doesNotMatch(raw,/protected-version/)
    }
  }
})

test('a different fixed boundary keeps its own roles and cannot claim the inner crossing',async()=>{
  const {pages,context,previous,edge}=await fixture()
  pages[0].seams=[previous,edge]
  context.edges=context.edges?.slice(1)
  const {request,requests}=mock({pages:[
    {...row(6,'下緣・出發吧！'),previousCut:'none',nextCut:'owner'},
    {...row(7),previousCut:'continuation',nextCut:'none'},
  ]})
  const draft=await translatePanels(pages,context,'fixture',request,true)
  assert.deepEqual(draft.pages.map(p=>[p.previousCut,p.nextCut]),[['none','owner'],['continuation','none']])
  const {schema,labels}=inspect(requests[0])
  assert.ok(labels[1].joinedOriginal)
  assert.equal(schema.crossing,undefined)
  assert.ok(schema.pages.items.properties.previousCut)
  for(const guard of [{fixed:true},{published:previous.published},{aligned:true},{clean:true},{reviewOnly:true}]){
    assert.equal(joinedCut([{...pages[0],seams:[{...edge,...guard}]},pages[1]]),undefined)
  }
})
