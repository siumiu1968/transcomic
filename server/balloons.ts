import sharp from 'sharp'
import { balanceTranslationLines, createTextLayer, normalizeDisplayText } from './renderer.js'

type Rect={x:number;y:number;width:number;height:number}
export type Balloon={ink:Rect;room:Rect;paper:number[];rows:Rect[];linked?:number;color?:string}
const white=237
const guard=4
type Cut={y:number;marks:number[]}

// A rectangular caption can terminate at the edge of a long strip. Require
// three continuous dark rules and a straight, open fourth side. A white
// gutter, an interrupted outline or a bend in the drawing is not a frame.
function marginFrame(data:Buffer,w:number,offset:number,left:Int32Array,right:Int32Array){
  const openLeft=left[0]===0
  const inner=openLeft?right:left
  const x=inner[0],bottom=offset+left.length
  const dark=(x:number,y:number)=>{
    const i=(y*w+x)*4
    return data[i+3]===255&&Math.max(data[i],data[i+1],data[i+2])<160
  }
  for(let i=0;i<left.length;i++){
    if((openLeft?left[i]!==0:right[i]!==w-1)||Math.abs(inner[i]-x)>2)return false
  }
  // Allow a narrow antialiased transition between the paper and each rule.
  const distances=[1,2,3]
  const horizontal=(side:number,y:number)=>{
    for(let col=openLeft?0:side;col<=(openLeft?side:w-1);col++)if(!dark(col,y))return false
    return true
  }
  return distances.some(d=>{
    const side=openLeft?x+d:x-d
    const top=distances.find(v=>horizontal(side,offset-v))
    const base=distances.find(v=>horizontal(side,bottom-1+v))
    if(!top||!base)return false
    for(let y=offset-top;y<bottom+base;y++)if(!dark(side,y))return false
    return true
  })
}

// A position hint is not an erasure mask. Recover the paper inside a single
// outlined balloon. Keep its contour separately for each scanline, including
// inward bends and tails. Never treat the exterior of a page as a balloon.
export function balloons(rgba:Buffer,w:number,h:number,tint=false,cut?:Cut){
  const found:Balloon[]=[]
  if(w*h>4_000_000||rgba.length!==w*h*4)return found
  const available=new Uint8Array(w*h),queue=new Uint32Array(w*h)
  // A colour change alone is not an outline. For a tinted seam let the
  // flood continue through light artwork until it meets a dark contour.
  const tintedCut=tint&&cut
  for(let i=0;i<available.length;i++){
    const j=i*4
    if(tintedCut){
      if(rgba[j+3]!==255||Math.max(rgba[j],rgba[j+1],rgba[j+2])>=96)available[i]=1
      continue
    }
    const low=Math.min(rgba[j],rgba[j+1],rgba[j+2])
    if(rgba[j+3]===255&&(low>=white||tint&&low>=196&&rgba[j]+rgba[j+1]+rgba[j+2]>=660))available[i]=1
  }
  for(let i=0;i<available.length;i++){
    if(!available[i])continue
    let x0=w,x1=0,y0=h,y1=0,end=1
    queue[0]=i;available[i]=0
    for(let k=0;k<end;k++){
      const p=queue[k],x=p%w,y=Math.floor(p/w)
      if(x<x0)x0=x
      if(x>x1)x1=x
      if(y<y0)y0=y
      if(y>y1)y1=y
      if(x&&available[p-1]){available[p-1]=0;queue[end++]=p-1}
      if(x<w-1&&available[p+1]){available[p+1]=0;queue[end++]=p+1}
      if(available[p-w]){available[p-w]=0;queue[end++]=p-w}
      if(available[p+w]){available[p+w]=0;queue[end++]=p+w}
    }
    const bw=x1-x0+1,bh=y1-y0+1
    const margin=x0===0||x1===w-1
    if(tintedCut&&(y0===0||y1===h-1||y0>=tintedCut.y||y1<=tintedCut.y))continue
    if(margin&&(tint||!cut||cut.y<=y0||cut.y>=y1||bw<w*.22))continue
    if(y0===0&&y1===h-1||bw<Math.max(48,w*.07)||bw>w*.85||bh<40||
       bh>bw*3||end<bw*bh*.38)continue
    const left=new Int32Array(bh).fill(w),right=new Int32Array(bh)
    for(let k=0;k<end;k++){
      const p=queue[k],x=p%w,y=Math.floor(p/w)-y0
      if(x<left[y])left[y]=x
      if(x>right[y])right[y]=x
    }
    if(margin&&!marginFrame(rgba,w,y0,left,right))continue
    const candidate=lettering(rgba,w,y0,left,right,tint)
    if(margin||tintedCut){
      // Require the entire crossing to belong to one measured text row.
      if(!candidate||!cut)continue
      if(margin&&candidate.paper.some(v=>v!==255))continue
      if(tintedCut&&Math.min(...candidate.paper)>=white)continue
      const row=candidate.rows.find(r=>r.y<cut.y-2&&r.y+r.height>cut.y+2)
      if(row&&cut.marks.every(x=>x>=row.x&&x<row.x+row.width)&&
        Math.max(...cut.marks)-Math.min(...cut.marks)>=row.width*.5)found.push(candidate)
      continue
    }
    if(candidate){found.push(candidate);continue}
    if(tint)continue
    // Linked balloons can share their paper through a narrow neck. A dark
    // contour at that neck or the far end of a tail must not be erased with
    // the words. Measure each independent paragraph against its own outline.
    const bands:{top:number;bottom:number}[]=[]
    for(let y=0;y<bh;y++){
      let runs=0,dark=false
      for(let x=left[y]+guard;x<=right[y]-guard;x++){
        const j=((y0+y)*w+x)*4
        const on=Math.min(rgba[j],rgba[j+1],rgba[j+2])<160
        if(on&&!dark)runs++
        dark=on
      }
      if(runs<4)continue
      const prev=bands.at(-1)
      if(!prev||y-prev.bottom>w*.075)bands.push({top:y,bottom:y})
      else prev.bottom=y
    }
    if(bands.length>3)continue
    const lobes:Balloon[]=[]
    for(const {top,bottom} of bands){
      if(bottom-top<6)continue
      for(const margin of [Math.ceil(w*.036),Math.ceil(w*.016),Math.ceil(w*.011)]){
        const a=Math.max(0,top-margin),b=Math.min(bh,bottom+margin+1)
        if(b-a<40)continue
        const ls=left.slice(a,b),rs=right.slice(a,b)
        if(bands.length>1){
          // A linked outline may double back along one side of this row.
          // Bound that lobe by the shared interior across its paragraph.
          const lo=Math.max(...left.subarray(top,bottom+1)),hi=Math.min(...right.subarray(top,bottom+1))
          if(hi-lo<w*.10)continue
          for(let k=0;k<ls.length;k++){
            ls[k]=Math.max(ls[k],lo)
            rs[k]=Math.min(rs[k],hi)
          }
        }
        const lobe=lettering(rgba,w,y0+a,ls,rs)
        if(!lobe||lobe.ink.width<w*.09)continue
        // A short final word can have fewer than four strokes. Do not
        // replace only the first lines of a paragraph touching the cut.
        const {ink}=lobe
        const line=Math.max(...lobe.rows.map(row=>row.height))
        const y=ink.y-y0,end=y+ink.height
        const near=Math.ceil(line*.8)
        let extra=false
        for(let yy=Math.max(0,y-near);yy<Math.min(bh,end+near);yy++){
          if(yy>=y&&yy<end)continue
          const from=Math.max(ink.x,left[yy]+guard),to=Math.min(ink.x+ink.width,right[yy]-guard)
          for(let xx=from;xx<to;xx++){
            const j=((yy+y0)*w+xx)*4
            if(Math.min(rgba[j],rgba[j+1],rgba[j+2])<160){extra=true;break}
          }
          if(extra)break
        }
        if(extra)continue
        if(bands.length>1)lobe.linked=i
        lobes.push(lobe)
        break
      }
    }
    if(lobes.length===bands.length)found.push(...lobes)
  }
  return found
}

function lettering(data:Buffer,w:number,offset:number,left:Int32Array,right:Int32Array,tint=false):Balloon|undefined{
  // Only tightly grouped dark glyphs on uniform, almost-white paper qualify.
  // A break between paragraphs or an extra object vetoes the entire area.
  const rows:Rect[]=[]
  let span=0
  for(let y=0;y<left.length;y++)span=Math.max(span,right[y]-left[y])
  let min=w,max=0,strongest=0,inkPixels=0,mark:Rect|undefined
  for(let y=0;y<left.length;y++){
    let l=w,r=0,runs=0,dark=false
    if(right[y]-left[y]<span*.6)continue
    for(let x=left[y]+guard;x<=right[y]-guard;x++){
      const i=((offset+y)*w+x)*4
      const tone=Math.min(data[i],data[i+1],data[i+2])
      if(tone<(tint?142:212)||data[i+3]!==255){l=Math.min(l,x);r=x}
      if(tone<160){
        if(!dark)runs++
        inkPixels++
      }
      dark=tone<160
    }
    if(l>r){mark=undefined;continue}
    if(l-left[y]===guard||right[y]-r===guard)return
    min=Math.min(min,l);max=Math.max(max,r);strongest=Math.max(strongest,runs)
    if(!mark){mark={x:l,y,width:r-l+1,height:1};rows.push(mark)}
    else{
      const end=Math.max(mark.x+mark.width,r+1)
      mark.x=Math.min(mark.x,l);mark.width=end-mark.x;mark.height++
    }
  }
  if(!rows.length||rows.length>14||strongest<3)return
  if(tint&&(strongest<6||rows.length<2))return
  const start=rows[0].y,end=rows.at(-1)!.y+rows.at(-1)!.height
  const density=inkPixels/rows.reduce((n,b)=>n+b.width*b.height,0)
  if(start<2||end>left.length-2||density<.045||density>.68)return
  const typical=Math.max(...rows.map(r=>r.height))
  if(typical<Math.max(5,w*.006)||typical>w*.095||rows.some((row,i)=>
    row.height<typical*.32||i&&row.y-rows[i-1].y-rows[i-1].height>typical*1.5))return
  let l=0,r=w-1
  const before=Math.max(0,start-guard),after=Math.min(left.length,end+guard)
  for(let y=before;y<after;y++){l=Math.max(l,left[y]);r=Math.min(r,right[y])}
  if(min-l<guard||r-max<guard||Math.abs(min+max-l-r)>(r-l)*.32)return
  // Widen the typesetting area only while every row remains inside the paper.
  const pad=Math.max(guard,Math.floor((r-l)*.08))
  const margin=tint?16:guard
  l=Math.max(l+guard,Math.min(min-margin,l+pad));r=Math.min(r-guard,Math.max(max+margin,r-pad))
  let top=before,bottom=after
  while(top>guard&&left[top-1]<=l-guard&&right[top-1]>=r+guard)top--
  while(bottom<left.length-guard&&left[bottom]<=l-guard&&right[bottom]>=r+guard)bottom++
  const limit=Math.max(typical*2,Math.round((r-l)*.4))
  top=Math.max(top,start-limit);bottom=Math.min(bottom,end+limit)
  const ink={x:min-2,y:offset+start-2,width:max-min+5,height:end-start+4}
  const room={x:l,y:offset+top,width:r-l+1,height:bottom-top}
  if(tint){
    // A coloured outline or glow can extend beyond the dark letter strokes.
    // Include faint pixels only within a small distance of a measured line;
    // require an unbroken, uniformly coloured rim around the final mask.
    const edge=(room.y*w+l)*4
    const pad=Math.min(20,Math.round(typical*.72))
    for(let y=room.y;y<room.y+room.height;y++)for(let x=l;x<=r;x++){
      const i=(y*w+x)*4
      if(Math.max(Math.abs(data[i]-data[edge]),Math.abs(data[i+1]-data[edge+1]),Math.abs(data[i+2]-data[edge+2]))<=9)continue
      if(!rows.some(row=>y>=row.y+offset-pad&&y<row.y+offset+row.height+pad&&x>=row.x-pad&&x<row.x+row.width+pad))return
      const right=Math.max(x+1,ink.x+ink.width),bottom=Math.max(y+1,ink.y+ink.height)
      ink.x=Math.min(x,ink.x);ink.y=Math.min(y,ink.y)
      ink.width=right-ink.x;ink.height=bottom-ink.y
    }
    if(ink.x-l<2||r-ink.x-ink.width<1||ink.y-room.y<2||room.y+room.height-ink.y-ink.height<2)return
    ink.x--;ink.y--;ink.width+=2;ink.height+=2
  }
  for(let y=room.y;y<room.y+room.height;y++)for(let x=l;x<=r;x++){
    const i=(y*w+x)*4
    if(data[i+3]!==255)return
    if(y>=ink.y&&y<ink.y+ink.height&&x>=ink.x&&x<ink.x+ink.width)continue
    if(Math.min(data[i],data[i+1],data[i+2])<(tint?196:white))return
  }
  const paper=[0,0,0,255],tone=[0,0,0]
  let count=0
  for(let y=ink.y;y<ink.y+ink.height;y++){
    for(let c=0;c<3;c++)paper[c]+=data[(y*w+ink.x)*4+c]/ink.height
    for(let x=ink.x;x<ink.x+ink.width;x++){
      const j=(y*w+x)*4
      const high=Math.max(data[j],data[j+1],data[j+2])
      const low=Math.min(data[j],data[j+1],data[j+2])
      if(low<105&&high-low>=30&&high<185){
        for(let k=0;k<3;k++)tone[k]+=data[j+k]
        count++
      }
    }
  }
  const color=count>inkPixels*.35?'#'+Buffer.from(tone.map(v=>Math.round(v/count))).toString('hex'):undefined
  if(tint&&!color)return
  return {ink,room,rows:rows.map(row=>({...row,y:row.y+offset})),paper:paper.map(Math.round),color}
}

export const pagePixels=(image:string|Buffer)=>sharp(image,{limitInputPixels:40_000_000})
  .rotate().toColourspace('srgb').ensureAlpha().raw().toBuffer()

const words=new Intl.Segmenter('zh-Hant',{granularity:'word'})
// Move an existing break by up to two characters to respect punctuation and
// word boundaries, without increasing line count or losing a character.
export function wrapDialogue(text:string,width:number,size:number){
  const lines=balanceTranslationLines(text,width,size)
  if(lines.length<2||/[\s\p{Script=Latin}]/u.test(text))return lines
  const ends=new Set(Array.from(words.segment(text),v=>v.index))
  const capacity=Math.floor(width/size)
  let start=0
  for(let i=0;i<lines.length-1;i++){
    const pair=[...lines[i],...lines[i+1]],mid=[...lines[i]].length
    let best=mid,score=Infinity
    for(let n=Math.max(2,mid-2,pair.length-capacity);n<=Math.min(pair.length-2,mid+2,capacity);n++){
      if(/[，。！？、：；）》」』…]/u.test(pair[n])||/[（「『《]/u.test(pair[n-1]))continue
      const prefix=pair.slice(0,n).join('')
      const cost=Math.abs(n-mid)+(ends.has(start+prefix.length)?0:3)-(/[，。！？：；]/u.test(pair[n-1])?3:0)
      if(cost<score){score=cost;best=n}
    }
    lines[i]=pair.slice(0,best).join('');lines[i+1]=pair.slice(best).join('')
    start+=lines[i].length
  }
  return lines
}

// Clear only verified source ink. Do not touch a balloon at all until the
// entire checked translation fits in the available space at a legible size.
export async function replaceDialogue(data:Buffer,width:number,b:Balloon,text:string,room=b.room){
  const value=normalizeDisplayText(text)
  if(!value)return
  const layer=await createTextLayer({...room,kind:'speech',source:'',text:value,ink:b.color},width,wrapDialogue)
  if(!layer)return
  const {ink,paper}=b
  clearInk(data,width,ink,paper)
  return layer
}

function clearInk(data:Buffer,width:number,ink:Rect,paper:number[]){
  const color=Buffer.from(paper)
  for(let y=ink.y;y<ink.y+ink.height;y++)data.fill(color,(y*width+ink.x)*4,(y*width+ink.x+ink.width)*4)
}

// Return a whole, unobstructed part of the original balloon on ONE side of
// the cut. The same placement rules are used for the reading image and model.
export function sideRoom(b:Balloon,cut:number){
  const {room}=b
  const top=room.y,bottom=room.y+room.height
  const above=cut-top>=bottom-cut
  return {...room,y:above?top:cut+guard,height:(above?cut-top:bottom-cut)-guard}
}
