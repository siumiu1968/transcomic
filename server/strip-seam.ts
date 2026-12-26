import sharp from 'sharp'
import { balloons, sideRoom } from './balloons.js'
import { inputImage } from './gpt-story.js'
import type { DirectPage } from './gpt-direct.js'

export type Seam={upper:number;lower:number;image:Buffer;owner?:number;aligned?:boolean;fixed?:boolean;room?:{x:number;width:number};cut?:number[];clean?:boolean}
export const seamInstructions='joinedEdge identifies a possible cut between strips. Any accompanying close-up is context only, never another page. When aligned=true, all original lettering is already on owner within its original balloon. Leave its opposite empty half blank. When fixed=true, a neighboring translation is protected. Never transfer dialogue to or from that strip. Use the close-up to read clipped words and mark unclear if placement cannot be resolved. Otherwise translate a split balloon once on owner, or the strip with more lettering (upper on ties). Do not combine separate balloons. Ignore decorative sounds.'
export function addSeams(content:Record<string,unknown>[],pages:DirectPage[]){
  for(const {image,upper,lower,owner,aligned,fixed,cut,clean} of new Set(pages.flatMap(p=>p.seams??[]))){
    content.push({type:'input_text',text:JSON.stringify({joinedEdge:{upper,lower,owner,aligned,fixed,cut:!!cut&&!aligned||undefined,clean}})})
    // No extra vision tokens when all the source letters are already on the
    // owner strip. Send a single reference only for an unresolved cut.
    if(!aligned)content.push(inputImage(image))
  }
}

// Look for several thin strokes continuing through the actual cut, separated
// by light paper. Isolated outlines or a nearby line alone are insufficient.
export function cutStrokes(data:Buffer,w:number,y:number){
  const marks:number[]=[]
  const tone=(x:number)=>{
    const i=(y*w+x)*4
    return (data[i]+data[i+1]+data[i+2])/3
  }
  for(let x=1;x<w-1;x++){
    if(tone(x)>=164||tone(x-1)<164)continue
    const a=x
    while(x<w&&tone(x)<164)x++
    if(x<w&&x-a<=w*.021)marks.push(Math.floor((x+a-1)/2))
  }
  return marks.filter((x,i)=>i>=3&&x-marks[i-3]<w*.27||i+3<marks.length&&marks[i+3]-x<w*.27)
}
const raw=(width:number,height:number)=>({raw:{width,height,channels:4 as const}})
const strip=async(page:DirectPage,height:number,tail:boolean)=>sharp(page.image,{limitInputPixels:40_000_000})
  .rotate().extract({left:0,top:tail?page.height-height:0,width:page.width,height})
  .toColourspace('srgb').ensureAlpha().raw().toBuffer()

// Use a cheap line scan before any component search. Look for a row of
// multiple glyph strokes on light paper, not two vertical balloon outlines.
function edgeText(data:Buffer,w:number,cut:number){
  const band=Math.round(w*.044)
  const marked=(y:number,marks:Uint8Array)=>{
    // Count short strokes separated by paper, rejecting textured scenes
    // with very few bright pixels between the strokes.
    let white=0,dark=0
    const ends:number[]=[],paper:number[]=[]
    for(let x=0;x<w;x++){
      const i=(y*w+x)*4,tone=(data[i]+data[i+1]+data[i+2])/3
      if(tone<162){dark++;continue}
      if(dark>w*.017)ends.length=paper.length=0
      else if(dark&&tone>174){
        ends.push(x);paper.push(white)
        const first=ends.length-6
        if(first>=0){
          const width=x-ends[first]
          if(width>=w*.028&&width<=w*.35&&white-paper[first]>=width*.52)
            marks[Math.floor((x+ends[first])/2)]=1
        }
      }
      dark=0
      if(tone>227)white++
    }
  }
  const up=new Uint8Array(w),down=new Uint8Array(w)
  for(let n=0;n<band;n++){
    marked(cut-1-n,up);marked(cut+n,down)
  }
  // Unrelated strokes on opposite sides of the artwork are not a split line.
  const dx=Math.round(w*.08)
  for(let x=0;x<w;x++)if(up[x]&&down.subarray(Math.max(0,x-dx),x+dx+1).includes(1))return true
  return false
}

export async function inspectSeam(a:DirectPage,b:DirectPage){
  const w=a.width
  if(a.position+1!==b.position||a.width!==b.width||a.blank||b.blank||w<240||w>2400||
     Math.max(a.height,b.height)<=w*1.65||Math.min(a.height,b.height)<w*.31)return
  const depth=Math.min(Math.floor(w*.82),Math.floor(a.height/2),Math.floor(b.height/2),Math.floor(2_000_000/w))
  const data=Buffer.concat(await Promise.all([strip(a,depth,true),strip(b,depth,false)]))
  if(!edgeText(data,w,depth))return
  const targets=balloons(data,w,depth*2).filter(({ink,linked})=>linked===undefined&&ink.y+2<depth&&ink.y+ink.height-2>depth)
  const target=targets.length===1?targets[0]:undefined
  // Give ambiguous lettering (including narration on a background) joined
  // pixels as reference only. Do not erase or relocate it.
  const crop=target?.ink
  const margin=Math.ceil(w*.055)
  const left=Math.max(0,(crop?.x??0)-margin),right=Math.min(w,crop?crop.x+crop.width+margin:w)
  const band=Math.min(depth,crop?Math.max(depth-crop.y,crop.y+crop.height-depth)+margin:Math.ceil(w*.24))
  const image=await sharp(data,raw(w,depth*2)).extract({left,top:depth-band,width:right-left,height:band*2})
    .resize({width:800,withoutEnlargement:true}).jpeg({quality:94}).toBuffer()
  const ref:Seam={upper:a.position,lower:b.position,image}
  const top=cutStrokes(data,w,depth-1),bottom=cutStrokes(data,w,depth)
  const cut=top.filter(x=>bottom.some(z=>Math.abs(x-z)<=2))
  if(cut.length>=4)ref.cut=cut
  if(target)ref.owner=sideRoom(target,depth).y<depth?a.position:b.position
  return {ref,target,data,depth}
}

// Move original glyphs as one unit, never an individual letter. Only modify
// in-memory working copies, after BOTH sides were verified as new work.
export async function alignSeam(a:DirectPage,b:DirectPage,seam:NonNullable<Awaited<ReturnType<typeof inspectSeam>>>){
  const {depth,data,target}=seam
  if(!target||a.position!==seam.ref.upper||b.position!==seam.ref.lower)return false
  const room=sideRoom(target,depth),w=a.width
  const {ink}=target
  if(target.rows.length===1){
    // A single cut word must have continuing strokes in the same columns
    // on both strips. Avoid bringing unrelated edge marks together.
    let columns=0,on=false
    for(let x=ink.x;x<ink.x+ink.width;x++){
      const i=(depth*w+x)*4
      const stroke=data[i]<170&&data[i-w*4]<170
      if(stroke&&!on)columns++
      on=stroke
    }
    if(columns<3)return false
  }
  const scale=Math.min(1,(room.height-6)/ink.height)
  if(scale<.73)return false
  const copy=await sharp(data,raw(w,depth*2)).extract({left:ink.x,top:ink.y,width:ink.width,height:ink.height})
    .resize({height:Math.floor(ink.height*scale)}).raw().toBuffer({resolveWithObject:true})
  const x=ink.x+Math.floor((ink.width-copy.info.width)/2)
  const y=room.y+Math.floor((room.height-copy.info.height)/2)
  if(x<room.x||x+copy.info.width>room.x+room.width)return false
  const result=Buffer.from(data),color=Buffer.from(target.paper)
  for(let j=ink.y;j<ink.y+ink.height;j++)result.fill(color,(j*w+ink.x)*4,(j*w+ink.x+ink.width)*4)
  const stride=copy.info.width*4
  for(let j=0;j<copy.info.height;j++)copy.data.copy(result,((y+j)*w+x)*4,j*stride,(j+1)*stride)
  const patch=async(page:DirectPage,tail:boolean)=>{
    const pixels=await sharp(page.image).rotate().toColourspace('srgb').ensureAlpha().raw().toBuffer()
    const length=w*depth*4
    if(tail)result.copy(pixels,pixels.length-length,0,length)
    else result.copy(pixels,0,length)
    return sharp(pixels,raw(w,page.height)).png({compressionLevel:2}).toBuffer()
  }
  const [upper,lower]=await Promise.all([patch(a,true),patch(b,false)])
  a.image=upper;b.image=lower
  a.adjusted=b.adjusted=true
  seam.ref.aligned=true
  seam.ref.room={x:room.x,width:room.width}
  return true
}

// The inside of an aligned balloon has a reserved blank margin on both
// edges. Test only that verified margin, never full-bleed art or borders.
export async function clippedDialogue(page:DirectPage,edited:Buffer){
  for(const edge of page.seams??[]){
    if(edge.clean&&edge.cut){
      const top=page.position===edge.upper?page.height-1:0
      const row=await sharp(edited).extract({left:0,top,width:page.width,height:1})
        .removeAlpha().greyscale().raw().toBuffer()
      if(edge.cut.filter(x=>row[x]<172).length>=edge.cut.length*.5)return true
    }
    if(!edge.aligned||!edge.room)continue
    const {x,width}=edge.room
    const top=page.position===edge.upper?page.height-2:0
    const band=await sharp(edited).extract({left:x+3,top,width:width-6,height:2})
      .removeAlpha().greyscale().raw().toBuffer()
    let dark=0
    for(const tone of band)if(tone<180&&++dark>=3)return true
  }
  return false
}
