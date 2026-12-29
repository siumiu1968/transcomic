import { Component, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { BookMarked, Compass, Languages, ListChecks, Moon, Sun } from 'lucide-react'
import { AccessCheckError, api, ConnectionError, errorText, hasAccountScope, hrefFor, parseRoute, readLocal, recoveryDelay, resumeReadingSync, writeLocal } from './api'
import { useAutoRecover } from './useReconnect'
import { Account } from './Account'
import AndroidDock from './AndroidDock'
import { useAccount } from './useAccount'
import { BookView } from './BookView'
import { useCardTravel } from './cardTravel'
import { catalogueId } from './catalogue'
import { useMotion } from './motion'
import { Explore, Library } from './Explore'
import { Jobs } from './Jobs'
import { Reader } from './Reader'
import { IconButton, Loading, Message, Toast } from './Shared'
import type { Go, Job, Series, Status } from './types'

const areas = [
  {id:'explore', label:'探索',icon:Compass},
  {id:'library', label:'我的書庫',icon:BookMarked},
  {id:'jobs', label:'翻譯進度',icon:ListChecks},
] as const
const supportsDock=typeof CSS!=='undefined'&&CSS.supports('width','1cqi')&&CSS.supports('color','color-mix(in srgb,black,white)')
class DockBoundary extends Component<{children:ReactNode;fallback:ReactNode}> {
  state={failed:false}
  static getDerivedStateFromError(){return {failed:true}}
  render(){
    return this.state.failed?this.props.fallback:this.props.children
  }
}

// A failed shelf must not discard a successful permission check or leave
// its error on every tab. Keep the last good response during a refresh.
function useResource<T>(path:string, version:number, visible:boolean) {
  const [value,setValue]=useState<T>()
  const [error,setError]=useState<unknown>()
  const [retry,setRetry]=useState(0)
  const [busy,setBusy]=useState(true)
  const notBefore=useRef(0)
  useAutoRecover(error,()=>setRetry(n=>n+1),busy,visible)
  useEffect(()=>{
    // A change to another tab can invalidate every resource. Each endpoint
    // keeps its own Retry-After boundary even when the global version changes.
    if(notBefore.current>Date.now())return
    const c=new AbortController()
    queueMicrotask(()=>{if(!c.signal.aborted)setBusy(true)})
    void api<T>(path,{signal:c.signal}).then(result=>{
      if(!c.signal.aborted){setValue(result);setError(undefined)}
    }).catch(e=>{
      if(c.signal.aborted)return
      notBefore.current=e instanceof ConnectionError?e.retryAt??0:0
      setError(e)
    })
      .finally(()=>{if(!c.signal.aborted)setBusy(false)})
    return()=>c.abort()
  },[path,version,retry])
  return {value,error}
}

export default function App({android}: {android:boolean}) {
  const user = useAccount()
  const [requestedRoute,setRoute]=useState(parseRoute)
  const [version,setVersion]=useState(0)
  const onShelf=requestedRoute.area==='library'&&!requestedRoute.book
  const onJobs=requestedRoute.area==='jobs'&&!requestedRoute.book
  const reading=!!requestedRoute.read
  const shelf=useResource<{items:Series[]}>('/library',version,!onJobs||reading)
  // Keep the shelf's controls across book/reader unmounts, only in this document.
  const [libraryView,setLibraryView]=useState({filter:'',sort:'saved'})
  const permissions=useResource<Status>('/translation-status',version,!onShelf||!!requestedRoute.book||reading)
  // A bare launch has no origin. Wait for the account scope before reading its preference.
  const checked=hasAccountScope()||!!(permissions.value||shelf.value||permissions.error||shelf.error)
  const route=useMemo(()=>requestedRoute.source||!checked?requestedRoute:
    {...requestedRoute,source:catalogueId(readLocal('catalogue','comix'))},[requestedRoute,checked])
  const { root, remember, beforeRoute, preview }=useCardTravel(route)
  useMotion(root)
  const library=shelf.value?.items??[]
  const status=permissions.value
  const loading=!shelf.value&&!shelf.error
  const [jobs,setJobs]=useState<Job[]>([])
  const [historyJobs,setHistoryJobs]=useState<Job[]>()
  const [active,setActive]=useState(0)
  const [jobsError,setJobsError]=useState<unknown>()
  const jobDeadlines=useRef({full:0,summary:0})
  const access=[shelf.error,permissions.error,onJobs&&jobsError].find(e=>e instanceof AccessCheckError)
  const error=access??(onJobs?jobsError:undefined)
    ??(onShelf||route.read?shelf.error:undefined)
    ??(onJobs||route.book||route.read?permissions.error:undefined)
  const readerReady=!access&&shelf.value&&status
  const blocked=!!access||!!route.read||(onShelf&&!!shelf.error&&!shelf.value)||(onJobs&&!!jobsError&&!historyJobs?.length)
  const [toast,notify]=useState('')
  const [theme,setTheme]=useState(()=>readLocal<'light'|'dark'|'auto'>('theme','auto'))
  const [keyboard,setKeyboard]=useState(false)
  const [systemDark,setSystemDark]=useState(()=>matchMedia('(prefers-color-scheme: dark)').matches)
  const main=useRef<HTMLDivElement>(null)
  const dark=theme==='auto'?systemDark:theme==='dark'
  const refresh=useCallback(()=>setVersion(i=>i+1),[])
  useEffect(()=>{
    if(!requestedRoute.source&&route.source&&route.source!=='comix')history.replaceState(history.state,'',hrefFor(route))
  },[requestedRoute.source,route])
  const go:Go=useCallback((next,replace=false)=>{
    next={...next,source:next.source??route.source}
    const href=hrefFor(next)
    // Return to the actual list or book when it is already one step behind us.
    // Deep links and readers opened from Continue still need the replacement.
    if(!next.read&&history.state?.transcomicParent===href&&history.length>1){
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
      if(next.source!==route.source){
        const picker=main.current?.querySelector<HTMLButtonElement>('.catalogue-controls [role=combobox]')
        if(picker){picker.focus({preventScroll:true});return}
      }
      if (!document.activeElement?.closest('.tc-dock')&&!main.current?.querySelector('.card:focus')) main.current?.focus({preventScroll:true})
    })
  },[keyboard,beforeRoute,route.source])
  useEffect(()=>{
    const failed=()=>notify('閱讀進度未能同步。')
    window.addEventListener('transcomic:progress-failed',failed)
    const themeQuery=matchMedia('(prefers-color-scheme: dark)')
    const update=()=>setSystemDark(themeQuery.matches)
    const pop=()=>{const next=parseRoute();next.source??='comix';beforeRoute(next);setRoute(next)}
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
    const list=full?'full':'summary'
    let timer=0,loading=false,dirty=false,failures=0,next=0,serverDeadline=jobDeadlines.current[list]
    let stream:EventSource|undefined
    const visible=()=>!document.hidden&&!c.signal.aborted
    const schedule=(ms:number)=>{
      clearTimeout(timer)
      if(visible()&&Number.isFinite(ms))timer=window.setTimeout(()=>void poll(),Math.min(2_147_483_647,ms))
    }
    const poll=async()=>{
      if(!visible())return
      if(navigator.onLine===false){schedule(8000);return}
      if(next>Date.now()){schedule(next-Date.now());return}
      if(loading){dirty=true;return}
      window.clearTimeout(timer)
      loading=true
      let delay=full?10_000:25_000
      try {
        const data=await api<{items:Job[];active?:number}>('/jobs'+(full?'?full=1':''),{signal:c.signal})
        if(c.signal.aborted)return
        failures=next=serverDeadline=0
        jobDeadlines.current[list]=0
        if(full)setJobsError(undefined)
        resumeReadingSync()
        setJobs(data.items)
        if(full)setHistoryJobs(data.items)
        if(full&&visible()&&!stream&&typeof EventSource!=='undefined'){
          stream=new EventSource('/transcomic/api/jobs/events')
          stream.onmessage=()=>void poll()
          // A reconnect may have missed updates. The first snapshot is already current.
          let reconnecting=false
          stream.onerror=()=>{reconnecting=true}
          stream.onopen=()=>{if(reconnecting){reconnecting=false;void poll()}}
        }
        const count=data.active??data.items.filter(j=>j.status==='queued'||j.status==='running').length
        setActive(count)
        if(count)delay=full?(stream?.readyState===1?5000:1300):3500
      }catch(e){
        if(c.signal.aborted)return
        if(full)setJobsError(e)
        stream?.close()
        stream=undefined
        dirty=false
        serverDeadline=e instanceof ConnectionError?e.retryAt??0:Infinity
        // Navigating between tabs must not shorten the server's cooldown.
        // A denied read stays stopped until the user requests it again.
        jobDeadlines.current[list]=Number.isFinite(serverDeadline)?serverDeadline:0
        next=Math.max(Date.now()+recoveryDelay(failures++),serverDeadline)
        delay=next-Date.now()
      }finally{
        loading=false
        schedule(dirty?80:delay)
        dirty=false
      }
    }
    const sync=()=>{
      if(!visible()||navigator.onLine===false){
        stream?.close();stream=undefined;schedule(8000)
        return
      }
      next=serverDeadline
      if(!loading)void poll()
    }
    document.addEventListener('visibilitychange',sync)
    window.addEventListener('online',sync)
    window.addEventListener('offline',sync)
    const restore=(event:PageTransitionEvent)=>{if(event.persisted)sync()}
    window.addEventListener('pageshow',restore)
    sync()
    return()=>{
      c.abort();clearTimeout(timer);stream?.close()
      document.removeEventListener('visibilitychange',sync)
      window.removeEventListener('online',sync)
      window.removeEventListener('offline',sync)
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
      return <a key={id} href={hrefFor({area:id,source:route.source})} aria-current={current}
        onClick={e=>{if(!e.metaKey&&!e.ctrlKey){e.preventDefault();go({area:id})}}}>
        <Icon/>{label}{count>0&&<b>{count}</b>}
      </a>
    })}
  </nav>
  return <div ref={root} onClickCapture={remember} className={'tc '+(dark?'dark ':'light ')+'standalone'+(android?' android':'')} data-keyboard={keyboard?'true':'false'}>
    {/* The loading animation must not transform the next screen's fixed navigation. */}
    {route.read&&!access?<Reader ready={!!readerReady} waitingError={error} android={android} key={route.read+'-'+(route.filters?.content_rating??'')} chapterId={route.read} status={status} go={go} route={route} refresh={refresh}/>:
      <div className="inner">
        <header className="mast">
          <a className="brand" aria-label="TransComic" href={hrefFor({area:'explore',source:route.source})} onClick={e=>{if(!e.metaKey&&!e.ctrlKey){e.preventDefault();go({area:'explore'})}}}>
            <img src="/transcomic/logo-1954c1ff.png" width="46" height="46" alt=""/><span>TransComic</span>
          </a>
          {android&&supportsDock?<DockBoundary fallback={navigation}>
            <AndroidDock fallback={navigation} areas={areas} selected={route.area} active={active} go={go} dark={dark} keyboard={keyboard}/>
          </DockBoundary>:navigation}
          <div className="mast-end">
            <a className="translate-link" href="/translate/" aria-label="返回 Aulama Translate"><Languages/><span>Translate</span></a>
            <IconButton label={dark?'使用淺色模式':'使用深色模式'} onClick={()=>{const value=dark?'light':'dark';setTheme(value);writeLocal('theme',value)}}>{dark?<Sun/>:<Moon/>}</IconButton>
            <Account user={user} android={android}/></div>
        </header>
        <div ref={main} className="main" role="main" aria-label="漫畫內容" tabIndex={-1}>
          {!!error && <Message retry={refresh}>{errorText(error)}</Message>}
          {blocked ? null : route.book ? <BookView key={route.book} android={android} hid={route.book} preview={preview} route={route} go={go} status={status} jobs={jobs} refresh={refresh} notify={notify}/>:
            route.area==='library'?<Library loading={loading} library={library} source={route.source} go={go} view={libraryView} change={setLibraryView}/>:
            route.area==='jobs'?(historyJobs?<Jobs items={historyJobs} stale={!!jobsError} active={active} go={go} status={status} refresh={refresh}/>:<Loading>正在載入翻譯進度…</Loading>):
            route.source?<Explore library={library} isAdmin={status?.premium.allowed} key={hrefFor(route)} route={route} go={go}/>:<Loading/>}
        </div>
      </div>}
      <Toast message={toast} dismiss={()=>notify('')}/>
  </div>
}
