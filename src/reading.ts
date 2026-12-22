import type { ReaderPage } from './types'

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

// A strip can show several short pages at once. Keep one neighbour on each
// side without loading every intervening page when the reader jumps.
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
    const pages=new Set<number>()
    for(const n of visible){
      if(n>0)pages.add(n-1)
      pages.add(n)
      if(n+1<figures.length)pages.add(n+1)
    }
    show(pages)
  },{root:view})
  figures.forEach(page=>observer.observe(page))
  return ()=>{stopped=true;observer.disconnect()}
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
