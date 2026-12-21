import http from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import path from 'node:path'
import sharp from 'sharp'
import { Converter } from 'opencc-js'
import { localCandidates, localDialogue, lostNegation } from './local-dialogue.js'
import { containsTerm, matchingTerms } from './glossary.js'
import type { OcrAnchor, TranslationContext } from './translator.js'
import type { TranslationBox, PageNote } from './types.js'

const traditional = Converter({from:'cn',to:'tw'})
const clean = (s:string) => s.replace(/\s+/gu,' ').trim()
export function noteFor(source:string,translation:string,box:TranslationBox):PageNote {
  const y=box.y+box.height/2, x=box.x+box.width/2
  const column=x<340?'左':x>660?'右':''
  const row=y<330?'上方':y>670?'下方':'中間'
  return {source,translation,position:column ? column + (row==='中間'?'側':row) : row}
}

export interface VisionInput {
  lines:string[]
  language:'zh-Hant'|'zh-Hant-text'|'ja'|'ko'|'sfx'|'sfx-latin'
  title:string
  image?:string
  terms:[string,string][]
  previous:string[]
}
export function visionAvailable() {
  return path.isAbsolute(process.env.TRANSCOMIC_VISION_SOCKET ?? '')
}

let pending = Promise.resolve()
export async function translateLines(input:VisionInput) {
  const socketPath = process.env.TRANSCOMIC_VISION_SOCKET
  if (!socketPath || !path.isAbsolute(socketPath)) return
  const run = () => new Promise<string[]|undefined|'busy'>(resolve => {
    const req = http.request({socketPath,method:'POST',path:'/page',agent:false,signal:AbortSignal.timeout(120000),
      headers:{'Content-Type':'application/json'}},res=>{
      if (res.statusCode!==200) {
        res.resume()
        resolve(res.statusCode===429?'busy':undefined)
        return
      }
      let body=''
      res.setEncoding('utf8')
      res.on('data',chunk=>{body+=chunk; if(body.length>90000) res.destroy()})
      res.on('error',()=>resolve(undefined))
      res.on('close',()=>{ if(!res.complete) resolve(undefined) })
      res.on('end',()=>{
        try {
          const values=JSON.parse(body)
          resolve(Array.isArray(values) && values.length===input.lines.length &&
            values.every(t=>typeof t==='string' && t.trim() && t.length<=500 && !/[<>{}\p{Cc}]/u.test(t))
            ? values.map(clean) : undefined)
        } catch { resolve(undefined) }
      })
    })
    req.on('error',()=>resolve(undefined))
    req.end(JSON.stringify(input))
  })
  const task=pending.then(async()=>{
    // Only this private, unmetered connector can be retried here.
    for(const wait of [0,550,1500,3200]){
      if(wait)await delay(wait)
      const output=await run()
      if(output!=='busy')return output
    }
  })
  pending=task.then(()=>{},()=>{})
  return task
}

export function narrative(text:string) {
  return !/作画|作畫|原作|\boriginal novel\b|\bcomic \w*studio\b|(?:^|\s)(?:studio|partners|lettering|publisher|illustrated by|written by)\b|https?:|(?:credits?|copyright|(?:translat|scanlat)(?:or|ion)|lettering|art by|discord|read early|chapter \d|\.org|\.com)\b/iu.test(text)
    && (/\b(?:i|you|she|he|we|they|why|who|what|where|how|help|go|run|no|yes|stop|wait|look|come|hello|sorry|don't|can't|not|father|mother|please|thanks|okay|hurry|hey|uh+h?|ugh+|huh|and|but|so|then|now|why|well|really|fine|sure|oh|ah+|ugh+|ow+|good|there|here|wow|what|yes|sorry|again|help|hmm+|whoa)\b[?!.,…]*/iu.test(text)
      || /[a-z]{2,}[\s!?.]+[a-z]{2,}/iu.test(text) || /[a-z]{7,}/iu.test(text))
}

export async function localVision(image:Buffer,anchors:OcrAnchor[],context?:TranslationContext,
  send:typeof translateLines=translateLines) {
  if (!visionAvailable() || !anchors.length || anchors.length>80) return
  const lines=anchors.map(a=>clean(a.text).replace(/([A-Z]{2,})- +([A-Z]{2,})/gu,'$1$2'))
  const terms=matchingTerms(lines,context?.seriesMemory)
  const previous=(context?.previousRegions??[]).slice(-3).map(r=>clean(r.source+' → '+r.translation).slice(0,230))
  const jpeg=await sharp(image).rotate().resize({width:1440,height:1856,fit:'inside',withoutEnlargement:true}).jpeg({quality:90}).toBuffer()
  const title=clean(context?.seriesTitle??'').slice(0,100)||'Comic'
  let raw=await send({title,language:'zh-Hant',terms,previous,image:jpeg.toString('base64'),lines})
  const fallback=!raw
  if (fallback && localCandidates(anchors,title) && anchors.every(a=>(a.confidence??0)>=90 && narrative(a.text))) {
    // A vision request can fail to produce the specified JSON. Retain the
    // verified transcript as a margin note instead of erasing any artwork.
    raw=await send({title,language:'zh-Hant-text',terms,previous,lines})
  }
  if (!raw || raw.length!==lines.length) return
  const entries=raw.map((t,i)=>{
    const value=t.replace(/[~～]/gu,'').replace(/^[#\s]+|[#\s]+$/gu,'')
    const doubtful = lines[i].length<=3 && !/[!?]/u.test(lines[i]) && (anchors[i].confidence??100)<96
    const spoken=anchors[i].inBubble || narrative(lines[i])
    const box=anchors[i].box
    const clipped = box.y+box.height>=982 && /\b(?:am|are|is|was|were|a|the|to|my|of|from|into|your|any|you|will|like|this|them|should|just|in|what|why|how|going|but|and)\s*$/iu.test(lines[i])
    const side = fallback || clipped || (/^[~～]/u.test(t) && !spoken) || box.y<=1 || box.y+box.height>=999
    const required = !doubtful && spoken && !/^(?:SS[ S]*|(?:by\s*)?eiichiro oda|(?:\w+\.)+\w+|[a-z]+(?:studio|scans))$/iu.test(lines[i])
    // Copied isolated OCR noise on screentones must not become a new label.
    // Retain single kana, cries, meaningful punctuation and reliable single characters.
    const copiedMark = doubtful && (anchors[i].confidence??100)<75 &&
      /^\p{Script=Han}$/u.test(lines[i]) && value.trim()===lines[i]
    const text = copiedMark ? '#' : /^to be continued[.!…\s]*$/iu.test(lines[i])?'待續':value && !t.startsWith('#') && /[\p{Script=Han}\d]/u.test(value) && !/[a-z]{3,}/iu.test(value)
      ? traditional(value) : '#'
    return {text,side,index:i,required,repair: text==='#' && (required || (side && !doubtful && /\p{L}{2}/u.test(lines[i])))}
  })
  const fix = entries.filter(e=>e.repair)
  if (fix.length) {
    const resolved = await send({title:clean(context?.seriesTitle??'').slice(0,100)||'Comic',language:'zh-Hant-text',
      terms,previous,lines:fix.map(e=>lines[e.index])})
    for(const [i,entry] of fix.entries()) {
      const replacement=resolved?.[i]?.replace(/^[~～#\s]+|[~～#\s]+$/gu,'')
      if (replacement && /[\p{Script=Han}\d]/u.test(replacement) && !/[a-z]{3,}/iu.test(replacement)) {
        entry.text=traditional(replacement)
      } else if (entry.required) return
    }
  }
  const requiredTerms=(i:number)=>terms.filter(([term])=>containsTerm(lines[i],term))
  const plural=(i:number,t:string)=>/\ball (?:the |my |our |your )?\w+s\b/iu.test(lines[i]) && /[那這]一?[本個件位人張]/u.test(t)
  const problem=(i:number,t:string)=>lostNegation(lines[i],t)||plural(i,t)||
    requiredTerms(i).some(([,value])=>!t.includes(value))
  const checks=entries.filter(e=>e.text!=='#' && problem(e.index,e.text))
  if (checks.length) {
    const verified=await localDialogue(checks.map(e=>anchors[e.index]),context)
    if (verified && checks.every((e,i)=>!problem(e.index,verified[i]))) {
      for(const [i,e] of checks.entries()) e.text=traditional(verified[i])
    } else {
      const corrected=await send({title:clean(context?.seriesTitle??'').slice(0,100)||'Comic',language:'zh-Hant-text',terms,previous,
        lines:checks.map(e=>lines[e.index].slice(0,580)+(lostNegation(lines[e.index],e.text)
          ?'（譯文必須保留否定含義。）':plural(e.index,e.text)?'（這裡指全部，請保留複數。）':'（沿用指定譯名。）'))})
      if (!corrected || corrected.some((s,i)=>problem(checks[i].index,traditional(s)) || /[a-z]{3,}/iu.test(s) || !/\p{Script=Han}/u.test(s))) return
      for(const [i,e] of checks.entries()) e.text=traditional(corrected[i])
    }
  }
  return entries
}
