import { editionRows, readingSequence } from './workbench'
import { existingTranslations } from './translationSources'
import { ChromeImport } from './ChromeImport'
import { catalogues, chapterCatalogue } from './catalogue'
import { PageDirectory } from './PageDirectory'
import { androidTapStep, bindPinch, captureAnchor, downloadWindow, loadPageImage, observeStrip, pageUrl, readerBudget, readerRetryAfter, readingWindow, restoreAnchor, translatedPage, type Anchor, type PageResult, type ReaderNetwork } from './reading'
import { useReconnect } from './useReconnect'
import { GlassSelect } from './GlassSelect'
import { Fold } from './Fold'
import { useChinese } from './useChinese'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { ArrowLeft, BookOpen, Check, PencilLine, ChevronLeft, ChevronRight, Columns2, Expand, GalleryVerticalEnd, ImageIcon, ImageOff, Languages, LayoutGrid, LoaderCircle, Minimize2, Settings2, ZoomIn, ZoomOut } from 'lucide-react'
import { api, ConnectionError, errorText, readingMarks, readLocal, saveMark, SourceWait, writeLocal } from './api'
import { Segments, Back, Dialog, IconButton, Loading, Message, Toast, VerifyComix, verificationMessage } from './Shared'
import { ExistingTranslations, TranslationDialog } from './TranslationDialog'
import { Studio } from './Studio'
import { CorrectionDialog, useCorrections } from './ReaderCorrection'
import type { Book, Chapter, ChapterData, Go, ReaderPage, Route, Status } from './types'

type Layout = 'long' | 'single' | 'double'
type Modal = '' | 'settings' | 'index' | 'studio' | 'translation' | 'correction'
const modes=[['long','長條',GalleryVerticalEnd],['single','單頁',BookOpen],['double','雙頁',Columns2]] as const

type ReaderControls = { postMessage:(flags:string)=>void }
const appControls = () => (window as Window & {TransComicReader?:ReaderControls}).TransComicReader
function preferences(hid?:string) {
  const book=hid?readLocal<{layout?:Layout;rtl?:boolean}>('reader:book:'+hid,{}):undefined
  return {
    layout:book?.layout??readLocal<Layout>('layout','long'),
    rtl:book?.rtl??readLocal('rtl',true)
  }
}

// The server owns the chapter and page. Keep just one relative offset per
// book on this device, in the same account scope as the reading settings.
function rememberStrip(id:number,point?:Anchor){
  if(!point||point.v<0||point.v>1)return
  const mark=readingMarks().find(m=>m.id===id)
  if(mark?.page===point.index+1)writeLocal('reader:strip:'+mark.hid,{id,page:mark.page,v:point.v})
}

function useReaderRecovery(error:unknown,active:boolean,retry:()=>void){
  const attempts=useRef(0)
  const handled=useRef<unknown>(undefined)
  const until=readerRetryAfter(error)
  const failed=active&&until!==undefined
  const restart=useCallback(()=>{
    // A timer, online and visibilitychange can all fire in the same turn.
    if(until===undefined||Date.now()<until||handled.current===error)return
    handled.current=error
    attempts.current++
    retry()
  },[error,until,retry])
  useReconnect(failed,restart,active)
  useEffect(()=>{
    if(!failed)return
    const delay=attempts.current===0?(until?0:8_000):attempts.current===1?25_000:60_000
    const due=Math.max(until,Date.now()+delay)
    const recover=()=>{
      if(Date.now()<due){timer=schedule();return}
      // Android may miss an online event while the app is in the background.
      if(document.hidden||navigator.onLine===false){timer=setTimeout(recover,8_000);return}
      restart()
    }
    const schedule=()=>setTimeout(recover,Math.min(Math.max(0,due-Date.now()),2_147_483_647))
    let timer=schedule()
    return()=>clearTimeout(timer)
  },[failed,until,restart])
  return ()=>{if(until&&Date.now()<until)return;attempts.current=0;retry()}
}

// Effects start in DOM order, which is backwards for someone scrolling up.
// Let visible pages start synchronously, then dispatch this reader's small
// batch of offscreen requests nearest first without waiting for the responses.
function usePrefetch(direction:number){
  const order=useRef(direction)
  useLayoutEffect(()=>{order.current=direction},[direction])
  const pending=useRef<{position:number;start:()=>void}[]>([])
  return useCallback((position:number)=>new Promise<void>(start=>{
    const batch=pending.current
    batch.push({position,start})
    if(batch.length===1)queueMicrotask(()=>{
      batch.sort((a,b)=>(a.position-b.position)*order.current)
      for(const page of batch)page.start()
      batch.length=0
    })
  }),[])
}

const PageImage=memo(function PageImage({page,translated,enabled,visible,paged,onResult,prefetch,retryPrefetch,selected,select,canVerify}:{selected?:boolean;select?:(p:ReaderPage)=>void;onResult:(url:string,result?:PageResult)=>void;prefetch:ReturnType<typeof usePrefetch>;retryPrefetch:boolean;page:ReaderPage;translated:boolean;enabled:boolean;visible:boolean;paged:boolean;canVerify?:boolean}) {
  const image=useRef<HTMLImageElement>(null)
  const [retry,setRetry]=useState<number|'prefetch'>(0)
  const [state,setState]=useState<'loading'|'ready'|Error>('loading')
  const show=translated && !!page.translatedUrl
  const url=pageUrl(page,translated)
  const foreground=useRef(visible)
  useLayoutEffect(()=>{foreground.current=visible},[visible])
  const again=useCallback(()=>{setState('loading');setRetry(n=>n==='prefetch'?1:n+1)},[])
  const failure=state instanceof Error?state:undefined
  const manualRetry=useReaderRecovery(failure,enabled&&visible,again)
  useEffect(()=>{
    const img=image.current
    if(!enabled||!img)return
    const controller=new AbortController()
    const offscreen=!foreground.current
    let timer=0
    const load=()=>loadPageImage(img,url,controller.signal,retry==='prefetch'?retry:retry>0,()=>foreground.current&&!document.hidden&&navigator.onLine!==false)
    void (offscreen?prefetch(page.position).then(load):load()).then(()=>{
      if(!controller.signal.aborted){setState('ready');onResult(url,true)}
    }).catch(error=>{
      if(controller.signal.aborted)return
      setState(error instanceof Error?error:new ConnectionError())
      const transient=error instanceof ConnectionError&&error.retryAt===undefined
      onResult(url,transient?'transient':false)
      if(transient&&!retry&&offscreen&&!foreground.current){
        timer=window.setTimeout(()=>{
          if(!controller.signal.aborted&&!foreground.current&&!document.hidden&&navigator.onLine!==false)onResult(url,'queued')
        },1200)
      }
    })
    return()=>{
      controller.abort()
      clearTimeout(timer)
      onResult(url)
    }
  },[enabled,url,retry,onResult,prefetch,page.position])
  // Keep the observed figure in place when its image leaves the loading window.
  if(!enabled&&state!=='loading')setState('loading')
  if(!enabled&&retry)setRetry(0)
  if(retryPrefetch&&failure&&!retry){
    setState('loading')
    setRetry('prefetch')
  }
  const ratio=(page.width||2)+' / '+(page.height||3)
  const retryButton=<button className="secondary" onClick={manualRetry}>重試</button>
  return <figure hidden={paged&&!visible} className={enabled&&state!=='loading'?'page '+(failure?'error':'ready'):'page'} data-index={page.position-1} style={{'--ratio':ratio} as CSSProperties}>
    {enabled && <img ref={image} alt={'第 '+page.position+' 頁'+(show?'譯文':'原文')} width={page.width||undefined} height={page.height||undefined} fetchPriority={visible?'high':'low'} decoding="async" draggable="false"/>}
    {state==='loading' && enabled && visible && <div className="page-state"><LoaderCircle className="spin"/>第 {page.position} 頁</div>}
    {enabled&&visible&&failure&&<div className="page-state" role="status"><ImageOff/><span>第 {page.position} 頁未能載入</span>
      {canVerify&&failure.message===verificationMessage?<VerifyComix retry={again}>{retryButton}</VerifyComix>:<>
        {failure instanceof SourceWait&&<span>{failure.message}</span>}
        {readerRetryAfter(failure)?<span>稍後自動重試</span>:retryButton}</>}</div>}
    {enabled&&visible&&state==='ready'&&select&&page.editVersion&&<button className="edit-page" aria-label={'選取第 '+page.position+' 頁修圖'}
      aria-pressed={selected} onClick={()=>select(page)}><span>{selected&&<Check aria-hidden="true"/>}第 {page.position} 頁</span></button>}
    {translated&&!show&&<figcaption className="original-only">這頁只有原文</figcaption>}
  </figure>
})

// Keep drag previews local: rendering or saving every crossed page can saturate
// the connection before the reader has even lifted their finger.
function PageScrubber({page,label,total,jump,open}:{page:number;label:string|number;total:number;jump:(index:number)=>void;open:()=>void}){
  const drag=useRef<number|null>(null)
  const [preview,setPreview]=useState<number>()
  const reset=()=>{drag.current=null;setPreview(undefined)}
  return <div className="page-scrubber">
    <input aria-label="跳到指定頁" type="range" min={1} max={total} value={preview??page}
      style={{'--read-progress':100*((preview??page)-1)/Math.max(1,total-1)+'%'} as CSSProperties}
      onPointerDown={e=>{
        if(!e.isPrimary||e.button!==0)return
        drag.current=e.pointerId
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onChange={e=>{const n=e.currentTarget.valueAsNumber;if(drag.current===null)jump(n-1);else setPreview(n)}}
      onPointerUp={e=>{
        if(drag.current!==e.pointerId)return
        const n=e.currentTarget.valueAsNumber
        reset()
        if(n!==page)jump(n-1)
      }}
      onPointerCancel={reset} onLostPointerCapture={reset} onBlur={reset}/>
    <button className="page-counter" onClick={open}>{preview??label} / {total}</button>
  </div>
}

interface Props { chapterId:number; go:Go;route:Route;status?:Status;refresh:()=>void;android:boolean }
type Initial={data:ChapterData}|{error:unknown}
async function readChapter(id:number,signal:AbortSignal,rating?:string){
  const query=rating?'?content_rating='+encodeURIComponent(rating):''
  const data=await api<ChapterData>('/chapters/'+id+'/pages'+query,{signal})
  if(data.chapter?.id!==id||typeof data.series?.hid!=='string'||!data.series.hid||
     !Array.isArray(data.pages)||!data.pages.length||
     data.pages.some((page,i)=>page?.position!==i+1||typeof page.originalUrl!=='string'||!page.originalUrl))
    throw new ConnectionError('漫畫頁面資料未完整，正在重新載入。',0)
  return data
}
// Start metadata alongside the shelf, but wait for the account, saved page
// and edition permissions before mounting any image or writing progress.
export function Reader(props:Props&{ready:boolean;waitingError?:unknown}){
  const [initial,setInitial]=useState<Initial>()
  useEffect(()=>{
    const c=new AbortController()
    void readChapter(props.chapterId,c.signal,props.route.filters?.content_rating).then(
      data=>{if(!c.signal.aborted)setInitial({data})},
      error=>{if(!c.signal.aborted)setInitial({error})}
    )
    return()=>c.abort()
  },[props.chapterId,props.route.filters?.content_rating])
  const {go,route,ready,waitingError}=props
  const back=useCallback(()=>{
    if(history.state?.transcomic)history.back()
    else go({...route,read:undefined,imagePage:undefined,startAtEnd:undefined},true)
  },[go,route])
  useEffect(()=>{
    if(ready)return
    const escape=(event:KeyboardEvent)=>{if(event.key==='Escape')back()}
    window.addEventListener('keydown',escape)
    return()=>window.removeEventListener('keydown',escape)
  },[ready,back])
  return ready?<Reading {...props} initial={initial}/>:<div className="reader waiting"><Back go={back} label="返回"/>
    <div className="reader-waiting-content">{waitingError?
      <Message retry={waitingError instanceof ConnectionError?undefined:props.refresh}>{errorText(waitingError)}</Message>:
      <Loading>正在載入漫畫頁面…</Loading>}</div></div>
}

function Reading({chapterId,go,route,status,refresh,android,initial}:Props&{initial?:Initial}) {
  const [data,setData]=useState<ChapterData>()
  const name=useChinese(data?.series)?.title
  const [book,setBook]=useState<Book>()
  const [failure,setError]=useState<unknown>()
  const error=failure?errorText(failure):''
  const [reload,setReload]=useState(0)
  const refetch=useCallback(()=>{setError('');setReload(n=>n+1)},[setReload])
  const retryChapter=useReaderRecovery(failure,true,refetch)
  const [retryImage,setRetryImage]=useState(0)
  const [options,setOptions]=useState(()=>preferences(android?route.book:undefined))
  const {layout,rtl}=options
  const controls=android?appControls():undefined
  const [volume,setVolume]=useState(()=>readLocal('reader:volume',false))
  const [awake,setAwake]=useState(()=>readLocal('reader:awake',false))
  const [translated,setTranslated]=useState(()=>readLocal('translated',true))
  const [zoom,setZoom]=useState(1)
  const [resume]=useState(()=>route.imagePage||route.startAtEnd?undefined:readingMarks().find(m=>m.id===chapterId))
  // Clamp this one-time entry position to the manifest, not a possibly stale catalogue count.
  const [current,setCurrent]=useState(()=>route.startAtEnd?Infinity:
    Math.max(0,(route.imagePage??resume?.page??1)-1))
  const [requestedModal,setModal]=useState<Modal>(route.imagePage?'studio':'')
  const modal=!data||(requestedModal==='studio'&&!status?.premium.allowed)?'':requestedModal
  const [fullscreen,setFullscreen]=useState(false)
  const [clean,setClean]=useState(false)
  const [results,setResults]=useState(new Map<string,PageResult>())
  const onResult=useCallback((url:string,value?:PageResult)=>setResults(old=>{
    if(old.get(url)===value)return old
    const changed=new Map(old)
    if(value===undefined)changed.delete(url)
    else changed.set(url,value)
    return changed
  }),[])
  const [stripPages,setStripPages]=useState(()=>new Set<number>())
  const [travel,setTravel]=useState({direction:1,fast:false})
  const prefetch=usePrefetch(layout==='long'?travel.direction:1)
  const network=(navigator as Navigator&{connection?:ReaderNetwork&EventTarget}).connection
  const limits=useCallback(()=>({
    online:!document.hidden&&navigator.onLine!==false,saveData:network?.saveData,
    effectiveType:network?.effectiveType,downlink:network?.downlink
  }),[network])
  const [connection,setConnection]=useState(limits)
  const budget=readerBudget(connection,travel.fast)
  useEffect(()=>{
    const update=()=>setConnection(limits())
    network?.addEventListener?.('change',update)
    document.addEventListener('visibilitychange',update)
    window.addEventListener('online',update)
    window.addEventListener('offline',update)
    return()=>{
      network?.removeEventListener?.('change',update)
      document.removeEventListener('visibilitychange',update)
      window.removeEventListener('online',update)
      window.removeEventListener('offline',update)
    }
  },[network,limits])
  const [notice,setNotice]=useState('')
  const edits=useCorrections(chapterId,setNotice,()=>{setReload(v=>v+1);refresh()})
  const canEdit=!!status?.premium.allowed&&status.premium.automatic&&!!data?.pages.some(p=>p.editVersion)
  const selecting=canEdit&&!!edits.selected
  const root=useRef<HTMLDivElement>(null), view=useRef<HTMLDivElement>(null)
  const pointer=useRef<{x:number;y:number;left:number;top:number;drag:boolean;second:boolean;time:number;moved?:boolean}|null>(null)
  const tap=useRef<{x:number;y:number;timer:number}|null>(null)
  const anchor=useRef<Anchor|undefined>(undefined)
  const positioned=useRef(false)
  const forgetTap=useCallback(()=>{if(tap.current)window.clearTimeout(tap.current.timer);tap.current=null},[])
  useEffect(()=>{forgetTap();return forgetTap},[forgetTap,modal,layout,chapterId,selecting])
  const lock=useRef(false)
  const pageCount=data?.pages.length??0
  const spread=readingWindow(data?.pages??[],current,layout==='double')
  const atStart=spread.first===0,atEnd=spread.after>=pageCount
  const any=!!status?.premium.allowed&&!!data?.pages.some(p=>p.premiumUrl)
  const showTranslation=translated&&any
  const viewImage=(page:number,urls:Record<number,string>)=>{
    setData(d=>d&&({...d,pages:d.pages.map(p=>urls[p.position]?{...p,premiumUrl:urls[p.position]}:p)}))
    setTranslated(true);writeLocal('translated',true)
    jump(page-1)
  }
  const sequence=book?readingSequence(book,chapterId):[]
  const idx=sequence.findIndex(c=>c.id===chapterId)
  const group=sequence[idx]?.group??data?.chapter.group
  const provider=chapterCatalogue(chapterId)
  const credit=provider!=='comix'?catalogues[provider]:undefined
  const canVerify=provider==='comix'&&status?.premium.allowed
  // A partial catalogue may contain only the first and latest chapters.
  const adjacent=(offset:number)=>{
    if(!book||idx<0)return
    const item=sequence[idx+offset]
    if(item&&(book.complete||Math.abs(item.number-sequence[idx].number)<=1))return item
  }
  const next=selecting?undefined:adjacent(-1)
  const previous=selecting?undefined:adjacent(1)
  const leave=useCallback((target:'back'|'book')=>{
    if(document.fullscreenElement)void document.exitFullscreen().catch(()=>{})
    if(target==='back'&&history.state?.transcomic)history.back()
    else go({...route,book:data?.series.hid??route.book,read:undefined,imagePage:undefined,startAtEnd:undefined},true)
  },[go,route,data])
  const exit=useCallback(()=>leave('back'),[leave])
  const openBook=()=>leave('book')
  const watch=!!data?.chapter.premiumBusy
  useEffect(()=>{
    if(!reload&&!initial)return
    const c=new AbortController()
    let timer=0
    const poll=()=>{
      if(c.signal.aborted)return
      if(document.hidden||navigator.onLine===false){timer=window.setTimeout(poll,8000);return}
      setReload(v=>v+1)
    }
    const catalogue=async(hid:string)=>{
      const rating=route.filters?.content_rating
      const res=await api<{book:Book}>('/books/'+hid+'?local=1'+(rating?'&content_rating='+encodeURIComponent(rating):''),{signal:c.signal})
      if(!c.signal.aborted)setBook(res.book)
    }
    // Show local translations even when another source has not loaded.
    if(route.book)void catalogue(route.book).catch(()=>{})
    const load=async()=>{
      if(reload||!initial)return readChapter(chapterId,c.signal,route.filters?.content_rating)
      if('error' in initial)throw initial.error
      return initial.data
    }
    void load().then(d=>{
      if(c.signal.aborted)return
      if(android&&d.series.hid!==route.book)setOptions(preferences(d.series.hid))
      setError('')
      setCurrent(n=>Math.max(0,Math.min(n,d.pages.length-1)))
      setData(d)
      // Start the interval after the response. Cancelling every five
      // seconds prevented a busy chapter on a slower link from ever updating.
      if(d.chapter.premiumBusy)timer=window.setTimeout(poll,5000)
      if(d.series.hid!==route.book)void catalogue(d.series.hid).catch(()=>{})
    }).catch(e=>{if(!c.signal.aborted)setError(e)})
    return()=>{c.abort();clearTimeout(timer)}
  },[chapterId,reload,route.book,route.filters?.content_rating,android,initial])
  useEffect(()=>{
    const prev=document.body.style.overflow
    document.body.style.overflow='hidden'
    const update=()=>setFullscreen(!!document.fullscreenElement)
    document.addEventListener('fullscreenchange',update)
    return()=>{document.body.style.overflow=prev;document.removeEventListener('fullscreenchange',update)}
  },[])
  const ready=data?.pages[current]&&results.get(pageUrl(data.pages[current],showTranslation))===true
  useEffect(()=>{
    if(!data||!ready)return
    saveMark({hid:data.series.hid,id:chapterId,number:data.chapter.number,page:current+1,total:pageCount,time:Date.now(),title:name||data.series.title,cover:book?.details.poster?.medium??data.series.poster_url})
  },[current,chapterId,data,pageCount,ready,book,name])
  useEffect(()=>{
    if(!notice)return
    const t=setTimeout(()=>setNotice(''),4600)
    return()=>clearTimeout(t)
  },[notice])
  const align=useCallback((n:number)=>{
    const scroller=view.current
    if(!scroller)return
    const el=scroller.querySelector<HTMLElement>('[data-index="'+n+'"]')
    const inset=android?(scroller.previousElementSibling?.clientHeight??0):0
    const top=layout==='long'&&el?el.getBoundingClientRect().top-scroller.getBoundingClientRect().top+scroller.scrollTop-inset:0
    scroller.scrollTo({top,left:Math.max(0,(scroller.scrollWidth-scroller.clientWidth)/2),behavior:'instant'})
  },[layout,android])
  const jumpFrame=useRef(0)
  useEffect(()=>()=>cancelAnimationFrame(jumpFrame.current),[])
  const jump=useCallback((index:number)=>{
    const pos=Math.min(Math.max(0,index),Math.max(0,pageCount-1))
    forgetTap()
    if(layout==='long'){
      setStripPages(new Set([pos]))
      setTravel({direction:1,fast:false})
    }
    setCurrent(pos);setModal('')
    lock.current=true
    cancelAnimationFrame(jumpFrame.current)
    jumpFrame.current=requestAnimationFrame(()=>{
      align(pos)
      lock.current=false
      if(view.current){
        anchor.current=captureAnchor(view.current,pos)
        // An explicit jump to the same page may not emit a scroll event
        // after the directory closes. Do not restore the pre-jump offset.
        if(layout==='long')rememberStrip(chapterId,anchor.current)
      }
    })
  },[align,pageCount,forgetTap,layout,setModal,chapterId])
  const position=useRef(current)
  useLayoutEffect(()=>{position.current=current},[current])
  useLayoutEffect(()=>{
    const viewport=view.current
    if(!android||!viewport||!pageCount||modal)return
    return bindPinch(viewport,()=>position.current,value=>{
      anchor.current=captureAnchor(viewport,position.current)
      setZoom(value)
    })
  },[android,pageCount,layout,modal,chapterId])
  // Measurements live in page coordinates, so changing zoom or adding a note above
  // the visible frame does not discard the reader's place within a long strip.
  useLayoutEffect(()=>{
    if(!pageCount||!view.current)return
    align(position.current)
    if(!positioned.current&&layout==='long'&&resume&&resume.page===position.current+1){
      const saved=readLocal<{id:number;page:number;v:number}|null>('reader:strip:'+resume.hid,null)
      if(saved?.id===chapterId&&saved.page===resume.page&&Number.isFinite(saved.v)&&saved.v>=0&&saved.v<=1){
        restoreAnchor(view.current,{index:position.current,x:.5,u:.5,v:saved.v})
      }
    }
    positioned.current=true
    anchor.current=captureAnchor(view.current,position.current)
  },[pageCount,chapterId,layout,align,resume])
  useLayoutEffect(()=>{
    if(!view.current||!data||layout!=='long')return
    const el=view.current
    let previous=el.scrollTop,last=performance.now()
    return observeStrip(el,pages=>{
      const now=performance.now(),delta=el.scrollTop-previous
      if(delta){
        const fast=Math.abs(delta)*1000>el.clientHeight*Math.max(50,now-last)
        setTravel({direction:Math.sign(delta),fast})
        previous=el.scrollTop
        last=now
      }
      setStripPages(pages)
    })
  },[data,layout,showTranslation,retryImage])
  useLayoutEffect(()=>{
    const viewport=view.current
    if(!viewport||!pageCount)return
    const restore=()=>{
      if(lock.current||document.hidden||!viewport.clientHeight)return
      if(anchor.current)restoreAnchor(viewport,anchor.current)
      anchor.current=captureAnchor(viewport,position.current)
    }
    restore()
    const observer=new ResizeObserver(restore)
    observer.observe(viewport)
    document.addEventListener('visibilitychange',restore)
    return()=>{observer.disconnect();document.removeEventListener('visibilitychange',restore)}
  },[zoom,clean,layout,showTranslation,data,pageCount,rtl,modal])
  useEffect(()=>{
    const viewport=view.current
    // Scroll and focus restoration behind a dialog must not overwrite a saved place.
    if(!viewport||!pageCount||modal)return
    let frame=0,timer=0
    const persist=()=>{
      if(!timer)return
      clearTimeout(timer)
      timer=0
      rememberStrip(chapterId,anchor.current)
    }
    const onVisibility=()=>{if(document.hidden)persist()}
    const find=()=>{
      frame=0
      if(lock.current||document.hidden||!viewport.clientHeight)return
      let n=position.current
      if(layout==='long'){
        const line=viewport.getBoundingClientRect().top+Math.min(180,viewport.clientHeight*.27)
        const elements=viewport.querySelectorAll<HTMLElement>('[data-index]')
        let low=0,high=elements.length
        while(low<high){
          const mid=(low+high)>>>1
          if(elements[mid].getBoundingClientRect().top<=line)low=mid+1
          else high=mid
        }
        n=Math.max(0,low-1)
        if(viewport.scrollHeight-viewport.scrollTop-viewport.clientHeight<=1)n=pageCount-1
        setCurrent(n)
      }
      anchor.current=captureAnchor(viewport,n)
      if(layout==='long'){
        clearTimeout(timer)
        timer=window.setTimeout(persist,250)
      }
    }
    const schedule=()=>{if(!frame)frame=requestAnimationFrame(find)}
    viewport.addEventListener('scroll',schedule,{passive:true})
    document.addEventListener('visibilitychange',onVisibility)
    window.addEventListener('pagehide',persist)
    return()=>{
      cancelAnimationFrame(frame)
      persist()
      viewport.removeEventListener('scroll',schedule)
      document.removeEventListener('visibilitychange',onVisibility)
      window.removeEventListener('pagehide',persist)
    }
  },[layout,pageCount,modal,chapterId])
  const translateToggle=useCallback(()=>{
    if(!any&&watch){setNotice('翻譯中，完成後會自動顯示。');setTranslated(true);return}
    if(!any){if(status?.premium.allowed)setModal('translation');return}
    setTranslated(v=>{writeLocal('translated',!v);return !v})
  },[any,status?.premium.allowed,watch,setNotice,setTranslated,setModal])
  const openChapter=useCallback((id:number,startAtEnd=false)=>{
    go({...route,book:data?.series.hid??route.book,read:id,imagePage:undefined,startAtEnd},true)
  },[go,route,data])
  const move=useCallback((delta:number)=>{
    if(delta>0&&atEnd){if(next)openChapter(next.id);return}
    if(delta<0&&atStart){if(previous)openChapter(previous.id,true);return}
    jump(delta>0?spread.after:spread.previous)
  },[atStart,atEnd,spread.after,spread.previous,jump,next,previous,openChapter])
  const advance=useCallback((step:number)=>{
    const viewport=view.current
    if(!viewport)return
    if(layout!=='long'){move(step);return}
    const height=viewport.clientHeight-(clean?0:
      (viewport.previousElementSibling?.clientHeight??0)+(viewport.nextElementSibling?.clientHeight??0))
    // Keep part of the last panel in view for context.
    viewport.scrollBy({top:step*height*.85,behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'})
  },[clean,layout,move])
  const tapAndroid=(viewport:HTMLDivElement,x:number,y:number)=>{
    const bounds=viewport.getBoundingClientRect()
    const top=clean?0:(viewport.previousElementSibling?.clientHeight??0)
    const bottom=clean?0:(viewport.nextElementSibling?.clientHeight??0)
    const height=bounds.height-top-bottom
    if(height<=0||!bounds.width)return
    const step=androidTapStep(layout,rtl,zoom,(x-bounds.left)/bounds.width,(y-bounds.top-top)/height)
    if(!step){setClean(v=>!v);return}
    advance(step)
  }
  const canTurn=!!data&&!modal&&!selecting&&zoom<=1&&volume
  useEffect(()=>{
    if(!controls||!data)return
    const update=()=>controls.postMessage(document.hidden?'00':(canTurn?'1':'0')+(awake?'1':'0'))
    update()
    document.addEventListener('visibilitychange',update)
    return()=>{document.removeEventListener('visibilitychange',update);controls.postMessage('00')}
  },[controls,data,canTurn,awake])
  useEffect(()=>{
    if(!controls||!canTurn)return
    const turn=(e:Event)=>{
      const step=(e as CustomEvent).detail
      if(!document.hidden&&(step===1||step===-1)){forgetTap();advance(step)}
    }
    window.addEventListener('transcomic:page',turn)
    return()=>window.removeEventListener('transcomic:page',turn)
  },[controls,canTurn,advance,forgetTap])
  useEffect(()=>{
    const handle=(e:KeyboardEvent)=>{
      const target=e.composedPath()[0]
      if(modal||e.defaultPrevented||e.isComposing||e.altKey||e.metaKey||e.ctrlKey)return
      if(target instanceof HTMLElement&&target.closest('input,select,textarea,[contenteditable=true]')&&
        !(e.key==='Escape'&&target.matches('input[type=range]')))return
      if(e.key==='Escape'&&selecting){edits.end();return}
      if(e.key==='Escape'&&!document.fullscreenElement){if(clean)setClean(false);else exit();return}
      if(!data)return
      if(e.key==='Home'||e.key==='End'){
        e.preventDefault();jump(e.key==='Home'?0:pageCount-1)
      }else if(layout!=='long'&&(e.key==='PageDown'||e.key==='PageUp')){
        e.preventDefault();move(e.key==='PageDown'?1:-1)
      }else if(['ArrowLeft','ArrowRight'].includes(e.key)){
        e.preventDefault()
        move((e.key==='ArrowLeft')===(rtl&&layout!=='long')?1:-1)
      }else if(!selecting&&e.key.toLowerCase()==='o')translateToggle()
      else if(!selecting&&e.key.toLowerCase()==='h')setClean(v=>!v)
    }
    window.addEventListener('keydown',handle)
    return()=>window.removeEventListener('keydown',handle)
  },[layout,move,rtl,modal,exit,clean,data,translateToggle,jump,pageCount,selecting,edits])
  const changeOptions=(next:typeof options)=>{
    setOptions(next)
    if(android&&data)writeLocal('reader:book:'+data.series.hid,next)
    else if(next.layout!==layout)writeLocal('layout',next.layout)
    else writeLocal('rtl',next.rtl)
  }
  const changeMode=(m:Layout)=>changeOptions({...options,layout:m})
  const full=async()=>{
    try{if(document.fullscreenElement)await document.exitFullscreen();else await root.current!.requestFullscreen()}
    catch{setNotice('此瀏覽器暫時不支援全螢幕。')}
  }
  const retrySource=()=>{retryChapter();setRetryImage(n=>n+1)}
  const readEdition=(c:Chapter)=>{
    writeLocal('translated',true)
    if(c.group)writeLocal('group:'+c.series_hid,c.group)
    if(c.id===chapterId){setTranslated(true);setModal('');return}
    openChapter(c.id)
  }
  const pages=useMemo(()=>data?.pages.map(translatedPage)??[],[data?.pages])
  const alternatives=!data&&book&&status?.premium.allowed?existingTranslations(book,editionRows(book).filter(c=>c.id===chapterId)):[]
  const sourceError=!android&&canVerify&&/Comix|章節未有可用圖片/.test(error)&&!error.includes('次數已達上限')
    ?<ChromeImport message={error} chapter={chapterId} retry={retrySource}/>
    :<Message retry={retrySource}>{error}</Message>
  if(!data)return <div className="reader waiting"><Back go={exit} label="返回"/>
    <div className="reader-waiting-content">
    <ExistingTranslations items={alternatives} read={readEdition}/>
    {error?readerRetryAfter(failure)?<Message>{error}</Message>:canVerify&&error===verificationMessage
      ?<VerifyComix retry={retrySource} alternative={android?undefined:'chrome'}>{sourceError}</VerifyComix>:sourceError
      :<Loading>正在載入漫畫頁面…</Loading>}
    </div>
  </div>
  const {visible,mounted,retries}=downloadWindow(data.pages,layout,current,stripPages,results,showTranslation,
    travel.direction,connection.online?budget:{ahead:0,parallel:0})
  const sheets=layout==='long'?pages:[...mounted].map(i=>pages[i])
  const imageFailure=[...visible].some(i=>{
    const result=results.get(data.pages[i].originalUrl)
    return result!==undefined&&result!==true
  })
  const translationLabel=!any?'翻譯':!showTranslation?'原文':'譯圖'
  const imageDialog=()=>setModal('translation')
  const switcher=<Segments label="閱讀模式" className="mode-choices">{modes.map(([id,label,Icon])=><button key={id} title={label} aria-label={label} aria-pressed={layout===id} onClick={()=>changeMode(id)}><Icon/><span>{label}</span></button>)}</Segments>
  const zoomer=<div className="zoom"><IconButton label="縮小" disabled={zoom<=.6} onClick={()=>setZoom(z=>Math.max(.6,z-.15))}><ZoomOut/></IconButton><button className="zoom-value" aria-label="重設縮放" onClick={()=>setZoom(1)}>{Math.round(zoom*100)}%</button><IconButton label="放大" disabled={zoom>=2} onClick={()=>setZoom(z=>Math.min(2,z+.15))}><ZoomIn/></IconButton></div>
  return <div ref={root} className={'reader'+(android?' android':'')+(clean?' immersive':'')}>
    <Fold open={!clean} className="reader-tools">
    {selecting&&edits.selected&&<header className="reader-header edit-header">
      <button className="quiet" onClick={edits.end}>取消</button>
      <b aria-live="polite">{edits.selected.size?'已選 '+edits.selected.size+' / 12 頁':'點選要修正的頁面'}</b>
      <button className="primary" disabled={!edits.selected.size||watch} onClick={()=>setModal('correction')}>下一步</button>
    </header>}
    {!selecting&&<header className="reader-header">
      <div className="reader-title"><IconButton label="返回" onClick={exit}><ArrowLeft/></IconButton><button onClick={openBook}><b>{name}</b><span>第 {data.chapter.number} 話{credit&&' · '+credit.name}{group&&' · '+group}</span></button></div>
      <div className="wide-tools">{switcher}{zoomer}</div>
      <div className="read-actions">{status?.premium.allowed&&<button className="language" aria-pressed={showTranslation} onClick={translateToggle} title={showTranslation?'關閉譯文':any?'顯示譯文':'翻譯這一話'}><Languages/>{translationLabel}</button>}
        {canEdit&&<IconButton label={edits.pending?'修圖中':'AI 修圖'} disabled={watch||edits.pending} onClick={()=>{
          if(any&&!translated)setTranslated(true)
          edits.select(new Map())
        }}>{edits.pending?<LoaderCircle className="spin"/>:<PencilLine/>}</IconButton>}
        {status?.premium.allowed&&any&&<IconButton label="圖片翻譯" className={canEdit?'image-dialog':''} onClick={imageDialog}><ImageIcon/></IconButton>}
        <IconButton label="閱讀設定" onClick={()=>setModal('settings')}><Settings2/></IconButton>
        {document.fullscreenEnabled&&<IconButton label={fullscreen?'離開全螢幕':'全螢幕'} className="fs" onClick={()=>void full()}>{fullscreen?<Minimize2/>:<Expand/>}</IconButton>}
      </div>
    </header>}
    </Fold>
    <div className={'reader-body '+layout+(zoom>1?' zoomed':'')} ref={view} tabIndex={0} aria-label="漫畫閱讀區" style={{'--zoom':zoom} as CSSProperties}
      onPointerDown={e=>{
        if(!e.isPrimary){pointer.current=null;forgetTap();return}
        const second=android&&!!tap.current&&Math.hypot(e.clientX-tap.current.x,e.clientY-tap.current.y)<36
        if(android)forgetTap()
        if(selecting||e.button!==0||e.target instanceof Element&&e.target.closest('button,figcaption'))return
        const drag=e.pointerType==='mouse'&&zoom>1
        if(drag)e.currentTarget.setPointerCapture(e.pointerId)
        pointer.current={x:e.clientX,y:e.clientY,left:e.currentTarget.scrollLeft,top:e.currentTarget.scrollTop,drag,second,time:e.timeStamp}
      }}
      onPointerCancel={()=>{pointer.current=null;forgetTap()}}
      onPointerMove={e=>{
        const start=pointer.current
        if(android&&start&&Math.hypot(e.clientX-start.x,e.clientY-start.y)>7)start.moved=true
        if(start?.drag&&e.buttons===1)e.currentTarget.scrollTo(start.left+start.x-e.clientX,start.top+start.y-e.clientY)
      }}
      onPointerUp={e=>{
        const start=pointer.current;pointer.current=null
        if(selecting||!start||e.target instanceof Element&&e.target.closest('button,figcaption'))return
        const x=e.clientX,y=e.clientY,dx=x-start.x,dy=y-start.y
        if(layout!=='long'&&zoom<=1&&Math.abs(dx)>60&&Math.abs(dx)>Math.abs(dy)*1.5){move((dx<0)!==rtl?1:-1);return}
        if(start.moved||Math.abs(dx)>7||Math.abs(dy)>7||(android&&e.timeStamp-start.time>500)){forgetTap();return}
        const last=tap.current
        forgetTap()
        if(start.second||last&&Math.hypot(x-last.x,y-last.y)<36){
          const page=android&&e.target instanceof Element?e.target.closest<HTMLElement>('[data-index]')?.dataset.index:undefined
          anchor.current=captureAnchor(e.currentTarget,page===undefined?current:Number(page),{x,y})
          setZoom(zoom>1?1:2)
          return
        }
        const viewport=e.currentTarget
        const at=x/window.innerWidth
        tap.current={x,y,timer:window.setTimeout(()=>{
          tap.current=null
          if(android)tapAndroid(viewport,x,y)
          else if(layout!=='long'&&zoom<=1&&(at<.25||at>.75))move((at<.25)===rtl?1:-1)
          else setClean(v=>!v)
        },245)}
      }}>
      <div className={'paper '+(layout==='double'&&rtl?'rtl ':'')+(visible.size===1?'solo':'')}>{sheets.map(p=><PageImage
        key={retryImage+'-'+p.position+'-'+pageUrl(p,showTranslation)}
        page={p} enabled={mounted.has(p.position-1)} visible={visible.has(p.position-1)} paged={layout!=='long'}
        selected={edits.selected?.has(p.position)} select={selecting?edits.toggle:undefined} translated={showTranslation}
        canVerify={canVerify} onResult={onResult} prefetch={prefetch} retryPrefetch={retries.has(p.position-1)}/>)}</div>
      {layout==='long'&&!selecting&&<div className="end"><span>第 {data.chapter.number} 話完</span>{next?<button className="primary" onClick={()=>openChapter(next.id)}>第 {next.number} 話</button>:<button className="secondary" onClick={openBook}>返回目錄</button>}</div>}
    </div>
    <Fold open={!clean} className="reader-tools">
    <nav aria-label="閱讀進度" className="reader-footer">
      <IconButton label="頁面目錄" onClick={()=>setModal('index')}><LayoutGrid/></IconButton>
      <IconButton label={atStart&&previous?'上一話':'上一頁'} disabled={atStart&&!previous} onClick={()=>move(-1)}><ChevronLeft/></IconButton>
      <PageScrubber page={current+1} total={pageCount} jump={jump} open={()=>setModal('index')}
        label={spread.after-spread.first>1?(spread.first+1)+'–'+spread.after:current+1}/>
      <IconButton label={atEnd&&next?'下一話':'下一頁'} disabled={atEnd&&!next} onClick={()=>move(1)}><ChevronRight/></IconButton>
    </nav>
    </Fold>
    <Toast message={notice}/>
    {modal==='correction'&&selecting&&<CorrectionDialog chapter={chapterId} corrections={edits} close={()=>setModal('')}/>}
    {modal==='index'&&<PageDirectory id={chapterId} pages={data.pages} current={current} jump={jump} close={()=>setModal('')}/>}
    {modal==='settings'&&<Dialog title="閱讀設定" close={()=>setModal('')}>
      <div className="form-row">閱讀模式{switcher}</div>
      <div className="form-row">縮放{zoomer}</div>
      {layout!=='long'&&<div className="form-row">翻頁方向<GlassSelect label="翻頁方向" value={rtl?'rtl':'ltr'} onChange={v=>changeOptions({...options,rtl:v==='rtl'})}><option value="rtl">從右至左</option><option value="ltr">從左至右</option></GlassSelect></div>}
      {controls&&<>
        <button type="button" className="form-row reader-switch" role="switch" aria-checked={volume} onClick={()=>{setVolume(!volume);writeLocal('reader:volume',!volume)}}>音量鍵翻頁<span/></button>
        <button type="button" className="form-row reader-switch" role="switch" aria-checked={awake} onClick={()=>{setAwake(!awake);writeLocal('reader:awake',!awake)}}>閱讀時保持亮屏<span/></button>
      </>}
      {credit&&data.chapter.source_url&&credit.chapterLink.test(data.chapter.source_url)&&<div className="form-row chapter-credit">
        <span>{group?'翻譯組 · '+group:'章節來源'}</span>
        <a className="source-link" href={data.chapter.source_url} target={android?'_self':'_blank'} rel="noreferrer">{credit.name}</a>
      </div>}
      {!android&&canVerify&&<ChromeImport chapter={chapterId} retry={()=>{setModal('');retrySource()}} message={imageFailure?'如能在原站閱讀，可從 Chrome 匯入這一話。':''}/>}
      <div className="sheet-actions"><button className="secondary" data-dismiss onClick={()=>setReload(v=>v+1)}>更新譯文</button>
        {status?.premium.allowed&&<button className="secondary" onClick={imageDialog}>圖片翻譯</button>}
        <button className="secondary" data-dismiss onClick={()=>setClean(true)}>隱藏工具列</button></div>
      <p>{android?<>{layout==='long'?'輕觸上方或下方捲動。':rtl?'輕觸左邊翻到下一頁，右邊翻回上一頁。':'輕觸右邊翻到下一頁，左邊翻回上一頁。'}輕觸中央開關工具列，連按兩下縮放。</>:'輕觸中央可顯示或隱藏工具列，連按兩下可放大或還原。'}</p>
    </Dialog>}
    {modal==='studio'&&status?.premium.allowed&&<Studio data={data} current={current} refresh={refresh} viewImage={viewImage} close={()=>setModal('')}/>}
    {modal==='translation'&&status?.premium.allowed&&<TranslationDialog title="翻譯這一話" name={name||data.series.title}
      chapters={[{...data.chapter,group}]} book={book} update={setBook} status={status} close={()=>setModal('')} read={readEdition}
      openImages={id=>id===chapterId?setModal('studio'):go({...route,book:data.series.hid,read:id,imagePage:1,startAtEnd:undefined},true)}
      done={(message,chosen)=>{
        refresh()
        if(chosen&&chosen.id!==chapterId){readEdition(chosen);return}
        setTranslated(true);writeLocal('translated',true);setModal('')
        setReload(n=>n+1);setNotice(message)
      }}/>}
  </div>
}
