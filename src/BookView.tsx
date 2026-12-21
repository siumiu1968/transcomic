import { GlassSelect } from './GlassSelect'
import { useChinese } from './useChinese'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowDownUp, BookOpen, Bookmark, BookmarkCheck, Check, ListChecks, ChevronDown, ChevronRight, ExternalLink, Languages, LoaderCircle, RefreshCw, Search, X } from 'lucide-react'
import { LanguageSelect } from './LanguageSelect'
import { preferredLanguage } from './languages'
import { api, errorText, resumeMarks, writeLocal } from './api'
import { Segments, Back, Cover, Dialog, IconButton, Loading, Message } from './Shared'
import { eligibleSelection, filterChapters, gptReady, translatedChapter, isBusy, seriesStatusLabel, statusLabel, synopsisText, type ChapterFilter, type TranslationMode } from './workbench'
import type { Book, Chapter, Go, Job, Route, Status } from './types'

const filters: [ChapterFilter,string][] = [['all','全部'],['pending','未翻譯'],['completed','已翻譯'],['failed','需處理']]
const language: Record<string,string> = {ja:'日漫',ko:'韓漫',zh:'華語漫畫',en:'英語漫畫'}
type Data = { book: Book | null }
type Batch = { whole: boolean; ids: number[] }
interface Props { hid: string; preview?: { title: string; url?: string }; go: Go; route: Route; status?: Status; jobs: Job[]; refresh:()=>void; notify:(message:string)=>void }
function relativeLabel(route:Route) {
  if(route.area==='library')return '我的書庫'
  if(route.area==='jobs')return '翻譯進度'
  return route.q?'搜尋結果':'探索'
}
export function BookView({ hid, preview, go, route, status, jobs, refresh, notify }:Props) {
  const [book,setBook]=useState<Book>()
  const [loading,setLoading]=useState(false)
  const [error,setError]=useState('')
  const [query,setQuery]=useState('')
  const [filter,setFilter]=useState<ChapterFilter>('all')
  const [ascending,setAscending]=useState(false)
  const [expanded,setExpanded]=useState(false)
  const [picked,setPicked]=useState(new Set<number>())
  const [selecting,setSelecting]=useState(false)
  const [batch,setBatch]=useState<Batch>()
  const [saving,setSaving]=useState(false)
  const [showCount,setShowCount]=useState(80)
  const active=useRef<AbortController | null>(null)
  const fetchBook=useCallback(async (options:{init?:boolean;refresh?:boolean;page?:number;number?:string}={})=>{
    active.current?.abort()
    const controller = active.current = new AbortController()
    const init={signal:controller.signal}
    setLoading(true);setError('')
    try {
      if(options.init) {
        const local=await api<Data>('/books/'+hid+'?local=1',init)
        if(controller.signal.aborted)return
        if(local.book){
          setBook(local.book)
          if(Date.now()-local.book.refreshed<900000)return
        }
      }
      const qs=new URLSearchParams({page:String(options.page??1)})
      if(options.number)qs.set('number',options.number)
      if(options.refresh)qs.set('refresh','1')
      const result=await api<Data>('/books/'+hid+'?'+qs,init)
      if(!controller.signal.aborted && result.book) setBook(result.book)
    } catch(e){if(!controller.signal.aborted)setError(errorText(e))}
    finally{if(!controller.signal.aborted)setLoading(false)}
  },[hid])
  useEffect(()=>{
    let mounted=true
    queueMicrotask(()=>{if(mounted)void fetchBook({init:true})})
    return()=>{mounted=false;active.current?.abort()}
  },[fetchBook])
  const live=jobs.filter(j=>j.series_hid===hid && ['running','queued'].includes(j.status)).map(j=>j.id+'-'+j.current_page).join(',')
  const following=book?.chapters.some(c=>c.premiumBusy)
  const last=useRef(live)
  useEffect(()=>{
    const c=new AbortController()
    const reload=()=>void api<Data>('/books/'+hid+'?local=1',{signal:c.signal}).then(({book:b})=>{
      if(b&&!c.signal.aborted)setBook(b)
    }).catch(()=>{})
    if(last.current!==live)reload()
    last.current=live
    const timer=following?window.setInterval(()=>{if(!document.hidden)reload()},6000):undefined
    return()=>{c.abort();window.clearInterval(timer)}
  },[hid,live,following])
  const mark=useMemo(()=>resumeMarks(book?[book.series]:[]).find(m=>m.hid===hid),[hid,book])
  const chapters=book?.chapters??[]
  const chosen=eligibleSelection(chapters,picked)
  const matching=filterChapters(chapters,filter,query)
  const sorted=ascending?[...matching].reverse():matching
  const listed=sorted.slice(0,showCount)
  const toggleSaved=async()=>{
    if(!book||saving)return
    try{
      setSaving(true)
      await api('/library/'+hid,{method:book.saved?'DELETE':'POST'})
      setBook(prev=>prev?{...prev,saved:!book.saved}:prev)
      notify(book.saved?'已移出書庫，閱讀進度及譯圖會保留。':'已加入書庫')
      refresh()
    }catch(e){setError(errorText(e))}finally{setSaving(false)}
  }
  const s=useChinese(book?.series,undefined,true)
  const d=book?.details
  const back=()=>go({...route,book:undefined,read:undefined})
  const read=(id:number)=>{
    const chapter=chapters.find(c=>c.id===id)
    if(chapter&&(gptReady(chapter)||chapter.premiumBusy)&&preferredLanguage()==='zh-Hant'){
      writeLocal('edition','image');writeLocal('translated',true)
    }
    go({...route,read:id,imagePage:undefined})
  }
  const fallback=chapters.at(-1)
  const isLong=(s?.synopsis?.length??0)>180
  const queryNumber=/^\d{1,6}(?:\.\d{1,4})?$/.test(query.trim()) ? query.trim() : ''
  const fetchNumber=queryNumber && !chapters.some(c=>c.number===Number(queryNumber)) && !book?.complete
  const toggle=(c:Chapter)=>{
    if(isBusy(c))return
    setPicked(prev=>{const next=new Set(prev);if(next.has(c.id))next.delete(c.id);else next.add(c.id);return next})
  }
  return <>
    <div className="detail-back"><Back go={back} label={relativeLabel(route)}/>{book&&<a className="source-link" href={'https://comix.ws/title/'+hid} target="_blank" rel="noreferrer">Comix <ExternalLink/></a>}</div>
    {(s || preview) && <div className="detail">
      <Cover backdrop title={s?.title??preview!.title} url={d?.poster?.large??s?.poster_url??preview?.url}
        alternate={d?.poster?.medium??preview?.url??s?.poster_url} thumbnail={preview?.url} eager/>
      <div className="description">
        <h1>{s?.title??preview!.title}{s?.originalTitle&&s.originalTitle!==s.title&&<small>{s.originalTitle}</small>}</h1>
        {book&&s&&d&&<>
          <div className="byline">{[d.authors?.join('、'),language[s.source_language],d.year,seriesStatusLabel(s.status)].filter(Boolean).join(' · ')}</div>
          {s.synopsis && <div className="synopsis"><p className={expanded?'':'clamp'}>{synopsisText(s.synopsis)}</p>{isLong && <button className="quiet" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>{expanded?'收起簡介':'展開完整簡介'}<ChevronDown/></button>}</div>}
          <div className="detail-actions">
            <button className="primary" disabled={!fallback&&!mark} onClick={()=>read(mark?.id??fallback!.id)}><BookOpen/>{mark?'繼續第 '+mark.number+' 話':'開始閱讀'}</button>
            <button className="secondary" aria-pressed={book.saved} disabled={saving} onClick={()=>void toggleSaved()}>{saving?<LoaderCircle className="spin"/>:book.saved?<BookmarkCheck/>:<Bookmark/>}{book.saved?'已加入書庫':'加入書庫'}</button>
            <button className="ink" disabled={!chapters.length} onClick={()=>setBatch({whole:true,ids:[]})}><Languages/>翻譯全套</button>
          </div>
        </>}
      </div>
    </div>}
    {!book && (loading||!error) && <Loading>正在載入作品…</Loading>}
    {!book && error && <Message retry={()=>void fetchBook({refresh:true})}>{error}</Message>}
    {book&&s&&d&&<>
      <div className="chapter-heading">
        <h2>章節{book.complete && <span className="count">{chapters.length}</span>}</h2>
        <div className="head-ops">
          <IconButton label="更新目錄" disabled={loading} onClick={()=>void fetchBook({refresh:true})}><RefreshCw className={loading?'spin':''}/></IconButton>
          <button className="secondary" aria-pressed={selecting} disabled={!chapters.length} onClick={()=>{setSelecting(!selecting);setPicked(new Set())}}>{selecting?<X/>:<ListChecks/>}{selecting?'取消選擇':'選話翻譯'}</button>
        </div>
      </div>
      <div className="chapter-toolbar"><Segments label="章節狀態">{filters.map(([value,label])=><button key={value} aria-pressed={value===filter} onClick={()=>{setFilter(value);setShowCount(80)}}>{label}</button>)}</Segments>
        <div className="tools">
          <form className="filter" onSubmit={e=>{e.preventDefault();if(queryNumber&&!loading)void fetchBook({number:queryNumber})}}><Search/><input type="search" placeholder="話數或標題" value={query} aria-label="搜尋章節" onChange={e=>{setQuery(e.target.value);setShowCount(80)}}/></form>
          <button className="quiet sort" aria-label="章節排序" aria-pressed={ascending} onClick={()=>setAscending(!ascending)}><ArrowDownUp/>{ascending?'最早':'最新'}</button>
        </div>
      </div>
      {error && <Message retry={()=>void fetchBook(queryNumber?{number:queryNumber}:{refresh:true})}>{error}</Message>}
      {selecting && <div className="selection-line"><button className="quiet" onClick={()=>setPicked(new Set(matching.filter(c=>!isBusy(c)&&!translatedChapter(c)).map(c=>c.id)))}>選取符合條件的未譯章節</button><button className="quiet" onClick={()=>setPicked(new Set())}>清除</button></div>}
      {fetchNumber && <button className="more" disabled={loading} onClick={()=>void fetchBook({number:queryNumber})}>{loading?'搜尋中…':'在 Comix 搜尋第 '+queryNumber+' 話'}</button>}
      {!listed.length&&!fetchNumber&&!loading && <div className="empty"><p>{!chapters.length?'目前未有章節。':'沒有符合條件的章節。'}</p></div>}
      <div className="chapter-list">{listed.map(c=><button className="chapter" key={c.id} aria-pressed={selecting?picked.has(c.id):undefined} disabled={selecting&&isBusy(c)} onClick={()=>selecting?toggle(c):read(c.id)}>
        {selecting && <span className="check">{picked.has(c.id)&&<Check/>}</span>}
        <b>第 {c.number} 話</b><span className="chapter-name">{c.name}</span>
        {mark?.id===c.id && <span className="chapter-progress">{mark.total>0?'讀到第 '+mark.page+' 頁':'上次閱讀'}</span>}
        {c.premiumBusy?<span className="status translating">GPT 翻譯中</span>:
          gptReady(c)?<span className="status completed">GPT 已翻譯</span>:
          c.premiumPages?<span className="status review">GPT {c.premiumPages} / {c.page_count} 頁</span>:
          c.status!=='ready' && <span className={'status '+c.status}>{statusLabel(c.status)}</span>}
        {!selecting&&<ChevronRight/>}
      </button>)}</div>
      {matching.length>showCount?<button className="more" onClick={()=>setShowCount(n=>n+80)}>顯示更多章節 <ChevronDown/></button>:
        !book.complete && !query && book.nextPage && <button disabled={loading} className="more" onClick={()=>void fetchBook({page:book.nextPage!})}>{loading?'載入目錄中…':'載入更多章節'}{book.lastPage>0 && <span>（{book.loadedPages} / {book.lastPage} 頁）</span>}</button>}
      {selecting && !!chosen.length && <div className="selection-bar"><span>已選 {chosen.length} 話</span><button className="primary" onClick={()=>setBatch({whole:false,ids:chosen.map(c=>c.id)})}>翻譯所選章節</button><IconButton label="取消選擇" onClick={()=>{setSelecting(false);setPicked(new Set())}}><X/></IconButton></div>}
      {batch && <TranslateDialog openImages={id=>go({...route,read:id,imagePage:1})} batch={batch} book={s?{...book,series:s}:book} status={status} update={setBook} close={()=>setBatch(undefined)} done={message=>{setBatch(undefined);setPicked(new Set());setSelecting(false);refresh();notify(message);void fetchBook({init:true})}}/>}
    </>}
  </>
}

function TranslateDialog({batch,book,status,close,done,update,openImages}:{openImages:(id:number)=>void;batch:Batch;book:Book;status?:Status;close:()=>void;done:(message:string)=>void;update:(book:Book)=>void}) {
  const [target,setTarget]=useState(preferredLanguage)
  const [mode,setMode]=useState<TranslationMode>('balanced')
  const [engine,setEngine]=useState('standard')
  const [busy,setBusy]=useState(false)
  const [loading,setLoading]=useState(false)
  const [error,setError]=useState('')
  const ref=useRef<AbortController | null>(null)
  useEffect(()=>()=>ref.current?.abort(),[])
  const selected=batch.whole?book.chapters:eligibleSelection(book.chapters,new Set(batch.ids))
  const gpt=engine==='gpt'
  const reusable=gpt?selected.filter(gptReady):target==='zh-Hant'?selected.filter(c=>c.status==='completed'):[]
  const missing=batch.whole && !book.complete
  const canOpenImages=!batch.whole && selected.length===1 && status?.premium.allowed
  const imageMode=engine==='image' && canOpenImages
  const canGpt=status?.premium.allowed&&status.premium.automatic
  const exhausted=gpt&&(status?.premium.editsRemaining===0||status?.premium.remaining===0)&&(missing||reusable.length!==selected.length)
  const available=gpt?canGpt&&!exhausted:imageMode||status?.configured
  const submit=async()=>{
    if(imageMode)return openImages(selected[0].id)
    if(busy||loading||!available)return
    const ctrl=ref.current=new AbortController()
    setError('')
    let data=book
    try{
      if(missing){
        setLoading(true)
        while(!data.complete) {
          if(ctrl.signal.aborted)return
          const next=data.nextPage
          if(!next||next>1000)throw new Error('未能核對完整目錄，未有提交翻譯。')
          const r=await api<Data>('/books/'+book.series.hid+'?page='+next,{signal:ctrl.signal})
          if(!r.book || r.book.nextPage===next)throw new Error('目錄未有更新，請再試。')
          data=r.book
          if(ctrl.signal.aborted)return
          update(data)
        }
        setLoading(false)
      }
      if(ctrl.signal.aborted)return
      setBusy(true)
      const scope=batch.whole?{wholeSeries:book.series.hid}:{chapterIds:selected.map(c=>c.id)}
      const request=gpt?{language:'zh-Hant',...scope}:{engine:'standard',language:target,mode,...scope}
      const {jobs,reused,joined}=await api<{jobs:Job[];reused:number[];joined:number[]}>(gpt?'/premium/batch':'/translate',{method:'POST',body:JSON.stringify(request)})
      writeLocal('language',gpt?'zh-Hant':target)
      writeLocal('edition',gpt?'image':'standard')
      writeLocal('translated',true)
      const count=jobs.length-joined.length
      done([count&&('已加入 '+count+' 話'),joined.length&&('正在處理 '+joined.length+' 話'),reused.length&&('沿用 '+reused.length+' 話現成譯文')].filter(Boolean).join('，')+'。')
    }catch(e){if(!ctrl.signal.aborted)setError(errorText(e))}
    finally{setBusy(false);setLoading(false)}
  }
  return <Dialog title={batch.whole?'翻譯全套':'翻譯所選章節'} close={close} busy={busy}>
    <h3>{book.series.title}</h3>
    <p>{missing?'會先讀取完整目錄，再翻譯未完成的章節。':'已選 '+selected.length+' 話'}</p>
    {!imageMode && !!reusable.length && <p>已有 {reusable.length} 話譯文，會直接沿用。</p>}
    <LanguageSelect value={imageMode||gpt?'zh-Hant':target} change={setTarget} status={status} disabled={busy||loading||!!imageMode||gpt}/>
    {!imageMode&&!gpt&&target==='zh-Hans'&&<p>沿用繁中譯文轉換字形，不會重複翻譯。</p>}
    <div className="form-row">翻譯方式<GlassSelect label="翻譯方式" value={engine} onChange={setEngine} disabled={busy||loading}><option value="standard">{status?.freeOnly?'標準翻譯（免費）':'標準翻譯'}</option>{canGpt&&<option value="gpt">GPT 圖片翻譯</option>}{canOpenImages&&<option value="image">{status?.premium.automatic?'選頁校訂':'手動合圖'}</option>}</GlassSelect></div>
    {gpt&&!exhausted&&(missing||reusable.length!==selected.length)&&<p>使用 API 額度。未能安全嵌字時，譯文會顯示在原圖下方。</p>}
    {exhausted&&<Message>本期圖片翻譯額度已用完，已完成的譯圖仍可閱讀。</Message>}
    {!imageMode&&!gpt&&<div className="form-row">翻譯品質<GlassSelect label="翻譯品質" value={mode} onChange={v=>setMode(v as TranslationMode)} disabled={busy||loading}><option value="fast">快速</option><option value="balanced">標準</option><option value="quality">細緻</option></GlassSelect></div>}
    {!imageMode&&!gpt&&!status?.configured && <Message>翻譯服務暫未開放，仍可閱讀原文。</Message>}
    {error&&<Message>{error}</Message>}
    {loading && <Loading>正在核對目錄 {book.loadedPages} / {book.lastPage||'…'} 頁</Loading>}
    <div className="dialog-actions"><button className="secondary" disabled={busy} onClick={close}>{loading?'停止載入':'取消'}</button>
      <button className="primary" disabled={!available||busy||loading||(!missing&&!selected.length)} onClick={()=>void submit()}>{imageMode ?'選擇頁面':busy?'提交中…':missing?'載入全套並翻譯':reusable.length===selected.length?'使用現有譯文':'開始翻譯'}</button></div>
  </Dialog>
}
