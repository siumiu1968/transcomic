import {useEffect, useRef, useState} from 'react'
import {Check, ChevronsLeft, ChevronsRight} from 'lucide-react'
import {api} from './api'
import {Dialog, IconButton} from './Shared'
import type {ReaderPage} from './types'

interface Props {
  id:number
  pages:ReaderPage[]
  current:number
  jump:(index:number)=>void
  close:()=>void
}

export function PageDirectory({id,pages,current,jump,close}:Props) {
  const [page,setPage]=useState(String(current+1))
  const grid=useRef<HTMLDivElement>(null)
  useEffect(()=>{
    const list=grid.current!
    const selected=list.querySelector('[aria-current="page"]')
    if(selected){
      const item=selected.getBoundingClientRect()
      list.scrollTop+=item.top-list.getBoundingClientRect().top-(list.clientHeight-item.height)/2
    }
    const controller=new AbortController()
    const pending=new Set<HTMLImageElement>()
    let loading=false
    // One authenticated request per visible group, even on a high-density screen.
    const load=async()=>{
      if(loading)return
      loading=true
      try{
        while(pending.size&&!controller.signal.aborted){
          const batch=Array.from(pending).slice(0,20)
          const pages=batch.map(img=>img.dataset.page).join(',')
          batch.forEach(img=>{pending.delete(img);lazy.unobserve(img)})
          const result=await api<{images:Record<string,string>}>('/chapters/'+id+'/previews?pages='+pages,
            {signal:controller.signal}).catch(()=>undefined)
          if(controller.signal.aborted)return
          for(const img of batch){
            const data=result?.images[img.dataset.page!]
            // Keep the slot even when a thumbnail is missing. Collapsing it
            // moves a different page under the finger during a tap.
            if(data)img.src='data:image/webp;base64,'+data
          }
        }
      }finally{loading=false}
    }
    const lazy=new IntersectionObserver(items=>{
      for(const item of items){
        const image=item.target as HTMLImageElement
        if(item.isIntersecting)pending.add(image)
        else pending.delete(image)
      }
      void load()
    },{root:list,rootMargin:'64px'})
    list.querySelectorAll('img[data-page]').forEach(img=>lazy.observe(img))
    return()=>{controller.abort();lazy.disconnect()}
  },[id])
  const valid=/^\d+$/u.test(page)&&Number(page)>=1&&Number(page)<=pages.length
  return <Dialog title="跳到指定頁" className="reader-directory" close={close}>
    <form className="jump-form" onSubmit={e=>{e.preventDefault();if(valid)jump(Number(page)-1)}}>
      <IconButton label="第一頁" disabled={current===0} onClick={()=>jump(0)}><ChevronsLeft/></IconButton>
      <label><input aria-label="頁碼" inputMode="numeric" enterKeyHint="go" autoComplete="off" maxLength={Math.max(4,String(pages.length).length)} value={page} aria-invalid={!valid}
        onFocus={e=>e.target.select()} onChange={e=>setPage(e.target.value.normalize('NFKC').trim())}/> / {pages.length}</label>
      <button className="primary" disabled={!valid} type="submit">前往</button>
      <IconButton label="最後一頁" disabled={current===pages.length-1} onClick={()=>jump(pages.length-1)}><ChevronsRight/></IconButton>
    </form>
    <div className="page-list" ref={grid}>
      {pages.map(p=><button key={p.position} aria-label={'第 '+p.position+' 頁'} aria-current={p.position===current+1?'page':undefined} onClick={()=>jump(p.position-1)}>
        {p.originalUrl.startsWith('/transcomic/api/media/original/')&&
          <img alt="" decoding="async" data-page={p.position}
            onLoad={e=>e.currentTarget.classList.add('loaded')}/>}
        <span>{p.position===current+1&&<Check aria-hidden="true"/>}{p.position}</span>
      </button>)}
    </div>
  </Dialog>
}
