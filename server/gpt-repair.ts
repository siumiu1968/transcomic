import sharp from 'sharp'
import { bestLayout, outputEstimate } from './image-layout.js'
import { solidPage } from './page-plan.js'
import type { DirectPage } from './gpt-direct.js'

export interface PageReport {
  position:number
  problem:string
  notes:string[]
  kind?:'pass'|'lettering'|'meaning'|'missing'|'art'|'uncertain'
  line?:number
  bounds?:number[]
}
type Box={left:number;top:number;width:number;height:number}

// Measure only an outer margin that was almost completely white. A dark
// original edge is normal in full-bleed comics and is never evidence of loss.
async function margins(input:Buffer){
  const {data,info:{width:w,height:h}}=await sharp(input,{limitInputPixels:40_000_000}).rotate()
    .resize(512,860,{fit:'inside',withoutEnlargement:true}).flatten({background:'#fff'}).greyscale().raw().toBuffer({resolveWithObject:true})
  const density=(vertical:boolean,end:boolean)=>{
    const long=vertical?h:w,short=vertical?w:h
    const inset=Math.floor(long*.035),depth=Math.max(1,Math.round(short*.008))
    let marked=0
    for(let a=inset;a<long-inset;a++)for(let b=0;b<depth;b++){
      const r=end?short-1-b:b
      if(data[vertical?a*w+r:r*w+a]<200)marked++
    }
    return marked/((long-2*inset)*depth)
  }
  return [density(true,false),density(true,true),density(false,false),density(false,true)]
}
export async function changedMargins(original:Buffer,edited:Buffer){
  const [before,after]=await Promise.all([margins(original),margins(edited)])
  return ['左','右','上','下'].filter((_,i)=>before[i]<.01&&after[i]>.11)
}

const estimate=(width:number,height:number)=>{
  const sheet=bestLayout([{width,height,position:1,fragments:[{width,height,top:0,x:0,y:0}]}])
  return sheet?outputEstimate(sheet):Infinity
}

// Only a single known line in a small, internal area is safe to repair this
// way. Bounds refer to content, never to padding in a preview or spread.
export function repairBox(page:Pick<DirectPage,'width'|'height'>,report:PageReport,lines:string[]):Box|undefined {
  const {width:w,height:h}=page
  const {bounds,line,kind}=report
  if(kind!=='lettering'||!report.problem.trim()||!line||!Number.isSafeInteger(line)||!lines[line-1]||
    !Array.isArray(bounds)||bounds.length!==4||!bounds.every(Number.isInteger))return
  const [x,y,width,height]=bounds
  if(width<15||height<15||x<0||y<0||x+width>1000||y+height>1000)return
  const dx=Math.max(20,Math.round(w*.04)),dy=Math.max(20,Math.round(h*.04))
  const left=Math.floor(x*w/1000)-dx,top=Math.floor(y*h/1000)-dy
  const right=Math.ceil((x+width)*w/1000)+dx,bottom=Math.ceil((y+height)*h/1000)+dy
  const bw=right-left,bh=bottom-top
  if(left<0||top<0||right>w||bottom>h||bw*bh>w*h*.16||bw>w*.55||bh>h*.55||
    bw<96||bh<96||estimate(bw,bh)>estimate(w,h))return
  return {left,top,width:bw,height:bh}
}

export async function mergeRepair(base:Buffer,patch:Buffer,box:Box){
  const size=await sharp(patch).metadata()
  if(size.width!==box.width||size.height!==box.height)return
  // Keep the original perimeter as well as all pixels outside the repair.
  const inset=6
  const input=await sharp(patch).extract({left:inset,top:inset,width:box.width-inset*2,height:box.height-inset*2}).png().toBuffer()
  const left=box.left+inset,top=box.top+inset
  if(await solidPage(input))return
  const before=await sharp(base).extract({left,top,width:box.width-inset*2,height:box.height-inset*2}).removeAlpha().toColourspace('srgb').raw().toBuffer()
  if(before.equals(await sharp(input).removeAlpha().toColourspace('srgb').raw().toBuffer()))return
  return sharp(base).composite([{input,left,top}]).png().toBuffer()
}
