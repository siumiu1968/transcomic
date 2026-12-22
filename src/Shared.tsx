import { useChinese } from './useChinese'
import { useEffect, useRef, useState, type ReactNode, type ComponentProps } from 'react'
import { ArrowLeft, ArrowRight, ChevronsLeft, ChevronsRight, ChevronLeft, ChevronRight, LoaderCircle, Search, X } from 'lucide-react'
import { api, errorText, sourceImage } from './api'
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
  if(children==='Comix 需要人機驗證。')return <VerifyComix retry={retry}/>
  return <div className="notice" role="alert"><span>{children}</span>{retry && <button className="quiet" onClick={retry}>重試</button>}</div>
}
function VerifyComix({retry}:{retry?:()=>void}){
  const [phase,setPhase]=useState<'start'|'opening'|'pending'|'done'|'closed'>('start')
  const [error,setError]=useState('')
  const nextFocus=useRef(0)
  const accepted=useRef(false)
  const resume=useRef(retry)
  useEffect(()=>{resume.current=retry},[retry])
  useEffect(()=>{
    if(phase!=='opening'&&phase!=='pending')return
    const ctrl=new AbortController()
    const {signal}=ctrl
    let timer=0
    const check=async(focus:boolean)=>{
      try{
        const {pending,completed}=await api<{pending:boolean;completed?:boolean}>('/comix/verification',{
          method:'POST',body:JSON.stringify({focus}),signal,
        })
        if(signal.aborted)return
        if(!pending){
          if(!completed){setPhase('closed');return}
          setPhase('done')
          if(!accepted.current){accepted.current=true;resume.current?.()}
          return
        }
        if(focus)setPhase('pending')
        else timer=window.setTimeout(()=>void check(false),2500)
      }catch(e){
        if(!signal.aborted){setError(errorText(e));setPhase('start')}
      }
    }
    if(phase==='opening')void check(true)
    else timer=window.setTimeout(()=>void check(false),2000)
    return ()=>{ctrl.abort();clearTimeout(timer)}
  },[phase])
  const showWindow=()=>{
    if(Date.now()<nextFocus.current)return
    nextFocus.current=Date.now()+2_000
    setError('')
    setPhase('opening')
  }
  if(phase==='closed')return <div className="notice" role="status">
    <span>驗證視窗已關閉或逾時。</span>{retry&&<button className="quiet" onClick={retry}>重試</button>}
  </div>
  return <div className="notice verify-comix" role="status">
    <span>{error||(phase==='pending'?'請在已連接的電腦上完成 Comix 驗證。':phase==='done'?retry?'正在重新載入…':'請重新提交。':'Comix 需要人機驗證。')}</span>
    {phase!=='done'&&<button type="button" className="secondary" disabled={phase==='opening'}
      onClick={showWindow}>{phase==='pending'?'顯示驗證視窗':'完成 Comix 驗證'}</button>}
  </div>
}
export function Back({ go, label }: { go: () => void; label: string }) {
  return <button type="button" className="back" onClick={go}><ArrowLeft/>{label}</button>
}
export function Dialog({ title, children, close, className='', busy=false }: { title:string; children:ReactNode; close:()=>void; className?:string; busy?:boolean }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current!
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    dialog.showModal()
    return () => { dialog.close(); document.body.style.overflow = previous }
  }, [])
  return <dialog ref={ref} className={'dialog ' + className} aria-label={title} onCancel={e=>{ e.preventDefault(); if (!busy) close() }} onClick={e=>{ if (e.target === ref.current && !busy) close() }}>
    <div className="dialog-in"><header><h2>{title}</h2><IconButton label="關閉" disabled={busy} onClick={close}><X/></IconButton></header>{children}</div>
  </dialog>
}
export function SearchBox({ q,setQ,submit,compact=false,allowEmpty=false }: {
  q:string;setQ:(text:string)=>void;submit:(text:string)=>void;compact?:boolean;allowEmpty?:boolean
}) {
  const field = useRef<HTMLInputElement>(null)
  return <form className={compact ? 'searchbox compact' : 'searchbox'} role="search" onSubmit={e=>{e.preventDefault();if (q.trim()||allowEmpty) submit(q.trim());else field.current?.focus()}}>
    <Search/>
    <input ref={field} aria-label="搜尋 Comix 漫畫" type="search" placeholder="搜尋漫畫名或貼上 Comix 連結" value={q} maxLength={350} enterKeyHint="search" onChange={e=>setQ(e.target.value)}/>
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
    const controller = new AbortController()
    const { signal } = controller
    const sources = backup ? [primary, backup] : [primary]
    let busy = false
    const start = () => {
      if (busy || signal.aborted) return
      busy = true
      setFailed('')
      void loadCover(sources, signal, src => drawCover(img, src, signal)).then(() => {
        if (!signal.aborted) {
          if (art.current) art.current.src = img.currentSrc || img.src
          setReady(primary)
          stop()
        }
      }).catch(() => {
        if (!signal.aborted) {
          busy = false
          setFailed(primary)
          img.closest('button')?.addEventListener('focus', start, { signal })
          img.parentElement?.addEventListener('pointerenter', start, { signal })
        }
      })
    }
    const stop = () => {
      window.removeEventListener('online', start)
      document.removeEventListener('visibilitychange', resume)
      img.closest('button')?.removeEventListener('focus', start)
      img.parentElement?.removeEventListener('pointerenter', start)
    }
    const resume = () => { if (!document.hidden) start() }
    const activate = () => {
      window.addEventListener('online', start)
      document.addEventListener('visibilitychange', resume)
      start()
    }
    let observer: IntersectionObserver | undefined
    if (eager || !window.IntersectionObserver) activate()
    else {
      observer = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) {
          observer?.disconnect()
          activate()
        }
      }, { rootMargin: '280px 140px' })
      observer.observe(img)
    }
    return () => { controller.abort(); observer?.disconnect(); stop() }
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
export function Card({ item:original, open, eager=false }: { item: SearchSeries | Series; open: (id: string) => void; eager?:boolean }) {
  const card=useRef<HTMLButtonElement>(null)
  const item=useChinese(original,card)
  const found = 'poster' in item
  const poster = found ? item.poster.medium : item.poster_url
  const meta = found ? [item.latestChapter > 0 ? '第 ' + item.latestChapter + ' 話' : '', seriesStatusLabel(item.status)].filter(Boolean).join(' · ') :
    item.translated_count ? '已翻譯 ' + item.translated_count + ' 話' : seriesStatusLabel(item.status)
  return <button ref={card} className="card" data-hid={item.hid} data-poster={poster || (found ? item.poster.large : undefined)} onClick={()=>open(item.hid)} title={item.originalTitle&&item.originalTitle!==item.title?item.title+'\n'+item.originalTitle:item.title}>
    <Cover title={item.title} url={poster} alternate={found ? item.poster.large : undefined} eager={eager}/>
    <span className="card-name">{item.title}</span><span className="card-meta">{meta}</span>
  </button>
}

export function Shelf({ title, items, open, all, first=false }: { title: string; items: SearchSeries[]; open:(id:string)=>void; all:()=>void; first?:boolean }) {
  const scroll=useRef<HTMLDivElement>(null)
  const [edges,setEdges]=useState([true,false])
  useEffect(()=>{
    const el=scroll.current
    if (!el) return
    const update=()=>setEdges([el.scrollLeft<4,el.scrollWidth-el.clientWidth-el.scrollLeft<4])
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
