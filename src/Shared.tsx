import { useChinese } from './useChinese'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type ComponentProps } from 'react'
import { usePresence } from './motion'
import { ArrowLeft, ArrowRight, ChevronsLeft, ChevronsRight, ChevronLeft, ChevronRight, LoaderCircle, Search, X } from 'lucide-react'
import { api, ConnectionError, sourceImage } from './api'
import { bookCatalogue, catalogues, type Catalogue } from './catalogue'
import { watchRead } from './useReconnect'
import { coverSources, drawCover, loadCover } from './covers'
import type { SearchSeries, Series } from './types'
import { seriesStatusLabel } from './workbench'

export function Segments({ label, children, className = '' }: { label: string; children: ReactNode; className?: string }) {
  return <div className={'seg '+className} role="group" aria-label={label} onKeyDown={event=>{
    if (event.altKey || event.metaKey || event.ctrlKey || !['ArrowRight','ArrowLeft','Home','End'].includes(event.key)) return
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'))
    const index = buttons.indexOf(event.target as HTMLButtonElement)
    if (index === -1) return
    event.preventDefault()
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 :
      (index + (event.key === 'ArrowLeft' ? -1 : 1) + buttons.length) % buttons.length
    buttons[next].focus()
    buttons[next].click()
  }}>{children}</div>
}
export function IconButton({ label, children, className, ...rest }: ComponentProps<'button'> & { label: string }) {
  return <button type="button" className={['ico',className].filter(Boolean).join(' ')} aria-label={label} title={label} {...rest}>{children}</button>
}
export function Loading({ children = '載入中…' }: { children?: ReactNode }) {
  return <div className="loading" role="status"><LoaderCircle className="spin"/>{children}</div>
}
export function Message({ children, retry }: { children: ReactNode; retry?: () => void }) {
  return <div className="notice" role="alert"><span>{children}</span>{retry && <button className="quiet" onClick={retry}>重試</button>}</div>
}
export const verificationMessage='Comix 需要人機驗證。'
// Check only our private connector. Never re-request the refused document
// until the original tab shows the expected source content.
export function VerifyComix({retry,children,alternative}:{retry:()=>void;children:ReactNode;alternative?:'chrome'|{url:string}}){
  const resume=useRef(retry)
  const accepted=useRef(false)
  const [manual,setManual]=useState(false)
  const [phase,setPhase]=useState<'checking'|'pending'|'offline'|'ready'|'closed'>('checking')
  const seenMac=useRef(false)
  const previous=useRef<'mac'|'offline'|undefined>(undefined)
  const localMac=/Macintosh/.test(navigator.userAgent)&&/Chrome\//.test(navigator.userAgent)&&!/TransComicAndroid|Edg\//.test(navigator.userAgent)
  const [focus,setFocus]=useState(0)
  useLayoutEffect(()=>{resume.current=retry},[retry])
  useEffect(()=>{
    if(manual)return
    let raise=focus>0
    return watchRead(async signal=>{
      const request=api<{pending:boolean;completed?:boolean;mac?:boolean}>('/comix/verification',{
        method:'POST',body:JSON.stringify({focus:raise}),signal,
      })
      raise=false
      const state=await request
      if(signal.aborted)return false
      const was=previous.current
      previous.current=state.mac?'mac':'offline'
      if(state.mac)seenMac.current=true
      if(!state.mac&&(state.pending||seenMac.current)){
        setPhase('offline')
        return true
      }
      if(state.pending){setPhase('pending');return true}
      // Reconnection alone does not prove that this request was verified.
      if(state.mac&&was==='offline')setPhase('ready')
      else if(state.completed&&!accepted.current){
        accepted.current=true
        resume.current()
      }else setPhase('closed')
      return false
    },4000,e=>{if(!(e instanceof ConnectionError))setManual(true)},true)
  },[focus,manual])
  if(manual||phase==='closed')return children
  return <div role="status" className="notice verify-comix">
    <span>{phase==='checking'?'正在確認驗證狀態…':
      phase==='pending'?'請在 Mac 的 Chrome 完成 Comix 驗證，完成後會自動載入。':
      phase==='ready'?'Mac 轉接已連線。':seenMac.current?'Mac 轉接已中斷，請在 Mac 的 Chrome 重新連線。':'Comix 需要驗證。請在 Mac 的 Chrome 開啟轉接。'}</span>
    <div className="import-actions">
      {phase==='pending'&&<button type="button" className="secondary" onClick={()=>{setPhase('checking');setFocus(n=>n+1)}}>顯示驗證分頁</button>}
      {phase==='offline'&&localMac&&<a className="secondary" href="/transcomic/mac.html" target="_blank" rel="noopener noreferrer">開啟 Mac 轉接</a>}
      {phase==='ready'&&<button type="button" className="secondary" onClick={retry}>繼續載入</button>}
      {alternative==='chrome'?<button type="button" className="quiet" onClick={()=>setManual(true)}>改用 Chrome</button>:
        alternative&&<a className="quiet" href={alternative.url} target="_self" rel="noreferrer">開啟 Comix</a>}
    </div>
  </div>
}
export function Toast({message,dismiss}:{message:string;dismiss?:()=>void}){
  const ref=useRef<HTMLDivElement>(null)
  const text=usePresence(message,ref)
  return text?<div ref={ref} inert={!message} role="status" className="toast">{text}
    {dismiss&&<IconButton label="關閉通知" onClick={dismiss}><X/></IconButton>}
  </div>:null
}
export function Back({ go, label }: { go: () => void; label: string }) {
  return <button type="button" className="back" onClick={go}><ArrowLeft/>{label}</button>
}
export function Dialog({ title, children, close, className='', busy=false }: { title:string; children:ReactNode; close:()=>void; className?:string; busy?:boolean }) {
  const ref = useRef<HTMLDialogElement>(null)
  const [closing,setClosing]=useState(false)
  const mounted=usePresence(!closing,ref)
  const dismiss=()=>{if(!busy)setClosing(true)}
  useLayoutEffect(()=>{if(!mounted)close()},[mounted,close])
  useLayoutEffect(() => {
    const dialog = ref.current!
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    dialog.showModal()
    return () => { dialog.close(); document.body.style.overflow = previous }
  }, [])
  return <dialog ref={ref} className={'dialog ' + className} aria-label={title} data-closing={closing}
    onCancel={e=>{e.preventDefault();dismiss()}}
    onClick={e=>{if(e.target===ref.current||(e.target as Element).closest('[data-dismiss]'))dismiss()}}>
    <div className="dialog-in" inert={closing}><header><h2>{title}</h2><IconButton label="關閉" disabled={busy} onClick={dismiss}><X/></IconButton></header>{children}</div>
  </dialog>
}
export function SearchBox({ q,setQ,submit,compact=false,allowEmpty=false,source }: {
  q:string;setQ:(text:string)=>void;submit:(text:string)=>void;compact?:boolean;allowEmpty?:boolean;source:Catalogue
}) {
  const field = useRef<HTMLInputElement>(null)
  return <form className={compact ? 'searchbox compact' : 'searchbox'} role="search" onSubmit={e=>{e.preventDefault();if (q.trim()||allowEmpty) submit(q.trim());else field.current?.focus()}}>
    <Search/>
    <input ref={field} aria-label={'搜尋漫畫名或貼上 '+catalogues[source].name+' 連結'} type="search" placeholder="書名或連結" value={q} maxLength={350} enterKeyHint="search" onChange={e=>setQ(e.target.value)}/>
    {q && <IconButton label="清除搜尋" onClick={()=>{ setQ('');field.current?.focus() }}><X/></IconButton>}
    <button className="submit" type="submit">搜尋</button>
  </form>
}
export function Cover({ url, alternate, title, thumbnail, eager=false, backdrop=false }: { backdrop?: boolean; url?: string; alternate?: string; thumbnail?: string; title: string; eager?: boolean }) {
  const [primary, backup] = coverSources(url, alternate)
  const thumb = sourceImage(thumbnail)
  const ref = useRef<HTMLImageElement>(null)
  const art = useRef<HTMLImageElement>(null)
  const [ready, setReady] = useState('')
  const [brokenThumb, setBrokenThumb] = useState('')
  const hasThumb = thumb && thumb !== primary && brokenThumb !== thumb
  const [failed, setFailed] = useState('')
  useEffect(() => {
    const img = ref.current
    if (!img || !primary) return
    const sources = backup ? [primary, backup] : [primary]
    let observer: IntersectionObserver | undefined
    let stop: (()=>void) | undefined
    let objectUrl='', finished=false, retryAt=0
    const start=()=>{
      if(stop||finished)return
      stop=watchRead(async signal=>{
        if(retryAt>Date.now())throw new ConnectionError(undefined,retryAt)
        await loadCover(sources,signal,async src=>{
          const loaded=await drawCover(img,src,signal)
          if(signal.aborted){ URL.revokeObjectURL(loaded); signal.throwIfAborted() }
          objectUrl=loaded
          img.dataset.coverUrl=src
        })
        signal.throwIfAborted()
        if(art.current)art.current.src=objectUrl
        setReady(primary)
        setFailed('')
        finished=true
        observer?.disconnect()
        return false
      },0,error=>{
        setFailed(primary)
        if(error instanceof ConnectionError)retryAt=error.retryAt??0
        else { finished=true; observer?.disconnect() }
      })
    }
    if(eager||!window.IntersectionObserver)start()
    if(window.IntersectionObserver){
      observer=new IntersectionObserver(entries=>{
        if(entries[entries.length-1]?.isIntersecting)start()
        else {stop?.();stop=undefined}
      },{rootMargin:'280px 140px'})
      observer.observe(img)
    }
    return ()=>{
      finished=true
      observer?.disconnect()
      stop?.()
      if(objectUrl)URL.revokeObjectURL(objectUrl)
    }
  }, [primary, backup, eager, backdrop])
  return <>
    {backdrop && <span aria-hidden="true" className="detail-art"><img ref={art} key={primary} alt="" decoding="async"/></span>}
    <span className="cover">
      {hasThumb && <img key={'preview-'+thumb} alt="" className="loaded thumbnail" src={thumb} onError={()=>setBrokenThumb(thumb)}/>}
      {primary && <img key={primary} ref={ref} alt="" decoding="async" className={ready === primary ? 'loaded' : ''}/>}
      {(!hasThumb && (!primary || failed === primary)) && <span className="cover-fallback">{title}</span>}
    </span>
  </>
}
export function Card({ item:original, open, eager=false, showSource=false }: { item: SearchSeries | Series; open: (id: string) => void; eager?:boolean; showSource?:boolean }) {
  const card=useRef<HTMLButtonElement>(null)
  const item=useChinese(original,card)
  const found = 'poster' in item
  const poster = found ? item.poster.medium : item.poster_url
  const meta = found ? [item.latestChapter > 0 ? '第 ' + item.latestChapter + ' 話' : '', seriesStatusLabel(item.status)].filter(Boolean).join(' · ') :
    item.translated_count ? '已翻譯 ' + item.translated_count + ' 話' : seriesStatusLabel(item.status)
  return <button ref={card} className="card" data-hid={item.hid} data-poster={poster || (found ? item.poster.large : undefined)} onClick={()=>open(item.hid)} title={item.originalTitle&&item.originalTitle!==item.title?item.title+'\n'+item.originalTitle:item.title}>
    <Cover title={item.title} url={poster} alternate={found ? item.poster.large : undefined} eager={eager}/>
    <span className="card-name">{item.title}</span><span className="card-meta">{showSource&&catalogues[bookCatalogue(item.hid)].name+(meta?' · ':'')}{meta}</span>
  </button>
}

export function Shelf({ title, items, open, all, first=false }: { title: string; items: SearchSeries[]; open:(id:string)=>void; all:()=>void; first?:boolean }) {
  const scroll=useRef<HTMLDivElement>(null)
  const [edges,setEdges]=useState([true,false])
  useEffect(()=>{
    const el=scroll.current
    if (!el) return
    const update=()=>{
      const start=el.scrollLeft<4,end=el.scrollWidth-el.clientWidth-el.scrollLeft<4
      setEdges(prev=>prev[0]===start&&prev[1]===end?prev:[start,end])
    }
    const observer=new ResizeObserver(update)
    observer.observe(el)
    el.addEventListener('scroll',update,{passive:true})
    update()
    return ()=>{observer.disconnect();el.removeEventListener('scroll',update)}
  },[items])
  const move=(n:number)=>{
    const el=scroll.current
    if (!el) return
    const step=el.children.length > 1 ? (el.children[1] as HTMLElement).offsetLeft-(el.children[0] as HTMLElement).offsetLeft : el.clientWidth
    el.scrollBy({left:n*step*Math.max(1,Math.round(el.clientWidth/step)),behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'})
  }
  return <section className="shelf">
    <header className="section-head"><h2>{title}</h2><div className="head-ops">
      <button className="quiet see-all" onClick={all}>顯示全部</button>
      {!(edges[0] && edges[1]) && <><IconButton label={title+'上一組'} disabled={edges[0]} onClick={()=>move(-1)}><ChevronLeft/></IconButton><IconButton label={title+'下一組'} disabled={edges[1]} onClick={()=>move(1)}><ChevronRight/></IconButton></>}
    </div></header>
    <div ref={scroll} className="carousel" role="group" aria-label={title} onKeyDown={e=>{
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
      const target = e.target as HTMLElement
      const next = (e.key === 'ArrowRight' ? target.nextElementSibling : target.previousElementSibling) as HTMLElement | null
      if (next?.classList.contains('card')) { e.preventDefault(); next.focus() }
    }}>{items.map((s,i)=><Card key={s.hid} item={s} open={open} eager={first && i<6}/>)}</div>
  </section>
}
export function Pager({page, last, move}:{page:number;last:number;move:(n:number)=>void}) {
  const [input,setInput]=useState(String(page))
  if(last<=1)return null
  const target=Number(input)
  const valid=/^\d+$/u.test(input)&&target>=1&&target<=last
  return <nav className="pager" aria-label="搜尋結果分頁">
    <IconButton label="第一頁" disabled={page<=1} onClick={()=>move(1)}><ChevronsLeft/></IconButton>
    <IconButton label="上一頁" disabled={page<=1} onClick={()=>move(page-1)}><ArrowLeft/></IconButton>
    <form onSubmit={e=>{e.preventDefault();if(valid&&target!==page)move(target)}}>
      <input inputMode="numeric" enterKeyHint="go" autoComplete="off" maxLength={4} aria-label={'跳至頁碼，現時第 '+page+' 頁，共 '+last+' 頁'}
        value={input} onChange={e=>setInput(e.target.value.normalize('NFKC'))} onFocus={e=>e.target.select()}
        aria-invalid={!valid} onKeyDown={e=>{
          if(e.key==='Escape')setInput(String(page))
          if(e.key==='ArrowUp'||e.key==='ArrowDown'){
            e.preventDefault()
            setInput(String(Math.min(last,Math.max(1,(valid?target:page)+(e.key==='ArrowUp'?1:-1)))))
          }
        }}/>
      <span>/ {last}</span>
      <button type="submit" disabled={!valid||target===page}>前往</button>
    </form>
    <IconButton label="下一頁" disabled={page>=last} onClick={()=>move(page+1)}><ArrowRight/></IconButton>
    <IconButton label="最後一頁" disabled={page>=last} onClick={()=>move(last)}><ChevronsRight/></IconButton>
  </nav>
}
