import {useEffect, useRef, useState} from 'react'
import {ChevronsLeft, ChevronsRight} from 'lucide-react'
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
    selected?.scrollIntoView({block:'center',behavior:'instant'})
    const lazy=new IntersectionObserver(items=>{
      for(const item of items){
        if(!item.isIntersecting)continue
        const image=item.target as HTMLImageElement
        image.src=image.dataset.src!
        lazy.unobserve(image)
      }
    },{root:list,rootMargin:'64px'})
    list.querySelectorAll('img[data-src]').forEach(img=>lazy.observe(img))
    return()=>lazy.disconnect()
  },[])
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
          <img alt="" decoding="async" data-src={'/transcomic/api/chapters/'+id+'/preview/'+p.position}
            onLoad={e=>e.currentTarget.classList.add('loaded')} onError={e=>{e.currentTarget.hidden=true}}/>}
        <span>{p.position}</span>
      </button>)}
    </div>
  </Dialog>
}
