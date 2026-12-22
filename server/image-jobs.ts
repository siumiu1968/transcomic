import { createHash } from 'node:crypto'
import sharp from 'sharp'
import { config } from './config.js'
import { sourceImageIdentity, type Store } from './db.js'
import { editionTerms, matchingTerms } from './glossary.js'
import { editImage, InvalidEdit, imageModel, imageSettings } from './image-api.js'
import { buildOcrHints, detectOcrWordsDetailed, type OcrDetection } from './ocr.js'
import { findUncoveredDialogueHints } from './translator.js'
import { separateEstimate } from './image-layout.js'
import { findResidualSourceText } from './renderer.js'
import { noStoryText } from './story.js'
import { pagePlan, solidPage } from './page-plan.js'
import { PremiumInputError, type PageInput, type PremiumSheet, type PremiumStore } from './premium.js'
import type { PageRow } from './types.js'

type Settings = ReturnType<typeof imageSettings>

// No OCR match is not proof of a blank page. Ask for review before spending
// on illustrations, logos or pages where the detectors could not read text.
export function dialogueFound(detection:OcrDetection,width:number,height:number) {
  const hints=buildOcrHints(detection.words,width,height)
  return findUncoveredDialogueHints(hints,{regions:[]}).length>0
}
// Compare the restored page, never the combined canvas. A single unchanged
// page can otherwise be hidden by a successful edit in the other half.
async function checkPage(original:Buffer, translated:Buffer, before:OcrDetection, detect:(image:Buffer)=>Promise<OcrDetection>) {
  const pixels=(input:Buffer)=>sharp(input,{limitInputPixels:40_000_000}).rotate()
    .flatten({background:'#fff'}).toColourspace('srgb').removeAlpha().raw().toBuffer({resolveWithObject:true})
  const source=await pixels(original)
  const {width:imageWidth,height:imageHeight}=source.info
  const edited=await pixels(translated)
  if(edited.info.width!==imageWidth || edited.info.height!==imageHeight)return '譯圖尺寸不符'
  if (source.data.equals(edited.data) || await solidPage(translated)) return '未見有效改動'
  if (!before.successfulEngines.length) return '無法核對原文'
  const hints=buildOcrHints(before.words,imageWidth,imageHeight)
  const regions=findUncoveredDialogueHints(hints,{regions:[]}).map((h,i)=>({
    id:i+1,source:h.text,safe:h.box,bubble:h.box,translation:'',kind:'speech' as const,
  }))
  if (!regions.length) return '需手動核對文字'
  // Do not publish a generative edit that has substantially altered the art
  // outside the original lettering. Ignore minor re-encoding differences.
  const mask=new Uint8Array(imageWidth*imageHeight)
  for(const {box} of hints) {
    const x0=Math.max(0,Math.floor((box.x-12)*imageWidth/1000))
    const x1=Math.min(imageWidth,Math.ceil((box.x+box.width+12)*imageWidth/1000))
    const y0=Math.max(0,Math.floor((box.y-10)*imageHeight/1000))
    const y1=Math.min(imageHeight,Math.ceil((box.y+box.height+10)*imageHeight/1000))
    for(let y=y0;y<y1;y++)mask.fill(1,y*imageWidth+x0,y*imageWidth+x1)
  }
  let outside=0,changed=0
  for(let i=0;i<mask.length;i++){
    if(mask[i])continue
    outside++
    const p=i*3
    if (Math.abs(source.data[p]-edited.data[p])+Math.abs(source.data[p+1]-edited.data[p+1])+
      Math.abs(source.data[p+2]-edited.data[p+2])>150) changed++
  }
  if (!outside || changed>Math.max(160,outside*.004)) return '文字外的畫面有改動，請先核對'
  const after=await detect(translated)
  if (!after.successfulEngines.length) return '無法核對譯圖'
  const left=findResidualSourceText(before.words,after.words,regions,
    {imageWidth,imageHeight,minimumSourceConfidence:80,minimumRenderedConfidence:80})
  if (left.length) return '可能仍有原文'
  return ''
}

type PageKey = { position: number; hash: string; source: string; baseJob?:string }
interface Edit {
  id: string; chapter_id: number; pages: string; status: 'queued' | 'running' | 'completed' | 'review' | 'failed'
  error: string; created_at: string; input_tokens?: number; output_tokens?: number
}

export function identity(p:PageRow) {
  return createHash('sha256').update(JSON.stringify([sourceImageIdentity(p.source_url),p.scramble,p.width,p.height])).digest('hex')
}
const pageKeys = (j:Edit) => JSON.parse(j.pages) as PageKey[]
const display = (j:Edit) => ({
  id:j.id, chapterId:j.chapter_id, positions:pageKeys(j).map(p=>p.position), status:j.status, error:j.error,
  createdAt:j.created_at, inputTokens:j.input_tokens, outputTokens:j.output_tokens,
})

export class ImageJobs {
  private working?: Promise<void>
  private preparing = false
  private stopping = false

  constructor(private store:Store, private sheets:PremiumStore, private settings:Settings = imageSettings(),
    private edit:typeof editImage = editImage, private detect:(image:Buffer)=>Promise<OcrDetection> = detectOcrWordsDetailed) {
    // Separate ledger: standard jobs can never be resumed with a paid model.
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS premium_edits(
        id TEXT PRIMARY KEY, chapter_id INTEGER NOT NULL, pages TEXT NOT NULL,
        status TEXT NOT NULL, error TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        budget_until TEXT NOT NULL, input_tokens INTEGER, output_tokens INTEGER
      );
      CREATE TABLE IF NOT EXISTS gpt_requests(
        id INTEGER PRIMARY KEY, job_id TEXT NOT NULL, model TEXT NOT NULL, budget_until TEXT NOT NULL,
        input_tokens INTEGER, output_tokens INTEGER, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS gpt_budget ON gpt_requests(budget_until);
      CREATE INDEX IF NOT EXISTS premium_chapter ON premium_edits(chapter_id);
      CREATE INDEX IF NOT EXISTS premium_budget ON premium_edits(budget_until);
      UPDATE premium_edits SET status='failed', error='處理中斷，請先核對用量。未有自動重送。' WHERE status='running';
    `)
  }

  status(allowed:boolean) {
    const opt=allowed ? this.settings : undefined
    if (!opt || opt.end<=Date.now()) return { allowed, automatic:false, mode:'assisted' as const, remaining:0 }
    if (opt.limit===null && opt.edits===null) return {
      allowed,automatic:true,mode:'automatic' as const,model:imageModel,remaining:null,editsRemaining:null,
    }
    const used=this.store.db.prepare(`SELECT
      (SELECT COUNT(*) FROM premium_edits WHERE budget_until=?) AS single,
      COUNT(*) AS total,COUNT(*) FILTER(WHERE model=?) AS edits FROM gpt_requests WHERE budget_until=?`)
      .get(opt.until,imageModel,opt.until) as {single:number;total:number;edits:number}
    const remaining=opt.limit===null?null:Math.max(0,opt.limit-used.single-used.total)
    const editsRemaining=opt.edits===null?remaining:Math.max(0,Math.min(remaining??Infinity,opt.edits-used.single-used.edits))
    return { allowed, automatic:true, mode:'automatic' as const, model:imageModel, remaining, editsRemaining, until:opt.until }
  }

  private records(chapterId:number) {
    return this.store.db.prepare('SELECT * FROM premium_edits WHERE chapter_id=? ORDER BY rowid DESC').all(chapterId) as unknown as Edit[]
  }

  correcting(chapterId:number){
    return !!this.store.db.prepare("SELECT 1 FROM premium_edits WHERE chapter_id=? AND status IN ('queued','running')")
      .get(chapterId)
  }

  published(id:string) {
    const row=this.store.db.prepare("SELECT chapter_id FROM premium_edits WHERE id=? AND status='completed'").get(id) as {chapter_id:number}|undefined
    if(!row)return false
    return [...this.pageUrls(row.chapter_id,this.store.listPages(row.chapter_id)).values()].some(url=>url.includes('/'+id+'/'))
  }

  history(chapterId:number) { return this.records(chapterId).map(display) }

  async results(chapterId:number) {
    const current=this.store.listPages(chapterId)
    const reviewed=new Set(this.records(chapterId).filter(j=>(j.status==='completed'||j.status==='review') &&
      pageKeys(j).every(k=>current.some(p=>p.position===k.position&&identity(p)===k.source))).map(j=>j.id))
    return (await this.sheets.list(chapterId)).filter(s=>s.provider!=='openai' || s.state==='review' && reviewed.has(s.id))
  }

  recent() {
    const rows=this.store.db.prepare(`
      SELECT e.*,c.series_hid,s.title AS series_title,c.number AS chapter_number
      FROM premium_edits e JOIN chapters c ON c.id=e.chapter_id JOIN series s ON c.series_hid=s.hid
      ORDER BY e.rowid DESC LIMIT 160
    `).all() as unknown as (Edit & {series_hid:string;series_title:string;chapter_number:number})[]
    return rows.map(j=>({
      id:j.id,chapter_id:j.chapter_id,series_hid:j.series_hid,series_title:j.series_title,chapter_number:j.chapter_number,
      error:j.error,created_at:j.created_at,status:j.status,engine:'image' as const,model:imageModel,
      positions:display(j).positions,total_pages:pageKeys(j).length,current_page:j.status==='completed'||j.status==='review'?pageKeys(j).length:0,
    }))
  }

  pageUrls(chapterId:number, pages:PageRow[]) {
    const urls=new Map<number,string>()
    for (const job of this.records(chapterId)) if (job.status==='completed') {
      for (const key of pageKeys(job)) {
        if (urls.has(key.position)) continue
        const page=pages.find(p=>p.position===key.position)
        if(key.baseJob!==undefined){
          const base=this.store.db.prepare('SELECT job_id FROM gpt_pages WHERE chapter_id=? AND position=? AND source=?')
            .get(chapterId,key.position,key.source)
          if((base?.job_id??'')!==key.baseJob)continue
        }
        if (page && key.source===identity(page)) urls.set(key.position,'/transcomic/api/premium/'+job.id+'/pages/'+key.position)
      }
    }
    return urls
  }

  async start(chapterId:number, inputs:PageInput[], includeUncertain = false, combine = false) {
    const settings=this.settings
    if (!settings || settings.end<=Date.now() || this.stopping) throw new PremiumInputError('未啟用自動圖片翻譯或額度已到期。')
    if (this.preparing) throw new PremiumInputError('正在準備譯圖，請稍候。')
    this.preparing=true
    try {
      const pages = this.store.listPages(chapterId)
      if (!inputs.length || inputs.length>2 || new Set(inputs.map(p=>p.position)).size!==inputs.length ||
          inputs.some(p=>!pages.some(row=>row.position===p.position))) throw new PremiumInputError('每次請選擇 1 至 2 頁')
      const jobs = this.records(chapterId)
      const keys:PageKey[]=[], pending=[], skipped:number[]=[], reused:number[]=[]
      const originals=new Map<number,{image:Buffer;ocr:OcrDetection}>()
      const uncertain:number[]=[]
      let last:Edit | undefined
      for (const item of inputs) {
        const page=pages.find(p=>p.position===item.position)!
        const hash=createHash('sha256').update(item.image).digest('hex')
        const source=identity(page)
        const prior=jobs.find(j=>j.status!=='failed' && pageKeys(j).some(k=>k.baseJob===undefined&&k.position===item.position && k.hash===hash && k.source===source))
        if (prior) {
          reused.push(item.position)
          if (last?.status!=='running') last=prior
          continue
        }
        const plan=await pagePlan(item.image)
        if (!plan.fragments.length) { skipped.push(item.position); continue }
        const ocr=await this.detect(item.image)
        if (!includeUncertain && noStoryText(ocr)) { skipped.push(item.position); continue }
        originals.set(item.position,{image:item.image,ocr})
        if (!includeUncertain && !dialogueFound(ocr,plan.width,plan.height)) {
          uncertain.push(item.position)
        }
        keys.push({position:item.position,hash,source})
        pending.push({...item,...plan})
      }
      pending.sort((a,b)=>a.position-b.position)
      const alternative=combine ? undefined : separateEstimate(pending)
      if (uncertain.length || alternative) return { skipped, reused, uncertain, alternative }
      if (!pending.length) return {skipped,reused,job:last&&display(last)}
      if (this.working || this.stopping || this.correcting(chapterId)) throw new PremiumInputError('圖片服務正處理另一組，請在完成後再試。')
      if (this.status(true).editsRemaining===0) throw new PremiumInputError('本期圖片翻譯次數已用完。')
      const book=this.store.getChapter(chapterId)!
      const lines=pending.map(p=>originals.get(p.position)!.ocr.words.map(w=>w.text).join(' ').slice(0,8000))
      const editorial=await editionTerms(config.dataDir,book.series_hid)
      const terms=matchingTerms(lines,[...editorial['zh-Hant']??[],...this.store.seriesMemory(book.series_hid,lines.join('\n'))])
      const sheet=await this.sheets.prepareAuto(chapterId,pending,imageModel,terms)
      const png=await this.sheets.image(sheet.id,'source')
      if (this.stopping || settings.end<=Date.now()) throw new PremiumInputError('圖片翻譯額度已到期。')
      const reserve=this.store.db.prepare(`
        INSERT INTO premium_edits(id,chapter_id,pages,status,budget_until)
        SELECT ?,?,?,'running',? WHERE (? IS NULL OR (SELECT COUNT(*) FROM premium_edits WHERE budget_until=?)+(SELECT COUNT(*) FROM gpt_requests WHERE budget_until=?)<?)
          AND (? IS NULL OR (SELECT COUNT(*) FROM premium_edits WHERE budget_until=?)+(SELECT COUNT(*) FROM gpt_requests WHERE budget_until=? AND model=?)<?)
          AND NOT EXISTS (SELECT 1 FROM premium_edits WHERE status='running')
      `).run(sheet.id,chapterId,JSON.stringify(keys),settings.until,settings.limit,settings.until,settings.until,settings.limit,settings.edits,settings.until,settings.until,imageModel,settings.edits)
      if (!reserve.changes) throw new PremiumInputError('圖片服務忙碌或本期次數已用完。')
      this.working=this.run(sheet,png,settings.imageKey,originals).finally(()=>{this.working=undefined})
      return { skipped,reused,job:this.history(chapterId)[0] }
    } finally { this.preparing=false }
  }

  private async run(sheet:PremiumSheet, source:Buffer, key:string, originals:Map<number,{image:Buffer;ocr:OcrDetection}>) {
    try {
      const result=await this.edit(sheet,source,key)
      this.store.db.prepare('UPDATE premium_edits SET input_tokens=?,output_tokens=? WHERE id=?')
        .run(result.inputTokens??null,result.outputTokens??null,sheet.id)
      await this.sheets.importResult(sheet.id,result.image,true)
      const warnings:string[]=[]
      for (const [position,original] of originals) {
        const translated=await this.sheets.image(sheet.id,'result',position)
        const warning=await checkPage(original.image,translated,original.ocr,this.detect).catch(()=>'無法核對譯圖')
        if (warning) warnings.push('第 '+position+' 頁'+warning)
      }
      this.store.db.prepare('UPDATE premium_edits SET status=?,error=? WHERE id=?')
        .run(warnings.length?'review':'completed',warnings.join('，'),sheet.id)
    } catch (e) {
      if(e instanceof InvalidEdit)this.store.db.prepare('UPDATE premium_edits SET input_tokens=?,output_tokens=? WHERE id=?')
        .run(e.inputTokens??null,e.outputTokens??null,sheet.id)
      const error=e instanceof PremiumInputError ? e.message : '未能核對譯圖，請檢查圖片服務。'
      this.store.db.prepare("UPDATE premium_edits SET status='failed',error=? WHERE id=?").run(error,sheet.id)
    }
  }

  async stop() { this.stopping=true; await this.working }
}
