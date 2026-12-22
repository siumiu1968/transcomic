import sharp from 'sharp'
import { balanceTranslationLines, normalizeDisplayText } from './renderer.js'
import type { PageNote } from './types.js'

interface Box {x:number;y:number;w:number;h:number}
interface Label extends Box {lines:string[];size:number;effect:boolean}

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

export function layoutLabels(notes:PageNote[],dialogue:number,w:number,h:number,cost:(b:Box,w:number,h:number)=>number){
  const entries=notes.map(({position,translation},i)=>({position,text:normalizeDisplayText(translation),effect:i>=dialogue})).filter(n=>n.text)
  // Retry packing at a smaller font if different lines share a location.
  for(let size=Math.max(1,Math.min(76,Math.round(w*.041)));size>=1;size--){
    const placed:Label[]=[]
    for(const {position,text,effect} of entries){
      const font=effect?size*1.07:size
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
        if(candidate<score){score=candidate;chosen={...box,lines,size:font,effect}}
      }
      if(!chosen)break
      placed.push(chosen)
    }
    if(placed.length===entries.length)return placed
  }
  throw new Error('譯文字數超出畫面可放置範圍。')
}

export async function inlineLettering(file:string|Buffer,notes:PageNote[],dialogue:number){
  const base=sharp(file,{limitInputPixels:40_000_000}).rotate()
  const {width:w,height:h}=(await base.metadata()).autoOrient
  const {data,info}=await base.clone().resize(120,240,{fit:'inside'}).removeAlpha().greyscale().raw().toBuffer({resolveWithObject:true})
  const labels=layoutLabels(notes,dialogue,w,h,texture(data,info.width,info.height))
  const overlay=labels.map(({x,y,w:width,h:height,size,lines,effect})=>{
    const cx=x+width/2,cy=y+height/2
    const plate=effect?'':'<rect x="'+(x+1)+'" y="'+(y+1)+'" width="'+(width-2)+'" height="'+(height-2)+'" rx="'+size*.48+'" fill="#fff" fill-opacity=".97" stroke="#24202a" stroke-width="'+Math.max(1,size*.045)+'"/>'
    return plate+lines.map((line,i)=>{
      const tag='<text x="'+cx+'" y="'+(cy+size*(.355+(i-(lines.length-1)/2)*1.28))+'" text-anchor="middle" font-size="'+size+'" font-weight="'+(effect?900:600)+'"'
      const end='>'+xml(line)+'</text>'
      const outline=effect?tag+' stroke="#18141c" stroke-linejoin="round" stroke-width="'+size*.18+'"'+end:''
      return outline+tag+' fill="'+(effect?'white':'#18141c')+'"'+end
    }).join('')
  }).join('')
  const input=Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="'+w+'" height="'+h+'" font-family="Noto Sans CJK HK, sans-serif">'+overlay+'</svg>')
  return base.composite([{input}]).png({compressionLevel:2}).toBuffer()
}
