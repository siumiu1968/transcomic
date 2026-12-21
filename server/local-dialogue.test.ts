import assert from 'node:assert/strict'
import test from 'node:test'
import { localCandidates, localDialogue } from './local-dialogue.js'
import type { TranslationContext } from './translator.js'

const hint=(text:string,confidence=98)=>({text,box:{x:50,y:60,width:140,height:60},confidence})
const context:TranslationContext={seriesTitle:'Harbour',synopsis:'Never include this synopsis.',previousRegions:[],seriesMemory:[
  {category:'character',source:'Liz',translation:'莉絲',source_key:'liz',series_hid:'ab',created_at:'',note:''},
  {category:'character',source:'Davy',translation:'大衞',source_key:'davy',series_hid:'ab',created_at:'',note:''},
]}
const answer=(translations:unknown,reason='stop')=>Response.json({model:'qwen3:8b',done:true,done_reason:reason,message:{content:JSON.stringify({translations})}})
test('local text route only sends compact text to loopback, with matching terminology and no credentials',async()=>{
  let n=0
  const translated=await localDialogue([hint('Liz, wait!'),hint('I cannot go...')],context,async(url,init)=>{
    n++
    assert.equal(url,'http://127.0.0.1:11434/api/chat')
    const body=JSON.parse(String(init?.body))
    assert.equal(body.think,false)
    assert.equal(init?.redirect,'error')
    assert.equal(new Headers(init?.headers).has('Authorization'),false)
    assert.match(String(init?.body),/莉絲/u)
    assert.doesNotMatch(String(init?.body),/Davy|synopsis|data:image|api.key/iu)
    return answer(['莉絲，等等！','我不能走...'])
  })
  assert.equal(n,1)
  assert.deepEqual(translated,['莉絲，等等！','我不能走……'])
})
test('low confidence, logos, no detections and ambiguous OCR are never treated as completed translations',async()=>{
  let calls=0
  for(const anchors of [[],[hint('Harbour')],[hint('Harbour Harbour')],[hint('ABCD',57)],[hint('翅')],[hint('NNT')],[hint('BY TRANSLATION TEAM')],[hint('STOMP!!')]]) {
    assert.equal(localCandidates(anchors,'Harbour'),false)
    await localDialogue(anchors,context,async()=>{calls++;return answer([])})
  }
  assert.equal(calls,0)
})
test('missing, untranslated, repeated, contradicted, misnamed or cut-off text needs a vision pass',async()=>{
  for (const texts of [[],['我會來的。'],['我一定會赴約。','莉絲！'],['I cannot go.','莉絲！'],['我不能去。','小麗！'],['我不能去。','莉絲 take it'],['莉絲不能去。','莉絲不能去。']]) {
    assert.equal(await localDialogue([hint("I can't go."),hint('Liz!')],context,async()=>answer(texts)),undefined)
  }
  assert.equal(await localDialogue([hint('Hello!')],context,async()=>answer(['你好！'],'length')),undefined)
  assert.equal(await localDialogue([hint('Hello!')],context,async()=>{throw Error('offline')}),undefined)
})
