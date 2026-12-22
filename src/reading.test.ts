import test from 'node:test'
import assert from 'node:assert/strict'
import { captureAnchor, readingWindow, restoreAnchor, translatedPage } from './reading.ts'

test('reader note preference preserves the artwork and keeps text-only translations by default',()=>{
  const notes=[{position:'右上',source:'',translation:'沙沙'}]
  const page={position:1,width:300,height:450,status:'completed',originalUrl:'source',
    translatedUrl:null,premiumUrl:'lettered',premiumNotes:notes}
  const fallback={...page,premiumUrl:page.originalUrl}
  assert.equal(translatedPage(page,'auto').notes,undefined)
  assert.equal(translatedPage(fallback,'auto').notes,notes)
  for(const p of [page,fallback]){
    assert.equal(translatedPage(p,'hide').notes,undefined)
    assert.equal(translatedPage(p,'hide').translatedUrl,p.premiumUrl)
    assert.equal(translatedPage(p,'show').notes,notes)
    assert.equal(p.premiumNotes,notes)
  }
  assert.equal(translatedPage({...page,premiumUrl:undefined,premiumNotes:undefined},'show').translatedUrl,null)
})

test('changing notes above and below a long comic keeps the same panel in view',()=>{
  let top=-600,caption=240,delta=0
  const rect=()=>({top,left:0,height:1400,width:700})
  const view={
    classList:{contains:(name:string)=>name==='long'},clientWidth:700,clientHeight:650,
    getBoundingClientRect:()=>({top:0,left:0}),
    querySelector:()=>({getBoundingClientRect:()=>({...rect(),height:1400+caption}),
      querySelector:()=>({getBoundingClientRect:rect})}),
    scrollBy:({top}:{top:number})=>{delta=top},
  } as unknown as HTMLElement
  const anchor=captureAnchor(view,5)
  assert.ok(anchor)
  top-=375
  caption=0
  restoreAnchor(view,anchor)
  assert.ok(Math.abs(delta+375)<.01)
})

const portrait={width:900,height:1350}
const wide={width:1600,height:900}
const strip={width:500,height:3000}
test('double reader preserves cover, landscape art, strips, and final page',()=>{
  const pages=[portrait,portrait,portrait,wide,portrait,strip,portrait,portrait,portrait]
  assert.deepEqual(pages.map((_,i)=>readingWindow(pages,i,true).first),[0,1,1,3,4,5,6,6,8])
  assert.deepEqual(readingWindow(pages,2,true),{previous:0,first:1,after:3})
  assert.deepEqual(readingWindow(pages,3,true),{previous:1,first:3,after:4})
  assert.deepEqual(readingWindow(pages,2,false),{previous:1,first:2,after:3})
})
test('any starting page can turn forward and backward without gaps or duplicate pages',()=>{
  for(let count=1;count<=100;count++){
    const pages=Array.from({length:count},(_,i)=>i%7===5?wide:portrait)
    for(const double of [false,true]){
      const all:number[]=[]
      for(let i=0;i<count;){
        const {first,after,previous}=readingWindow(pages,i,double)
        assert.equal(first,i)
        if(first)assert.equal(readingWindow(pages,previous,double).after,i)
        for(let j=first;j<after;j++){
          assert.equal(readingWindow(pages,j,double).first,first)
          all.push(j)
        }
        assert.ok(after>i)
        i=after
      }
      assert.deepEqual(all,pages.map((_,n)=>n))
    }
  }
})
