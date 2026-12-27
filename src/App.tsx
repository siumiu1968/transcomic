import { Component, lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { BookMarked, Compass, Languages, ListChecks, Moon, Sun } from 'lucide-react'
import { AccessCheckError, api, ConnectionError, errorText, hrefFor, parseRoute, readLocal, resumeReadingSync, writeLocal } from './api'
import { useReconnect } from './useReconnect'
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
const AndroidDock=lazy(()=>import('./AndroidDock'))
const supportsDock=typeof CSS!=='undefined'&&CSS.supports('width','1cqi')&&CSS.supports('color','color-mix(in srgb,black,white)')
class DockBoundary extends Component<{children:ReactNode;fallback:ReactNode}> {
  state={failed:false}
  static getDerivedStateFromError(){return {failed:true}}
  render(){
    return this.state.failed?this.props.fallback:<Suspense fallback={this.props.fallback}>{this.props.children}</Suspense>
  }
}

// A failed shelf must not discard a successful permission check or leave
// its error on every tab. Keep the last good response during a refresh.
function useResource<T>(path:string, version:number, visible:boolean) {
  const [value,setValue]=useState<T>()
  const [error,setError]=useState<unknown>()
  const [retry,setRetry]=useState(0)
  useReconnect(error instanceof ConnectionError,()=>setRetry(n=>n+1),visible)
  useEffect(()=>{
    const c=new AbortController()
    void api<T>(path,{signal:c.signal}).then(result=>{
      if(!c.signal.aborted){setValue(result);setError(undefined)}
    }).catch(e=>{if(!c.signal.aborted)setError(e)})
    return()=>c.abort()
  },[path,version,retry])
  return {value,error}
}

export default function App({android}: {android:boolean}) {
  const user = useAccount()
  const [route,setRoute]=useState(parseRoute)
  const { root, remember, beforeRoute, preview }=useCardTravel(route)
  useMotion(root)
  const [version,setVersion]=useState(0)
  const onShelf=route.area==='library'&&!route.book
  const onJobs=route.area==='jobs'&&!route.book
  const reading=!!route.read
  const shelf=useResource<{items:Series[]}>('/library',version,onShelf||!!route.read)
  // Keep the shelf's controls across book/reader unmounts, only in this document.
  const [libraryView,setLibraryView]=useState({filter:'',sort:'saved'})
  const permissions=useResource<Status>('/translation-status',version,onJobs||!!route.book||!!route.read)
  const library=shelf.value?.items??[]
  const status=permissions.value
  const loading=(!shelf.value&&!shelf.error)||(!status&&!permissions.error)
  const [jobs,setJobs]=useState<Job[]>([])
  const [active,setActive]=useState(0)
  const [jobsError,setJobsError]=useState<unknown>()
  const access=[shelf.error,permissions.error,onJobs&&jobsError].find(e=>e instanceof AccessCheckError)
  const error=access??(onJobs?jobsError:undefined)
    ??(onShelf||route.read?shelf.error:undefined)
    ??(onJobs||route.book||route.read?permissions.error:undefined)
  const readerReady=!access&&shelf.value&&status
  const blocked=!!access||!!route.read||(onShelf&&!shelf.value)||(onJobs&&!!jobsError&&!jobs.length)
  const [toast,notify]=useState('')
  const [theme,setTheme]=useState(()=>readLocal<'light'|'dark'|'auto'>('theme','auto'))
  const [keyboard,setKeyboard]=useState(false)
  const [systemDark,setSystemDark]=useState(()=>matchMedia('(prefers-color-scheme: dark)').matches)
  const main=useRef<HTMLDivElement>(null)
  const dark=theme==='auto'?systemDark:theme==='dark'
  const refresh=useCallback(()=>setVersion(i=>i+1),[])
  const go:Go=useCallback((next,replace=false)=>{
    const href=hrefFor(next)
    // Return to the actual list or book when it is already one step behind us.
    // Deep links and readers opened from Continue still need the replacement.
    if(replace&&!next.read&&history.state?.transcomicParent===href&&history.length>1){
      history.back()
      return
    }
    beforeRoute(next)
    if(href!==location.pathname+location.search) {
      if(replace)history.replaceState(history.state,'',href)
      else history.pushState({transcomic:true,transcomicParent:next.book?hrefFor(parseRoute()):undefined},'',href)
    }
    setRoute(next)
    if(!next.read)window.scrollTo({top:0,behavior:'instant'})
    if(keyboard)requestAnimationFrame(()=>{
      if (!document.activeElement?.closest('.tc-dock')&&!main.current?.querySelector('.card:focus')) main.current?.focus({preventScroll:true})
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
    // The reader refreshes its own chapter. Keep retrying pending bookmarks
    // without downloading the whole jobs list while the dock is off screen.
    if(reading){
      const flush=()=>{if(!document.hidden&&navigator.onLine!==false)resumeReadingSync()}
      const timer=window.setInterval(flush,25_000)
      window.addEventListener('online',flush)
      document.addEventListener('visibilitychange',flush)
      return()=>{
        clearInterval(timer)
        window.removeEventListener('online',flush)
        document.removeEventListener('visibilitychange',flush)
      }
    }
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
        const data=await api<{items:Job[];active?:number}>('/jobs'+(full?'?full=1':''),{signal:c.signal})
        if(c.signal.aborted)return
        setJobsError(undefined)
        resumeReadingSync()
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
    const restore=(event:PageTransitionEvent)=>{if(event.persisted)sync()}
    window.addEventListener('pageshow',restore)
    sync()
    return()=>{
      c.abort();clearTimeout(timer);stream?.close()
      document.removeEventListener('visibilitychange',sync)
      window.removeEventListener('online',sync)
      window.removeEventListener('pageshow',restore)
    }
  },[reading,route.area,route.book,version])

  const navigation=<nav aria-label="漫畫導覽" className="nav" data-area={android?route.area:undefined} onKeyDown={e=>{
    if(!['ArrowRight','ArrowLeft','Home','End'].includes(e.key))return
    e.preventDefault()
    const links=[...e.currentTarget.querySelectorAll<HTMLElement>('a,button')]
    const n=links.indexOf(e.target as HTMLElement)
    const next=e.key==='Home'?0:e.key==='End'?links.length-1:(n+(e.key==='ArrowLeft'?-1:1)+links.length)%links.length
    links[next]?.focus()
  }}>
    {areas.map(({label,id,icon:Icon})=>{
      const current=route.area===id?'page':undefined
      const count=id==='jobs'&&active>0?active:0
      if(android)return <button key={id} type="button" aria-current={current} onClick={()=>go({area:id})}>
        <span><Icon/>{count>0&&<b aria-label={count+' 話處理中'}>{count>99?'99+':count}</b>}</span>{label}
      </button>
      return <a key={id} href={hrefFor({area:id})} aria-current={current}
        onClick={e=>{if(!e.metaKey&&!e.ctrlKey){e.preventDefault();go({area:id})}}}>
        <Icon/>{label}{count>0&&<b>{count}</b>}
      </a>
    })}
  </nav>
  return <div ref={root} onClickCapture={remember} className={'tc '+(dark?'dark ':'light ')+'standalone'+(android?' android':'')} data-keyboard={keyboard?'true':'false'}>
    {/* The loading animation must not transform the next screen's fixed navigation. */}
    {route.read&&(readerReady||!error)?<Reader ready={!!readerReady} android={android} key={route.read} chapterId={route.read} status={status} go={go} route={route} refresh={refresh}/>:
      loading&&!error?<div key="loading" className="empty" role="status">載入書庫中…</div>:
      <div className="inner">
        <header className="mast">
          <a className="brand" aria-label="TransComic" href={hrefFor({area:'explore'})} onClick={e=>{if(!e.metaKey&&!e.ctrlKey){e.preventDefault();go({area:'explore'})}}}>
            <img src="/transcomic/logo-1954c1ff.png" width="46" height="46" alt=""/><span>TransComic</span>
          </a>
          {android&&supportsDock?<DockBoundary fallback={navigation}>
            <AndroidDock areas={areas} selected={route.area} active={active} go={go} dark={dark} keyboard={keyboard}/>
          </DockBoundary>:navigation}
          <div className="mast-end">
            <a className="translate-link" href="/translate/" aria-label="返回 Aulama Translate"><Languages/><span>Translate</span></a>
            <IconButton label={dark?'使用淺色模式':'使用深色模式'} onClick={()=>{const value=dark?'light':'dark';setTheme(value);writeLocal('theme',value)}}>{dark?<Sun/>:<Moon/>}</IconButton>
            <Account user={user} android={android}/></div>
        </header>
        <div ref={main} className="main" role="main" aria-label="漫畫內容" tabIndex={-1}>
          {!!error && <Message retry={refresh}>{errorText(error)}</Message>}
          {blocked ? null : route.book ? <BookView key={route.book} hid={route.book} preview={preview} route={route} go={go} status={status} jobs={jobs} refresh={refresh} notify={notify}/>:
            route.area==='library'?<Library loading={loading} library={library} go={go} view={libraryView} change={setLibraryView}/>:
            route.area==='jobs'?<Jobs items={jobs} stale={!!jobsError} active={active} go={go} status={status} refresh={refresh}/>:
            <Explore library={library} key={hrefFor(route)} route={route} go={go}/>}
        </div>
      </div>}
      <Toast message={toast} dismiss={()=>notify('')}/>
  </div>
}
