type Sheet = {width:number; height:number}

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
export function captureAnchor(view:HTMLElement,index:number,point?:{x:number;y:number}):Anchor|undefined {
  const bounds=view.getBoundingClientRect()
  const x=point?point.x-bounds.left:view.clientWidth/2
  const y=point?point.y-bounds.top:Math.min(180,view.clientHeight*.27)
  const sheet=view.querySelector<HTMLElement>('[data-index="'+index+'"]')?.getBoundingClientRect()
  if(!sheet?.width||!sheet.height||!view.clientWidth||!view.clientHeight)return
  return {index,x:x/view.clientWidth,y:point?y/view.clientHeight:undefined,
    u:(bounds.left+x-sheet.left)/sheet.width,v:(bounds.top+y-sheet.top)/sheet.height}
}
export function restoreAnchor(view:HTMLElement,anchor:Anchor) {
  const sheet=view.querySelector<HTMLElement>('[data-index="'+anchor.index+'"]')?.getBoundingClientRect()
  if(!sheet)return
  const bounds=view.getBoundingClientRect()
  const line=anchor.y===undefined?Math.min(180,view.clientHeight*.27):anchor.y*view.clientHeight
  view.scrollBy({left:sheet.left-bounds.left+sheet.width*anchor.u-view.clientWidth*anchor.x,
    top:sheet.top-bounds.top+sheet.height*anchor.v-line,behavior:'instant'})
}
