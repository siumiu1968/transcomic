import { GlassSelect } from './GlassSelect'
import { Disclosure } from './Fold'
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Download, Files, Upload } from 'lucide-react'
import { api, errorText, UnconfirmedSubmission } from './api'
import { watchRead } from './useReconnect'
import { Dialog, Loading, Message } from './Shared'
import type { ChapterData, Status } from './types'

interface Sheet {
  id:string; width:number; height:number; state:'prepared'|'review'; pages:Array<{position:number}>
  prompt:string; provider:'codex-imagegen'|'openai'; model:string
}
interface Edit {
  id:string; positions:number[]; status:'queued'|'running'|'completed'|'review'|'failed'; error:string
  inputTokens?:number; outputTokens?:number
}
interface History { sheets:Sheet[]; jobs:Edit[]; premium:Status['premium'] }
interface Submission { job?:Edit; alternative?:{combined:number;separate:number}; uncertain?:number[]; skipped:number[]; reused:number[]; premium:Status['premium'] }
interface Props {
  data:ChapterData; current:number; close:()=>void; refresh:()=>void
  viewImage:(page:number,urls:Record<number,string>)=>void
}

const url=(id:string) => '/transcomic/api/premium/'+id
const numbers=(positions:number[])=>positions.join('、')
const description=(s:Sheet) => '第 '+numbers(s.pages.map(p=>p.position))+' 頁，'+(s.state==='prepared'?'待匯入':s.provider==='openai'?'Premium':'手動匯入')

export function Studio({ data, current, close, refresh, viewImage }: Props) {
  const [history,setHistory]=useState<History>()
  const [chosen,setChosen]=useState([current+1])
  const [activeId,setActiveId]=useState('')
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const [readError,setReadError]=useState('')
  const [unconfirmed,setUnconfirmed]=useState(false)
  const [notice,setNotice]=useState('')
  const [copied,setCopied]=useState(false)
  const [uncertain,setUncertain]=useState<number[]>([])
  const [alternative,setAlternative]=useState<Submission['alternative']>()
  const [reload,setReload]=useState(0)
  const lock=useRef(false)
  const latest=useRef('')
  const id=data.chapter.id
  const active=history?.sheets.find(s=>s.id===activeId)
  const pending=history?.jobs.find(j=>j.status==='running'||j.status==='queued')
  const automatic=history?.premium.automatic
  const usage=history?.jobs.find(j=>j.id===active?.id)
  const remaining=history?.premium.editsRemaining??history?.premium.remaining
  const [failedId,setFailedId]=useState('')
  const done=history?.jobs.find(j=>j.status==='failed' && j.id===failedId)
  const initial=useRef(true)

  useEffect(()=>watchRead(async signal=>{
    const result=await api<History>('/premium/chapters/'+id,{signal})
    if(signal.aborted)return false
    setReadError('')
    setHistory(result)
    const running=result.jobs.find(j=>j.status==='running'||j.status==='queued')
    if(initial.current) {
      initial.current=false
      const match=result.jobs.find(j=>j.positions.includes(current+1))
      if(match?.status==='failed')latest.current=match.id
      const cached=result.sheets.find(s=>s.state==='review'&&s.pages.some(p=>p.position===current+1))
      if(cached)setActiveId(cached.id)
    }
    setFailedId(latest.current)
    if(running)latest.current=running.id
    else if(latest.current && result.jobs.some(j=>j.id===latest.current && (j.status==='completed'||j.status==='review'))) {
      setActiveId(latest.current)
      latest.current=''
      refresh()
    }
    return !!running
  },3000,e=>setReadError(errorText(e))),[current,id,reload,refresh])

  const run=async(kind:'manual'|'auto'|'upload',file?:File)=>{
    if(lock.current||!history)return
    lock.current=true;setBusy(true);setError('');setNotice('');setCopied(false)
    const positions=[...chosen].sort((a,b)=>a-b)
    try {
      if(kind==='auto'){
        const result=await api<Submission>('/premium/translate',{method:'POST',body:JSON.stringify({chapterId:id,positions,includeUncertain:!!uncertain.length,combine:!!alternative})})
        const messages=[]
        if(result.skipped.length)messages.push('第 '+numbers(result.skipped)+' 頁未偵測到文字，已保留原圖。')
        if(result.reused.length)messages.push('第 '+numbers(result.reused)+' 頁已有紀錄，未重複提交。')
        setNotice(messages.join(''))
        if (!result.job) setHistory(h=>h&&({...h,premium:result.premium}))
        setUncertain(result.uncertain??[]);setAlternative(result.alternative)
        if(result.job){
          latest.current=result.job.id
          setHistory(h=>h&&({...h,premium:result.premium,jobs:[result.job!,...h.jobs.filter(j=>j.id!==result.job!.id)]}))
          setReload(n=>n+1)
          refresh()
        }
      }else{
        const {sheet}=file&&active ?
          await api<{sheet:Sheet}>('/premium/'+active.id+'/result',{method:'PUT',headers:{'Content-Type':file.type||'image/png'},body:file}):
          await api<{sheet:Sheet}>('/premium/prepare',{method:'POST',body:JSON.stringify({chapterId:id,positions})})
        setHistory(h=>h&&({...h,sheets:[sheet,...h.sheets.filter(s=>s.id!==sheet.id)]}))
        setActiveId(sheet.id);setUncertain([]);setAlternative(undefined)
      }
    }catch(e){
      if(e instanceof UnconfirmedSubmission){setUnconfirmed(true);setReload(n=>n+1)}
      else setError(errorText(e))
    }
    finally{setBusy(false);lock.current=false}
  }
  const move=(e:KeyboardEvent<HTMLDivElement>)=>{
    if(!(e.target instanceof HTMLButtonElement))return
    const buttons=Array.from(e.currentTarget.querySelectorAll('button'))
    const columns=getComputedStyle(e.currentTarget).gridTemplateColumns.split(' ').length
    const delta:Record<string,number>={ArrowRight:1,ArrowLeft:-1,ArrowUp:-columns,ArrowDown:columns}
    if(!delta[e.key])return
    e.preventDefault()
    for(let i=buttons.indexOf(e.target)+delta[e.key];i>=0 && i<buttons.length;i+=delta[e.key]) {
      if(!buttons[i].disabled){buttons[i].focus();break}
    }
  }
  const open=(sheet:Sheet)=>{
    const urls=Object.fromEntries(sheet.pages.map(p=>[p.position,url(sheet.id)+'/pages/'+p.position]))
    viewImage(sheet.pages[0].position,urls)
  }
  const checkAgain=()=>{setError('');setReload(n=>n+1)}
  return <Dialog title="圖片翻譯" className="studio" close={close} busy={busy}>
    <div className="sheet-caption"><span>第 {data.chapter.number} 話</span><span>已選 {chosen.length} / 2 頁</span></div>
    <div role="group" aria-label="選擇頁面" className="sheet-choose" onKeyDown={move}>
      {data.pages.map(p=><button key={p.position} disabled={busy||!!pending||(!chosen.includes(p.position)&&chosen.length>=2)}
        aria-label={'第 '+p.position+' 頁'} aria-pressed={chosen.includes(p.position)} onClick={()=>{
          latest.current='';setFailedId('');setUncertain([]);setAlternative(undefined);setError('');setNotice('');setActiveId('')
          setChosen(v=>v.includes(p.position)?v.filter(n=>n!==p.position):[...v,p.position])
        }}>{p.position}</button>)}
    </div>
    {!history&&!readError&&<Loading>正在讀取紀錄…</Loading>}
    {history&&<>
      {automatic&&<p className="sheet-budget">GPT Image 2.6 · {remaining==null?'使用 API 額度':'本期最多可提交 '+remaining+' 次'}</p>}
      {!!uncertain.length&&<Message>第 {numbers(uncertain)} 頁未辨認到對白，尚未扣額。確認有文字才繼續。</Message>}
      {alternative&&<p role="status">分開譯兩頁預計共用 {alternative.separate.toLocaleString()} 個輸出 token，合圖約需 {alternative.combined.toLocaleString()} 個。尚未提交。</p>}
      {pending&&<Loading>正在翻譯第 {numbers(pending.positions)} 頁，可關閉視窗。</Loading>}
      {notice&&<p role="status">{notice}</p>}
      {done&&<Message>{done.error}</Message>}
      <div className="sheet-actions">
        {alternative&&<button className="primary" disabled={busy||!!pending} onClick={()=>{
          setChosen([Math.min(...chosen)]);setAlternative(undefined);setUncertain([]);setNotice('')
        }}>只選第 {Math.min(...chosen)} 頁</button>}
        {automatic&&!unconfirmed&&<button className={alternative?'secondary':'primary'} disabled={!chosen.length||busy||!!pending||remaining===0} onClick={()=>void run('auto')}>
          {busy?'處理中…':pending?'翻譯中…':alternative?'仍要合圖翻譯':uncertain.length?'仍要翻譯':'翻譯所選圖片'}
        </button>}
        <button className={automatic?'secondary':'primary'} disabled={!chosen.length||busy||!!pending} onClick={()=>void run('manual')}><Files/>手動合圖</button>
        {!!history.sheets.length&&<GlassSelect label="合圖及譯圖紀錄" value={active?.id??''} disabled={busy} onChange={v=>{
          setActiveId(v);setCopied(false);setError('');setNotice('');setUncertain([]);setAlternative(undefined)
        }}><option value="">查看紀錄</option>{history.sheets.map(s=><option value={s.id} key={s.id}>{description(s)}</option>)}</GlassSelect>}
      </div>
      {automatic&&!alternative&&<p className="edit-note">每次只向 OpenAI 提交一張圖。已譯過的頁面會重用，空白或未偵測到文字的頁面會略過。</p>}
    </>}
    {unconfirmed&&<Message>未能確認提交結果，請先查看翻譯進度。</Message>}
    {(readError||error)&&<Message retry={checkAgain}>{readError||error}</Message>}
    {active&&<section className="sheet-result" key={active.id}>
      <div className="sheet-caption"><b>{description(active)}</b>{active.state==='review'&&usage?.status!=='review'&&<button className="primary" onClick={()=>open(active)}>閱讀譯圖</button>}</div>
      {usage?.status==='review'&&<Message>{usage.error}。請核對原圖，尚未套用至閱讀器。</Message>}
      {active.provider==='codex-imagegen'&&<>
        <div className="sheet-actions">
          <a className="secondary" href={url(active.id)+'/source'} download={'TransComic-'+id+'.png'}><Download/>下載合圖</a>
          <button className="secondary" onClick={()=>void navigator.clipboard.writeText(active.prompt).then(()=>setCopied(true)).catch(()=>setError('請從下方文字框複製指令。'))}>{copied?'已複製':'複製翻譯指令'}</button>
          {active.state==='prepared'&&<label className="primary file"><Upload/>匯入譯圖<input aria-label="選擇譯圖" disabled={busy} type="file" accept="image/png,image/jpeg,image/webp" onChange={e=>{const f=e.target.files?.[0];if(f)void run('upload',f);e.target.value=''}}/></label>}
        </div>
        <Disclosure className="studio-prompt" title="翻譯指令"><textarea aria-label="翻譯指令" readOnly value={active.prompt}/></Disclosure>
        <p>{active.width} × {active.height} px，請保持原圖尺寸。</p>
      </>}
      {usage&&usage.inputTokens!=null&&usage.outputTokens!=null&&<p>輸入 {usage.inputTokens.toLocaleString()}，輸出 {usage.outputTokens.toLocaleString()} tokens</p>}
      {active.state==='prepared'?<img alt="合圖預覽" src={url(active.id)+'/source'}/>:active.pages.map(p=>{
        const original=data.pages.find(o=>o.position===p.position)
        return original&&<div key={p.position} className="compare">
          <figure><figcaption>原文第 {p.position} 頁</figcaption><img alt={'原文第 '+p.position+' 頁'} src={original.originalUrl}/></figure>
          <figure><figcaption>繁體中文</figcaption><img alt={'譯文第 '+p.position+' 頁'} src={url(active.id)+'/pages/'+p.position}/></figure>
        </div>
      })}
    </section>}
  </Dialog>
}
