import sharp from 'sharp'
import { Converter } from 'opencc-js'
import { buildOcrHints, detectOcrWordsDetailed, type OcrDetection } from './ocr.js'
import { groupAnchorHints, type OcrAnchor } from './translator.js'
import { matchingTerms } from './glossary.js'
import { lostNegation } from './local-dialogue.js'
import { noteFor, translateLines } from './local-vision.js'
import { distinctRows } from './story.js'
import type { PageNote, PageRow, SeriesMemoryEntry, TranslationResult } from './types.js'

const traditional = Converter({from:'cn',to:'tw'})
const normalized = (s:string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'')

export function adjacentStrips(a:PageRow,b:PageRow) {
  return a.chapter_id===b.chapter_id && a.position+1===b.position &&
    a.status==='completed' && b.status==='completed' &&
    a.width===b.width && a.width>=360 && a.width<=3000 &&
    Math.min(a.height,b.height)>=a.width*.31 && Math.max(a.height,b.height)>a.width*1.65
}

// The split must pass through a row of letters, not just the space between
// two independent balloons. Never use the joined image for rendering.
export function crossesCut(anchor:OcrAnchor) {
  const source=anchor.text
  return (anchor.confidence??0)>=90 && (anchor.rows?.length??0)>=2 &&
    !!anchor.rows?.some(r=>r.y<495 && r.y+r.height>510) &&
    anchor.box.y>3 && anchor.box.y+anchor.box.height<997 &&
    source.length<=450 && (source.match(/[a-z]{2,}/giu)?.length??0)>=4 &&
    !/https?:|www\.|\.com\b|\.org\b|copyright|translation by|read early|all rights reserved/iu.test(source)
}

export async function jointDialogue(upper:Buffer,lower:Buffer,
  detect:(image:Buffer)=>Promise<OcrDetection>=detectOcrWordsDetailed) {
  const a=sharp(upper),b=sharp(lower)
  const [{width,height},next]=await Promise.all([a.metadata(),b.metadata()])
  const depth=Math.round(width*.31)
  if(width!==next.width || Math.min(height,next.height)<depth || width<360 || width>3000) return []
  const [tail,head]=await Promise.all([a.extract({left:0,top:height-depth,width,height:depth}).png().toBuffer(),
    b.extract({left:0,top:0,width,height:depth}).png().toBuffer()])
  const band=await sharp({create:{width,height:depth*2,channels:3,background:'#fff'}})
    .composite([{input:tail,top:0,left:0},{input:head,top:depth,left:0}]).png().toBuffer()
  // Skip uninterrupted gutters, even if there is nearby text on both sides.
  const pixels=await sharp(band).extract({left:0,top:depth-3,width,height:6}).greyscale().raw().toBuffer()
  for(const half of [pixels.subarray(0,width*3),pixels.subarray(width*3)]) {
    let dark=0,light=0
    for(const p of half){if(p<116)dark++;if(p>185)light++}
    if (Math.min(dark,light)<width*.014) return []
  }
  const result=await detect(band)
  if (!result.successfulEngines.includes('rapidocr'))return []
  const rows=distinctRows(buildOcrHints(result.words,width,depth*2))
  return groupAnchorHints(rows).filter(crossesCut).slice(0,3)
}

function matches(part:string,full:string,upper:boolean) {
  if (part.length<4)return false
  if (full.includes(part) || part.includes(full)) return true
  // A clipped last/first line can be garbled. Require a substantial exact
  // prefix/suffix before considering the fragment a match.
  const n=Math.max(11,Math.ceil(part.length*.46))
  return part.length>=n && (upper ? part.slice(0,n)===full.slice(0,n) : part.slice(-n)===full.slice(-n))
}

export function missingLine(anchor:OcrAnchor,upper:TranslationResult,lower:TranslationResult) {
  const full=normalized(anchor.text)
  const fragments:PageNote[]=[]
  const repairable=new Set<PageNote>()
  let printed=false
  const pieces:string[]=[]
  for (const [page,top] of [[upper,true],[lower,false]] as const) {
    for (const region of page.regions) {
      const r=region.safe
      if(top?r.y+r.height<790:r.y>210)continue
      if(r.x>anchor.box.x+anchor.box.width || r.x+r.width<anchor.box.x)continue
      const part=normalized(region.source)
      if(matches(part,full,top)) { printed=true;pieces.push(part) }
    }
    for(const note of page.notes??[]) {
      if(!note.position.includes(top?'下':'上'))continue
      if(note.position.startsWith('左') && anchor.box.x>=500)continue
      if(note.position.startsWith('右') && anchor.box.x+anchor.box.width<=500)continue
      const part=normalized(note.source)
      if(!matches(part,full,top))continue
      fragments.push(note)
      pieces.push(part)
      if (full.includes(part) || part.length<=full.length) repairable.add(note)
    }
  }
  const brokenClause=fragments.some(n=>n.position.includes('下') &&
    /\b(?:are|were|a|the|of|from|to|my|your|will|can|should|and|but)\s*$/iu.test(n.source) &&
    /[。！？?!]$/u.test(n.translation))
  if(printed || pieces.some(p=>p.includes(full)) || (pieces.join('')===full && !brokenClause) ||
    fragments.some(n=>!repairable.has(n)))return
  return fragments
}

export async function repairJoint(anchors:OcrAnchor[],a:TranslationResult,b:TranslationResult,
  title:string,memory:SeriesMemoryEntry[]=[],send:typeof translateLines=translateLines) {
  const upper=structuredClone(a),lower=structuredClone(b)
  let changed=0
  for(const line of anchors.filter(crossesCut).slice(0,3)){
    const fragments=missingLine(line,upper,lower)
    if(!fragments) continue
    const source=line.text.replace(/\s+/gu,' ').replace(/\b(THERE['’]S)(?=NO\s)/giu,'$1 ').trim()
    const terms=matchingTerms([source],memory)
    const reply=await send({language:'zh-Hant-text',title:title.slice(0,100)||'Comic',terms,previous:[],lines:[source]})
    if(reply?.length!==1) continue
    let translation=traditional(reply[0].trim())
    if (lostNegation(source,translation)) {
      const checked=await send({language:'zh-Hant-text',title:title.slice(0,100)||'Comic',terms,previous:[],
        lines:[source+'（請仔細保留原句的否定及雙重否定。）']})
      if(checked?.length===1) translation=traditional(checked[0].trim())
    }
    if(!/\p{Script=Han}/u.test(translation) || /[~～#<>{}\p{Cc}]|[a-z]{3}/iu.test(translation) ||
      lostNegation(source,translation) || !terms.every(([,value])=>translation.includes(value))) continue
    const keep=(n:PageNote)=>!fragments.includes(n)
    upper.notes=(upper.notes??[]).filter(keep)
    if(lower.notes?.some(n=>!keep(n)))lower.notes=lower.notes.filter(keep)
    upper.notes.push(noteFor(source,translation,{...line.box,y:955,height:40}))
    changed++
  }
  return changed?{upper,lower,changed}:undefined
}

export function withJoinedNote(result:TranslationResult,other:number) {
  const prior=result as TranslationResult & {joined?:number[];skipped?:string}
  const joined=[...new Set([...(Array.isArray(prior.joined)?prior.joined:[]),other])]
  return JSON.stringify({...result,verified:true,skipped:undefined,joined})
}
