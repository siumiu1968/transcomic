import sharp,{type OverlayOptions} from 'sharp'
import { balloons, pagePixels, replaceDialogue, type Balloon } from './balloons.js'
import { balanceTranslationLines, normalizeDisplayText } from './renderer.js'
import { plotEffects, type InlineNote, type PlotEffect } from './plot-effects.js'
import type { DirectPage } from './gpt-direct.js'
import { cutStrokes } from './strip-seam.js'

interface Box {x:number;y:number;w:number;h:number}
interface Label extends Box {lines:string[];size:number;effect:boolean;origin?:Box}

const xml=(s:string)=>s.replace(/[\u0000-\u001f]/gu,'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')

// Find quiet areas near the original letterer's location hint. Use an integral
// map of local contrast, so trying another placement doesn't rescan the art.
function texture(data:Buffer,width:number,height:number){
  const stride=width+1,map=new Float64Array(stride*(height+1))
  for(let y=0;y<height;y++){
    let total=0
    for(let x=0;x<width;x++){
      const i=y*width+x
      total+=(data[i]<238?.35:0)+Math.min(1,((x?Math.abs(data[i]-data[i-1]):0)+(y?Math.abs(data[i]-data[i-width]):0))/60)
      map[(y+1)*stride+x+1]=total+map[y*stride+x+1]
    }
  }
  return (box:Box,w:number,h:number)=>{
    const l=Math.floor(box.x*width/w),r=Math.ceil((box.x+box.w)*width/w)
    const t=Math.floor(box.y*height/h),b=Math.ceil((box.y+box.h)*height/h)
    return (map[b*stride+r]+map[t*stride+l]-map[b*stride+l]-map[t*stride+r])/((r-l)*(b-t))
  }
}

function overlaps(a:Box,b:Box){
  return a.x<b.x+b.w&&a.x+a.w>b.x&&a.y<b.y+b.h&&a.y+a.h>b.y
}

function pixels([x,y,width,height]:number[],w:number,h:number):Box{
  const left=Math.floor(x*w/1000),top=Math.floor(y*h/1000)
  return {x:left,y:top,w:Math.ceil((x+width)*w/1000)-left,h:Math.ceil((y+height)*h/1000)-top}
}

// A sound must fit the nominated blank patch beside its own lettering.
// Never search another panel or move/shrink dialogue to make room for it.
function soundLabels(effects:PlotEffect[],placed:Label[],w:number,h:number,reserved:Box[]){
  const originals=effects.map(e=>pixels(e.bounds,w,h))
  const size=Math.min(32,Math.round(w*.017))
  if(size<10)return
  for(const [i,e] of effects.entries()){
    const area=pixels(e.space,w,h),origin=originals[i]
    const width=Math.ceil(size*([...e.translation].length+1)),height=Math.ceil(size*1.9)
    if(width>area.w||height>area.h)continue
    const x=area.x+Math.floor((area.w-width)/2),y=area.y+Math.floor((area.h-height)/2)
    const box={x,y,w:width,h:height}
    const dx=Math.max(0,x-origin.x-origin.w,origin.x-x-width)
    const dy=Math.max(0,y-origin.y-origin.h,origin.y-y-height)
    if(Math.hypot(dx,dy)>size*3||[...originals,...placed,...reserved].some(o=>overlaps(o,box)))continue
    placed.push({...box,lines:[e.translation],size,effect:true,origin})
  }
}

export function layoutLabels(notes:InlineNote[],dialogue:number,w:number,h:number,cost:(b:Box,w:number,h:number)=>number,reserved:Box[]=[]){
  const entries=notes.slice(0,dialogue).flatMap(note=>'position' in note?
    [{position:note.position,text:normalizeDisplayText(note.translation)}]:[]).filter(n=>n.text)
  const effects=plotEffects(notes.slice(dialogue))
  const preferred=Math.max(1,Math.min(42,Math.round(w*.028)))
  let best:Label[]=[],bestScore=Infinity
  // A slightly smaller label on blank paper is preferable to touching art.
  for(let size=preferred;size>=1;size--){
    const placed:Label[]=[]
    let busy=0
    for(const {position,text} of entries){
      const font=size
      const lines=balanceTranslationLines(text,w*(text.length>38?.74:.44),font)
      const bw=Math.ceil((Math.max(...lines.map(line=>[...line].length))*1.04+1.1)*font)
      const bh=Math.ceil((lines.length*1.28+.72)*font)
      const gap=Math.ceil(font*.27),rx=w-bw-gap*2,ry=h-bh-gap*2
      if(rx<0||ry<0)break
      const ax=/左/.test(position)?.19:/右/.test(position)?.81:.5
      const ay=/上|頂/.test(position)?.15:/下|底/.test(position)?.85:.5
      let score=Infinity,chosen:Label|undefined
      for(let yi=0;yi<=24;yi++)for(let xi=0;xi<=16;xi++){
        const x=gap+Math.round(rx*xi/16),y=gap+Math.round(ry*yi/24)
        if(placed.some(p=>x<p.x+p.w+gap&&x+bw+gap>p.x&&y<p.y+p.h+gap&&y+bh+gap>p.y))continue
        const box={x,y,w:bw,h:bh}
        if(reserved.some(other=>overlaps(other,box)))continue
        const detail=cost(box,w,h)
        // Give an empty patch absolute priority for old, unlocated text.
        // On a full-bleed page prefer quiet outer margins over the focal area.
        const edge=Math.min(x/w,(w-x-bw)/w,y/h,(h-y-bh)/h)
        const candidate=(detail>.006?2+edge:0)+detail*9+((x+bw/2)/w-ax)**2+((y+bh/2)/h-ay)**2*1.7
        if(candidate<score){score=candidate;chosen={...box,lines,size:font,effect:false}}
      }
      if(!chosen)break
      const detail=cost(chosen,w,h)
      if(detail>.006)busy+=1+detail
      placed.push(chosen)
    }
    if(placed.length===entries.length){
      const penalty=busy+(preferred-size)/preferred
      if(penalty<bestScore){best=placed;bestScore=penalty}
      if(!busy||size<=preferred*.77){
        soundLabels(effects,best,w,h,reserved)
        return best
      }
    }
  }
  if(best.length){soundLabels(effects,best,w,h,reserved);return best}
  throw new Error('譯文字數超出畫面可放置範圍。')
}

// Match in both directions. Two scripts pointing at one bubble, two plausible
// bubbles for one hint, or a contradictory hint must not erase either source.
function distance(note:InlineNote,target:Balloon,w:number,h:number){
  if(!('position' in note)||/旁白|標題|招牌|格外/u.test(note.position))return Infinity
  const {x,y,width,height}=target.ink
  const dx=(x+width/2)/w-(/左/.test(note.position)?.24:/右/.test(note.position)?.76:.5)
  const dy=(y+height/2)/h-(/上|頂/.test(note.position)?.18:/下|底/.test(note.position)?.82:.5)
  return dx*dx+dy*dy
}
function matches(note:InlineNote,targets:Balloon[],w:number,h:number){
  const scores=targets.map(target=>({target,score:distance(note,target,w,h)})).sort((a,b)=>a.score-b.score)
  if(scores.length&&scores[0].score<.16&&(!scores[1]||scores[1].score-scores[0].score>.045))return scores[0].target
}

export function matchDialogue(speech:InlineNote[],targets:Balloon[],w:number,h:number){
  const score=(i:number,t:Balloon)=>distance(speech[i],t,w,h)
  if(speech.length===2&&targets.length===2){
    const [a,b]=targets
    const ab=score(0,a)+score(1,b),ba=score(0,b)+score(1,a)
    const [first,last]=ab<ba?[a,b]:[b,a]
    // "Upper" and "lower" in a linked pair are relative to that pair.
    // Require both cues to agree with the order inside that very balloon.
    const linked=a.linked!==undefined&&a.linked===b.linked
    const upper=speech[first.ink.y<last.ink.y?0:1],lower=speech[first.ink.y<last.ink.y?1:0]
    const ordered=linked&&'position' in upper&&'position' in lower&&/上|頂/u.test(upper.position)&&/下|底/u.test(lower.position)
    const max=ordered?.30:.16
    if(Math.abs(ab-ba)>.08&&score(0,first)<max&&score(1,last)<max)return [first,last]
  }
  const mapping=speech.map(note=>matches(note,targets,w,h))
  return mapping.map((t,i)=>{
    if(!t||t.linked!==undefined&&!targets.filter(other=>t.linked===other.linked).every(other=>mapping.includes(other)))return
    const other=mapping.findIndex((v,j)=>v===t&&i!==j)
    if(other<0||speech.length===2&&score(i,t)<.035&&score(other,t)>.12)return t
  })
}

// A single edge lacks the matching half used by inspectSeam. Require
// closely grouped strokes on light paper with a clear line gap behind
// them. Hatching that continues into the artwork is not a line of text.
function hasClippedLine(data:Buffer,w:number,y:number){
  const marks=cutStrokes(data,w,y)
  const step=y===0?1:-1
  const depth=Math.min(Math.ceil(w*.07),data.length/(4*w)-1)
  const light=(x:number,row:number)=>{
    const i=(row*w+x)*4
    return Math.min(data[i],data[i+1],data[i+2])>222
  }
  for(let i=3;i<marks.length;i++){
    const x=marks[i-3],end=marks[i],span=end-x
    if(span<w*.032||span>w*.27||Math.max(marks[i-2]-x,marks[i-1]-marks[i-2],end-marks[i-1])>w*.15)continue
    let paper=0
    for(let k=x;k<end;k++)if(light(k,y))paper++
    if(paper<span*.40)continue
    let gap=0
    for(let dy=1;dy<=depth;dy++){
      const row=y+step*dy
      let k=x
      while(k<=end&&light(k,row))k++
      if(k<=end)gap=0
      else if(++gap>=2)return true
    }
  }
  return false
}

export function inlineLettering(file:string|Buffer,notes:InlineNote[],dialogue:number):Promise<Buffer>
export function inlineLettering(file:string|Buffer,notes:InlineNote[],dialogue:number,strict:true):Promise<Buffer|undefined>
export async function inlineLettering(file:string|Buffer,notes:InlineNote[],dialogue:number,strict=false):Promise<Buffer|undefined>{
  let base=sharp(file,{limitInputPixels:40_000_000}).rotate()
  const {width:w,height:h}=(await base.metadata()).autoOrient
  const reserved:Box[]=[]
  if(dialogue&&w*h<=4_000_000){
    const data=await pagePixels(file)
    const targets=balloons(data,w,h)
    if(!targets.length)targets.push(...balloons(data,w,h,true))
    for(const {room:{x,y,width,height}} of targets)reserved.push({x,y,w:width,h:height})
    const speech=notes.slice(0,dialogue),rest:InlineNote[]=[]
    const mapping=matchDialogue(speech,targets,w,h)
    // A detached fragment at a strip boundary can be closer to the location
    // cue than the only complete balloon. Never erase that other balloon.
    const above=hasClippedLine(data,w,0),below=hasClippedLine(data,w,h-1)
    for(const [i,note] of speech.entries())if('position' in note){
      if(above&&/上|頂/u.test(note.position)||below&&/下|底/u.test(note.position)){
        const link=mapping[i]?.linked
        if(link!==undefined)mapping.forEach((t,k)=>{if(t?.linked===link)mapping[k]=undefined})
        mapping[i]=undefined
      }
    }
    const layers:OverlayOptions[]=[]
    for(const [i,note] of speech.entries()){
      const target=mapping[i]
      const layer=target&&await replaceDialogue(data,w,target,note.translation)
      if(!layer&&target?.linked!==undefined){
        // Discard the entire working copy if either linked text cannot fit.
        layers.length=0
        break
      }
      if(!layer||!target){rest.push(note);continue}
      layers.push(layer)
    }
    if(layers.length){
      const edited=sharp(data,{raw:{width:w,height:h,channels:4}}).composite(layers).png({compressionLevel:2})
      if(!rest.length&&notes.length===dialogue)return edited.toBuffer()
      base=sharp(await edited.toBuffer())
      notes=[...rest,...notes.slice(dialogue)]
      dialogue=rest.length
    }
  }
  if(strict&&dialogue)return
  const preview=dialogue?await base.clone().resize(300,600,{fit:'inside'}).removeAlpha().greyscale().raw().toBuffer({resolveWithObject:true}):null
  const labels=layoutLabels(notes,dialogue,w,h,preview?texture(preview.data,preview.info.width,preview.info.height):()=>0,reserved)
  const safe:Label[]=[]
  for(const label of labels){
    if(label.origin){
      // Check every pixel, including padding, on the actual reading image.
      // Even a hairline, screen tone or coloured background vetoes the overlay.
      const patch=await base.clone().extract({left:label.x,top:label.y,width:label.w,height:label.h})
        .toColourspace('srgb').ensureAlpha().raw().toBuffer()
      if(patch.some(channel=>channel<242))continue
      // A misplaced source box on plain paper is not evidence of a sound.
      const {x,y,w,h}=label.origin
      const ink=await base.clone().extract({left:x,top:y,width:w,height:h})
        .resize(96,96,{fit:'inside',withoutEnlargement:true}).flatten({background:'white'}).greyscale().raw().toBuffer()
      if(Math.max(...ink)-Math.min(...ink)<50)continue
    }
    safe.push(label)
  }
  if(!safe.length)return base.png({compressionLevel:2}).toBuffer()
  const overlay=safe.map(({x,y,w:width,h:height,size,lines,effect})=>{
    const cx=x+width/2,cy=y+height/2
    return lines.map((line,i)=>{
      const tag='<text x="'+cx+'" y="'+(cy+size*(.355+(i-(lines.length-1)/2)*1.28))+'" text-anchor="middle" font-size="'+size+'" font-weight="'+(effect?500:600)+'"'
      const halo=effect?'':tag+' stroke="#fff" stroke-width="'+(size*.15)+'" stroke-linejoin="round">'+xml(line)+'</text>'
      return halo+tag+' fill="#18141c">'+xml(line)+'</text>'
    }).join('')
  }).join('')
  const input=Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="'+w+'" height="'+h+'" font-family="Noto Sans CJK HK, sans-serif">'+overlay+'</svg>')
  return base.composite([{input}]).png({compressionLevel:2}).toBuffer()
}

// Catch the original wording still visible behind a new caption even when
// visual review misses it. A strict match requires the same dark strokes
// and paper between them inside a measured balloon, not just a similar box.
export async function retainedDialogue(page:DirectPage,edited:Buffer,speech:InlineNote[]){
  const {width:w,height:h}=page
  if(w*h>4_000_000)return false
  const before=await pagePixels(page.image)
  const targets=balloons(before,w,h)
  if(!targets.length)targets.push(...balloons(before,w,h,true))
  const mapped=matchDialogue(speech,targets,w,h)
  if(!mapped.some(Boolean))return false
  const after=await pagePixels(edited)
  for(const target of mapped){
    if(!target)continue
    const {ink}=target
    let strokes=0,same=0,extra=0
    for(let y=ink.y;y<ink.y+ink.height;y++)for(let x=ink.x;x<ink.x+ink.width;x++){
      const i=(y*w+x)*4
      const a=before[i]+before[i+1]+before[i+2],b=after[i]+after[i+1]+after[i+2]
      if(a<420){strokes++;if(b<492)same++}
      else if(a>680&&b<492)extra++
    }
    if(strokes>=55&&same>=strokes*.95&&extra<strokes*.08)return true
  }
  return false
}
