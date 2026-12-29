import { GlassSelect } from './GlassSelect'
import { Fold } from './Fold'
import { usePresence } from './motion'
import { ChromeImport } from './ChromeImport'
import { bookCatalogue, catalogues, titleLink } from './catalogue'
import { TranslationDialog } from './TranslationDialog'
import { useChinese } from './useChinese'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowDownUp, BookOpen, Bookmark, BookmarkCheck, Check, ListChecks, ChevronDown, ChevronRight, ExternalLink, Languages, LoaderCircle, RefreshCw, Search, X } from 'lucide-react'
import { api, errorText, readLocal, resumeMarks, searchParams, SourceWait, writeLocal } from './api'
import { useAutoRecover, watchRead } from './useReconnect'
import { Segments, Back, Cover, IconButton, Loading, Message, VerifyComix, verificationMessage } from './Shared'
import { batchChapters, editionRows, releaseGroups, eligibleSelection, chapterBatch, chapterList, moreChapters, gptReady, translatedChapter, isBusy, seriesStatusLabel, statusLabel, synopsisText, type ChapterFilter } from './workbench'
import type { Book, Chapter, Go, Job, Route, SearchSeries, Status } from './types'

const filters: [ChapterFilter,string][] = [['all','全部'],['pending','未翻譯'],['completed','已翻譯'],['failed','需處理']]
const language: Record<string,string> = {ja:'日漫',ko:'韓漫',zh:'華語漫畫',en:'英語漫畫'}
type Data = { book: Book | null; preview?: SearchSeries }
type View = {group?:string;ascending:boolean;filter:ChapterFilter;goal:number;query?:string}
type FetchOptions = {init?:boolean;refresh?:boolean;number?:string;more?:Book;view?:View}
type Batch = { whole: boolean; ids: number[] }
interface Props { android:boolean; hid: string; preview?: { title: string; url?: string }; go: Go; route: Route; status?: Status; jobs: Job[]; refresh:()=>void; notify:(message:string)=>void }
function relativeLabel(route:Route) {
  if(route.area==='library')return '我的書庫'
  if(route.area==='jobs')return '翻譯進度'
  return route.q||Object.keys(route.filters??{}).length?'搜尋結果':'探索'
}
function revealSaveError(message:HTMLDivElement|null){
  const actions=message?.previousElementSibling?.getBoundingClientRect()
  if(actions&&actions.top<innerHeight&&actions.bottom>0)message?.scrollIntoView({block:'nearest',behavior:'instant'})
}
export function BookView({ android, hid, preview, go, route, status, jobs, refresh, notify }:Props) {
  const [book,setBook]=useState<Book>()
  const [card,setCard]=useState<SearchSeries>()
  const provider=bookCatalogue(hid)
  const catalogue=catalogues[provider]
  const origin=searchParams({...route,source:provider})
  const rating=route.filters?.content_rating
  const selection=rating?'content_rating='+encodeURIComponent(rating):''
  const [loading,setLoading]=useState(false)
  const [failure,setError]=useState<unknown>()
  const restricted=provider==='comix'&&failure instanceof SourceWait
  const waiting=restricted&&failure.until>0
  useEffect(()=>{
    if(!waiting)return
    let timer=0
    const update=()=>{
      const left=failure.until-Date.now()
      if(left>0)timer=window.setTimeout(update,Math.min(2_147_483_647,left))
      else setError((current:unknown)=>current===failure?new SourceWait(failure.message,0):current)
    }
    timer=window.setTimeout(update,0)
    return ()=>clearTimeout(timer)
  },[waiting,failure])
  const error=restricted?[
    /驗證/.test(failure.message)?'Comix 要求驗證。':'Comix 暫時拒絕存取。',
    book?.chapters.length?'目前顯示已儲存的章節。':'',
    waiting?new Date(failure.until).toLocaleTimeString('zh-HK',{hour12:false})+' 後可重試。':''
  ].join(''):failure?errorText(failure):''
  const [query,setQuery]=useState('')
  // A deep link can mount before the first account-scoped response arrives.
  const [preferred,setPreferred]=useState<string>()
  const groups=useMemo(()=>book?releaseGroups(book):[],[book])
  const source=preferred??(book?readLocal<string>('group:'+hid,''):'')
  const group=groups.includes(source)?source:''
  const [filter,setFilter]=useState<ChapterFilter>('all')
  const [ascending,setAscending]=useState(false)
  const [expanded,setExpanded]=useState(false)
  const [picked,setPicked]=useState(new Set<number>())
  const [selecting,setSelecting]=useState(false)
  const [batch,setBatch]=useState<Batch>()
  const [saving,setSaving]=useState(false)
  const [saveError,setSaveError]=useState<{saved:boolean;message:string}>()
  const [showCount,setShowCount]=useState(chapterBatch)
  const active=useRef<AbortController | null>(null)
  const [retry,setRetry]=useState<FetchOptions>()
  const fetchBook=useCallback(async (options:FetchOptions={})=>{
    let pending=options
    active.current?.abort()
    const controller = active.current = new AbortController()
    const init={signal:controller.signal}
    setLoading(true);setError('');setRetry(undefined)
    try {
      const load=async(page:number)=>{
        controller.signal.throwIfAborted()
        const qs=new URLSearchParams({page:String(page)})
        if(rating)qs.set('content_rating',rating)
        if(options.number)qs.set('number',options.number)
        if(options.refresh&&page===1)qs.set('refresh','1')
        const result=await api<Data>('/books/'+hid+'?'+qs,init)
        controller.signal.throwIfAborted()
        if(!result.book)throw new Error('未能載入目錄，請再試。')
        setBook(result.book)
        return result.book
      }
      let current=options.more
      if(options.init){
        const local=await api<Data>('/books/'+hid+'?local=1&'+origin,init)
        controller.signal.throwIfAborted()
        if(local.preview?.hid===hid)setCard(local.preview)
        if(local.book){
          setBook(local.book)
          if((local.book.imported&&local.book.complete)||Date.now()-local.book.refreshed<900000)current=local.book
        }
      }
      current??=await load(1)
      if(options.number)return
      const view=options.view??{ascending:false,filter:'all',goal:current.complete?chapterBatch*2:chapterBatch}
      setShowCount(view.goal)
      if(view.query?.trim())return
      const follow=async(page:number)=>{
        const next=await load(page)
        pending={more:next,view}
        return next
      }
      pending={more:current,view}
      await moreChapters(current,view.ascending,view.filter,view.goal,follow,view.group??readLocal<string>('group:'+hid,''))
    } catch(e){if(!controller.signal.aborted){setRetry(pending);setError(e)}}
    finally{if(!controller.signal.aborted)setLoading(false)}
  },[hid,origin,rating])
  // Only resume catalogue reads automatically.
  useAutoRecover(failure,()=>void fetchBook(retry),loading,!!retry)
  // The catalogue may have been imported on another device. On return,
  // consult our own store only, never resubmit a refused source request.
  useEffect(()=>{
    if(!restricted)return
    const ctrl=new AbortController()
    const {signal}=ctrl
    let busy=false
    const check=async()=>{
      if(document.hidden||busy||!navigator.onLine||(!android&&document.documentElement.dataset.transcomicChrome==='1'))return
      busy=true
      try{
        const {book:b}=await api<Data>('/books/'+hid+'?local=1'+(selection?'&'+selection:''),{signal})
        if(signal.aborted||!b||b.series.hid!==hid||book&&b.refreshed<=book.refreshed&&b.loadedPages<=book.loadedPages)return
        setBook(b)
        if(b.complete){setError('');setRetry(undefined)}
      }catch{ /* Keep the current catalogue when offline. */ }
      finally{busy=false}
    }
    document.addEventListener('visibilitychange',check,{signal})
    window.addEventListener('focus',check,{signal})
    if(android)window.addEventListener('transcomic:resume',check,{signal})
    return ()=>ctrl.abort()
  },[android,hid,restricted,book,selection])
  useEffect(()=>{
    let mounted=true
    queueMicrotask(()=>{if(mounted)void fetchBook({init:true})})
    return()=>{mounted=false;active.current?.abort()}
  },[fetchBook])
  const live=jobs.some(j=>j.series_hid===hid && ['running','queued'].includes(j.status))
  const following=live||!!book&&editionRows(book).some(c=>c.premiumBusy)
  const last=useRef(false)
  useEffect(()=>{
    if(!following&&!last.current)return
    last.current=following
    return watchRead(async signal=>{
      const {book:b}=await api<Data>('/books/'+hid+'?local=1'+(selection?'&'+selection:''),{signal})
      if(b&&!signal.aborted)setBook(current=>current&&(current.refreshed>b.refreshed||current.refreshed===b.refreshed&&current.loadedPages>b.loadedPages)?current:b)
      return following
    },6000)
  },[hid,following,selection])
  const chapters=book?editionRows(book,group):[]
  const mark=resumeMarks(book?[book.series]:[]).find(m=>m.hid===hid&&chapters.some(c=>c.id===m.id))
  const chosen=eligibleSelection(chapters,picked)
  const bar=useRef<HTMLDivElement>(null)
  const showBar=selecting&&chosen.length>0
  const barCount=usePresence(showBar?chosen.length:0,bar)
  const primary=book?batchChapters(book,group):[]
  const primaryIds=new Set(primary.map(c=>c.id))
  const {matching,nextPage}=book?chapterList(book,ascending,filter,query,group,restricted):{matching:[],nextPage:null}
  const listed=matching.slice(0,showCount)
  const show=(direction:boolean,status:ChapterFilter,goal:number,term:string,selected=group)=>{
    if(!book)return
    active.current?.abort()
    setLoading(false)
    setShowCount(goal)
    if(restricted)return
    setError('')
    const list=chapterList(book,direction,status,term,selected)
    if(list.nextPage!==null&&list.matching.length<goal){
      void fetchBook({more:book,view:{ascending:direction,filter:status,goal,group:selected}})
    }
  }
  const loadMore=()=>{
    if(!book||loading)return
    const batchSize=book.complete?chapterBatch*2:chapterBatch
    show(ascending,filter,listed.length+batchSize,query)
  }
  const sort=()=>{
    setAscending(!ascending)
    show(!ascending,filter,showCount,query)
  }
  const changeSaved=async(saved:boolean)=>{
    if(!book||saving)return
    try{
      setSaving(true);setSaveError(undefined)
      await api('/library/'+hid+(saved&&selection?'?'+selection:''),{method:saved?'POST':'DELETE'})
      setBook(prev=>prev?{...prev,saved}:prev)
      notify(saved?'已加入書庫':'已移出書庫，閱讀進度及譯圖會保留。')
      refresh()
    }catch(e){setSaveError({saved,message:errorText(e)})}finally{setSaving(false)}
  }
  const s=book?.series
  const d=book?.details??card
  const info=useChinese(s??card,undefined,true)
  const title=info?.title??preview?.title.split('\n')[0]
  const original=info?.originalTitle??preview?.title.split('\n')[1]
  const back=()=>go({...route,book:undefined,read:undefined},true)
  const read=(id:number)=>{
    const chapter=chapters.find(c=>c.id===id)
    if(chapter?.premiumPages||chapter?.premiumBusy)writeLocal('translated',true)
    go({...route,read:id,imagePage:undefined})
  }
  const fallback=primary.at(-1)
  const isLong=(info?.synopsis?.length??0)>180
  const queryNumber=/^\d{1,6}(?:\.\d{1,4})?$/.test(query.trim()) ? query.trim() : ''
  const fetchNumber=!waiting && queryNumber && !chapters.some(c=>c.number===Number(queryNumber)) && !book?.complete
  const again=()=>void fetchBook(book&&retry?retry:{refresh:true})
  const canImport=provider==='comix'&&!android&&status?.premium.allowed&&(!error||/Comix|未能載入目錄/.test(error)&&!error.includes('次數已達上限'))
  const link=titleLink(hid,d?.url)
  const fallbackNotice=canImport?<ChromeImport message={error} waiting={waiting} hid={hid} query={origin}
    page={book?.imported&&!book.complete?book.nextPage??1:1} retry={again}
    onBook={result=>{
      active.current?.abort();setLoading(false);setBook(result);setError('');setRetry(undefined)
      setShowCount(n=>Math.max(n,chapterBatch))
      notify(result.complete?'目錄已更新':'已匯入 '+result.loadedPages+' / '+result.lastPage+' 頁目錄')
    }}/>:restricted?<div className="notice verify-comix" role="status"><span>{error}</span>
      <div className="import-actions"><a className="secondary" href={link} target={android?'_self':'_blank'} rel="noreferrer">開啟 Comix<ExternalLink/></a>
        {!waiting&&<button type="button" className="quiet" onClick={again}>重試</button>}</div>
    </div>:error?<Message retry={again}>{error}</Message>:null
  const importer=provider==='comix'&&status?.premium.allowed&&failure instanceof Error&&failure.message===verificationMessage
    ?<VerifyComix retry={again} alternative={android?{url:link}:'chrome'}>{fallbackNotice}</VerifyComix>:fallbackNotice
  const toggle=(c:Chapter)=>{
    if(isBusy(c))return
    setPicked(prev=>{const next=new Set(prev);if(next.has(c.id))next.delete(c.id);else next.add(c.id);return next})
  }
  return <>
    <div className="detail-back"><Back go={back} label={relativeLabel(route)}/>{(book||error)&&!restricted&&<a className="source-link" href={link} target={android?'_self':'_blank'} rel="noreferrer">{catalogue.name} <ExternalLink/></a>}</div>
    {title && <div className="detail">
      <Cover backdrop title={title} url={d?.poster?.large??s?.poster_url??d?.poster?.medium??preview?.url}
        alternate={d?.poster?.medium??preview?.url??s?.poster_url} thumbnail={preview?.url} eager/>
      <div className="description">
        <h1>{title}{original&&original!==title&&<small>{original}</small>}</h1>
        {info&&d&&<>
          <div className="byline">{[d.authors?.join('、'),language[s?.source_language??d.originalLanguage??''],d.year,seriesStatusLabel(info.status)].filter(Boolean).join(' · ')}</div>
          {info.synopsis && <div className="synopsis">
            <div className="synopsis-text" data-clamped={isLong&&!expanded}><p>{synopsisText(info.synopsis)}</p></div>
            {isLong && <button className="quiet" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>{expanded?'收起簡介':'展開完整簡介'}<ChevronDown/></button>}
          </div>}
        </>}
        {book&&<div className="detail-actions">
            <button className="primary" disabled={!fallback&&!mark} onClick={()=>read(mark?.id??fallback!.id)}><BookOpen/>{mark?'繼續第 '+mark.number+' 話':'開始閱讀'}</button>
            <button className="secondary" aria-pressed={book.saved} disabled={saving} onClick={()=>void changeSaved(!book.saved)}>{saving?<LoaderCircle className="spin"/>:book.saved?<BookmarkCheck/>:<Bookmark/>}{book.saved?'已加入書庫':'加入書庫'}</button>
            {status?.premium.allowed&&<button className="ink" disabled={!chapters.length} onClick={()=>setBatch({whole:true,ids:[]})}><Languages/>{group?'翻譯此版本':'翻譯全套'}</button>}
        </div>}
        {saveError&&<div className="save-feedback" ref={revealSaveError}>
          <Message retry={()=>void changeSaved(saveError.saved)}>{saveError.saved?'未能加入書庫。':'未能移出書庫。'}{saveError.message}</Message>
        </div>}
      </div>
    </div>}
    {!book && (loading||!error) && <Loading>{card?'正在載入章節…':'正在載入作品…'}</Loading>}
    {!book && error && importer}
    {book&&s&&d&&<>
      <div className="chapter-heading">
        <h2>章節{book.complete && <span className="count">{group?new Set(chapters.map(c=>c.number)).size:book.chapters.length}</span>}</h2>
        <div className="head-ops">
          {!error&&!loading&&importer}
          <IconButton label="更新目錄" disabled={loading||waiting} onClick={()=>void fetchBook({refresh:true,view:{ascending,filter,goal:showCount,query}})}><RefreshCw className={loading?'spin':''}/></IconButton>
          {status?.premium.allowed&&<button className="secondary" aria-pressed={selecting} disabled={!chapters.length} onClick={()=>{setSelecting(!selecting);setPicked(new Set())}}>{selecting?<X/>:<ListChecks/>}{selecting?'取消選擇':'選話翻譯'}</button>}
        </div>
      </div>
      <div className="chapter-toolbar"><Segments label="章節狀態">{filters.map(([value,label])=><button key={value} aria-pressed={value===filter} onClick={()=>{setFilter(value);show(ascending,value,showCount,query)}}>{label}</button>)}</Segments>
        <div className="tools">
          {groups.length>0&&<GlassSelect label="翻譯組" maxHeight={408} value={group} onChange={v=>{
            setPreferred(v);writeLocal('group:'+hid,v);setPicked(new Set())
            show(ascending,filter,chapterBatch,query,v)
          }}><option value="">全部翻譯組</option>{groups.map(name=><option key={name} value={name}>{name}</option>)}</GlassSelect>}
          <form className="filter" onSubmit={e=>{e.preventDefault();if(queryNumber&&!loading&&!waiting)void fetchBook({number:queryNumber})}}><Search/><input type="search" placeholder="話數或標題" value={query} aria-label="搜尋章節" onChange={e=>{setQuery(e.target.value);show(ascending,filter,showCount,e.target.value)}}/></form>
          <button className="quiet sort" aria-label="章節排序" aria-pressed={ascending} onClick={sort}><ArrowDownUp/>{ascending?'最早':'最新'}</button>
        </div>
      </div>
      {error&&(restricted||!retry?.more) && importer}
      <Fold open={selecting}><div className="selection-line"><button className="quiet" onClick={()=>setPicked(new Set(matching.filter(c=>!isBusy(c)&&!translatedChapter(c)&&primaryIds.has(c.id)).map(c=>c.id)))}>選取符合條件的未譯章節</button><button className="quiet" onClick={()=>setPicked(new Set())}>清除</button></div></Fold>
      {fetchNumber && <button className="more" disabled={loading} onClick={()=>void fetchBook({number:queryNumber})}>{loading?'搜尋中…':'在 '+catalogue.name+' 搜尋第 '+queryNumber+' 話'}</button>}
      {!listed.length&&!fetchNumber&&!loading&&!error&&!nextPage && <div className="empty"><p>{!chapters.length?'目前未有章節。':'沒有符合條件的章節。'}</p></div>}
      <div className="chapter-list">{listed.map(c=><button className="chapter" key={c.id} aria-pressed={selecting?picked.has(c.id):undefined} disabled={selecting&&isBusy(c)} onClick={()=>selecting?toggle(c):read(c.id)}>
        {selecting && <span className="check">{picked.has(c.id)&&<Check/>}</span>}
        <b>第 {c.number} 話</b><span className="chapter-name">{[c.group,c.name].filter(Boolean).join(' · ')}</span>
        {mark?.id===c.id&&mark.total>0&&<span className="chapter-progress">
          <progress aria-label="閱讀進度" value={mark.page} max={mark.total}/>{mark.page}/{mark.total}
        </span>}
        {c.premiumBusy?<span className="status translating">GPT 翻譯中</span>:
          gptReady(c)?<span className="status completed">已翻譯</span>:
          c.premiumPages?<span className="status review">{c.premiumPages}/{c.page_count} 頁</span>:
          c.status!=='ready' && <span className={'status '+c.status}>{statusLabel(c.status)}</span>}
        {!selecting&&<ChevronRight/>}
      </button>)}</div>
      {error&&!restricted&&retry?.more ? importer :
      (matching.length>showCount||nextPage!==null)&&<button disabled={loading} className="more"
        onClick={loadMore}>
        {loading?'載入目錄中…':'載入更多章節'}
      </button>}
      {!!barCount && <div ref={bar} inert={!showBar} className="selection-bar"><span>已選 {barCount} 話</span><button className="primary" aria-label="翻譯所選章節" onClick={()=>setBatch({whole:false,ids:chosen.map(c=>c.id)})}>翻譯<span>所選章節</span></button><IconButton label="取消選擇" onClick={()=>{setSelecting(false);setPicked(new Set())}}><X/></IconButton></div>}
      {batch&&status?.premium.allowed&&<TranslationDialog title={batch.whole?(group?'翻譯此版本':'翻譯全套'):'翻譯所選章節'} name={info?.title??s.title}
        chapters={batch.whole?book.chapters:chapters.filter(c=>batch.ids.includes(c.id))} book={book} whole={batch.whole} group={group}
        read={c=>{writeLocal('translated',true);if(c.group)writeLocal('group:'+hid,c.group);go({...route,read:c.id,imagePage:undefined})}}
        openImages={id=>go({...route,read:id,imagePage:1})}
        status={status} update={setBook} close={()=>setBatch(undefined)} done={(message,_single,source)=>{
          if(source!==undefined){setPreferred(source);writeLocal('group:'+hid,source)}
          writeLocal('translated',true);setBatch(undefined);setPicked(new Set());setSelecting(false)
          refresh();notify(message);void fetchBook({init:true,view:{ascending,filter,goal:showCount,query}})
        }}/>}
    </>}
  </>
}
