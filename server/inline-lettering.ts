import sharp from 'sharp'
import { balanceTranslationLines, normalizeDisplayText } from './renderer.js'
import { plotEffects, type InlineNote, type PlotEffect } from './plot-effects.js'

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
      total+=Math.min(1,((x?Math.abs(data[i]-data[i-1]):0)+(y?Math.abs(data[i]-data[i-width]):0))/60)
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
function soundLabels(effects:PlotEffect[],placed:Label[],w:number,h:number){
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
    if(Math.hypot(dx,dy)>size*3||originals.some(o=>overlaps(o,box))||placed.some(p=>overlaps(p,box)))continue
    placed.push({...box,lines:[e.translation],size,effect:true,origin})
  }
}

export function layoutLabels(notes:InlineNote[],dialogue:number,w:number,h:number,cost:(b:Box,w:number,h:number)=>number){
  const entries=notes.slice(0,dialogue).flatMap(note=>'position' in note?
    [{position:note.position,text:normalizeDisplayText(note.translation)}]:[]).filter(n=>n.text)
  const effects=plotEffects(notes.slice(dialogue))
  // Retry packing at a smaller font if different lines share a location.
  for(let size=Math.max(1,Math.min(76,Math.round(w*.041)));size>=1;size--){
    const placed:Label[]=[]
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
        const candidate=cost(box,w,h)*1.4+((x+bw/2)/w-ax)**2+((y+bh/2)/h-ay)**2*1.7
        if(candidate<score){score=candidate;chosen={...box,lines,size:font,effect:false}}
      }
      if(!chosen)break
      placed.push(chosen)
    }
    if(placed.length===entries.length){
      soundLabels(effects,placed,w,h)
      return placed
    }
  }
  throw new Error('譯文字數超出畫面可放置範圍。')
}

export async function inlineLettering(file:string|Buffer,notes:InlineNote[],dialogue:number){
  const base=sharp(file,{limitInputPixels:40_000_000}).rotate()
  const {width:w,height:h}=(await base.metadata()).autoOrient
  const preview=dialogue?await base.clone().resize(120,240,{fit:'inside'}).removeAlpha().greyscale().raw().toBuffer({resolveWithObject:true}):null
  const labels=layoutLabels(notes,dialogue,w,h,preview?texture(preview.data,preview.info.width,preview.info.height):()=>0)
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
    const plate=effect?'':'<rect x="'+(x+1)+'" y="'+(y+1)+'" width="'+(width-2)+'" height="'+(height-2)+'" rx="'+size*.48+'" fill="#fff" fill-opacity=".97" stroke="#24202a" stroke-width="'+Math.max(1,size*.045)+'"/>'
    return plate+lines.map((line,i)=>{
      const tag='<text x="'+cx+'" y="'+(cy+size*(.355+(i-(lines.length-1)/2)*1.28))+'" text-anchor="middle" font-size="'+size+'" font-weight="'+(effect?500:600)+'"'
      return tag+' fill="#18141c">'+xml(line)+'</text>'
    }).join('')
  }).join('')
  const input=Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="'+w+'" height="'+h+'" font-family="Noto Sans CJK HK, sans-serif">'+overlay+'</svg>')
  return base.composite([{input}]).png({compressionLevel:2}).toBuffer()
}
