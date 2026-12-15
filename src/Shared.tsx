import { useEffect, useRef, useState, type ReactNode, type ComponentProps } from 'react'
import { ArrowLeft, ArrowRight, ChevronLeft, ChevronRight, LoaderCircle, Search, X } from 'lucide-react'
import { sourceImage } from './api'
import type { SearchSeries, Series } from './types'
import { seriesStatusLabel } from './workbench'

export function IconButton({ label, children, className, ...rest }: ComponentProps<'button'> & { label: string }) {
  return <button type="button" className={['ico',className].filter(Boolean).join(' ')} aria-label={label} title={label} {...rest}>{children}</button>
}
export function Loading({ children = '載入中…' }: { children?: ReactNode }) {
  return <div className="loading" role="status"><LoaderCircle className="spin"/>{children}</div>
}
export function Message({ children, retry }: { children: ReactNode; retry?: () => void }) {
  return <div className="notice" role="alert"><span>{children}</span>{retry && <button className="quiet" onClick={retry}>重試</button>}</div>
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
export function SearchBox({ initial='', submit, compact=false }: { initial?:string; submit:(text:string)=>void; compact?:boolean }) {
  const [q, setQ] = useState(initial)
  const field = useRef<HTMLInputElement>(null)
  return <form className={compact ? 'searchbox compact' : 'searchbox'} role="search" onSubmit={e=>{e.preventDefault();if (q.trim()) submit(q.trim());else field.current?.focus()}}>
    <Search/>
    <input ref={field} aria-label="搜尋 Comix 漫畫" type="search" placeholder="搜尋漫畫名或貼上 Comix 連結" value={q} maxLength={350} enterKeyHint="search" onChange={e=>setQ(e.target.value)}/>
    {q && <IconButton label="清除搜尋" onClick={()=>{ setQ('');field.current?.focus() }}><X/></IconButton>}
    <button className="submit" type="submit">搜尋</button>
  </form>
}
export function Cover({ url, title, eager=false }: { url?: string; title: string; eager?: boolean }) {
  const src = sourceImage(url)
  const [failed, setFailed] = useState('')
  return <span className="cover">
    {!src || failed === src ? <span className="cover-fallback">{title}</span> : <img src={src} alt="" loading={eager ? 'eager' : 'lazy'} decoding="async" onError={()=>setFailed(src)}/>}
  </span>
}
export function Card({ item, open, eager=false }: { item: SearchSeries | Series; open: (id: string) => void; eager?:boolean }) {
  const found = 'poster' in item
  const poster = found ? item.poster.medium ?? item.poster.large : item.poster_url
  const meta = found ? [item.latestChapter > 0 ? '第 ' + item.latestChapter + ' 話' : '', seriesStatusLabel(item.status)].filter(Boolean).join(' · ') :
    item.translated_count ? '已翻譯 ' + item.translated_count + ' 話' : seriesStatusLabel(item.status)
  return <button className="card" onClick={()=>open(item.hid)} title={item.title}>
    <Cover title={item.title} url={poster} eager={eager}/>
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
  if (last<=1) return null
  return <nav className="pager" aria-label="分頁"><IconButton label="上一頁" disabled={page<=1} onClick={()=>move(page-1)}><ArrowLeft/></IconButton>
    <span>{page} / {last}</span><IconButton label="下一頁" disabled={page>=last} onClick={()=>move(page+1)}><ArrowRight/></IconButton>
  </nav>
}
