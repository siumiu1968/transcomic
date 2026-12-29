import { allRatings, filterKey, parseFilters, type Filters } from '../server/filters'
import { SearchFilters } from './SearchFilters'
import { GlassSelect } from './GlassSelect'
import { Component, useEffect, useRef, useState, type RefObject } from 'react'
import { Fold } from './Fold'
import { BookOpen, ChevronRight, ListFilter, Search } from 'lucide-react'
import { AccessCheckError, api, ConnectionError, errorText, resumeMarks, searchParams, writeLocal } from './api'
import { bookCatalogue, catalogueFilters, catalogueId, catalogues, defaultSort, titleQuery, type Catalogue } from './catalogue'
import { useAutoRecover } from './useReconnect'
import { Back, Card, Cover, Loading, Message, Pager, SearchBox, Shelf, VerifyComix, verificationMessage } from './Shared'
import type { Feed, Go, Mark, Results, Route, Series } from './types'
import art from './reading.webp'

const shelves = { trending:'人氣漫畫', updates:'最近更新', newTitles:'新上架' } as const
const sections = Object.keys(shelves) as (keyof typeof shelves)[]
const feeds=new Map<Catalogue,Feed>()
const searches=new Map<Catalogue,{key:string;data:Results}>()
function cachedSearch(source:Catalogue,key:string) {
  const last=searches.get(source)
  return last?.key===key?last.data:undefined
}
// Remember the original deadline if a tab is left and reopened during a cooldown.
const pendingRefresh=new WeakMap<Feed|Results,ConnectionError>()
function cacheDate(when?:number) {
  return when ? new Date(when).toLocaleDateString('zh-HK', {month:'short',day:'numeric'}) : ''
}
type ContinueProps={go:Go;origin:Route;marks:Mark[];splash?:RefObject<HTMLElement|null>}
type Anchor={rail:Element;top:number}
class Continue extends Component<ContinueProps,unknown,Anchor|null> {
  // A slow library can insert this row after the reader has scrolled into the catalogue.
  getSnapshotBeforeUpdate(prev:ContinueProps) {
    const splash=this.props.splash?.current
    if(!splash||prev.marks.length===this.props.marks.length||scrollY<=0)return null
    // Never scroll a visible search field or open filter form out of reach.
    const form=splash.parentElement?.querySelector('.filter-fold:not([hidden])')??splash.querySelector('.searchbox')
    if(form&&form.getBoundingClientRect().bottom>0)return null
    const rail=splash.parentElement?.querySelector('.carousel')
    if(!rail)return null
    const top=rail.getBoundingClientRect().top
    return top<innerHeight?{rail,top}:null
  }
  componentDidUpdate(_prev:ContinueProps,_state:unknown,anchor:Anchor|null) {
    if(!anchor?.rail.isConnected)return
    // Chromium may already have anchored the visible card during layout.
    const delta=anchor.rail.getBoundingClientRect().top-anchor.top
    if(Math.abs(delta)>.5)window.scrollBy({top:delta,behavior:'instant'})
  }
  render(){
    const {go,origin,marks}=this.props
    if(!marks.length)return null
    const mixed=origin.area==='library'&&new Set(marks.map(m=>bookCatalogue(m.hid))).size>1
    return <section className="shelf"><header className="section-head"><h2>繼續閱讀</h2></header>
      <div className="resume">{marks.map(m=><button key={m.hid} onClick={()=>go({...origin,book:m.hid,read:m.id})}>
        <Cover title={m.title} url={m.cover}/><span className="resume-info"><b>{m.title}</b>
        <span>{mixed&&catalogues[bookCatalogue(m.hid)].name+' · '}第 {m.number} 話{m.total>0 && ' · '+m.page+' / '+m.total+' 頁'}</span>{m.total>0 && <progress value={m.page} max={m.total}/>} </span><ChevronRight/></button>)}</div>
    </section>
  }
}
export function Explore({route,go,library,isAdmin}:{route:Route;go:Go;library:Series[];isAdmin?:boolean}) {
  const splash=useRef<HTMLElement>(null)
  const {q='',page=1,shelf,source='comix',filters={}} = route
  const catalogue=catalogues[source]
  const labels=source==='mangadot'?{...shelves,newTitles:'高評分'}:shelves
  const [feed,setFeed] = useState<Feed | undefined>(()=>feeds.get(source))
  const filterParams=filterKey(filters)
  const searching=!!(q||filterParams)
  const searchKey=searchParams(route)
  const [text,setText]=useState(q)
  const [expanded,setExpanded]=useState(false)
  const [draft,setDraft]=useState<Filters>(filters)
  const [invalid,setInvalid]=useState('')
  const [results,setResults] = useState<Results | undefined>(()=>cachedSearch(source,searchKey))
  const offline=searching?results:feed
  const [error,setError] = useState<unknown>(()=>offline&&pendingRefresh.get(offline))
  const [retry,setRetry] = useState<{automatic:boolean}>()
  const [loading,setLoading] = useState(false)
  const key = sections.find(k=>k===shelf)
  useAutoRecover(error,()=>setRetry({automatic:true}),loading)
  const open=(hid:string)=>go({...route,book:hid})
  const submit=(text:string,options:Filters=draft)=>{
    const match=source==='comix'&&text.match(/^(?:https?:\/\/)?(?:www\.)?comix\.(?:ws|to|li|st)\/title\/([a-z0-9]{2,24})(?:-|\/|\?|#|$)/i)
    try {
      const selected=catalogueFilters(source,parseFilters(options))
      if (match) { go({area:'explore',book:match[1].toLowerCase(),filters:selected});return }
      if(!text&&!Object.keys(selected).length)selected.sort=defaultSort(source)
      setExpanded(false)
      setInvalid('')
      setDraft(selected)
      go({area:'explore', q:titleQuery(text,source), filters:selected})
    }catch(e){setInvalid(errorText(e));setExpanded(true)}
  }
  const changeSource=(value:string)=>{
    const next=catalogueId(value)
    if(next===source)return
    writeLocal('catalogue',next)
    // Pasted work links belong to a single source. Look up the original
    // title on the new source without forwarding a foreign link.
    const id='titleId' in catalogue && catalogue.titleId(text)
    const hit=id && 'titleId' in catalogue ? results?.items.find(item=>item.url&&catalogue.titleId(item.url)===id) : undefined
    const term=titleQuery(id ? hit?.originalTitle||hit?.title||'' : text,next)
    go({area:'explore',source:next,q:term,shelf:term?undefined:key,filters:catalogueFilters(next,filters)})
  }
  const reset=()=>{
    setDraft({});setInvalid('')
    if(filterParams){
      setExpanded(false)
      go({area:'explore',q:titleQuery(text,source)})
    }
  }
  const filterCount=new Set(Object.keys(filters).map(k=>k.startsWith('genres_')?'genres':k.includes('chap')?'chapter':k.startsWith('year_')?'year':k)).size
  const filterButton=<button type="button" className="secondary filter-toggle" aria-expanded={expanded}
    aria-controls={expanded?'search-filters':undefined} onClick={()=>{
      if(expanded){setDraft(filters);setInvalid('')}
      setExpanded(v=>!v)
    }}>
    <ListFilter/>篩選{filterCount>0&&<b>{filterCount}</b>}
  </button>
  const controls=<div className="catalogue-controls">
    <GlassSelect label="漫畫來源" value={source} onChange={changeSource}>
      {Object.entries(catalogues).map(([id,entry])=><option key={id} value={id}>{entry.name}</option>)}
    </GlassSelect>
    {filterButton}
  </div>
  const searchBox=(compact=false)=><SearchBox q={text} setQ={setText} compact={compact} submit={submit} source={source}
    allowEmpty={expanded||searching||Object.keys(draft).length>0}/>
  useEffect(()=>{
    const saved=searching?cachedSearch(source,searchKey):feeds.get(source)
    if(!retry&&saved&&pendingRefresh.has(saved))return
    if (!searching && !retry && saved?.updated && !saved.cached && Date.now()-saved.updated<600_000) return
    const c=new AbortController()
    queueMicrotask(()=>{if(!c.signal.aborted){setError('');setLoading(true)}})
    const url=searching ? '/search?'+searchKey : '/discover?view=explore'+(source==='comix'?'':'&source='+source)
    const display=(data:Results|Feed)=>{
      if(c.signal.aborted)return
      const lists='items' in data?[data.items]:sections.map(k=>data[k])
      if(lists.some(items=>items.some(item=>bookCatalogue(item.hid)!==source)))throw new Error('書目來源不符，請重試。')
      const seconds=data.retryAfter
      if(data.cached&&seconds&&Number.isSafeInteger(seconds)&&seconds>0){
        const failure=new ConnectionError(undefined,Date.now()+seconds*1000)
        pendingRefresh.set(data,failure)
        setError(failure)
      }
      if ('items' in data) {
        searches.set(source,{key:searchKey,data})
        setResults(data)
      } else {feeds.set(source,data);setFeed(data)}
    }
    const load=async()=>{
      // Automatic retries bypass the stale snapshot but reuse any fresh source pages.
      const mode=!retry?'&snapshot=1':retry.automatic?'&recover=1':'&refresh=1'
      const first=await api<(Results|Feed)&{stale?:boolean}>(url+mode,{signal:c.signal})
      display(first)
      if(first.stale && !first.cached && !c.signal.aborted) {
        try {
          const updated=await api<Results|Feed>(url,{signal:c.signal})
          display(updated)
        } catch(e) {
          if(e instanceof AccessCheckError)throw e
          display({...first,cached:true})
          if(e instanceof ConnectionError)throw e
        }
      }
    }
    void load().catch(e=>{
      if(c.signal.aborted)return
      if(e instanceof AccessCheckError){
        feeds.clear()
        searches.clear()
        setFeed(undefined)
        setResults(undefined)
      }
      setError(e)
    }).finally(()=>{if(!c.signal.aborted)setLoading(false)})
    return ()=>c.abort()
  },[source,searching,searchKey,retry])
  const reload = ()=>setRetry({automatic:false})
  const problem=<Message retry={reload}>{errorText(error)}</Message>
  return <>
    {searching||key ? <div className="search-head"><Back go={()=>go({area:'explore'})} label="探索"/>{searchBox(true)}{controls}</div> :
      <section ref={splash} className="splash">
        <img src={art} className="splash-art" alt="" fetchPriority="high"/>
        <div className="splash-content"><h1>今日想睇咩？</h1>
          {searchBox()}
          <div className="quick">{controls}{source==='comix'&&<div className="quick-titles">{['One Piece','葬送的芙莉蓮','Blue Lock'].map(name=><button key={name} onClick={()=>submit(name)}>{name}</button>)}</div>}</div>
        </div>
      </section>}
    <Fold open={expanded} className="filter-fold">
      <SearchFilters source={source} isAdmin={offline?.defaultRatings?offline.defaultRatings===allRatings:isAdmin}
        value={draft} labels={results?.labels} change={patch=>{setDraft(prev=>({...prev,...patch}));setInvalid('')}}
        keyword={text.trim()} apply={()=>submit(text.trim())} reset={reset} error={invalid}/>
    </Fold>
    {!searching && !key && <Continue marks={resumeMarks(library).filter(m=>bookCatalogue(m.hid)===source).slice(0,3)} splash={splash} origin={route} go={go}/>}
    {offline?.cached && (!error||error instanceof ConnectionError) && <div className="saved-note" role="status"><span>只顯示已儲存的{searching?'搜尋結果':'書目'}{cacheDate(offline.updated)?' · '+cacheDate(offline.updated):''}</span><button disabled={loading} onClick={reload}>{loading?'更新中…':'重新連接'}</button></div>}
    {!!error && !(offline?.cached&&error instanceof ConnectionError) && (source==='comix'&&isAdmin&&errorText(error)===verificationMessage
      ?searching?<VerifyComix retry={reload}>{problem}</VerifyComix>
        :<Message retry={reload}>Comix 首頁暫時無法載入。仍可搜尋作品或閱讀已儲存的章節。</Message>
      :problem)}
    {searching && <h1 className="results-title">{q?'「'+q+'」的搜尋結果':'篩選結果'}
      {results?.meta.total!==undefined&&<small>{results.meta.total.toLocaleString('zh-HK')} 套</small>}</h1>}
    {loading && !offline && <><Loading>{searching?'正在搜尋 '+catalogue.name+'…':'正在載入漫畫…'}</Loading><div aria-hidden="true" className="book-grid placeholders">{Array.from({length:6},(_,i)=><span key={i}/>)}</div></>}
    {searching && results && (!results.items.length ? <div className="empty"><Search/><h2>找不到這套漫畫</h2>{filterParams?<button type="button" className="secondary" onClick={reset}>重設篩選</button>:<p>試試原文書名、英文名，或貼上 {catalogue.name} 作品連結。</p>}</div> :
      <><div className="book-grid search-results">{results.items.map((s,i)=><Card key={s.hid} item={s} open={open} eager={i<6}/>)}</div>
      <Pager page={page} last={Math.min(results.meta.lastPage||1,1000)} move={n=>go({...route,page:n})}/></>)}
    {!searching && feed && (key ? <><h1 className="results-title">{labels[key]}</h1><div className="book-grid">{feed[key].map(s=><Card key={s.hid} item={s} open={open}/>)}</div></> :
      sections.filter(k=>feed[k]?.length).map((k,i)=><Shelf key={k} title={labels[k]} items={feed[k]} first={i===0} open={open} all={()=>go({area:'explore',shelf:k})}/>))}
    {(!searching&&!key||source!=='comix')&&<footer className="credit">漫畫來源 <a href={catalogue.home} target="_blank" rel="noreferrer">{catalogue.name}</a></footer>}
  </>
}
type LibraryView={filter:string;sort:string}
export function Library({library,go,loading,view,change,source='comix'}:{library:Series[];go:Go;loading:boolean;view:LibraryView;change:(view:LibraryView)=>void;source?:Catalogue}) {
  const {filter,sort}=view
  const match=filter.trim().toLowerCase()
  const choices=library.filter(s=>(s.title+' '+(s.originalTitle??'')+' '+s.alt_titles).toLowerCase().includes(match))
  const items=sort==='alpha'?[...choices].sort((a,b)=>a.title.localeCompare(b.title)):choices
  const mixed=new Set(library.map(s=>bookCatalogue(s.hid))).size>1
  return <>
    <div className="title-line"><h1>我的書庫</h1>{library.length>0 && <div className="tools"><label className="filter"><Search/><input type="search" aria-label="搜尋書庫" placeholder="搜尋書庫" value={filter} onChange={e=>change({...view,filter:e.target.value})}/></label><GlassSelect label="書庫排序" value={sort} onChange={sort=>change({...view,sort})}><option value="saved">最近更新</option><option value="alpha">按書名</option></GlassSelect></div>}</div>
    {loading && !library.length ? <Loading/> : !library.length ? <div className="empty"><BookOpen/><h2>書庫還未有漫畫</h2><button className="primary" onClick={()=>go({area:'explore'})}>探索漫畫</button></div> :
      !items.length ? <div className="empty"><h2>書庫沒有符合的漫畫</h2><button className="quiet" onClick={()=>go({area:'explore',q:filter})}>搜尋 {catalogues[source].name}</button></div> :
      <div className="book-grid">{items.map(s=><Card item={s} key={s.hid} showSource={mixed} open={hid=>go({area:'library',book:hid})}/>)}</div>}
    {!filter && <Continue marks={resumeMarks(library).slice(0,3)} origin={{area:'library'}} go={go}/>}
  </>
}
