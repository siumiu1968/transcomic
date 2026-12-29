import sharp,{type OverlayOptions} from 'sharp'
import { replaceDialogue, type Balloon } from './balloons.js'
import { hasDialect } from './gpt-continuity.js'
import type { DirectPage } from './gpt-direct.js'
import { inspectSeam } from './strip-seam.js'

// Only for a checked, single crossing line on the pale centre of a soft
// balloon. Never infer the text rectangle from a colour boundary alone.
function lineOnPaper(data:Buffer,w:number,cut:number,marks:number[],above:boolean):Balloon|undefined{
  const mid=Math.floor(w/2),span=Math.round(w*.17),band=Math.round(w*.055)
  const at=(x:number,y:number)=>(y*w+x)*4
  const sample=at(mid,cut-band)
  const paper=Array.from(data.subarray(sample,sample+4))
  const [r,g,b]=paper
  if(r<237||g<220||b<220||r-g<5||r-g>25||Math.abs(g-b)>8)return
  const distance=(i:number)=>Math.max(Math.abs(data[i]-r),Math.abs(data[i+1]-g),Math.abs(data[i+2]-b))
  const pad=Math.ceil(w*.005)
  let left=w,right=0,top=cut+band,bottom=0,area=0
  const columns=new Set<number>()
  for(let y=cut-band;y<=cut+band;y++){
    let count=0
    for(let x=mid-span;x<=mid+span;x++){
      const i=at(x,y)
      if(data[i+3]!==255)return
      if(Math.max(data[i],data[i+1],data[i+2])>=170)continue
      left=Math.min(left,x);right=Math.max(right,x)
      columns.add(x);count++
    }
    if(!count)continue
    if(bottom&&y!==bottom+1)return
    top=Math.min(y,top);bottom=y;area+=count
  }
  const width=right-left+1,height=bottom-top+1
  if(width<w*.20||height<w*.026||height>w*.085||cut-top<height*.23||bottom-cut<height*.23||
     Math.abs(left+right-w)>w*.04||area<width*height*.09||area>width*height*.58||
     Math.min(...marks)<left||Math.max(...marks)>right||Math.max(...marks)-Math.min(...marks)<width*.55)return
  let gap=0
  for(let x=left;x<=right;x++){
    if(columns.has(x))gap=0
    else if(++gap>height*.75)return
  }
  // Include punctuation that does not itself cross the cut. Require a
  // second, untouched rim beyond the antialiasing around the full line.
  if(Math.min(left-mid+span,mid+span-right,top-cut+band,cut+band-bottom)<2*pad)return
  const ink={x:left-pad,y:top-pad,width:width+2*pad,height:height+2*pad}
  const radius=Math.round(w*.12),inset=Math.ceil(w*.015),depth=Math.round(w*.115)
  const room={x:mid-radius,y:above?cut-depth:cut+inset,width:2*radius,height:depth-inset}
  const brown=[0,0,0]
  let brownPixels=0,strongBrown=false
  for(let y=cut-depth;y<=cut+depth;y++){
    const reach=Math.abs(y-cut)<=band?span:radius
    for(let x=mid-reach;x<=mid+reach;x++){
      const i=at(x,y)
      if(data[i+3]!==255)return
      if(distance(i)<=9)continue
      if(x<ink.x||y<ink.y||x>=ink.x+ink.width||y>=ink.y+ink.height)return
      // Only the warm brown ink used on pink paper gets a wider range.
      // A coloured accent beside neutral lettering still vetoes the mask.
      const red=data[i],green=data[i+1],blue=data[i+2]
      const spread=Math.max(red,green,blue)-Math.min(red,green,blue)
      const warm=red>green&&red>blue&&red<=196&&Math.abs(green-blue)<=26
      if(spread>80||spread>60&&!warm)return
      if(spread>60)strongBrown=true
      if(warm&&spread>=26&&red<170){
        brownPixels++
        for(let k=0;k<3;k++)brown[k]+=data[i+k]
      }
      if(data[i+1]<160)continue
      let near=false
      for(let yy=y-pad;yy<=y+pad&&!near;yy++)for(let xx=x-pad;xx<=x+pad;xx++){
        if(data[at(xx,yy)+1]<160){near=true;break}
      }
      if(!near)return
    }
  }
  if(strongBrown&&brownPixels<area*.35)return
  const color=brownPixels>=area*.35?'#'+Buffer.from(brown.map(v=>Math.round(v/brownPixels))).toString('hex'):undefined
  return {ink,room,paper,color,rows:[{x:left,y:top,width,height}]}
}

export async function seamPaper(upper:DirectPage,lower:DirectPage,owner:number,text:string):Promise<[Buffer,Buffer]|undefined>{
  const w=upper.width,above=owner===upper.position
  if(!above&&owner!==lower.position||!Number.isSafeInteger(upper.position)||upper.position<1||
     !/\p{Script=Han}/u.test(text)||/[・<>\p{Cc}]/u.test(text)||text.length>80||hasDialect(text))return
  for(const p of [upper,lower]){
    if(!p.image.length||p.adjusted||p.continuationProof||p.width*p.height>4_000_000||p.seams&&
       (p.seams.length>1||p.seams.some(s=>s.upper!==upper.position||s.lower!==lower.position||!s.cut?.length||
        s.owner!==undefined&&s.owner!==owner||s.inverse||s.fixed||s.aligned||s.repeated||s.reviewOnly||s.published)))return
    const meta=await sharp(p.image,{limitInputPixels:4_000_000}).metadata().catch(()=>undefined)
    if(!meta||meta.autoOrient.width!==p.width||meta.autoOrient.height!==p.height||meta.pages&&meta.pages>1)return
  }
  const seam=await inspectSeam(upper,lower).catch(()=>undefined)
  if(!seam||seam.target||seam.ref.inverse||!seam.ref.cut||seam.ref.cut.length<6)return
  const {data,depth}=seam,marks=seam.ref.cut
  for(const p of [upper,lower]){
    const recorded=p.seams?.[0]?.cut
    if(recorded&&(recorded.length!==marks.length||recorded.some((x,i)=>x!==marks[i])))return
  }
  const target=lineOnPaper(data,w,depth,marks,above)
  if(!target)return
  const layer=await replaceDialogue(data,w,target,text)
  if(!layer)return
  const {ink}=target
  const patch=async(p:DirectPage,tail:boolean)=>{
    const top=tail?ink.y:depth,height=tail?depth-ink.y:ink.y+ink.height-depth
    const input=await sharp(data,{raw:{width:w,height:depth*2,channels:4}})
      .extract({left:ink.x,top,width:ink.width,height}).png().toBuffer()
    const offset=tail?p.height-depth:-depth
    const layers:OverlayOptions[]=[{input,left:ink.x,top:top+offset}]
    if(p.position===owner)layers.push({...layer,top:layer.top+offset})
    return sharp(p.image).rotate().composite(layers).png({compressionLevel:2}).toBuffer()
  }
  return Promise.all([patch(upper,true),patch(lower,false)])
}
