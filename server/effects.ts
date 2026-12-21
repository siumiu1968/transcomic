import sharp from 'sharp'
import { Converter } from 'opencc-js'
import { noteFor, translateLines, visionAvailable, type VisionInput } from './local-vision.js'
import { detectEffects, type EffectBox } from './ocr.js'
import type { PageNote, TranslationBox, TranslationResult } from './types.js'

// Keep the original lettering. Only transcribed sound words with a known
// meaning can become notes. Never guess at the action from the surrounding art.
const sounds = new Map<string, [string, string, string]>([
  ['ドスン', ['咚！', 'ドスン', '쿵!']],
  ['ドン', ['咚！', 'ドン', '쿵!']],
  ['ドーン', ['轟！', 'ドーン', '쾅!']],
  ['ドサ', ['噗通！', 'ドサッ', '털썩!']],
  ['ドサッ', ['噗通！', 'ドサッ', '털썩!']],
  ['ガバッ', ['猛地一下', 'ガバッ', '벌떡!']],
  ['ガバ', ['猛地一下', 'ガバッ', '벌떡!']],
  ['パッ', ['唰！', 'パッ', '팟!']],
  ['バッ', ['唰！', 'バッ', '휙!']],
  ['サッ', ['唰！', 'サッ', '휙!']],
  ['ダッ', ['急促的腳步聲', 'ダッ', '타닷!']],
  ['ダダダ', ['噠噠噠！', 'ダダダ', '다다다!']],
  ['ザッ', ['沙！', 'ザッ', '사각!']],
  ['ザザッ', ['沙沙！', 'ザザッ', '사사삭!']],
  ['ガルル', ['低吼聲', 'ガルル', '으르렁']],
  ['グルル', ['低吼聲', 'グルル', '그르렁']],
  ['ウオオ', ['吼——！', 'ウオオ！', '우오오!']],
  ['ガオオ', ['吼——！', 'ガオオ！', '크아앙!']],
  ['ブスッ', ['噗哧！', 'ブスッ', '푹!']],
  ['ビュン', ['咻！', 'ビュン', '슝!']],
  ['ズズズ', ['隆隆聲', 'ズズズ', '우르릉']],
  ['ドキッ', ['怦！', 'ドキッ', '두근!']],
  ['ギュッ', ['緊緊地', 'ギュッ', '꽉!']],
  ['シーン', ['一片寂靜', 'シーン', '정적']],
  ['GRP-HUP', ['咕嚕咕嚕', 'ぎゅぽん', '꿀꺽꿀꺽']],
  ['ぎゅぽん', ['咕嚕咕嚕', 'ぎゅぽん', '꿀꺽꿀꺽']],
  ['ZOOM', ['咻！', 'シュッ', '슝!']],
  ['BOOM', ['轟！', 'ドーン', '쾅!']],
  ['DOOM', ['轟！', 'ドン', '쿵!']],
  ['ZRRRD', ['隆隆聲', 'ズズズ', '우르릉']],
  ['VMMM', ['嗡——', 'ブーン', '우웅']],
  ['STOMP', ['踏！', 'ドン！', '쿵!']],
  ['CRK', ['喀嚓！', 'パキッ', '빠직!']],
  ['SKRRSH', ['喀啦！', 'ガガガッ', '드르륵!']],
  ['THWUD', ['咚！', 'ドサッ', '쿵!']],
  ['WHAM', ['砰！', 'バン！', '쾅!']],
  ['DRIP', ['滴答', 'ポタ', '뚝']],
  ['THUD', ['咚！', 'ドスン', '쿵!']],
  ['CRASH', ['哐啷！', 'ガシャーン', '와장창!']],
  ['RUSTLE', ['沙沙聲', 'カサカサ', '바스락']],
  ['WHOOSH', ['呼——！', 'ヒュッ', '휘익!']],
  ['TAP', ['嗒！', 'トン', '톡!']],
  ['ドッ', ['咚！', 'ドッ', '쿵!']],
  ['ドォン', ['轟！', 'ドォン', '쾅!']],
  ['ゴゴ', ['隆隆聲', 'ゴゴゴ', '우르릉']],
  ['ゴォォ', ['呼嘯聲', 'ゴォォ', '후우웅']],
  ['ポタ', ['滴答', 'ポタ', '뚝']],
  ['グサッ', ['噗哧！', 'グサッ', '푹!']],
  ['グッ', ['用力', 'グッ', '꾹']],
  ['ガッ', ['啪！', 'ガッ', '탁!']],
  ['スッ', ['輕輕一動', 'スッ', '슥']],
  ['ゆら', ['搖曳', 'ゆら', '흔들']],
  ['ピタッ', ['驟停', 'ピタッ', '뚝']],
  ['チラッ', ['瞥了一眼', 'チラッ', '힐끗']],
  ['チラ', ['瞥了一眼', 'チラ', '힐끗']],
  ['ざわ', ['一陣騷動', 'ざわ', '술렁']],
  ['ビクッ', ['一驚', 'ビクッ', '움찔']],
  ['タタタッ', ['噠噠噠！', 'タタタッ', '타다닥!']],
  ['バシャッ', ['嘩啦！', 'バシャッ', '촤악!']],
  ['バシヤッ', ['嘩啦！', 'バシャッ', '촤악!']],
  ['はあ', ['呼……', 'はあ', '하아…']],
  ['はぁ', ['呼……', 'はぁ', '하아…']],
  ['STEP', ['腳步聲', 'コツ', '발소리']],
  ['PURSE', ['抿嘴', 'むっ', '꾹']],
  ['CREAK', ['吱呀', 'ギィ', '끼익']],
  ['CLACK', ['喀噠', 'カチッ', '딸깍']],
  ['FWIP', ['咻！', 'シュッ', '휙!']],
  ['HALT', ['停下腳步', 'ピタッ', '멈칫']],
  ['PULL', ['用力一拉', 'グイッ', '휙!']],
])
const simplified = Converter({from:'tw',to:'cn'})
function keyOf(source:string) {
  const key=source.normalize('NFKC').toUpperCase().replace(/^GRP-HUP\s+ぎゅ[ぼぽ]ん[! ]+GRP-HUP!?$/u,'GRP-HUP').trim().replace(/[!?.…。、ー〜~\s]+$/gu,'')
  if (/^(?:ガル|グル)ル{1,5}$/u.test(key)) return key.slice(0,3)
  if (/^(?:ウオ|ガオ)オ{1,5}$/u.test(key)) return key.slice(0,3)
  if (/^(?:ダ{3,7}|ズ{3,7})ッ?$/u.test(key)) return key.slice(0,3)
  return key
}

export function soundMeaning(source:string,lang:unknown='zh-Hant') {
  const words=sounds.get(keyOf(source))
  if (!words) return
  return lang==='ja'?words[1]:lang==='ko'?words[2]:lang==='zh-Hans'?simplified(words[0]):words[0]
}

export function withEffects(notes:PageNote[],raw:string|undefined,lang:unknown):PageNote[] {
  if(!raw) return notes
  try {
    const effects:unknown=JSON.parse(raw)
    if(!Array.isArray(effects))return notes
    const result=notes.slice()
    for(const effect of effects.slice(0,8)) {
      if(!effect || typeof effect.source!=='string' || typeof effect.position!=='string' ||
        !/^(?:中間|[左右]側|[左右]?[上下]方)$/u.test(effect.position))continue
      const translation=soundMeaning(effect.source,lang)
      if(!translation || notes.some(n=>keyOf(n.source)===keyOf(effect.source)) ||
        result.some(n=>n.position===effect.position && n.translation===translation)) continue
      // An isolated Latin OCR fragment in the same spot is often part of this glyph.
      const noise=result.findIndex(n=>n.position===effect.position && /^(?:[b-hj-z]|ss|nnt|xk)$/iu.test(n.source.trim()))
      if(noise>=0)result.splice(noise,1)
      result.push({position:effect.position,source:effect.source,translation})
    }
    return result
  } catch {return notes}
}

function contains(a:TranslationBox,b:TranslationBox) {
  const x=b.x+b.width/2, y=b.y+b.height/2
  return x>=a.x && x<=a.x+a.width && y>=a.y && y<=a.y+a.height
}

export function candidates(boxes:EffectBox[],regions:TranslationResult['regions']) {
  return boxes.filter(b=>b.confidence>=60 && b.width*b.height>=2500 && b.height>=35 &&
    !regions.some(r=>contains(r.safe,b)))
    .sort((a,b)=>b.width*b.height-a.width*a.height)
    .filter((b,i,all)=>!all.slice(0,i).some(a=>contains(a,b)))
    .slice(0,4).sort((a,b)=>a.y-b.y || b.x-a.x)
}

// No paid provider or general image endpoint can receive a crop.
export async function soundBoxes(image:Buffer) {
  return visionAvailable() && process.env.TRANSCOMIC_SFX_MODEL ? candidates(await detectEffects(image),[]) : []
}

export async function soundNotes(image:Buffer,boxes:EffectBox[],result:TranslationResult,
  send:(input:VisionInput)=>Promise<string[]|undefined>=translateLines) {
  const pending=candidates(boxes,result.regions)
  if (!pending.length) return []
  const source=sharp(image).rotate()
  const {width:w,height:h}=await source.metadata()
  if(!w||!h)return []
  const notes:PageNote[]=[]
  for(const box of pending) {
    // On dense translated pages, prefer the small Latin gloss beside the
    // original strokes. Select one recognition path per box, never both.
    const smallPrint = w/h>.58 && box.width<=235 && box.height<=210 &&
      result.regions.some(r=>/[a-z]{3}/iu.test(r.source))
    const dx=smallPrint?23:54, dy=smallPrint?23:28
    const left=Math.max(0,Math.floor(w*(box.x-dx)/1000))
    const top=Math.max(0,Math.floor(h*(box.y-dy)/1000))
    const width=Math.min(w,Math.ceil(w*(box.x+box.width+dx)/1000))-left
    const height=Math.min(h,Math.ceil(h*(box.y+box.height+dy)/1000))-top
    const crop=await source.clone().extract({left,top,width,height}).resize({width:512,height:640,fit:'inside'})
      .jpeg({quality:93}).toBuffer()
    const input:VisionInput={title:'Comic',language:smallPrint?'sfx-latin':'sfx',image:crop.toString('base64'),lines:['SFX'],terms:[],previous:[]}
    const raw=await send(input)??await send(input)
    if (!raw?.[0]) throw new Error('未能辨認畫面上的擬聲字，請重試。')
    const token=raw[0].trim()
    if(!token || token.length>28) continue
    const translation=soundMeaning(token)
    if(!translation) continue
    const note=noteFor(token,translation,box)
    if(result.regions.some(r=>keyOf(r.source)===keyOf(token)) ||
      result.notes?.some(n=>keyOf(n.source)===keyOf(token)) ||
      notes.some(n=>n.position===note.position && n.translation===translation))continue
    notes.push(note)
  }
  return notes
}
