import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { Converter } from 'opencc-js'
import { translateLines, visionAvailable, type VisionInput } from './local-vision.js'
import { soundMeaning } from './effects.js'
import { annotate, protectArtwork } from './lettering.js'
import { containsTerm, matchingTerms } from './glossary.js'
import { findResidualSourceText, renderTranslationDetailed } from './renderer.js'
import { sourceImageIdentity } from './db.js'
import { cachedOriginalPath } from './premium.js'
import { detectOcrWordsDetailed } from './ocr.js'
import type { PageNote, PageRow, TranslationResult, SeriesMemoryEntry } from './types.js'

export type Language = 'zh-Hans'|'ja'|'ko'
const simplify=Converter({from:'tw',to:'cn'})

export function validLanguage(lang:unknown):lang is Language {
  return lang==='zh-Hans'||lang==='ja'||lang==='ko'
}

export function notesOf(raw:string):PageNote[] {
  try {
    const obj=JSON.parse(raw) as TranslationResult
    const annotations = Array.isArray(obj.notes) ? obj.notes.filter(t=>t && typeof t.source==='string' &&
      typeof t.translation==='string' && typeof t.position==='string') : []
    return annotations.slice(0,120)
  } catch { return [] }
}

export async function convert(result:TranslationResult, lang:Language, title:string, translate:(data:VisionInput)=>Promise<string[]|undefined>=translateLines,memory:SeriesMemoryEntry[]=[]) {
  const copy=structuredClone(result)
  const entries=[...copy.regions,...(copy.notes??[])]
  if (!entries.length) return copy
  if (lang==='zh-Hans') {
    for (const item of entries) item.translation=simplify(item.translation)
    return copy
  }
  // Do not ask for another transcription of a confirmed dual-script sound.
  // Single words remain contextual: a caption can be dialogue or a proper name.
  const pending=entries.filter(entry=>{
    if ('position' in entry && /[a-z]/iu.test(entry.source) && /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(entry.source)) {
      const sound=soundMeaning(entry.source,lang)
      if(sound && !matchingTerms([entry.source],memory).length) { entry.translation=sound; return false }
    }
    return true
  })
  const lines=pending.map(t=>t.source.slice(0,600).replace(/\s+/gu,' '))
  for(let i=0;i<lines.length;i+=10) {
    const group=lines.slice(i,i+10)
    const terms=matchingTerms(group,memory)
    const task=(text:string[],matches=terms)=>translate({title:title.slice(0,100)||'Comic',lines:text,language:lang,previous:[],terms:matches})
    // Alternate languages only use the private unmetered connector. A
    // single incomplete response can be retried without paying for an edit.
    const out=await task(group)??await task(group)
    const script = lang==='ja'?/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}\d]/u:/[\p{Script=Hangul}\d]/u
    const usable=(t:string)=>script.test(t)&&!/[<>{}\n→]|[a-z]{3,}/iu.test(t) && (lang==='ko'
      ? !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(t)
      : /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(t)||/^[\p{Script=Han}\d]{1,6}$/u.test(t.replace(/[\p{P}\s]/gu,'')))
    if (!out || out.length!==group.length) throw new Error('翻譯服務暫時未能提供此語言。')
    for(let j=0;j<out.length;j++) {
      let text=out[j]
      const required=terms.filter(([source])=>containsTerm(group[j],source))
      const accepted=(t:string)=>usable(t)&&required.every(([,value])=>t.includes(value))
      if(!accepted(text)){
        const backup=pending[i+j].translation.slice(0,600).replace(/\s*[~～]+\s*/gu,' ').replace(/\s+/gu,' ').trim()
        let retry=await task([required.length?group[j]:backup],required)
        if(!retry || retry.length!==1 || !accepted(retry[0])) {
          const sound='position' in pending[i+j] && soundMeaning(group[j],lang)
          retry=sound && accepted(sound) ? [sound] : await task([group[j]],required)
        }
        if(!retry || retry.length!==1 || !accepted(retry[0])) throw new Error('翻譯服務暫時未能提供此語言。')
        text=retry[0]
      }
      pending[i+j].translation=text
    }
  }
  return copy
}

type Variant={file:string;notes:PageNote[]}
export function versionOf(page:PageRow) {
  return createHash('sha256').update(JSON.stringify([sourceImageIdentity(page.source_url),page.scramble,
    page.width,page.height,page.original_path,page.translation_json,'lettering-3'])).digest('hex')
}

function variantBase(root:string,page:PageRow,lang:Language) {
  return path.join(root,'variants',String(page.chapter_id),String(page.position),lang,versionOf(page))
}

export function passthrough(page:PageRow) {
  try {
    const t=JSON.parse(page.translation_json) as TranslationResult
    return !t.regions.length && !t.notes?.length
  } catch { return false }
}

export function isVariantReady(root:string,page:PageRow,lang:Language) {
  if(passthrough(page))return !!page.original_path && existsSync(cachedOriginalPath(root,page.original_path)??'')
  const base=variantBase(root,page,lang)
  return existsSync(base+'.json')&&existsSync(base+'.webp')
}

export async function savedVariant(root:string,page:PageRow,lang:Language):Promise<Variant|undefined> {
  if(passthrough(page)) {
    const file=cachedOriginalPath(root,page.original_path)
    if (file) return {file,notes:[]}
  }
  const base=variantBase(root,page,lang)
  try {
    const notes=JSON.parse(await fs.readFile(base+'.json','utf8')) as PageNote[]
    await fs.access(base+'.webp')
    if(Array.isArray(notes)) return {file:base+'.webp',notes}
  } catch { /* No complete entry yet. */ }
}
const pending=new Map<string,Promise<Variant>>()
export async function variant(root:string,page:PageRow,language:Language,title:string,memory:SeriesMemoryEntry[]=[]):Promise<Variant> {
  const source=cachedOriginalPath(root,page.original_path)
  if (!source) throw new Error('找不到原稿')
  const base=variantBase(root,page,language)
  const folder=path.dirname(base)
  const file=base+'.webp'
  const cached=pending.get(base)
  if (cached) return cached
  const task=(async()=>{
    const ready=await savedVariant(root,page,language)
    if(ready)return ready
    const original=await fs.readFile(source)
    const current=JSON.parse(page.translation_json) as TranslationResult
    if(!current.regions.length&&!current.notes?.length)return {file:source,notes:[]}
    if(language!=='zh-Hans'&&!visionAvailable()) throw new Error('暫時未能提供此語言')
    const localized=await convert(current,language,title,translateLines,memory)
    let image:Buffer=original
    if (localized.regions.length) {
      const ocr=await detectOcrWordsDetailed(original)
      if(!ocr.successfulEngines.length) throw new Error('未能核對文字位置')
      const colours=await protectArtwork(original,localized,ocr.words)
      const render=()=>renderTranslationDetailed(original,localized,{ocrWordsOverride:ocr.words,colours})
      let finished=await render()
      if (finished.skippedRegionIds.length) {
        annotate(localized,finished.skippedRegionIds)
        finished=await render()
      }
      if (finished.expectedRegions!==finished.renderedRegions) throw new Error('未能安全嵌字')
      if(finished.expectedRegions) {
        const check=await detectOcrWordsDetailed(finished.image)
        if(!check.successfulEngines.length)throw new Error('未能核對譯文')
        const residual=findResidualSourceText(ocr.words,check.words,localized.regions,
          {imageWidth:page.width,imageHeight:page.height})
        if(residual.length) {
          annotate(localized,residual.map(r=>r.regionId))
          finished=await render()
          if (finished.expectedRegions!==finished.renderedRegions) throw new Error('未能安全嵌字')
        }
        if(finished.expectedRegions) image=finished.image
      }
    }
    const notes=localized.notes??[]
    await fs.mkdir(folder,{recursive:true,mode:0o700})
    const temp=base+'.'+randomUUID()
    try {
      await fs.writeFile(temp+'.webp',image,{mode:0o600})
      await fs.writeFile(temp+'.json',JSON.stringify(notes),{mode:0o600})
      await fs.rename(temp+'.webp',file)
      await fs.rename(temp+'.json',base+'.json')
    } finally {
      await Promise.all(['.webp','.json'].map(s=>fs.rm(temp+s,{force:true})))
    }
    return {file,notes}
  })()
  pending.set(base,task)
  try {return await task} finally {pending.delete(base)}
}
