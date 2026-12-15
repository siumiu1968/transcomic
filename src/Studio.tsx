import { useEffect, useState } from 'react'
import { Download, Files, Upload } from 'lucide-react'
import { api, errorText } from './api'
import { Dialog, Message } from './Shared'
import type { ChapterData } from './types'

interface Sheet { id: string; width: number; height: number; state: 'prepared' | 'review'; pages: Array<{ position: number }>; prompt: string }
export function Studio({ data, current, close }: { data: ChapterData; current:number; close:()=>void }) {
  const [sheets,setSheets]=useState<Sheet[]>([])
  const [chosen,setChosen]=useState([current+1])
  const [active,setActive]=useState<Sheet>()
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const [copied,setCopied]=useState(false)
  const id=data.chapter.id
  useEffect(()=>{
    const c=new AbortController()
    api<{sheets:Sheet[]}>('/premium/chapters/'+id,{signal:c.signal}).then(result=>{if(!c.signal.aborted)setSheets(result.sheets)}).catch(e=>{if(!c.signal.aborted)setError(errorText(e))})
    return ()=>c.abort()
  },[id])
  const run=async(file?:File)=>{
    if(busy)return
    setBusy(true);setError('')
    try {
      const {sheet}=file&&active ?
        await api<{sheet:Sheet}>('/premium/'+active.id+'/result',{method:'PUT',headers:{'Content-Type':file.type||'image/png'},body:file}):
        await api<{sheet:Sheet}>('/premium/prepare',{method:'POST',body:JSON.stringify({chapterId:id,positions:[...chosen].sort((a,b)=>a-b)})})
      setSheets(v=>[sheet,...v.filter(s=>s.id!==sheet.id)]);setActive(sheet);setCopied(false)
    }catch(e){setError(errorText(e))}finally{setBusy(false)}
  }
  return <Dialog title="手動合圖" className="studio" close={close} busy={busy}>
    <p>選一至兩頁合併。自動生成譯圖尚未開放。</p>
    <div className="sheet-choose">{data.pages.map(p=><button key={p.position} disabled={busy||(!chosen.includes(p.position)&&chosen.length>=2)} aria-pressed={chosen.includes(p.position)} onClick={()=>setChosen(v=>v.includes(p.position)?v.filter(n=>n!==p.position):[...v,p.position])}>{p.position}</button>)}</div>
    <div className="sheet-actions"><button className="primary" disabled={!chosen.length||busy} onClick={()=>void run()}><Files/>建立合圖</button>
      {!!sheets.length&&<select aria-label="已建立的合圖" value={active?.id??''} disabled={busy} onChange={e=>{setActive(sheets.find(s=>s.id===e.target.value));setCopied(false)}}><option value="">選擇紀錄</option>{sheets.map((s,i)=><option value={s.id} key={s.id}>{sheets.length-i} · 第 {s.pages.map(p=>p.position).join('、')} 頁 · {s.state==='prepared'?'待匯入':'待核對'}</option>)}</select>}
    </div>
    {error&&<Message>{error}</Message>}
    {active&&<>
      <div className="sheet-actions">
        <a className="secondary" href={'/transcomic/api/premium/'+active.id+'/source'} download={'TransComic-'+id+'.png'}><Download/>下載合圖</a>
        <button className="secondary" onClick={()=>void navigator.clipboard.writeText(active.prompt).then(()=>setCopied(true)).catch(()=>setError('請從下方文字框複製指令。'))}>{copied?'已複製':'複製翻譯指令'}</button>
        {active.state==='prepared'&&<label className="primary file"><Upload/>匯入譯圖<input aria-label="選擇譯圖" disabled={busy} type="file" accept="image/png,image/jpeg,image/webp" onChange={e=>{const f=e.target.files?.[0];if(f)void run(f);e.target.value=''}}/></label>}
      </div>
      <details><summary>翻譯指令</summary><textarea aria-label="翻譯指令" readOnly value={active.prompt}/></details>
      <p>{active.width} × {active.height} px · 請保持原圖尺寸。</p>
      {active.state==='prepared'?<img alt="合圖預覽" src={'/transcomic/api/premium/'+active.id+'/source'}/>:active.pages.map(p=><div key={p.position} className="compare"><figure><figcaption>原文</figcaption><img alt={'原文第 '+p.position+' 頁'} src={data.pages[p.position-1].originalUrl}/></figure><figure><figcaption>譯圖 · 待核對</figcaption><img alt={'譯文第 '+p.position+' 頁'} src={'/transcomic/api/premium/'+active.id+'/pages/'+p.position}/></figure></div>)}
    </>}
  </Dialog>
}
