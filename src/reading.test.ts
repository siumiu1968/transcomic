import test from 'node:test'
import assert from 'node:assert/strict'
import { androidTapStep, captureAnchor, observeStrip, readingWindow, restoreAnchor, translatedPage } from './reading.ts'

test('Android strips advance vertically, regardless of horizontal reading order',()=>{
  for(const rtl of [true,false]){
    for(const x of [.1,.5,.9]){
      assert.equal(androidTapStep('long',rtl,1,x,.1),-1)
      assert.equal(androidTapStep('long',rtl,1,x,.5),0)
      assert.equal(androidTapStep('long',rtl,1,x,.9),1)
    }
  }
})

test('Android page taps follow reading order and reserve the centre for controls',()=>{
  for(const layout of ['single','double'] as const){
    for(const rtl of [true,false]){
      assert.equal(androidTapStep(layout,rtl,1,.1,.9),rtl?1:-1)
      assert.equal(androidTapStep(layout,rtl,.85,.9,.1),rtl?-1:1)
      for(const x of [1/3,.5,2/3])assert.equal(androidTapStep(layout,rtl,1,x,.9),0)
    }
  }
})

test('Android taps never turn a page while zoomed in',()=>{
  for(const layout of ['long','single','double'] as const){
    for(const at of [.1,.9])assert.equal(androidTapStep(layout,true,2,at,at),0)
  }
})

test('a strip loads all visible pages plus neighbours, even after a distant jump',t=>{
  const figures=Array.from({length:1000},(_,index)=>({dataset:{index:String(index)}}))
  const view={querySelectorAll:()=>figures} as unknown as HTMLElement
  let notify:IntersectionObserverCallback
  let observed=0,disconnected=false
  const previous=globalThis.IntersectionObserver
  t.after(()=>{
    if(previous)globalThis.IntersectionObserver=previous
    else Reflect.deleteProperty(globalThis,'IntersectionObserver')
  })
  globalThis.IntersectionObserver=class {
    constructor(callback:IntersectionObserverCallback,options:IntersectionObserverInit){
      assert.equal(options.root,view)
      notify=callback
    }
    observe(){observed++}
    disconnect(){disconnected=true}
  } as unknown as typeof IntersectionObserver
  const report=(indices:number[],isIntersecting:boolean)=>notify(indices.map(i=>({
    target:figures[i],isIntersecting,
  })) as unknown as IntersectionObserverEntry[],{} as IntersectionObserver)
  let mounted=new Set<number>()
  const stop=observeStrip(view,pages=>{mounted=pages})
  assert.equal(observed,figures.length)
  report([0,1,2],true)
  assert.deepEqual(mounted,new Set([0,1,2,3]))
  report([3],true)
  report([0,1],false)
  assert.deepEqual(mounted,new Set([1,2,3,4]))
  report([999],true)
  assert.deepEqual(mounted,new Set([1,2,3,4,998,999]))
  report([2,3],false)
  assert.deepEqual(mounted,new Set([998,999]))
  stop()
  assert.ok(disconnected)
  report([0],true)
  assert.deepEqual(mounted,new Set([998,999]))
})

test('use the inline edition when available, keeping the unmodified original selectable',()=>{
  const page={position:1,width:300,height:450,status:'completed',originalUrl:'source',
    translatedUrl:null,premiumUrl:'lettered'}
  assert.equal(translatedPage(page).translatedUrl,'lettered')
  assert.equal(translatedPage(page).originalUrl,'source')
  assert.equal(translatedPage({...page,premiumUrl:'source'}).translatedUrl,'source')
  assert.equal(translatedPage({...page,premiumUrl:undefined}).translatedUrl,null)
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
