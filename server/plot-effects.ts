import { hasDialect } from './gpt-continuity.js'
import type { PageNote } from './types.js'

// Both boxes use page-relative [x, y, width, height] on a 1000 by 1000 grid.
// A location hint or an old free-form annotation alone cannot authorise a label.
export interface PlotEffect {
  essential:true
  translation:string
  bounds:number[]
  space:number[]
}
export type InlineNote=PageNote|PlotEffect

const box={type:'array',items:{type:'integer'},minItems:4,maxItems:4}
export const effectSchema={type:'array',maxItems:2,items:{
  type:'object',additionalProperties:false,required:['essential','translation','bounds','space'],
  properties:{essential:{type:'boolean'},translation:{type:'string'},bounds:box,space:box},
}}

function validBox(v:unknown):v is number[]{
  if(!Array.isArray(v)||v.length!==4||!v.every(Number.isSafeInteger))return false
  const [x,y,w,h]=v
  return x>=0&&y>=0&&w>0&&h>0&&x+w<=1000&&y+h<=1000
}

export function plotEffects(values:unknown):PlotEffect[]{
  if(!Array.isArray(values))return []
  const result:PlotEffect[]=[]
  for(const item of values){
    if(item?.essential!==true)continue
    const {translation,bounds,space}=item
    if(typeof translation!=='string'||!/^\p{Script=Han}{1,4}$/u.test(translation)||hasDialect(translation)||
      /開門|關門|門聲|腳步|走路|移動|動作|摩擦|擬聲|音效|字樣|人物|效果|表示|譯註|未譯/u.test(translation)||
      !validBox(bounds)||!validBox(space))continue
    if(result.some(e=>e.bounds.every((v,i)=>v===bounds[i])))continue
    result.push({essential:true,translation,bounds,space})
    if(result.length===2)break
  }
  return result
}
