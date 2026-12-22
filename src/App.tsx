import { useCallback, useEffect, useRef, useState } from 'react'
import { BookMarked, Compass, Languages, ListChecks, Moon, Sun } from 'lucide-react'
import { AccessCheckError, api, errorText, hrefFor, parseRoute, readLocal, writeLocal } from './api'
import { Account } from './Account'
import { useAccount } from './useAccount'
import { BookView } from './BookView'
import { useCardTravel } from './cardTravel'
import { useMotion } from './motion'
import { Explore, Library } from './Explore'
import { Jobs } from './Jobs'
import { Reader } from './Reader'
import { IconButton, Message, Toast } from './Shared'
import type { Go, Job, Series, Status } from './types'

const areas = [
  {id:'explore', label:'探索',icon:Compass},
  {id:'library', label:'我的書庫',icon:BookMarked},
  {id:'jobs', label:'翻譯進度',icon:ListChecks},
] as const
export default function App({android}: {android:boolean}) {
  const user = useAccount()
  const [route,setRoute]=useState(parseRoute)
  const { root, remember, beforeRoute, preview }=useCardTravel(route)
  useMotion(root)
  const [library,setLibrary]=useState<Series[]>([])
  const [loading,setLoading]=useState(true)
  const [jobs,setJobs]=useState<Job[]>([])
  const [active,setActive]=useState(0)
  const [status,setStatus]=useState<Status>()
  const [initialError,setInitialError]=useState<unknown>()
  const [jobsError,setJobsError]=useState<unknown>()
  const error=initialError??(route.area==='jobs'&&!route.book?jobsError:undefined)
  const blocked=error instanceof AccessCheckError
  const [toast,notify]=useState('')
  const [theme,setTheme]=useState(()=>readLocal<'light'|'dark'|'auto'>('theme','auto'))
  const [keyboard,setKeyboard]=useState(false)
  const [version,setVersion]=useState(0)
  const [systemDark,setSystemDark]=useState(()=>matchMedia('(prefers-color-scheme: dark)').matches)
  const main=useRef<HTMLDivElement>(null)
  const dark=theme==='auto'?systemDark:theme==='dark'
  const refresh=useCallback(()=>setVersion(i=>i+1),[])
  const go:Go=useCallback((next,replace=false)=>{
    beforeRoute(next)
    const href=hrefFor(next)
    if(href!==location.pathname+location.search) {
      if(replace)history.replaceState(history.state,'',href)
      else history.pushState({transcomic:true},'',href)
    }
    setRoute(next)
    if(!next.read)window.scrollTo({top:0,behavior:'instant'})
    if(keyboard)requestAnimationFrame(()=>{
      if (!main.current?.querySelector('.card:focus')) main.current?.focus({preventScroll:true})
    })
  },[keyboard,beforeRoute])
  useEffect(()=>{
    const failed=()=>notify('閱讀進度未能同步。')
    window.addEventListener('transcomic:progress-failed',failed)
    const themeQuery=matchMedia('(prefers-color-scheme: dark)')
    const update=()=>setSystemDark(themeQuery.matches)
    const pop=()=>{const next=parseRoute();beforeRoute(next);setRoute(next)}
    const key=(event:KeyboardEvent)=>{if(['Tab','Home','End','Enter','Escape',' '].includes(event.key)||event.key.startsWith('Arrow'))setKeyboard(true)}
    const pointer=()=>setKeyboard(false)
    window.addEventListener('popstate',pop)
    window.addEventListener('keydown',key,true)
    window.addEventListener('pointerdown',pointer,true)
    themeQuery.addEventListener('change',update)
    return()=>{window.removeEventListener('transcomic:progress-failed',failed);window.removeEventListener('popstate',pop);window.removeEventListener('keydown',key,true);window.removeEventListener('pointerdown',pointer,true);themeQuery.removeEventListener('change',update)}
  },[beforeRoute])
  useEffect(()=>{
    const original=document.documentElement.style.backgroundColor
    document.documentElement.style.backgroundColor=dark?'#0c0f16':'#f6f8fb'
    return()=>{document.documentElement.style.backgroundColor=original}
  },[dark])
  useEffect(()=>{
    if(!toast)return
    const t=window.setTimeout(()=>notify(''),4000)
    return()=>clearTimeout(t)
  },[toast])
  useEffect(()=>{
    const c=new AbortController()
    const signal=c.signal
    void Promise.all([api<{items:Series[]}>('/library',{signal}),api<Status>('/translation-status',{signal})])
      .then(([response,s])=>{if(!signal.aborted){setLibrary(response.items);setStatus(s);setInitialError(undefined)}})
      .catch(e=>{if(!signal.aborted)setInitialError(e)}).finally(()=>{if(!signal.aborted)setLoading(false)})
    return()=>c.abort()
  },[version])
  useEffect(()=>{
    const c=new AbortController()
    const full=route.area==='jobs'&&!route.book
    let timer=0,loading=false,dirty=false
    let stream:EventSource|undefined
    const poll=async()=>{
      if(c.signal.aborted)return
      if(loading){dirty=true;return}
      window.clearTimeout(timer)
      loading=true
      let delay=full?10_000:25_000
      try {
        const data=await api<{items:Job[];active?:number}>('/jobs'+(full?'?full=1':''),{signal:AbortSignal.any([c.signal,AbortSignal.timeout(15_000)])})
        if(c.signal.aborted)return
        setJobsError(undefined)
        setJobs(data.items)
        const count=data.active??data.items.filter(j=>j.status==='queued'||j.status==='running').length
        setActive(count)
        if(count)delay=full?(stream?.readyState===1?5000:1300):3500
      }catch(e){
        if(!c.signal.aborted&&full)setJobsError(e)
        delay=3500
      }finally{
        loading=false
        if(!c.signal.aborted)timer=window.setTimeout(()=>void poll(),document.hidden?60000:dirty?80:delay)
        dirty=false
      }
    }
    const sync=()=>{
      if(document.hidden){stream?.close();stream=undefined;return}
      if(full&&!stream&&typeof EventSource!=='undefined'){
        stream=new EventSource('/transcomic/api/jobs/events')
        stream.onmessage=stream.onopen=stream.onerror=()=>void poll()
      }
      void poll()
    }
    document.addEventListener('visibilitychange',sync)
    window.addEventListener('online',sync)
    window.addEventListener('pageshow',sync)
    sync()
    return()=>{
      c.abort();clearTimeout(timer);stream?.close()
      document.removeEventListener('visibilitychange',sync)
      window.removeEventListener('online',sync)
      window.removeEventListener('pageshow',sync)
    }
  },[route.area,route.book,version])

  return <div ref={root} onClickCapture={remember} className={'tc '+(dark?'dark ':'light ')+'standalone'+(android?' android':'')} data-keyboard={keyboard?'true':'false'}>
    {/* The loading animation must not transform the next screen's fixed navigation. */}
    {loading&&!error?<div key="loading" className="empty" role="status">載入書庫中…</div>:route.read&&!blocked?<Reader android={android} key={route.read} chapterId={route.read} status={status} go={go} route={route} refresh={refresh}/>:
      <div className="inner">
        <header className="mast">
          <a className="brand" aria-label="TransComic" href={hrefFor({area:'explore'})} onClick={e=>{if(!e.metaKey&&!e.ctrlKey){e.preventDefault();go({area:'explore'})}}}>
            <img src="/transcomic/logo-1954c1ff.png" width="46" height="46" alt=""/><span>TransComic</span>
          </a>
          <nav aria-label="漫畫導覽" className="nav" onKeyDown={e=>{
            if(!['ArrowRight','ArrowLeft','Home','End'].includes(e.key))return
            e.preventDefault()
            const links=[...e.currentTarget.querySelectorAll('a')]
            const n=links.indexOf(e.target as HTMLAnchorElement)
            const next=e.key==='Home'?0:e.key==='End'?links.length-1:(n+(e.key==='ArrowLeft'?-1:1)+links.length)%links.length
            links[next]?.focus()
          }}>
            {areas.map(({label,id,icon:Icon})=><a key={id} href={hrefFor({area:id})} aria-current={route.area===id?'page':undefined} onClick={e=>{if(!e.metaKey&&!e.ctrlKey){e.preventDefault();go({area:id})}}}><Icon/>{label}{id==='jobs'&&!!active&&<b>{active}</b>}</a>)}
          </nav>
          <div className="mast-end">
            <a className="translate-link" href="/translate/" aria-label="返回 Aulama Translate"><Languages/><span>Translate</span></a>
            <IconButton label={dark?'使用淺色模式':'使用深色模式'} onClick={()=>{const value=dark?'light':'dark';setTheme(value);writeLocal('theme',value)}}>{dark?<Sun/>:<Moon/>}</IconButton>
            <Account user={user} android={android}/></div>
        </header>
        <div ref={main} className="main" role="main" aria-label="漫畫內容" tabIndex={-1}>
          {!!error && <Message retry={refresh}>{errorText(error)}</Message>}
          {blocked ? null : route.book ? <BookView key={route.book} hid={route.book} preview={preview} route={route} go={go} status={status} jobs={jobs} refresh={refresh} notify={notify}/>:
            route.area==='library'?<Library loading={loading} library={library} go={go}/>:
            route.area==='jobs'?<Jobs items={jobs} stale={!!jobsError} active={active} go={go} status={status} refresh={refresh}/>:
            <Explore library={library} key={hrefFor(route)} route={route} go={go}/>}
        </div>
      </div>}
      <Toast message={toast} dismiss={()=>notify('')}/>
  </div>
}
