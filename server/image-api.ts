import sharp from 'sharp'
import { imageLimits } from './image-layout.js'
import { PageProblem, rateLimit } from './gpt-errors.js'
import { PremiumInputError, type PremiumSheet, validImageSize } from './premium.js'

export const imageModel = 'gpt-image-2.6-sunburst'
export const dialogueModel = 'gpt-6-luna'
export type DialogueModel=typeof dialogueModel|'gpt-5.4-mini'|'gpt-5.4'
export function translationModel(value:unknown):DialogueModel {
  if(value===undefined||value===dialogueModel)return dialogueModel
  if(value==='gpt-5.4-mini'||value==='gpt-5.4')return value
  throw new PremiumInputError('請選擇支援的判讀及翻譯模型。')
}
export interface ImageResult {
  image: Buffer
  inputTokens?: number
  outputTokens?: number
}

export function imageSettings(env: NodeJS.ProcessEnv = process.env) {
  const key = env.TRANSCOMIC_IMAGE_API_KEY?.trim()
  if (!key) return
  const until = env.TRANSCOMIC_IMAGE_UNTIL ?? ''
  const end = until==='never' ? Infinity : Date.parse(until)
  if (until!=='never' && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u.test(until) || !Number.isFinite(end) ||
      new Date(end).toISOString() !== until.replace('Z','.000Z'))) return
  // Explicit opt-in only. The provider enforces the monthly money limit on each key.
  const provider = env.TRANSCOMIC_IMAGE_MAX_REQUESTS==='provider' && until==='never'
  const limit = provider ? null : Number(env.TRANSCOMIC_IMAGE_MAX_REQUESTS)
  const edits = env.TRANSCOMIC_IMAGE_MAX_EDITS===undefined ? limit : Number(env.TRANSCOMIC_IMAGE_MAX_EDITS)
  if (limit!==null && (!Number.isSafeInteger(limit)||limit<1||limit>10000)) return
  if (edits!==null && (!Number.isSafeInteger(edits)||edits<0||edits>(limit??10000))) return
  // Split the work by endpoint. Never replay a timed-out edit under another key.
  const imageKey = env.TRANSCOMIC_IMAGE_SECONDARY_KEY?.trim() || key
  return { key, imageKey, limit, edits, until, end }
}

export class ImageContentDeclined extends PremiumInputError {
  constructor() { super('圖片服務未能處理這組內容。') }
}

function failed(response: Response, code: unknown) {
  const status=response.status
  if (status === 402 || code === 'credit_balance_exhausted' || code === 'insufficient_quota' || code === 'billing_hard_limit_reached') return new PremiumInputError('圖片翻譯額度不足。原圖已保留。')
  if (status === 429) return rateLimit(response)
  if (status === 401 || status === 403 || status === 404) return new PremiumInputError('圖片模型未獲授權，請檢查專案權限。')
  if (code === 'content_policy_violation' || code === 'moderation_blocked') return new ImageContentDeclined()
  return new PageProblem('圖片翻譯失敗，原圖已保留。',status>=500)
}

const tokens = (n:unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined

// A successful HTTP response is not proof of a usable edit. Account for it
// once, even if the service supplied a truncated file or a different canvas.
export class InvalidEdit extends PageProblem {
  constructor(message:string,readonly inputTokens?:number,readonly outputTokens?:number){super(message)}
}
async function decodeEdit(b64:unknown,width:number,height:number,inputTokens?:number,outputTokens?:number){
  const invalid=(why:string)=>new InvalidEdit(why,inputTokens,outputTokens)
  if(typeof b64!=='string'||!b64.length)throw invalid('圖片服務未有傳回單一譯圖。')
  if(b64.length>48*1024*1024||b64.length%4===1||/[^a-zA-Z0-9+/=]/.test(b64))throw invalid('譯圖編碼無效。')
  const bytes=Buffer.from(b64,'base64')
  const canonical=bytes.toString('base64')
  if(!bytes.length||canonical!==b64&&canonical.replace(/=+$/,'')!==b64)throw invalid('譯圖編碼無效。')
  const image=sharp(bytes,{limitInputPixels:imageLimits.maxPixels,failOn:'warning'})
  const meta=await image.metadata().catch(()=>undefined)
  if(!meta||!['png','jpeg','webp'].includes(meta.format)||Number(meta.pages??1)!==1)
    throw invalid('譯圖格式無效或檔案損壞。')
  if(meta.autoOrient.width!==width||meta.autoOrient.height!==height)
    throw invalid(`圖片必須維持 ${width} × ${height}，已保留原有版本。`)
  return image.rotate().flatten({background:'#fff'}).png({compressionLevel:1}).toBuffer()
    .catch(()=>{throw invalid('譯圖檔案無法完整讀取。')})
}

export async function editImage(sheet: Pick<PremiumSheet,'model'|'width'|'height'|'prompt'>, source: Buffer, key: string, request = fetch): Promise<ImageResult> {
  if (!key || sheet.model !== imageModel || !validImageSize(sheet.width,sheet.height) || source.length > 32 * 1024 * 1024) {
    throw new PremiumInputError('圖片或模型設定不符。')
  }
  const form = new FormData()
  form.set('model',imageModel)
  form.set('image', new Blob([new Uint8Array(source)], {type:'image/png'}),'pages.png')
  form.set('prompt',sheet.prompt)
  form.set('size',sheet.width+'x'+sheet.height)
  form.set('quality','high')
  form.set('complexity','high')
  form.set('output_format','png')
  form.set('n','1')
  // One explicit edit, no redirects, streaming previews, SDK retries, or paid fallback.
  try {
    const response = await request('https://api.openai.com/v1/images/edits',{
      method:'POST', headers:{Authorization:'Bearer '+key}, body:form, redirect:'error', signal:AbortSignal.timeout(300_000),
    })
    const result = await response.json().catch(()=>null) as {
      data?: {b64_json?:string}[]; error?:{ code?:unknown }; usage?:{input_tokens?:unknown;output_tokens?:unknown}
    } | null
    if (!response.ok || result?.error) throw failed(response,result?.error?.code)
    const inputTokens=tokens(result?.usage?.input_tokens),outputTokens=tokens(result?.usage?.output_tokens)
    const b64=Array.isArray(result?.data)&&result.data.length===1?result.data[0]?.b64_json:undefined
    const image=await decodeEdit(b64,sheet.width,sheet.height,inputTokens,outputTokens)
    return {image,inputTokens,outputTokens}
  } catch (error) {
    if (error instanceof PremiumInputError) throw error
    throw new PageProblem('圖片服務連線中斷，未有自動重送。',true)
  }
}
