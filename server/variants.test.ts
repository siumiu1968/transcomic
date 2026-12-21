import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { editionTerms } from './glossary.js'
import { versionOf,convert,validLanguage,notesOf } from './variants.js'
import type { PageRow, TranslationResult } from './types.js'

const box={x:10,y:20,width:150,height:60}
const result:TranslationResult={regions:[{id:1,bubble:box,safe:box,source:'I cannot wait long.',translation:'我等不了太久。',kind:'speech'}],
  notes:[{source:'STEP',translation:'腳步聲',position:'左側'}]}

test('Chinese script conversion is local, including glosses, without modifying the shared master',async()=>{
  const simplified=await convert(result,'zh-Hans','Comic',async()=>{throw new Error('no model expected')})
  assert.equal(simplified.notes?.[0].translation,'脚步声')
  assert.equal(result.notes?.[0].translation,'腳步聲')
  assert.deepEqual(simplified.regions[0].safe,box)
  assert.deepEqual(notesOf(JSON.stringify(result)),result.notes)
  assert.deepEqual(notesOf('invalid'),[])
})

test('Japanese and Korean versions reject the wrong language and missing IDs',async()=>{
  assert.equal(validLanguage('en'),false)
  assert.equal(validLanguage('../ko'),false)
  assert.equal(validLanguage('zh-Hans'),true)
  await assert.rejects(convert(result,'ko','Comic',async()=>['待って','足音']))
  await assert.rejects(convert(result,'ja','Comic',async()=>['足音']))
  for(const [lang,lines] of [['ja',['長くは待てない。','足音']],['ko',['오래 기다릴 수 없어.','발소리']]] as const) {
    const out=await convert(result,lang,'Comic',async data=>{
      assert.equal(data.language,lang)
      assert.equal(data.lines.length,2)
      return [...lines]
    })
    assert.equal(out.regions[0].translation,lines[0])
    assert.equal(out.notes?.[0].translation,lines[1])
  }
})

test('a transient empty result can recover once, without accepting missing or wrong-language lines',async()=>{
  let calls=0
  const ja=await convert(result,'ja','Comic',async()=>++calls===1?undefined:['待てない。','足音'])
  assert.equal(ja.regions[0].translation,'待てない。')
  assert.equal(calls,2)
  await assert.rejects(convert(result,'ja','Comic',async()=>undefined))
})

test('short Japanese kanji labels can include ellipses, but prose must contain kana',async()=>{
  const label=structuredClone(result)
  label.regions[0].source='...GOD.'
  const ja=await convert(label,'ja','Comic',async()=>['……神。','足音'])
  assert.equal(ja.regions[0].translation,'……神。')
  await assert.rejects(convert(result,'ja','Comic',async d=>d.lines.map(()=>'我真的沒有辦法一直等下去。')))
})

test('variant keys invalidate when the source edition or shared translation changes',()=>{
  const page={source_url:'https://example.com/1.webp?token=first',width:900,height:1000,original_path:'1.webp',translation_json:'{"regions":[]}'} as PageRow
  assert.equal(versionOf(page),versionOf({...page,source_url:'https://example.com/1.webp?token=second'}))
  assert.notEqual(versionOf(page),versionOf({...page,translation_json:JSON.stringify(result)}))
  assert.notEqual(versionOf(page),versionOf({...page,source_url:'https://example.com/2.webp'}))
})

test('editorial glossaries constrain only matching editions and languages',async t=>{
  const root=await mkdtemp(join(tmpdir(),'tc-dictionary-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  await mkdir(join(root,'glossaries'))
  await writeFile(join(root,'glossaries','a.json'),JSON.stringify({ja:{STEP:'足音'},ko:{STEP:'발소리'}}))
  assert.deepEqual(await editionTerms(root,'b'),{})
  assert.deepEqual(await editionTerms(root,'../a'),{})
  const terms=await editionTerms(root,'a')
  assert.equal(terms.ko?.[0].translation,'발소리')
  let requests=0
  const out=await convert(result,'ja','Comic',async data=>{
    assert.deepEqual(data.terms,[['STEP','足音']])
    requests++
    return data.lines.length===1?['足音']:['待てない。','ステップ']
  },terms.ja)
  assert.equal(out.notes?.[0].translation,'足音')
  assert.equal(requests,2)
  await assert.rejects(convert(result,'ja','Comic',async data=>data.lines.map(()=>'テスト'),terms.ja))
})
