import type { ReaderPage } from './types'
import { ConnectionError, ReaderTimeout, sourcePage, SourceWait, waitForRetry } from './api'
import { loadImage } from './covers'

// A timed upstream refusal can still be a 403 or a verification challenge.
export function readerRetryAfter(error:unknown){
  if(error instanceof ConnectionError)return 0
  if(error instanceof SourceWait&&error.until>0&&!/403|拒絕|驗證|已暫停|權限/.test(error.message))return error.until
}

// A long strip can have several visible failures. Probe just one at a time,
// and recheck visibility once a queued page actually gets its turn.
let recovering=Promise.resolve()
export function loadPageImage(img:HTMLImageElement, url:string, signal:AbortSignal, retry:boolean|'prefetch', foreground=()=>true) {
  const load=async()=>{
    const delays=retry?[0]:[0,500,1500]
    for(const [attempt,delay] of delays.entries()){
      if(delay)await waitForRetry(delay,signal)
      signal.throwIfAborted()
      if((retry===true||attempt)&&!foreground())throw new ConnectionError('圖片暫時無法載入。')
      const suffix=retry||attempt?(url.includes('?')?'&':'?')+'retry='+Date.now():''
      try{
        const blob=await sourcePage(url+suffix,signal)
        signal.throwIfAborted()
        const objectUrl=URL.createObjectURL(blob)
        try{await loadImage(img,objectUrl,signal,8000)}
        catch(e){
          // A cached file may be truncated. Give the server one chance to
          // repair it with a cache-busting read, then stop on a bad image.
          if(!suffix)throw new ConnectionError('圖片暫時無法載入。')
          throw e
        }finally{URL.revokeObjectURL(objectUrl)}
        return
      }catch(e){
        signal.throwIfAborted()
        if(!(e instanceof ConnectionError||e instanceof TypeError))throw e
        if(!foreground()||attempt===delays.length-1||navigator.onLine===false||e instanceof ReaderTimeout)
          throw e instanceof ConnectionError?e:new ConnectionError('圖片暫時無法載入。')
      }
    }
  }
  // A background retry already owns a prefetch slot. Never hold up a visible probe.
  if(retry!==true)return load()
  const next=recovering.then(load)
  recovering=next.catch(()=>{})
  return next
}

export function translatedPage(page:ReaderPage) {
  return {...page,translatedUrl:page.premiumUrl??null}
}

type Sheet = {width:number; height:number}

// Tap positions are fractions of the unobstructed reading area.
export function androidTapStep(layout:'long'|'single'|'double',rtl:boolean,zoom:number,x:number,y:number){
  if(zoom>1)return 0
  const at=layout==='long'?y:x
  if(at>=1/3&&at<=2/3)return 0
  const reverse=layout!=='long'&&rtl
  return (at<1/3)===reverse?1:-1
}

// Only the viewport is high priority. The download window is separate.
export function observeStrip(view:HTMLElement,show:(pages:Set<number>)=>void){
  const figures=view.querySelectorAll<HTMLElement>('.page[data-index]')
  const visible=new Set<number>()
  let stopped=false
  const observer=new IntersectionObserver(entries=>{
    if(stopped)return
    for(const entry of entries){
      const index=Number((entry.target as HTMLElement).dataset.index)
      if(entry.isIntersecting)visible.add(index)
      else visible.delete(index)
    }
    show(new Set(visible))
  },{root:view})
  figures.forEach(page=>observer.observe(page))
  return ()=>{stopped=true;observer.disconnect()}
}

export type ReaderNetwork={saveData?:boolean;effectiveType?:string;downlink?:number}
export function readerBudget(network?:ReaderNetwork,fast=false){
  if(network?.saveData||/2g/.test(network?.effectiveType??''))return {ahead:0,parallel:0}
  if(network?.effectiveType==='3g'||(network?.downlink??Infinity)<2)return {ahead:2,parallel:1}
  return {ahead:fast?8:5,parallel:fast?3:2}
}

export function pageUrl(page:ReaderPage,translated:boolean){
  return translated&&page.premiumUrl||page.originalUrl
}

// A failed transport frees a slot. A refusal or Retry-After pauses the source.
export type PageResult=boolean|'transient'|'queued'

// Retain decoded neighbours, but only start a few new requests at a time.
export function downloadWindow(pages:ReaderPage[],layout:'long'|'single'|'double',current:number,
  viewport:Set<number>,status:ReadonlyMap<string,PageResult>,translated:boolean,direction:number,budget:ReturnType<typeof readerBudget>){
  const spread=readingWindow(pages,current,layout==='double')
  const visible=new Set<number>()
  if(layout==='long')for(const index of viewport){
    if(Number.isInteger(index)&&index>=0&&index<pages.length)visible.add(index)
  }
  if(layout!=='long'||!visible.size)for(let n=spread.first;n<spread.after;n++)visible.add(n)
  const mounted=new Set(visible)
  const retries=new Set<number>()
  if(!budget.ahead||!pages.length)return {visible,mounted,retries}
  const url=(i:number)=>pageUrl(pages[i],translated)
  const pending=[...visible].some(i=>!status.has(url(i))||status.get(url(i))==='queued')
  const sourcePaused=[...status].some(([path,result])=>path.includes('/source-image?')&&
    (result===false||layout!=='long'&&result==='transient'))
  let slots=budget.parallel
  // Only a slow connection or a paged spread needs to wait for visible pages.
  // In a strip a slow page must not stall the other downloads.
  let sourceSlots=layout==='long'&&slots>1?slots:Number(!pending)
  if(sourcePaused)sourceSlots=0
  const queued:number[]=[]
  const consider=(i:number)=>{
    if(i<0||i>=pages.length||mounted.has(i))return
    const path=url(i),source=path.includes('/source-image?')
    if(status.get(path)==='queued')queued.push(i)
    if(status.has(path))mounted.add(i)
    else if(slots>0&&(!source||sourceSlots>0)){
      mounted.add(i)
      if(source)sourceSlots--
      slots--
    }
  }
  if(layout==='long'){
    const first=Math.min(...visible),last=Math.max(...visible)
    const edge=direction>0?last:first
    for(let n=1;n<=budget.ahead;n++)consider(edge+n*direction)
    const behind=direction>0?first-1:last+1
    if(pages[behind]&&status.get(url(behind))===true)mounted.add(behind)
  }else if(!pending&&spread.after<pages.length){
    const next=readingWindow(pages,spread.after,layout==='double')
    for(let n=next.first;n<next.after;n++)consider(n)
  }
  // A failed prefetch releases its slot immediately. Only spend spare slots
  // on a second attempt, after unrequested pages have had their first turn.
  for(const i of queued){
    if(!slots)break
    if(url(i).includes('/source-image?')){
      if(!sourceSlots)continue
      sourceSlots--
    }
    retries.add(i)
    slots--
  }
  return {visible,mounted,retries}
}

// Keep the cover, back cover, wide spreads and vertical strips on their own.
export function readingWindow(pages:Sheet[],index:number,double:boolean) {
  const pairable=(n:number)=>{
    const p=pages[n]
    return n>0&&n<pages.length-1&&p.width>0&&p.width<p.height&&p.height<=p.width*2.3
  }
  let previous=0,first=0
  if(double){
    while(first<pages.length){
      const after=first+(pairable(first)&&pairable(first+1)?2:1)
      if(index<after)return {previous,first,after}
      previous=first;first=after
    }
  }
  const page=Math.min(Math.max(index,0),Math.max(0,pages.length-1))
  return {previous:Math.max(0,page-1),first:page,after:Math.min(page+1,pages.length)}
}

export type Anchor={index:number; x:number; y?:number; u:number; v:number}
function anchorRect(view:HTMLElement,index:number) {
  const page=view.querySelector<HTMLElement>('[data-index="'+index+'"]')
  // In a strip the caption adds height below the image. Anchor to the
  // artwork so hiding a long translation cannot move the panel being read.
  const image=view.classList.contains('long')?page?.querySelector('img')?.getBoundingClientRect():undefined
  return image?.height?image:page?.getBoundingClientRect()
}
export function captureAnchor(view:HTMLElement,index:number,point?:{x:number;y:number}):Anchor|undefined {
  const bounds=view.getBoundingClientRect()
  const x=point?point.x-bounds.left:view.clientWidth/2
  const y=point?point.y-bounds.top:Math.min(180,view.clientHeight*.27)
  const sheet=anchorRect(view,index)
  if(!sheet?.width||!sheet.height||!view.clientWidth||!view.clientHeight)return
  return {index,x:x/view.clientWidth,y:point?y/view.clientHeight:undefined,
    u:(bounds.left+x-sheet.left)/sheet.width,v:(bounds.top+y-sheet.top)/sheet.height}
}
export function restoreAnchor(view:HTMLElement,anchor:Anchor) {
  const sheet=anchorRect(view,anchor.index)
  if(!sheet)return
  const bounds=view.getBoundingClientRect()
  const line=anchor.y===undefined?Math.min(180,view.clientHeight*.27):anchor.y*view.clientHeight
  view.scrollBy({left:sheet.left-bounds.left+sheet.width*anchor.u-view.clientWidth*anchor.x,
    top:sheet.top-bounds.top+sheet.height*anchor.v-line,behavior:'instant'})
}

type Fingers=ArrayLike<{clientX:number;clientY:number}>
export function pinchPoints(touches:Fingers){
  if(touches.length!==2)return
  const a=touches[0],b=touches[1]
  return {x:(a.clientX+b.clientX)/2,y:(a.clientY+b.clientY)/2,
    distance:Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY)}
}
export function pinchScale(initial:number,start:number,distance:number){
  if(start<1)return initial
  const value=Math.max(Math.min(initial,1),Math.min(2,initial*distance/start))
  return Math.abs(value-1)<.02?1:value
}

// Resize just the paper at frame rate. React commits the final scale on release.
export function bindPinch(view:HTMLElement,current:()=>number,commit:(zoom:number)=>void){
  let pinch:{anchor:Anchor;start:number;initial:number;scale:number}|undefined
  let frame=0
  const draw=()=>{
    frame=0
    if(!pinch)return
    view.style.setProperty('--zoom',String(pinch.scale))
    restoreAnchor(view,pinch.anchor)
  }
  const end=()=>{
    if(!pinch)return
    view.removeEventListener('touchmove',move)
    if(frame){cancelAnimationFrame(frame);draw()}
    commit(pinch.scale)
    pinch=undefined
  }
  const start=(e:TouchEvent)=>{
    if(e.touches.length<2)return
    if(e.cancelable)e.preventDefault()
    end()
    const point=pinchPoints(e.touches)
    if(!point||point.distance<1)return
    const root=view.getRootNode() as Document|ShadowRoot
    const page=root.elementFromPoint(point.x,point.y)?.closest<HTMLElement>('[data-index]')
    const anchor=captureAnchor(view,page&&view.contains(page)?Number(page.dataset.index):current(),point)
    if(!anchor)return
    const initial=Number(view.style.getPropertyValue('--zoom'))||1
    pinch={initial,start:point.distance,scale:initial,anchor}
    // Leave native one-finger scrolling off the JS move path.
    view.addEventListener('touchmove',move,{passive:false})
  }
  const move=(e:TouchEvent)=>{
    if(!pinch)return
    if(e.cancelable)e.preventDefault()
    const point=pinchPoints(e.touches)
    if(!point)return
    const bounds=view.getBoundingClientRect()
    pinch.anchor.x=(point.x-bounds.left)/view.clientWidth
    pinch.anchor.y=(point.y-bounds.top)/view.clientHeight
    pinch.scale=pinchScale(pinch.initial,pinch.start,point.distance)
    if(!frame)frame=requestAnimationFrame(draw)
  }
  view.addEventListener('touchstart',start,{passive:false})
  view.addEventListener('touchend',end)
  view.addEventListener('touchcancel',end)
  return ()=>{
    cancelAnimationFrame(frame)
    if(pinch)view.style.setProperty('--zoom',String(pinch.initial))
    view.removeEventListener('touchstart',start)
    view.removeEventListener('touchmove',move)
    view.removeEventListener('touchend',end)
    view.removeEventListener('touchcancel',end)
  }
}
