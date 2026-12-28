import test from 'node:test'
import assert from 'node:assert/strict'
import { androidTapStep, captureAnchor, downloadWindow, observeStrip, pinchPoints, pinchScale, readerBudget, readingWindow, restoreAnchor, translatedPage, type PageResult } from './reading.ts'
import type { ReaderPage } from './types'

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

test('pinching uses the midpoint regardless of touch order and ignores other finger counts',()=>{
  const a={clientX:15,clientY:40},b={clientX:45,clientY:80}
  assert.deepEqual(pinchPoints([a,b]),{x:30,y:60,distance:50})
  assert.deepEqual(pinchPoints([b,a]),pinchPoints([a,b]))
  for(const touches of [[],[a],[a,b,a]])assert.equal(pinchPoints(touches),undefined)
})

test('pinching returns to fit and respects an explicit smaller zoom',()=>{
  assert.equal(pinchScale(1,40,66),1.65)
  assert.equal(pinchScale(1.5,50,100),2)
  assert.equal(pinchScale(2,80,20),1)
  assert.equal(pinchScale(2,80,40.5),1)
  assert.equal(pinchScale(.7,80,20),.7)
  assert.equal(pinchScale(1.3,0,30),1.3)
})

test('a point on a scrolled page stays under the fingers as they spread and move',()=>{
  let factor=1,left=-20,top=-750
  const image={getBoundingClientRect:()=>({left,top,width:400*factor,height:2000*factor})}
  const view={
    classList:{contains:()=>true},clientWidth:400,clientHeight:750,
    getBoundingClientRect:()=>({top:12,left:8}),
    querySelector:()=>({querySelector:()=>image}),
    scrollBy:(delta:{top:number;left:number})=>{left-=delta.left;top-=delta.top}
  } as unknown as HTMLElement
  const anchor=captureAnchor(view,3,{x:240,y:340})
  assert.ok(anchor)
  const u=anchor.u,v=anchor.v
  factor=2
  anchor.x=(200-8)/400
  anchor.y=(380-12)/750
  restoreAnchor(view,anchor)
  assert.equal(left+800*u,200)
  assert.equal(top+4000*v,380)
})

test('the strip observer reports only visible sheets, even after a distant jump',t=>{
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
  let visible=new Set<number>()
  const stop=observeStrip(view,pages=>{visible=pages})
  assert.equal(observed,figures.length)
  report([0,1,2],true)
  assert.deepEqual(visible,new Set([0,1,2]))
  report([3],true)
  report([0,1],false)
  assert.deepEqual(visible,new Set([2,3]))
  report([999],true)
  assert.deepEqual(visible,new Set([2,3,999]))
  report([2,3],false)
  assert.deepEqual(visible,new Set([999]))
  stop()
  assert.ok(disconnected)
  report([0],true)
  assert.deepEqual(visible,new Set([999]))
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
function chapter(count=10):ReaderPage[]{
  return Array.from({length:count},(_,i)=>({
    ...portrait,position:i+1,status:'completed',translatedUrl:null,
    originalUrl:'/transcomic/api/media/original/42/'+(i+1),
  }))
}
const budget={ahead:4,parallel:2}

test('scrolling retains decoded neighbours and fills the next free slots in reading direction',()=>{
  const pages=chapter(1000)
  const status=new Map<string,boolean>()
  const windowAt=(indices:number[],direction=1)=>downloadWindow(pages,'long',indices[0],new Set(indices),status,false,direction,budget)
  const initial=windowAt([3,4])
  assert.deepEqual(initial.visible,new Set([3,4]))
  assert.deepEqual(initial.mounted,new Set([3,4,5,6]))
  for(const i of [2,3,4,5])status.set(pages[i].originalUrl,true)
  assert.deepEqual(windowAt([3,4]).mounted,new Set([2,3,4,5,6,7]))
  assert.deepEqual(windowAt([3,4],-1).mounted,new Set([0,1,2,3,4,5]))
  assert.deepEqual(windowAt([998]).mounted,new Set([998,999]))
  assert.deepEqual(windowAt([999],-1).mounted,new Set([997,998,999]))
})

test('a stale viewport cannot pull pages outside a chapter after the page count changes',()=>{
  const pages=chapter(3)
  for(const viewport of [new Set([97]),new Set([2,3]),new Set<number>()]){
    const {visible,mounted}=downloadWindow(pages,'long',2,viewport,new Map(),false,1,budget)
    assert.deepEqual(visible,new Set([2]))
    assert.deepEqual(mounted,visible)
  }
})

test('slow connections limit outstanding downloads and data saver keeps only what is visible',()=>{
  const pages=chapter()
  const visible=new Set([2,3])
  for(const network of [{saveData:true},{effectiveType:'slow-2g'},{effectiveType:'2g'}]){
    const limits=readerBudget(network,true)
    assert.deepEqual(downloadWindow(pages,'long',2,visible,new Map(),false,1,limits).mounted,visible)
  }
  const normal=readerBudget(),fast=readerBudget(undefined,true)
  assert.ok(normal.parallel>=2&&fast.parallel>=normal.parallel&&fast.ahead>=normal.ahead)
  for(const network of [{effectiveType:'3g'},{downlink:1}]){
    const limits=readerBudget(network,true)
    assert.ok(limits.ahead<=normal.ahead)
    assert.deepEqual(downloadWindow(pages,'long',2,visible,new Map(),false,1,limits).mounted,new Set([2,3,4]))
  }
})

function coldChapter(){
  const pages=chapter(20)
  for(const p of pages)p.originalUrl='/transcomic/api/source-image?chapterId=42&position='+p.position
  return pages
}

test('cold strips fill a bounded window even with a slow visible and a slow offscreen page',()=>{
  const pages=coldChapter()
  const status=new Map<string,PageResult>()
  const mounted=(fast=false)=>downloadWindow(pages,'long',0,new Set([0]),status,false,1,readerBudget(undefined,fast)).mounted
  assert.deepEqual(mounted(),new Set([0,1,2]))
  assert.deepEqual(mounted(true),new Set([0,1,2,3]))
  for(let i=2;i<8;i++){
    status.set(pages[i].originalUrl,i===2?'transient':true)
    const count=Math.min(6,i+2)
    assert.deepEqual(mounted(),new Set(Array.from({length:count},(_,k)=>k)))
  }
  assert.deepEqual(mounted(true),new Set([0,1,2,3,4,5,6,7,8]))
  const back=downloadWindow(pages,'long',8,new Set([8]),status,false,-1,readerBudget())
  assert.deepEqual(back.mounted,new Set([3,4,5,6,7,8]))
})

test('a queued retry only uses a free slot, and leaves the prefetch queue on visibility, a jump or a source pause',()=>{
  const pages=coldChapter()
  const status=new Map<string,PageResult>()
  const at=(index:number,network={})=>downloadWindow(pages,'long',index,new Set([index]),status,false,1,readerBudget(network))
  status.set(pages[1].originalUrl,'queued')
  assert.deepEqual(at(0).mounted,new Set([0,1,2,3]))
  assert.equal(at(0).retries.size,0)
  for(const i of [3,4,5])status.set(pages[i].originalUrl,true)
  assert.deepEqual(at(0).retries,new Set([1]))
  assert.equal(at(0,{saveData:true}).retries.size,0)
  assert.equal(at(1).retries.size,0)
  assert.equal(at(9).retries.size,0)
  status.set(pages[2].originalUrl,false)
  assert.equal(at(0).retries.size,0)
})

test('a source pause freezes speculative source reads without hiding saved translations or visible pages',()=>{
  const pages=coldChapter()
  pages[2].premiumUrl='/transcomic/api/premium/42/3?v=2'
  const status=new Map<string,boolean>()
  const mounted=(translated=false)=>downloadWindow(pages,'long',0,new Set([0]),status,translated,1,budget).mounted
  status.set(pages[1].originalUrl,false)
  assert.deepEqual(mounted(),new Set([0,1]))
  assert.deepEqual(mounted(true),new Set([0,1,2]))
  status.set(pages[1].originalUrl,true)
  assert.deepEqual(mounted(),new Set([0,1,2,3]))
  status.set(pages[0].originalUrl,false)
  assert.deepEqual(mounted(),new Set([0,1]))
})

test('cold reads on 3G wait for the viewport and paged mode queues only one source at a time',()=>{
  const pages=coldChapter()
  const status=new Map<string,PageResult>()
  const slow=()=>downloadWindow(pages,'long',0,new Set([0]),status,false,1,readerBudget({effectiveType:'3g'},true)).mounted
  const paged=()=>downloadWindow(pages,'double',0,new Set(),status,false,1,readerBudget()).mounted
  assert.deepEqual(slow(),new Set([0]))
  assert.deepEqual(paged(),new Set([0]))
  status.set(pages[0].originalUrl,true)
  assert.deepEqual(slow(),new Set([0,1]))
  assert.deepEqual(paged(),new Set([0,1]))
  status.set(pages[1].originalUrl,'transient')
  assert.deepEqual(downloadWindow(pages,'single',1,new Set(),status,false,1,readerBudget()).mounted,new Set([1]))
  status.set(pages[1].originalUrl,true)
  assert.deepEqual(slow(),new Set([0,1,2]))
  assert.deepEqual(paged(),new Set([0,1,2]))
})

test('paged mode waits for the current spread and loads only the next spread, never splitting wide art',()=>{
  const pages=chapter()
  Object.assign(pages[5],wide)
  const status=new Map<string,boolean>()
  const at=(index:number,mode:'single'|'double'='double')=>downloadWindow(pages,mode,index,new Set([9]),status,false,1,budget)
  assert.deepEqual(at(0).mounted,new Set([0]))
  status.set(pages[0].originalUrl,true)
  assert.deepEqual(at(0).mounted,new Set([0,1,2]))
  assert.deepEqual(at(0,'single').mounted,new Set([0,1]))
  status.set(pages[1].originalUrl,true)
  assert.deepEqual(at(1).mounted,new Set([1,2]))
  status.set(pages[2].originalUrl,true)
  assert.deepEqual(at(2).visible,new Set([1,2]))
  assert.deepEqual(at(2).mounted,new Set([1,2,3,4]))
  for(const i of [3,4,9])status.set(pages[i].originalUrl,true)
  assert.deepEqual(at(3).mounted,new Set([3,4,5]))
  assert.deepEqual(at(9).mounted,new Set([9]))
})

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
