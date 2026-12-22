/// <reference types="node" />
import assert from 'node:assert/strict'
import test from 'node:test'
import type {Book,Chapter} from './types'
import {existingTranslations,translationPlan,translationScope,translationSelection} from './translationSources'

const row=(id:number,number:number,group:string,premiumPages=0):Chapter=>({
  series_hid:'book',id,number,group,name:'',language:'en',volume:1,page_count:3,
  translated_pages:premiumPages,premiumPages,status:premiumPages===3?'completed':'ready',updated_at:'',
})
const a1=row(11,1,'A'),a2=row(21,2,'A'),a3=row(31,3,'A')
const b1=row(12,1,'B',3),b2=row(22,2,'B',2),special=row(13,1.1,'C',3)
const book={series:{hid:'book'},editions:[a3,b2,a2,special,b1,a1],chapters:[a3,a2,special,b1],complete:true} as Book
const ids=(rows:Chapter[])=>rows.map(c=>c.id)

test('prompt only for complete versions of this exact chapter and title',()=>{
  const other={...b1,series_hid:'other',id:14}
  const noPages={...row(15,1,'D'),page_count:0}
  const catalogue={...book,editions:[other,noPages,...book.editions!]}
  assert.deepEqual(ids(existingTranslations(catalogue,[a1,a2])),[12])
  assert.deepEqual(existingTranslations(catalogue,[other]),[])
  assert.deepEqual(existingTranslations(catalogue,[b1]),[])
  assert.deepEqual(existingTranslations(catalogue,[a2]),[])
  assert.deepEqual(existingTranslations(catalogue,[row(16,1.1,'D')]),[special])
  assert.deepEqual(existingTranslations(undefined,[a1]),[])
})

test('single translation picks a release by ID and marks the existing translation',()=>{
  const plan=translationPlan(book,[a1],false,undefined)
  assert.equal(plan.value,'11')
  assert.deepEqual(plan.options.map(o=>o.label),['A','B · 已譯'])
  assert.deepEqual(ids(plan.existing),[12])
  const ready=translationPlan(book,[a1],false,'12')
  assert.deepEqual(ids(ready.chapters),[12])
  assert.deepEqual(ready.existing,[])
  assert.deepEqual(translationPlan(book,[a1],false,'13').chapters,[])
  assert.deepEqual(translationPlan(undefined,[a1],false,'12').chapters,[])
})

test('different editions from one group retain their exact ID and unlabelled rows remain usable',()=>{
  const release={...a1,id:17,name:'Revised'}
  const unknown=row(18,1,'')
  const mixed={...book,editions:[a1,release,unknown]}
  const plan=translationPlan(mixed,[release],false,undefined)
  assert.equal(plan.value,'17')
  assert.deepEqual(plan.options.map(o=>o.label),['未標示來源','A · Revised','A · #11'])
  assert.deepEqual(ids(translationPlan(mixed,[release],false,'18').chapters),[18])
  assert.deepEqual(ids(translationPlan(undefined,[release],false,undefined).chapters),[17])
})

test('batch preserves handpicked releases and disables a group with missing chapters',()=>{
  const plan=translationPlan(book,[a3,b2],false,undefined)
  assert.equal(plan.value,'')
  assert.deepEqual(ids(plan.chapters),[31,22])
  assert.equal(plan.options.find(o=>o.value==='B')?.disabled,true)
  assert.deepEqual(translationPlan(book,[a3,b2],false,'B').chapters,[])
  assert.deepEqual(ids(translationPlan(book,[a3,b2],false,'A').chapters),[31,21])
  assert.deepEqual(ids(translationPlan(book,[a2,a1],false,'B').chapters),[22,12])
})

test('skip excludes only untranslated duplicates and counts each chapter number once',()=>{
  const updated={...book,editions:[...book.editions!,row(19,1,'D',3)]}
  const plan=translationPlan(updated,[a1,b1,a2],false,undefined)
  assert.deepEqual(ids(plan.existing),[12,19])
  assert.equal(plan.skipped.size,1)
  assert.deepEqual(ids(translationSelection(plan,true)),[12,21])
  assert.deepEqual(ids(translationSelection(plan,false)),[11,12,21])
  assert.deepEqual(translationSelection(translationPlan(updated,[a1],false,undefined),true),[])
})

test('whole book and filtered batch submit exactly the IDs confirmed in the dialog',()=>{
  const all=translationPlan(book,book.chapters,true,undefined)
  assert.deepEqual(translationScope(book,true,all.value,all.chapters),{wholeSeries:'book',chapterIds:[31,21,13,12]})
  const group=translationPlan(book,book.chapters,true,'A')
  assert.deepEqual(translationScope(book,true,group.value,group.chapters),{wholeSeries:undefined,chapterIds:[31,21,11]})
  const pending=translationSelection(group,true)
  assert.deepEqual(translationScope(book,true,group.value,pending),{wholeSeries:undefined,chapterIds:[31,21]})
  assert.equal(translationScope(book,true,'',pending).wholeSeries,undefined)
  assert.equal(translationScope(book,false,'',book.chapters).wholeSeries,undefined)
  assert.equal(translationScope({...book,complete:false},true,'',book.chapters).wholeSeries,undefined)
})
