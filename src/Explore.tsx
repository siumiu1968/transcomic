import { filterKey, parseFilters, type Filters } from '../server/filters'
import { SearchFilters } from './SearchFilters'
import { GlassSelect } from './GlassSelect'
import { useEffect, useState } from 'react'
import { Fold } from './Fold'
import { BookOpen, ChevronRight, ListFilter, Search } from 'lucide-react'
import { api, ConnectionError, errorText, resumeMarks, searchParams } from './api'
import { useReconnect } from './useReconnect'
import { Back, Card, Cover, Loading, Message, Pager, SearchBox, Shelf } from './Shared'
import type { Feed, Go, Results, Route, Series } from './types'
import art from './reading.webp'

const shelves = { trending:'人氣漫畫', updates:'最近更新', newTitles:'新上架' } as const
const sections = Object.keys(shelves) as (keyof typeof shelves)[]
let lastFeed: Feed | undefined
let lastSearch: { key: string; data: Results } | undefined
function cacheDate(when?:number) {
  return when ? new Date(when).toLocaleDateString('zh-HK', {month:'short',day:'numeric'}) : ''
}
function Continue({go,origin,library}:{go:Go;origin:Route;library:Series[]}) {
  const marks=resumeMarks(library).slice(0,3)
  if (!marks.length) return null
  return <section className="shelf"><header className="section-head"><h2>繼續閱讀</h2></header>
    <div className="resume">{marks.map(m=><button key={m.hid} onClick={()=>go({...origin,book:m.hid,read:m.id})}>
      <Cover title={m.title} url={m.cover}/><span className="resume-info"><b>{m.title}</b>
      <span>第 {m.number} 話{m.total>0 && ' · '+m.page+' / '+m.total+' 頁'}</span>{m.total>0 && <progress value={m.page} max={m.total}/>} </span><ChevronRight/></button>)}</div>
  </section>
}
export function Explore({route,go,library}:{route:Route;go:Go;library:Series[]}) {
  const [feed,setFeed] = useState<Feed | undefined>(lastFeed)
  const {q='',page=1,shelf,filters={}} = route
  const filterParams=filterKey(filters)
  const searching=!!(q||filterParams)
  const searchKey=searchParams(route)
  const [text,setText]=useState(q)
  const [expanded,setExpanded]=useState(false)
  const [draft,setDraft]=useState<Filters>(filters)
  const [invalid,setInvalid]=useState('')
  const [results,setResults] = useState<Results | undefined>(()=>lastSearch?.key===searchKey ? lastSearch.data : undefined)
  const [error,setError] = useState<unknown>()
  const [retry,setRetry] = useState(0)
  const [loading,setLoading] = useState(false)
  const key = sections.find(k=>k===shelf)
  useReconnect(error instanceof ConnectionError,()=>setRetry(n=>n+1))
  const open=(hid:string)=>go({...route,book:hid})
  const submit=(text:string,options:Filters=draft)=>{
    const match = text.match(/^(?:https?:\/\/)?(?:www\.)?comix\.(?:ws|to|li|st)\/title\/([a-z0-9]{2,24})(?:-|\/|\?|#|$)/i)
    if (match) { go({area:'explore',book:match[1].toLowerCase()});return }
    try {
      const selected=parseFilters(options)
      if(!text&&!Object.keys(selected).length)selected.sort='chapter_updated_at:desc'
      setExpanded(false)
      setInvalid('')
      setDraft(selected)
      go({area:'explore', q:text.slice(0,100), filters:selected})
    }catch(e){setInvalid(errorText(e));setExpanded(true)}
  }
  const reset=()=>{
    setDraft({});setInvalid('')
    if(filterParams){
      setExpanded(false)
      go({area:'explore',q:text.trim().slice(0,100)})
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
  const searchBox=(compact=false)=><SearchBox q={text} setQ={setText} compact={compact} submit={submit}
    allowEmpty={expanded||searching||Object.keys(draft).length>0}/>
  useEffect(()=>{
    if (!searching && !retry && lastFeed && (!lastFeed.cached && Date.now()-lastFeed.updated<600_000)) return
    const c=new AbortController()
    queueMicrotask(()=>{if(!c.signal.aborted){setError('');setLoading(true)}})
    const url=searching ? '/search?'+searchKey : '/discover?view=explore'
    const display=(data:Results|Feed)=>{
      if(c.signal.aborted)return
      if ('items' in data) {
        lastSearch={key:searchKey,data}
        setResults(data)
      } else {lastFeed=data;setFeed(data)}
    }
    const load=async()=>{
      const first=await api<(Results|Feed)&{stale?:boolean}>(url+(retry?'&refresh=1':'&snapshot=1'),{signal:c.signal})
      display(first)
      if(first.stale && !c.signal.aborted) {
        try {
          const updated=await api<Results|Feed>(url,{signal:c.signal})
          display(updated)
        } catch { display({...first,cached:true}) }
      }
    }
    void load().catch(e=>{if(!c.signal.aborted)setError(e)}).finally(()=>{if(!c.signal.aborted)setLoading(false)})
    return ()=>c.abort()
  },[searching,searchKey,retry])
  const reload = ()=>setRetry(n=>n+1)
  const offline=searching?results:feed
  return <>
    {searching||key ? <div className="search-head"><Back go={()=>go({area:'explore'})} label="探索"/>{searchBox(true)}{filterButton}</div> :
      <section className="splash">
        <img src={art} className="splash-art" alt="" fetchPriority="high"/>
        <div className="splash-content"><h1>今日想睇咩？</h1>
          {searchBox()}
          <div className="quick">{filterButton}{['One Piece','葬送的芙莉蓮','Blue Lock'].map(name=><button key={name} onClick={()=>submit(name)}>{name}</button>)}</div>
        </div>
      </section>}
    <Fold open={expanded} className="filter-fold">
      <SearchFilters value={draft} labels={results?.labels} change={patch=>{setDraft(prev=>({...prev,...patch}));setInvalid('')}}
        keyword={text.trim()} apply={()=>submit(text.trim())} reset={reset} error={invalid}/>
    </Fold>
    {!searching && !key && <Continue library={library} origin={route} go={go}/>}
    {offline?.cached && !error && <div className="saved-note" role="status"><span>只顯示已儲存的{searching?'搜尋結果':'書目'}{cacheDate(offline.updated)?' · '+cacheDate(offline.updated):''}</span><button disabled={loading} onClick={reload}>{loading?'更新中…':'重新連接'}</button></div>}
    {!!error && <Message retry={reload}>{errorText(error)}</Message>}
    {searching && <h1 className="results-title">{q?'「'+q+'」的搜尋結果':'篩選結果'}
      {results?.meta.total!==undefined&&<small>{results.meta.total.toLocaleString('zh-HK')} 套</small>}</h1>}
    {loading && !offline && <><Loading>{searching?'正在搜尋 Comix…':'正在載入漫畫…'}</Loading><div aria-hidden="true" className="book-grid placeholders">{Array.from({length:6},(_,i)=><span key={i}/>)}</div></>}
    {searching && results && (!results.items.length ? <div className="empty"><Search/><h2>找不到這套漫畫</h2>{filterParams?<button type="button" className="secondary" onClick={reset}>重設篩選</button>:<p>試試原文書名、英文名，或貼上 Comix 作品連結。</p>}</div> :
      <><div className="book-grid search-results">{results.items.map((s,i)=><Card key={s.hid} item={s} open={open} eager={i<6}/>)}</div>
      <Pager page={page} last={Math.min(results.meta.lastPage||1,1000)} move={n=>go({...route,page:n})}/></>)}
    {!searching && feed && (key ? <><h1 className="results-title">{shelves[key]}</h1><div className="book-grid">{feed[key].map(s=><Card key={s.hid} item={s} open={open}/>)}</div></> :
      sections.filter(k=>feed[k]?.length).map((k,i)=><Shelf key={k} title={shelves[k]} items={feed[k]} first={i===0} open={open} all={()=>go({area:'explore',shelf:k})}/>))}
    {!searching && !key && <footer className="credit">漫畫來源 <a href="https://comix.li/" target="_blank" rel="noreferrer">Comix</a></footer>}
  </>
}
type LibraryView={filter:string;sort:string}
export function Library({library,go,loading,view,change}:{library:Series[];go:Go;loading:boolean;view:LibraryView;change:(view:LibraryView)=>void}) {
  const {filter,sort}=view
  const match=filter.trim().toLowerCase()
  const choices=library.filter(s=>(s.title+' '+(s.originalTitle??'')+' '+s.alt_titles).toLowerCase().includes(match))
  const items=sort==='alpha'?[...choices].sort((a,b)=>a.title.localeCompare(b.title)):choices
  return <>
    <div className="title-line"><h1>我的書庫</h1>{library.length>0 && <div className="tools"><label className="filter"><Search/><input type="search" aria-label="搜尋書庫" placeholder="搜尋書庫" value={filter} onChange={e=>change({...view,filter:e.target.value})}/></label><GlassSelect label="書庫排序" value={sort} onChange={sort=>change({...view,sort})}><option value="saved">最近更新</option><option value="alpha">按書名</option></GlassSelect></div>}</div>
    {loading && !library.length ? <Loading/> : !library.length ? <div className="empty"><BookOpen/><h2>書庫還未有漫畫</h2><button className="primary" onClick={()=>go({area:'explore'})}>探索漫畫</button></div> :
      !items.length ? <div className="empty"><h2>書庫沒有符合的漫畫</h2><button className="quiet" onClick={()=>go({area:'explore',q:filter})}>搜尋 Comix</button></div> :
      <div className="book-grid">{items.map(s=><Card item={s} key={s.hid} open={hid=>go({area:'library',book:hid})}/>)}</div>}
    {!filter && <Continue library={library} origin={{area:'library'}} go={go}/>}
  </>
}
