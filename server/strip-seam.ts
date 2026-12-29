import sharp from 'sharp'
import { balloons, pagePixels, sideRoom } from './balloons.js'
import { inputImage } from './gpt-story.js'
import type { DirectPage, StoryContext } from './gpt-direct.js'

export type Seam={upper:number;lower:number;image:Buffer;owner?:number;aligned?:boolean;fixed?:boolean;room?:{x:number;width:number};cut?:number[];clean?:boolean;inverse?:boolean;repeated?:boolean;reviewOnly?:boolean;published?:{version:string;lines:string[];image:Buffer}}
export const seamInstructions='joinedEdge identifies a possible cut between strips. Any accompanying close-up is context only, never another page. When aligned=true, all original lettering is already on owner within its original balloon. Leave its opposite empty half blank. When fixed=true, a neighboring translation is protected. Never transfer dialogue to or from that strip. Use the close-up to read clipped words and mark unclear if placement cannot be resolved. Otherwise translate a split balloon once on owner, or the strip with more lettering (upper on ties). Do not combine separate balloons. Ignore decorative sounds.'
export const publishedRule='A publishedEdge is read-only evidence: the following crop is the existing Chinese version of the neighbor on that side. Compare the joined original to this published lettering in the same balloon, including any complete words or whole rows near the cut. Trust the visible letters even if checkedLines is empty or different. Never copy that translation or edit its page. A continuation is valid only if that visible translation covers the whole shared utterance, including its speaker and negation. Keep independent dialogue in its own lobe on the requested strip, including a short connective in a separate lobe of a linked balloon. If unsure, report incomplete.'
export const seamRule='referenceOnly is original context outside the requested pages. Previous adjoins only the first requested strip, next only the last. Return only the requested positions. Never copy wording from neighborPosition or assume it was translated. In targetPosition, keep intact visible words of an unfinished clause as a separate unfinished line even if the sentence continues beyond the outer edge. Do not complete it from context. A tail or outline alone needs no translation. If an actual split word cannot be assigned safely, report uncertainty.'
export function addEdges(content:Record<string,unknown>[],context:StoryContext,pages:DirectPage[]){
  for(const {side,image,joined} of context.edges??[]){
    const targetPosition=(side==='previous'?pages[0]:pages.at(-1)!).position
    const neighborPosition=targetPosition+(side==='previous'?-1:1)
    content.push({type:'input_text',text:JSON.stringify({referenceOnly:side,targetPosition,neighborPosition,joined})},inputImage(image))
  }
}

export const joinedReference='For referenceOnly with joined=true the boundary is at the horizontal centre. Previous shows neighborPosition above targetPosition. Next shows targetPosition above neighborPosition. Inspect diagonal or vertical sounds across that edge. Only the target half belongs to the requested work. This is never the inner crossing.'

export function addSeams(content:Record<string,unknown>[],pages:DirectPage[]){
  for(const {image,upper,lower,owner,aligned,fixed,cut,clean,inverse,repeated,reviewOnly,published} of new Set(pages.flatMap(p=>p.seams??[]))){
    content.push({type:'input_text',text:JSON.stringify({joinedEdge:{upper,lower,owner,aligned,fixed,cut:!!cut&&!aligned||undefined,clean,inverse,repeated,reviewOnly}})})
    // No extra vision tokens when all the source letters are already on the
    // owner strip. Send a single reference only for an unresolved cut.
    if(!aligned)content.push(inputImage(image))
    if(published)content.push({type:'input_text',text:JSON.stringify({publishedEdge:owner,checkedLines:published.lines})},
      inputImage(published.image))
  }
}

// White captions can be surrounded by dark ink even on a bright picture.
// Follow connected letter shapes across the cut, never the dark gaps or
// shadows between them. The result is evidence for review, not an erase mask.
function letteringStrokes(data:Buffer,w:number,cut:number,inverse:boolean){
  const h=data.length/(w*4),radius=Math.round(w*.105)
  if(cut<=0||cut>=h)return []
  const start=Math.max(0,cut-radius),end=Math.min(h,cut+radius)
  const ink=(p:number)=>{
    const i=p*4
    const tone=data[i]+data[i+1]+data[i+2]
    return data[i+3]===255&&(inverse?Math.min(data[i],data[i+1],data[i+2])>190&&tone>652:tone<492)
  }
  const seeds:number[]=[]
  for(let x=1;x<w-1;x++){
    const p=cut*w+x
    if(ink(p)&&ink(p-w)&&!ink(p-1))seeds.push(p)
  }
  if(seeds.length<4)return []
  const seen=new Uint16Array((end-start)*w),queue=new Int32Array(seen.length)
  const letters:{x:number;right:number;top:number;bottom:number;area:number;marks:number[]}[]=[]
  for(const seed of seeds){
    if(seen[seed-start*w])continue
    const id=seed%w
    let left=w,right=0,top=h,bottom=0,count=1
    seen[seed-start*w]=id;queue[0]=seed
    const visit=(n:number)=>{
      const j=n-start*w
      if(j<0||j>=seen.length||seen[j]||!ink(n))return
      seen[j]=id;queue[count++]=n
    }
    for(let i=0;i<count;i++){
      const p=queue[i],x=p%w,row=Math.floor(p/w)
      left=Math.min(left,x);right=Math.max(right,x);top=Math.min(top,row);bottom=Math.max(bottom,row)
      visit(p-w);visit(p+w)
      if(x>0)visit(p-1)
      if(x<w-1)visit(p+1)
    }
    const height=bottom-top+1,width=right-left+1
    if(!left||right===w-1||top===start||bottom===end-1||
       height<Math.max(7,w*.013)||height>w*.091||width<height*.17||width>height*1.4||
       count<height*width*.17||count>height*width*.79)continue
    // An island inside an outlined letter (e.g. D) is not another glyph.
    const last=letters.at(-1)
    if(last&&left<last.right&&top>last.top&&bottom<last.bottom)continue
    const marks:number[]=[]
    const crossing=(x:number)=>seen[(cut-start)*w+x]===id&&seen[(cut-start-1)*w+x]===id
    for(let x=left;x<=right;x++){
      if(!crossing(x))continue
      const first=x
      while(x<right&&crossing(x+1))x++
      marks.push(Math.floor((first+x)/2))
    }
    if(marks.length)letters.push({x:left,right,top,bottom,area:count,marks})
  }
  const strokes:number[]=[]
  // A row of pen strokes alone also describes hair, speed lines and folds.
  // Outside a verified balloon require neighboring bounded glyphs on a
  // common baseline. Dark text has already passed the paper/spacing scan.
  const needed=inverse?4:2
  for(let i=needed-1;i<letters.length;i++){
    const group=letters.slice(i-needed+1,i+1)
    const height=group[0].bottom-group[0].top+1
    const tolerance=height*(inverse?.19:.42)
    if(group.some((g,j)=>Math.abs(g.top-group[0].top)>tolerance||Math.abs(g.bottom-group[0].bottom)>tolerance||
      j&&g.x-group[j-1].x>height*1.75))continue
    const area=group.map(g=>g.area)
    if(inverse&&Math.max(...area)<Math.min(...area)*1.12)continue
    for(const g of group)strokes.push(...g.marks)
  }
  return [...new Set(strokes)]
}
export const inverseStrokes=(data:Buffer,w:number,cut:number)=>letteringStrokes(data,w,cut,true)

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

export async function inspectSeam(a:DirectPage,b:DirectPage,reviewPrevious=false){
  const w=a.width
  if(a.position+1!==b.position||a.width!==b.width||a.blank||b.blank||w<240||w>2400||
     Math.max(a.height,b.height)<=w*1.65||Math.min(a.height,b.height)<w*.31)return
  const depth=Math.min(Math.floor(w*.82),Math.floor(a.height/2),Math.floor(b.height/2),Math.floor(2_000_000/w))
  const data=Buffer.concat(await Promise.all([strip(a,depth,true),strip(b,depth,false)]))
  const light=inverseStrokes(data,w,depth)
  const likely=light.length||edgeText(data,w,depth)
  if(!likely&&!reviewPrevious)return
  const cut=light.length?[]:letteringStrokes(data,w,depth,false)
  // Outlined ornaments can repeat in pairs of strokes. Neither solid nor
  // outlined repeats are enough evidence to open the margin of a caption.
  const regular=(step:number)=>cut.length>=6&&cut.every((x,i)=>i<step||x-cut[i-step]===cut[step]-cut[0])
  const crossing=cut.length>=6&&!regular(2)?{y:depth,marks:cut}:undefined
  const found=light.length?[]:balloons(data,w,depth*2,false,crossing)
  // The paper may be shared through a narrow neck. Only the paragraph
  // actually spanning the cut may move, within its own verified clear room.
  const targets=found.filter(({ink})=>ink.y+2<depth&&ink.y+ink.height-2>depth)
  // Reuse the coloured letter and uniform rim checks only for a verified
  // row of crossing strokes. A white candidate always keeps precedence.
  if(!targets.length&&crossing)targets.push(...balloons(data,w,depth*2,true,crossing))
  const target=targets.length===1?targets[0]:undefined
  const reviewOnly=!likely||!light.length&&!target&&cut.length<4
  if(reviewOnly&&!reviewPrevious)return
  // The narrow gaps in a regular row of bright dots or ornaments can also
  // resemble dark ink. Ignore exact repeats outside a confirmed balloon.
  if(!target&&regular(1))return
  // Give ambiguous lettering (including narration on a background) joined
  // pixels as reference only. Do not erase or relocate it.
  const crop=target?.ink
  const margin=Math.ceil(w*.055)
  const left=Math.max(0,(crop?.x??0)-margin),right=Math.min(w,crop?crop.x+crop.width+margin:w)
  const band=Math.min(depth,crop?Math.max(depth-crop.y,crop.y+crop.height-depth)+margin:Math.ceil(w*.24))
  const image=await sharp(data,raw(w,depth*2)).extract({left,top:depth-band,width:right-left,height:band*2})
    .resize({width:800,withoutEnlargement:true}).jpeg({quality:94}).toBuffer()
  const ref:Seam={upper:a.position,lower:b.position,image}
  if(reviewOnly)return {ref:{...ref,reviewOnly:true},data,depth,target:undefined}
  if(light.length){ref.cut=light;ref.inverse=true}
  else if(cut.length>=4)ref.cut=cut
  if(target)ref.owner=sideRoom(target,depth).y<depth?a.position:b.position
  return {ref,target,data,depth}
}

// A repeated publisher mark may be cut across two different render batches.
// Compare only white strokes and their coloured backing on a narrow margin
// of earlier cached pages. Never infer decoration from the position alone.
export async function repeatedMargin(seam:NonNullable<Awaited<ReturnType<typeof inspectSeam>>>,w:number,
  cached:(position:number)=>Promise<DirectPage|undefined>){
  const {ref,data,depth}=seam
  if(!ref.inverse||!ref.cut)return false
  const width=Math.ceil(w/4),radius=Math.round(w*.05),step=Math.max(1,Math.round(w*.006))
  const left=ref.cut.every(x=>x<width)?0:w-width
  if(ref.cut.some(x=>x<left))return false
  const samples:number[]=[]
  let total=0,lit=0
  for(let y=-radius;y<=radius;y+=step)for(let x=left;x<left+width;x+=step){
    const i=((depth+y)*w+x)*4
    const low=Math.min(data[i],data[i+1],data[i+2]),high=Math.max(data[i],data[i+1],data[i+2])
    total++
    if(low>196)lit++
    else if(high-low<=112||high<=176)continue
    samples.push(i)
  }
  if(lit<total*.12||samples.length-lit<total*.22)return false
  const misses=Math.floor(samples.length*.10)
  for(let n=ref.upper-1;n>=Math.max(1,ref.upper-4);n--){
    const p=await cached(n)
    if(!p||p.width!==w||p.blank||p.height>4*w)continue
    const other=await strip(p,p.height,false).catch(()=>undefined)
    if(!other)continue
    for(let y=radius;y<p.height-radius;y++){
      const offset=(y-depth)*w*4
      let errors=0
      for(const i of samples){
        const j=i+offset
        if(Math.abs(data[i]-other[j])+Math.abs(data[i+1]-other[j+1])+Math.abs(data[i+2]-other[j+2])>=102&&++errors>misses)break
      }
      if(errors<=misses)return true
    }
  }
  return false
}

// Move original glyphs as one unit, never an individual letter. Only modify
// in-memory working copies, after BOTH sides were verified as new work.
export async function alignSeam(a:DirectPage,b:DirectPage,seam:NonNullable<Awaited<ReturnType<typeof inspectSeam>>>){
  const {depth,data,target}=seam
  if(!target||a.position!==seam.ref.upper||b.position!==seam.ref.lower)return false
  const room=sideRoom(target,depth),w=a.width
  const {ink}=target
  if(target.linked!==undefined&&(target.rows.length===1||room.height-6<ink.height*.73)){
    // A linked lobe is measured in a short band around its lettering.
    // Require a real row of crossing glyphs, not hatching or the neck.
    const row=target.rows.find(r=>r.y<depth-r.height*.2&&r.y+r.height>depth+r.height*.2)
    const marks=seam.ref.cut
    if(!row||!marks||marks.length<6||marks.some(x=>x<row.x||x>=row.x+row.width)||
       Math.max(...marks)-Math.min(...marks)<row.width*.5||target.paper.some(v=>v!==255))return false
    // Recover only contiguous, opaque white rows inside the same outline.
    // Keep the original side and scale whenever the measured room suffices.
    if(room.height-6<ink.height*.73){
      const above=room.y<depth
      const limit=Math.min(ink.height+6,room.height+Math.ceil(w*.06))
      while(room.height<limit){
        const y=above?room.y-1:room.y+room.height
        if(y<0||y>=depth*2||room.x<4||room.x+room.width>w-4)break
        const left=y*w+room.x
        if(data.subarray((left-4)*4,(left+room.width+4)*4).some(v=>v!==255))break
        if(above)room.y--
        room.height++
      }
    }
  }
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

// Only for an independently verified, otherwise empty continuation with an
// existing translation on the adjacent strip. Track both outlines from a
// clear row towards the cut. Keep artwork and paper outside the ink intact.
export async function continuationPaper(page:DirectPage,bottom:boolean){
  const {width:w,height:h}=page,depth=Math.round(w*.14)
  if(w<320||w>2400||h<depth||w*h>4_000_000)return
  const data=await pagePixels(page.image)
  if(data.length!==w*h*4)return
  const at=(x:number,y:number)=>((bottom?h-depth+y:depth-1-y)*w+x)*4
  const tone=(x:number,y:number)=>{
    const i=at(x,y)
    return Math.min(data[i],data[i+1],data[i+2])
  }
  const mid=Math.floor(w/2),guard=Math.ceil(w*.019),pad=Math.ceil(w*.005)
  let left=mid,right=mid
  while(left>0&&tone(left,0)>=203)left--
  while(right<w-1&&tone(right,0)>=203)right++
  if(right-left<w*.3||right-left>w*.64||Math.abs(left+right-w)>w*.08)return
  const outline=(x:number,y:number,step:number)=>{
    const first=x,drift=Math.ceil(w*.004)
    while(Math.abs(x-first)<=drift&&tone(x,y)>=203)x+=step
    while(Math.abs(x-first)<=drift&&tone(x-step,y)<203)x-=step
    if(Math.abs(x-first)>drift)return
    return x
  }
  const rows:{y:number;l:number;r:number;inks:number[]}[]=[]
  let widest=0,lines=0,strongest=0,last=-depth
  for(let y=0;y<depth;y++){
    const a=outline(left,y,-1),b=outline(right,y,1)
    if(a===undefined||b===undefined||a<w*.12||b>w*.88||b-a<w*.3||b-a>w*.68||
       Math.abs(a+b-w)>w*.09)return
    left=a;right=b
    const l=a+guard,r=b-guard,inks:number[]=[]
    let run=0,strokes=0
    for(let x=l;x<=r;x++){
      if(data[at(x,y)+3]!==255)return
      if(tone(x,y)>=197){run=0;continue}
      if(x-l<pad+2||r-x<pad+2||++run>w*.061)return
      if(run===1)strokes++
      inks.push(x)
    }
    if(!inks.length)continue
    if(y<w*.025||inks.length>(r-l)*.65)return
    if(y-last>2){
      if(lines&&y-last>w*.042)return
      if(++lines>3)return
    }
    strongest=Math.max(strongest,strokes)
    widest=Math.max(widest,inks.at(-1)!-inks[0])
    rows.push({y,l,r,inks});last=y
  }
  if(last<depth-w*.035||rows.length<w*.016||widest<w*.1||strongest<6)return
  // Each scanline has its own paper colour. Interpolate locally between
  // untouched samples to preserve a gentle gradient, including at the cut.
  const mask=new Uint8Array(w*depth)
  for(const row of rows)for(const x of row.inks)
    for(let y=Math.max(0,row.y-pad);y<=Math.min(depth-1,row.y+pad);y++)
      mask.fill(1,y*w+x-pad,y*w+x+pad+1)
  for(let y=0;y<depth;y++)for(let x=1;x<w-1;x++){
    if(!mask[y*w+x])continue
    const start=x-1
    while(x<w&&mask[y*w+x])x++
    if(x>=w||tone(start,y)<212||tone(x,y)<212)return
    for(let c=0;c<3;c++){
      const a=data[at(start,y)+c],b=data[at(x,y)+c]
      if(Math.abs(a-b)>22)return
      for(let i=start+1;i<x;i++)data[at(i,y)+c]=Math.round(a+(b-a)*(i-start)/(x-start))
    }
  }
  return sharp(data,raw(w,h)).png({compressionLevel:2}).toBuffer()
}

// The inside of an aligned balloon has a reserved blank margin on both
// edges. Test only that verified margin, never full-bleed art or borders.
export async function clippedDialogue(page:DirectPage,edited:Buffer){
  for(const edge of page.seams??[]){
    if(edge.clean&&edge.cut){
      const top=page.position===edge.upper?page.height-1:0
      const row=await sharp(edited).extract({left:0,top,width:page.width,height:1})
        .removeAlpha().greyscale().raw().toBuffer()
      // A restored pale background is not a surviving white letter. The
      // original bright core must still contrast with its local shadow.
      const margin=Math.ceil(page.width*.012)
      const retained=edge.cut.filter(x=>edge.inverse?
        row[x]>204&&row.subarray(Math.max(0,x-margin),x+margin+1).some(tone=>tone<185):row[x]<172)
      if(retained.length>=edge.cut.length*.5)return true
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
