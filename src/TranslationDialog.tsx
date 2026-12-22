import { useEffect, useRef, useState } from 'react'
import { Check } from 'lucide-react'
import { api, errorText } from './api'
import { Dialog, Loading, Message } from './Shared'
import { gptReady } from './workbench'
import type { Book, Chapter, Status } from './types'

interface Props {
  title:string
  name:string
  chapters:Chapter[]
  whole?:Book
  group?:string
  status?:Status
  update?:(book:Book)=>void
  openImages?:()=>void
  close:()=>void
  done:(message:string)=>void
}

export function TranslationDialog({title,name,chapters,whole,group,status,update,openImages,close,done}:Props){
  const [redo,setRedo]=useState(false)
  const [busy,setBusy]=useState(false)
  const [loading,setLoading]=useState(false)
  const [error,setError]=useState('')
  const ref=useRef<AbortController|null>(null)
  useEffect(()=>()=>ref.current?.abort(),[])
  const missing=whole&&!whole.complete
  const complete=chapters.filter(gptReady).length
  const hasPages=chapters.some(c=>c.premiumPages)
  const retranslate=hasPages&&redo
  const reuseOnly=!retranslate&&complete===chapters.length
  const active=chapters.filter(c=>c.premiumBusy).length
  const premium=status?.premium
  const needsCredit=!missing&&!reuseOnly
  const unavailable=needsCredit&&(!premium?.automatic||premium.editsRemaining===0||premium.remaining===0)
  const allow=!!premium?.allowed&&!unavailable&&(!!missing||!!chapters.length)
  const submit=async()=>{
    if(!allow||ref.current)return
    const ctrl=ref.current=new AbortController()
    setError('')
    try{
      if(whole&&!whole.complete){
        setLoading(true)
        let data=whole
        while(!data.complete){
          const next=data.nextPage
          if(!next||next>1000)throw new Error('未能核對完整目錄，未有提交翻譯。')
          const r=await api<{book:Book}>('/books/'+whole.series.hid+'?page='+next,{signal:ctrl.signal})
          if(!r.book||r.book.nextPage===next)throw new Error('目錄未有更新，請再試。')
          if(ctrl.signal.aborted)return
          data=r.book
          update?.(data)
        }
        return
      }
      setBusy(true)
      const scope={wholeSeries:group?undefined:whole?.series.hid,chapterIds:chapters.map(c=>c.id)}
      const {jobs,reused,joined}=await api<{jobs:unknown[];reused:number[];joined:number[]}>('/premium/batch',{
        method:'POST',body:JSON.stringify({...scope,language:'zh-Hant',retranslate,reuseOnly}),
      })
      const count=jobs.length-joined.length
      done([count&&((retranslate?'已加入重譯 ':'已加入翻譯 ')+count+' 話'),joined.length&&('正在處理 '+joined.length+' 話'),
        reused.length&&('已沿用 '+reused.length+' 話譯文')].filter(Boolean).join('，')+'。')
    }catch(e){if(!ctrl.signal.aborted)setError(errorText(e))}
    finally{ref.current=null;setBusy(false);setLoading(false)}
  }
  const single=!whole&&chapters.length===1?chapters[0]:undefined
  return <Dialog title={title} close={close} busy={busy} className="translation">
    <h3>{name}</h3>
    <p>{missing?'載入完整目錄後，可確認話數及譯文。':single?'第 '+single.number+' 話'+(single.group&&!group?' · '+single.group:'')+(single.page_count?' · '+single.page_count+' 頁':''):'已選 '+chapters.length+' 話'}</p>
    <div className="form-row"><strong>GPT 圖片翻譯</strong><span>繁體中文</span></div>
    {!missing&&hasPages&&<label className="redo-option">
      <input type="checkbox" checked={redo} disabled={busy||!!active} onChange={e=>{setRedo(e.target.checked);setError('')}}/>
      <span className="check" aria-hidden="true">{redo&&<Check/>}</span>再次翻譯已經翻譯的內容
    </label>}
    {!missing&&<p aria-live="polite">{active>0?active+' 話正在處理，會沿用進度。':null}
      {retranslate?'重譯會使用 API 額度。每話通過校對後才會取代共用譯文。':
        reuseOnly?'沿用現有譯文，不會使用 API 額度。':
        hasPages?'只翻譯未完成的頁面，會使用 API 額度。':'翻譯會使用 API 額度。'}</p>}
    {unavailable&&<Message>{premium?.automatic?'本期圖片翻譯額度已用完。':'GPT 圖片翻譯暫時無法使用。'}</Message>}
    {error&&<Message>{error}</Message>}
    {loading&&<Loading>正在載入目錄 {whole?.loadedPages} / {whole?.lastPage||'…'}</Loading>}
    <div className="dialog-actions">
      {openImages&&single&&premium?.automatic&&!active&&<button className="quiet" disabled={busy} onClick={openImages}>選頁校訂</button>}
      <button className="secondary" disabled={busy} onClick={close}>{loading?'停止載入':'取消'}</button>
      <button className="primary" disabled={busy||loading||!allow||(!!active&&retranslate)} onClick={()=>void submit()}>
        {busy?'提交中…':missing?'載入完整目錄':retranslate?'重新翻譯':reuseOnly?'使用現有譯文':'開始翻譯'}
      </button>
    </div>
  </Dialog>
}
