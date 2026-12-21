import { GlassSelect } from './GlassSelect'
import { useEffect, useState } from 'react'
import { BookOpen, ChevronRight, Search } from 'lucide-react'
import { api, errorText, resumeMarks } from './api'
import { Back, Card, Cover, Loading, Message, Pager, SearchBox, Shelf } from './Shared'
import type { Feed, Go, Results, Route, Series } from './types'
import art from './reading.webp'

const shelves = { trending:'人氣漫畫', updates:'最近更新', newTitles:'新上架' } as const
const sections = Object.keys(shelves) as (keyof typeof shelves)[]
let lastFeed: Feed | undefined
let lastSearch: { q: string; page: number; data: Results } | undefined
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
  const {q,page=1,shelf} = route
  const [results,setResults] = useState<Results | undefined>(()=>lastSearch && lastSearch.q===q && lastSearch.page===page ? lastSearch.data : undefined)
  const [error,setError] = useState('')
  const [retry,setRetry] = useState(0)
  const [loading,setLoading] = useState(false)
  const key = sections.find(k=>k===shelf)
  const open=(hid:string)=>go({...route,book:hid})
  const submit=(text:string)=>{
    const match = text.match(/^https?:\/\/(?:www\.)?comix\.(?:ws|to|li|st)\/title\/([a-z0-9]{2,24})(?:-|\/|\?|#|$)/i)
    if (match) { go({area:'explore',book:match[1].toLowerCase()});return }
    go({area:'explore', q:text.slice(0,100)})
  }
  useEffect(()=>{
    if (!q && !retry && lastFeed && (!lastFeed.cached && Date.now()-lastFeed.updated<600_000)) return
    const c=new AbortController()
    queueMicrotask(()=>{if(!c.signal.aborted){setError('');setLoading(true)}})
    const url=q ? '/search?q='+encodeURIComponent(q)+'&page='+page : '/discover?view=explore'
    const display=(data:Results|Feed)=>{
      if(c.signal.aborted)return
      if ('items' in data) {
        if (q) lastSearch={q,page,data}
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
    void load().catch(e=>{if(!c.signal.aborted)setError(errorText(e))}).finally(()=>{if(!c.signal.aborted)setLoading(false)})
    return ()=>c.abort()
  },[q,page,retry])
  const reload = ()=>setRetry(n=>n+1)
  const offline=q?results:feed
  return <>
    {q||key ? <div className="search-head"><Back go={()=>go({area:'explore'})} label="探索"/><SearchBox key={q} compact initial={q} submit={submit}/></div> :
      <section className="splash">
        <img src={art} className="splash-art" alt="" fetchPriority="high"/>
        <div className="splash-content"><h1>今日想睇咩？</h1>
          <SearchBox submit={submit}/>
          <div className="quick"><span>快速搜尋</span>{['One Piece','葬送的芙莉蓮','Blue Lock'].map(name=><button key={name} onClick={()=>submit(name)}>{name}</button>)}</div>
        </div>
      </section>}
    {!q && !key && <Continue library={library} origin={route} go={go}/>}
    {offline?.cached && !error && <div className="saved-note" role="status"><span>只顯示已儲存的{q?'搜尋結果':'書目'}{cacheDate(offline.updated)?' · '+cacheDate(offline.updated):''}</span><button disabled={loading} onClick={reload}>{loading?'更新中…':'重新連接'}</button></div>}
    {error && <Message retry={reload}>{error}</Message>}
    {q && <h1 className="results-title">「{q}」的搜尋結果</h1>}
    {loading && !offline && <><Loading>{q?'正在搜尋 Comix…':'正在載入漫畫…'}</Loading><div aria-hidden="true" className="book-grid placeholders">{Array.from({length:6},(_,i)=><span key={i}/>)}</div></>}
    {q && results && (!results.items.length ? <div className="empty"><Search/><h2>找不到這套漫畫</h2><p>試試原文書名、英文名，或貼上 Comix 作品連結。</p></div> :
      <><div className="book-grid search-results">{results.items.map((s,i)=><Card key={s.hid} item={s} open={open} eager={i<6}/>)}</div>
      <Pager page={page} last={Math.min(results.meta.lastPage||1,1000)} move={n=>go({...route,page:n})}/></>)}
    {!q && feed && (key ? <><h1 className="results-title">{shelves[key]}</h1><div className="book-grid">{feed[key].map(s=><Card key={s.hid} item={s} open={open}/>)}</div></> :
      sections.filter(k=>feed[k]?.length).map((k,i)=><Shelf key={k} title={shelves[k]} items={feed[k]} first={i===0} open={open} all={()=>go({area:'explore',shelf:k})}/>))}
    {!q && !key && <footer className="credit">漫畫來源 <a href="https://comix.ws/" target="_blank" rel="noreferrer">Comix</a></footer>}
  </>
}
export function Library({library,go,loading}:{library:Series[];go:Go;loading:boolean}) {
  const [filter,setFilter]=useState('')
  const match=filter.trim().toLowerCase()
  const choices=library.filter(s=>(s.title+' '+(s.originalTitle??'')+' '+s.alt_titles).toLowerCase().includes(match))
  const [sort,setSort]=useState('saved')
  const items=sort==='alpha'?[...choices].sort((a,b)=>a.title.localeCompare(b.title)):choices
  return <>
    <div className="title-line"><h1>我的書庫</h1>{library.length>0 && <div className="tools"><label className="filter"><Search/><input type="search" aria-label="搜尋書庫" placeholder="搜尋書庫" value={filter} onChange={e=>setFilter(e.target.value)}/></label><GlassSelect label="書庫排序" value={sort} onChange={setSort}><option value="saved">最近更新</option><option value="alpha">按書名</option></GlassSelect></div>}</div>
    {loading && !library.length ? <Loading/> : !library.length ? <div className="empty"><BookOpen/><h2>書庫還未有漫畫</h2><button className="primary" onClick={()=>go({area:'explore'})}>探索漫畫</button></div> :
      !items.length ? <div className="empty"><h2>書庫沒有符合的漫畫</h2><button className="quiet" onClick={()=>go({area:'explore',q:filter})}>搜尋 Comix</button></div> :
      <div className="book-grid">{items.map(s=><Card item={s} key={s.hid} open={hid=>go({area:'library',book:hid})}/>)}</div>}
    {!filter && <Continue library={library} origin={{area:'library'}} go={go}/>}
  </>
}
