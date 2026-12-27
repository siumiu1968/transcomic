import { useEffect, useRef, useState } from 'react'
import { BookOpen, Check } from 'lucide-react'
import { GlassSelect } from './GlassSelect'
import { existingTranslations, translationPlan, translationScope, translationSelection } from './translationSources'
import { api, errorText, UnconfirmedSubmission } from './api'
import { Dialog, Loading, Message } from './Shared'
import { gptReady } from './workbench'
import { dialogueModels, type Book, type Chapter, type Status } from './types'

interface Props {
  title:string
  name:string
  chapters:Chapter[]
  book?:Book
  whole?:boolean
  group?:string
  status?:Status
  update?:(book:Book)=>void
  read:(chapter:Chapter)=>void
  openImages?:(id:number)=>void
  close:()=>void
  done:(message:string,single?:Chapter,selectedGroup?:string)=>void
}

export function ExistingTranslations({items,read,disabled=false}:{items:Chapter[];read:(chapter:Chapter)=>void;disabled?:boolean}){
  if(!items.length)return null
  return <div className="available-translations" role="group" aria-label="已有譯本">
    {items.map(c=><button type="button" key={c.id} disabled={disabled} onClick={()=>read(c)}>
      <span>第 {c.number} 話 · {c.group||'其他來源'} <span className="edition-label">已有譯本</span></span>
      <strong><BookOpen aria-hidden="true"/>直接閱讀</strong>
    </button>)}
  </div>
}

export function TranslationDialog({title,name,chapters:requested,book,whole=false,group,status,update,read,openImages,close,done}:Props){
  const [source,setSource]=useState(whole?group:undefined)
  const plan=translationPlan(book,requested,whole,source)
  const [skip,setSkip]=useState(false)
  const {skipped}=plan
  const chapters=translationSelection(plan,skip)
  const single=!whole&&plan.chapters.length===1?plan.chapters[0]:undefined
  const [dialogueModel,setModel]=useState('gpt-6-luna')
  const [redo,setRedo]=useState(false)
  const [busy,setBusy]=useState(false)
  const [unconfirmed,setUnconfirmed]=useState(false)
  const [loading,setLoading]=useState(false)
  const [error,setError]=useState('')
  const ref=useRef<AbortController|null>(null)
  useEffect(()=>()=>ref.current?.abort(),[])
  const missing=whole&&!book?.complete
  const alternatives=plan.existing.length>0&&!missing
  const showOptions=plan.options.length>1||(!plan.chapters.length&&plan.options.length>0)
  const complete=chapters.filter(gptReady).length
  const hasPages=chapters.some(c=>c.premiumPages)
  const retranslate=hasPages&&redo
  const reuseOnly=!retranslate&&chapters.length>0&&complete===chapters.length
  const active=chapters.filter(c=>c.premiumBusy).length
  const premium=status?.premium
  const needsCredit=!missing&&chapters.length>0&&!reuseOnly
  const unavailable=needsCredit&&(!premium?.automatic||premium.editsRemaining===0||premium.remaining===0)
  const allow=!!premium?.allowed&&!unavailable&&(!!missing||!!chapters.length)
  const submit=async()=>{
    if(!allow||unconfirmed||ref.current)return
    const ctrl=ref.current=new AbortController()
    setError('')
    try{
      if(whole&&book&&!book.complete){
        setLoading(true)
        let data=book
        while(!data.complete){
          const next=data.nextPage
          if(!next||next>1000)throw new Error('未能核對完整目錄，未有提交翻譯。')
          const r=await api<{book:Book}>('/books/'+book.series.hid+'?page='+next,{signal:ctrl.signal})
          if(!r.book||r.book.nextPage===next)throw new Error('目錄未有更新，請再試。')
          if(ctrl.signal.aborted)return
          data=r.book
          update?.(data)
        }
        return
      }
      if(single&&reuseOnly){read(single);return}
      setBusy(true)
      // A different release can finish while the reader or the catalogue is open.
      if(needsCredit&&update){
        const hid=chapters[0].series_hid
        const {book:latest}=await api<{book?:Book}>('/books/'+hid+'?local=1',{signal:ctrl.signal})
        if(ctrl.signal.aborted)return
        const shown=new Set(plan.existing.map(c=>c.id))
        if(latest&&existingTranslations(latest,chapters).some(c=>!shown.has(c.id))){
          update(latest)
          setSkip(false)
          setRedo(false)
          setError('有其他來源剛完成翻譯，請先確認。未有使用額度。')
          return
        }
      }
      const scope=translationScope(book,whole,plan.value,chapters)
      const {jobs,reused,joined}=await api<{jobs:unknown[];reused:number[];joined:number[]}>('/premium/batch',{
        method:'POST',body:JSON.stringify({...scope,language:'zh-Hant',retranslate,reuseOnly,dialogueModel}),
      })
      const count=jobs.length-joined.length
      done([count&&((retranslate?'已加入重譯 ':'已加入翻譯 ')+count+' 話'),joined.length&&('正在處理 '+joined.length+' 話'),
        reused.length&&('已沿用 '+reused.length+' 話譯文')].filter(Boolean).join('，')+'。',single,source===undefined?undefined:single?single.group||'':plan.value)
    }catch(e){
      if(!ctrl.signal.aborted){
        setUnconfirmed(e instanceof UnconfirmedSubmission)
        setError(errorText(e))
      }
    }
    finally{ref.current=null;setBusy(false);setLoading(false)}
  }
  return <Dialog title={title} close={close} busy={busy} className="translation">
    <h3>{name}</h3>
    {unconfirmed?<><Message>{error}</Message>
      <div className="dialog-actions"><button className="primary" data-dismiss>返回</button></div></>:<>
    <p>{missing?'載入完整目錄後，可確認話數及譯文。':single?'第 '+single.number+' 話'+(single.group&&!showOptions?' · '+single.group:'')+(single.page_count?' · '+single.page_count+' 頁':''):'已選 '+chapters.length+' 話'}</p>
    {showOptions&&<div className="form-row"><strong>翻譯來源</strong>
      <GlassSelect label="翻譯來源" value={plan.value} maxHeight={408} disabled={busy||loading}
        onChange={value=>{setSource(value);setSkip(false);setRedo(false);setError('')}}>
        {plan.options.map(o=><option key={o.value} value={o.value} disabled={o.disabled}>{o.label}</option>)}
      </GlassSelect>
    </div>}
    {alternatives&&<ExistingTranslations items={plan.existing} read={read} disabled={busy}/>}
    {alternatives&&!single&&<label className="redo-option">
      <input type="checkbox" checked={skip} disabled={busy} onChange={e=>{setSkip(e.target.checked);setRedo(false);setError('')}}/>
      <span className="check" aria-hidden="true">{skip&&<Check/>}</span>略過其他來源已有譯本的 {skipped.size} 話
    </label>}
    {needsCredit&&active<chapters.length&&<>
      <div className="form-row"><strong>判讀及翻譯</strong>
        <GlassSelect label="判讀及翻譯模型" value={dialogueModel} disabled={busy||loading} onChange={setModel}>
          {Object.entries(dialogueModels).map(([id,label])=><option key={id} value={id}>{label}</option>)}
        </GlassSelect>
      </div>
      <p>繁體中文書面語 · Sunburst 高畫質出圖另計。每日免費額度視乎 OpenAI 專案及用量。</p>
    </>}
    {!missing&&hasPages&&<label className="redo-option">
      <input type="checkbox" checked={redo} disabled={busy||!!active} onChange={e=>{setRedo(e.target.checked);setError('')}}/>
      <span className="check" aria-hidden="true">{redo&&<Check/>}</span>再次翻譯已經翻譯的內容
    </label>}
    {!missing&&chapters.length>0&&<p aria-live="polite">{active>0?active+' 話正在處理，會沿用進度。':null}
      {retranslate?'重譯會使用 API 額度。每話通過校對後才會取代共用譯文。':
        reuseOnly?'沿用現有譯文，不會使用 API 額度。':
        hasPages?'只翻譯未完成的頁面，會使用 API 額度。':'翻譯會使用 API 額度。'}</p>}
    {!missing&&!plan.chapters.length&&<Message>所選版本已變更，請重新選擇來源。</Message>}
    {unavailable&&<Message>{premium?.automatic?'本期圖片翻譯額度已用完。':'GPT 圖片翻譯暫時無法使用。'}</Message>}
    {error&&<Message>{error}</Message>}
    {loading&&<Loading>正在載入目錄 {book?.loadedPages} / {book?.lastPage||'…'}</Loading>}
    <div className="dialog-actions">
      {openImages&&single&&premium?.automatic&&!active&&<button className="quiet" disabled={busy} onClick={()=>openImages(single.id)}>選頁校訂</button>}
      <button className="secondary" disabled={busy} data-dismiss onClick={()=>ref.current?.abort()}>{loading?'停止載入':'取消'}</button>
      <button className="primary" disabled={busy||loading||!allow||(!!active&&retranslate)} onClick={()=>void submit()}>
        {busy?'提交中…':missing?'載入完整目錄':retranslate?'重新翻譯':reuseOnly?(single?'閱讀譯本':'使用現有譯文'):alternatives&&!skip?'仍要翻譯':'開始翻譯'}
      </button>
    </div></>}
  </Dialog>
}
