import { PageDirectory } from './PageDirectory'
import { captureAnchor, readingWindow, restoreAnchor, type Anchor } from './reading'
import { GlassSelect } from './GlassSelect'
import { useChinese } from './useChinese'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { ArrowLeft, BookOpen, ChevronLeft, ChevronRight, Columns2, Expand, GalleryVerticalEnd, ImageIcon, ImageOff, Languages, LayoutGrid, LoaderCircle, Minimize2, Settings2, ZoomIn, ZoomOut } from 'lucide-react'
import { api, errorText, readingMarks, readLocal, saveMark, writeLocal } from './api'
import { Segments, Back, Dialog, IconButton, Loading, Message } from './Shared'
import { labels, preferredLanguage } from './languages'
import { LanguageSelect } from './LanguageSelect'
import { Studio } from './Studio'
import type { Book, ChapterData, Go, ReaderPage, Route, Status } from './types'

type Layout = 'long' | 'single' | 'double'
type Modal = '' | 'settings' | 'index' | 'studio' | 'translation'
const modes=[['long','長條',GalleryVerticalEnd],['single','單頁',BookOpen],['double','雙頁',Columns2]] as const

function PageImage({page,translated,enabled,advance,onRead}:{page:ReaderPage;translated:boolean;enabled:boolean;advance?:()=>void;onRead?:()=>void}) {
  const [retry,setRetry]=useState(0)
  const [state,setState]=useState('loading')
  const show=translated && !!page.translatedUrl
  const url=show?page.translatedUrl!:page.originalUrl
  const start=enabled
  const notes=show?page.notes:undefined
  const caption=!!notes?.length||translated&&!show
  const ratio=(page.width||2)+' / '+(page.height||3)
  return <figure className={'page '+state+(caption?' annotated':'')} data-index={page.position-1} style={{'--ratio':ratio} as CSSProperties}>
    {start && <img src={url+(retry?(url.includes('?')?'&':'?')+'retry='+retry:'')} alt={'第 '+page.position+' 頁'+(show?'譯文':'原文')} width={page.width||undefined} height={page.height||undefined} decoding="async" draggable="false"
      onLoad={()=>{setState('ready');onRead?.()}} onError={()=>setState('error')} onClick={advance}/>}
    {state==='loading' && enabled && <div className="page-state"><LoaderCircle className="spin"/>第 {page.position} 頁</div>}
    {state==='error' && <div className="page-state" role="status"><ImageOff/><span>第 {page.position} 頁未能載入</span><button className="secondary" onClick={()=>{setState('loading');setRetry(Date.now())}}>重試</button></div>}
    {caption&&<figcaption className="page-notes">
      {!show?'這頁只有原文':notes?.map((n,i)=><span key={i}><b>{n.position}</b><span>{n.translation}</span></span>)}
    </figcaption>}
  </figure>
}

interface Props { chapterId:number; go:Go;route:Route;status?:Status;refresh:()=>void }
export function Reader({chapterId,go,route,status,refresh}:Props) {
  const [data,setData]=useState<ChapterData>()
  const name=useChinese(data?.series)?.title
  const [book,setBook]=useState<Book>()
  const [error,setError]=useState('')
  const [reload,setReload]=useState(0)
  const [layout,setLayout]=useState<Layout>(()=>readLocal<Layout>('layout','long'))
  const [rtl,setRtl]=useState(()=>readLocal('rtl',true))
  const [language,setLanguage]=useState(()=>route.imagePage?'zh-Hant' as const:preferredLanguage())
  const [target,setTarget]=useState(preferredLanguage)
  const [translated,setTranslated]=useState(()=>readLocal('translated',false))
  const [edition,setEdition]=useState<'standard'|'image'>(()=>route.imagePage?'image':readLocal('edition','standard'))
  const [zoom,setZoom]=useState(1)
  const [current,setCurrent]=useState(()=>Math.max(0,(route.imagePage??readingMarks().find(m=>m.id===chapterId)?.page??1)-1))
  const [requestedModal,setModal]=useState<Modal>(route.imagePage?'studio':'')
  const modal=requestedModal==='studio'&&status&&!status.premium.allowed?'':requestedModal
  const [fullscreen,setFullscreen]=useState(false)
  const [clean,setClean]=useState(false)
  const [ready,setReady]=useState(new Set<number>())
  const [notice,setNotice]=useState('')
  const [submitting,setSubmitting]=useState(false)
  const [gpt,setGpt]=useState(false)
  const root=useRef<HTMLDivElement>(null), view=useRef<HTMLDivElement>(null)
  const pointer=useRef<{x:number;y:number;left:number;top:number;drag:boolean}|null>(null)
  const tap=useRef<{x:number;y:number;timer:number}|null>(null)
  const anchor=useRef<Anchor|undefined>(undefined)
  const forgetTap=useCallback(()=>{if(tap.current)window.clearTimeout(tap.current.timer);tap.current=null},[])
  useEffect(()=>{forgetTap();return forgetTap},[forgetTap,modal,layout,chapterId])
  const lock=useRef(false)
  const pageCount=data?.pages.length??0
  const spread=readingWindow(data?.pages??[],current,layout==='double')
  const atStart=spread.first===0,atEnd=spread.after>=pageCount
  const standard=!!data?.pages.some(p=>p.translatedUrl)
  const images=!!status?.premium.allowed&&!!data?.pages.some(p=>p.premiumUrl)
  const useImages=images&&(edition==='image'||!standard)
  const any=standard||images
  const showTranslation=translated&&any
  const viewImage=(page:number,urls:Record<number,string>)=>{
    setData(d=>d&&({...d,pages:d.pages.map(p=>urls[p.position]?{...p,premiumUrl:urls[p.position]}:p)}))
    setLanguage('zh-Hant');writeLocal('language','zh-Hant')
    setEdition('image');setTranslated(true);writeLocal('edition','image');writeLocal('translated',true)
    jump(page-1)
  }
  const idx=book?.chapters.findIndex(c=>c.id===chapterId)??-1
  // A partial catalogue may contain only the first and latest chapters.
  const adjacent=(offset:number)=>{
    if(!book||idx<0)return
    const item=book.chapters[idx+offset]
    if(item&&(book.complete||Math.abs(item.number-book.chapters[idx].number)<=1))return item
  }
  const next=adjacent(-1)
  const previous=adjacent(1)
  const exit=useCallback(()=>{
    if(document.fullscreenElement)void document.exitFullscreen().catch(()=>{})
    if(history.state?.transcomic)history.back()
    else go({...route,read:undefined,book:route.book??data?.series.hid},true)
  },[go,route,data])
  const watch=!!data?.chapter.premiumBusy||data?.chapter.status==='queued'||data?.chapter.status==='translating'
  useEffect(()=>{
    if(!watch)return
    const timer=window.setInterval(()=>{
      if(!document.hidden)setReload(v=>v+1)
    },5000)
    return()=>window.clearInterval(timer)
  },[chapterId,watch])
  useEffect(()=>{
    const c=new AbortController()
    void api<ChapterData>('/chapters/'+chapterId+'/pages'+(language==='zh-Hant'?'':'?lang='+language),{signal:c.signal}).then(async d=>{
      if(c.signal.aborted)return
      setError('')
      setCurrent(n=>Math.min(n,d.pages.length-1))
      setData(d)
      if(d.chapter.status==='queued'||d.chapter.status==='translating')return
      const res=await api<{book:Book}>('/books/'+d.series.hid+'?local=1',{signal:c.signal})
      if(!c.signal.aborted)setBook(res.book)
    }).catch(e=>{if(!c.signal.aborted)setError(errorText(e))})
    return()=>c.abort()
  },[chapterId,reload,language])
  useEffect(()=>{
    const prev=document.body.style.overflow
    document.body.style.overflow='hidden'
    const update=()=>setFullscreen(!!document.fullscreenElement)
    document.addEventListener('fullscreenchange',update)
    return()=>{document.body.style.overflow=prev;document.removeEventListener('fullscreenchange',update)}
  },[])
  useEffect(()=>{
    if(!data||!ready.has(current+1))return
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
    const top=layout==='long'&&el?el.getBoundingClientRect().top-scroller.getBoundingClientRect().top+scroller.scrollTop:0
    scroller.scrollTo({top,left:Math.max(0,(scroller.scrollWidth-scroller.clientWidth)/2),behavior:'instant'})
  },[layout])
  const jump=useCallback((index:number)=>{
    const pos=Math.min(Math.max(0,index),Math.max(0,pageCount-1))
    forgetTap()
    setCurrent(pos);setModal('')
    lock.current=true
    requestAnimationFrame(()=>{
      align(pos)
      lock.current=false
      if(view.current)anchor.current=captureAnchor(view.current,pos)
    })
  },[align,pageCount,forgetTap])
  const position=useRef(current)
  useLayoutEffect(()=>{position.current=current},[current])
  // Measurements live in page coordinates, so changing zoom or adding a note above
  // the visible frame does not discard the reader's place within a long strip.
  useLayoutEffect(()=>{
    if(!pageCount||!view.current)return
    align(position.current)
    anchor.current=captureAnchor(view.current,position.current)
  },[pageCount,chapterId,layout,align])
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
  },[zoom,clean,layout,showTranslation,useImages,data,pageCount,rtl,modal])
  useEffect(()=>{
    const viewport=view.current
    // Scroll and focus restoration behind a dialog must not overwrite a saved place.
    if(!viewport||!pageCount||modal)return
    let frame=0
    const find=()=>{
      frame=0
      if(lock.current||document.hidden||!viewport.clientHeight)return
      let n=position.current
      if(layout==='long'){
        const line=viewport.getBoundingClientRect().top+Math.min(180,viewport.clientHeight*.27)
        const elements=viewport.querySelectorAll<HTMLElement>('[data-index]')
        n=0
        for(const page of elements){if(page.getBoundingClientRect().top>line)break;n=Number(page.dataset.index)}
        if(viewport.scrollHeight-viewport.scrollTop-viewport.clientHeight<=1)n=pageCount-1
        setCurrent(n)
      }
      anchor.current=captureAnchor(viewport,n)
    }
    const schedule=()=>{if(!frame)frame=requestAnimationFrame(find)}
    viewport.addEventListener('scroll',schedule,{passive:true})
    return()=>{cancelAnimationFrame(frame);viewport.removeEventListener('scroll',schedule)}
  },[layout,pageCount,modal])
  const translateToggle=useCallback(()=>{
    if(!any&&watch){setNotice('翻譯中，完成後會自動顯示。');setTranslated(true);return}
    if(!any){setTarget(language);setGpt(false);setModal('translation');return}
    setTranslated(v=>{writeLocal('translated',!v);return !v})
  },[any,language,watch])
  const openChapter=useCallback((id:number)=>go({...route,book:data?.series.hid??route.book,read:id,imagePage:undefined},true),[go,route,data])
  const move=useCallback((delta:number)=>{
    if(delta>0&&atEnd){if(next)openChapter(next.id);return}
    if(delta<0&&atStart){if(previous)openChapter(previous.id);return}
    jump(delta>0?spread.after:spread.previous)
  },[atStart,atEnd,spread.after,spread.previous,jump,next,previous,openChapter])
  useEffect(()=>{
    const handle=(e:KeyboardEvent)=>{
      const target=e.composedPath()[0]
      if(modal||e.defaultPrevented||e.altKey||e.metaKey||e.ctrlKey||(target instanceof HTMLElement&&target.closest('input,select,textarea')))return
      if(e.key==='Escape'&&!document.fullscreenElement){if(clean)setClean(false);else exit();return}
      if(!data)return
      if(e.key==='Home'||e.key==='End'){
        e.preventDefault();jump(e.key==='Home'?0:pageCount-1)
      }else if(layout!=='long'&&(e.key==='PageDown'||e.key==='PageUp')){
        e.preventDefault();move(e.key==='PageDown'?1:-1)
      }else if(['ArrowLeft','ArrowRight'].includes(e.key)){
        e.preventDefault()
        move((e.key==='ArrowLeft')===(rtl&&layout!=='long')?1:-1)
      }else if(e.key.toLowerCase()==='o')translateToggle()
      else if(e.key.toLowerCase()==='h')setClean(v=>!v)
    }
    window.addEventListener('keydown',handle)
    return()=>window.removeEventListener('keydown',handle)
  },[layout,move,rtl,modal,exit,clean,data,translateToggle,jump,pageCount])
  const changeMode=(m:Layout)=>{setLayout(m);writeLocal('layout',m)}
  const full=async()=>{
    try{if(document.fullscreenElement)await document.exitFullscreen();else await root.current!.requestFullscreen()}
    catch{setNotice('此瀏覽器暫時不支援全螢幕。')}
  }
  const submit=async()=>{
    setSubmitting(true)
    try{
      const lang=gpt?'zh-Hant':target
      const kind=gpt?'image':'standard'
      const result=await api<{reused:number[]}>(gpt?'/premium/batch':'/translate',{method:'POST',body:JSON.stringify({
        chapterIds:[chapterId],language:lang,engine:gpt?undefined:'standard',
      })})
      setLanguage(lang);writeLocal('language',lang)
      setEdition(kind);writeLocal('edition',kind);setTranslated(true);writeLocal('translated',true)
      setModal('');refresh();setReload(n=>n+1)
      if(result.reused.length)setNotice('已載入共用譯文。')
      else setNotice('已加入翻譯佇列。')
    }
    catch(e){setNotice(errorText(e));setModal('')}
    finally{setSubmitting(false)}
  }
  if(!data)return <div className="reader waiting"><Back go={exit} label="返回"/>{error?<Message retry={()=>setReload(n=>n+1)}>{error}</Message>:<Loading>正在載入漫畫頁面…</Loading>}</div>
  const visible=(layout==='long'?data.pages:data.pages.slice(spread.first,spread.after))
    .map(p=>useImages?{...p,translatedUrl:p.premiumUrl??null,notes:p.premiumNotes??[]}:p)
  const imageDialog=()=>{
    if(!status?.premium.automatic){setModal('studio');return}
    setTarget(language);setGpt(true);setModal('translation')
  }
  const switcher=<Segments label="閱讀模式" className="mode-choices">{modes.map(([id,label,Icon])=><button key={id} title={label} aria-label={label} aria-pressed={layout===id} onClick={()=>changeMode(id)}><Icon/><span>{label}</span></button>)}</Segments>
  const zoomer=<div className="zoom"><IconButton label="縮小" disabled={zoom<=.6} onClick={()=>setZoom(z=>Math.max(.6,z-.15))}><ZoomOut/></IconButton><button className="zoom-value" aria-label="重設縮放" onClick={()=>setZoom(1)}>{Math.round(zoom*100)}%</button><IconButton label="放大" disabled={zoom>=2} onClick={()=>setZoom(z=>Math.min(2,z+.15))}><ZoomIn/></IconButton></div>
  return <div ref={root} className={'reader'+(clean?' immersive':'')}>
    {!clean&&<header className="reader-header">
      <div className="reader-title"><IconButton label="返回" onClick={exit}><ArrowLeft/></IconButton><button onClick={()=>go({...route,read:undefined,book:data.series.hid})}><b>{name}</b><span>第 {data.chapter.number} 話</span></button></div>
      <div className="wide-tools">{switcher}{zoomer}</div>
      <div className="read-actions"><button className="language" aria-pressed={showTranslation} onClick={translateToggle}><Languages/>{showTranslation?useImages?data.pages[current]?.premiumUrl===data.pages[current]?.originalUrl&&data.pages[current]?.premiumNotes?.length?'旁譯':'譯圖':language==='zh-Hant'?'譯文':labels[language]:any?'原文':'翻譯'}</button>
        {status?.premium.allowed&&<IconButton label="圖片翻譯" onClick={imageDialog}><ImageIcon/></IconButton>}
        <IconButton label="閱讀設定" onClick={()=>setModal('settings')}><Settings2/></IconButton>
        {document.fullscreenEnabled&&<IconButton label={fullscreen?'離開全螢幕':'全螢幕'} className="fs" onClick={()=>void full()}>{fullscreen?<Minimize2/>:<Expand/>}</IconButton>}
      </div>
    </header>}
    <div className={'reader-body '+layout+(zoom>1?' zoomed':'')} ref={view} tabIndex={0} aria-label="漫畫閱讀區" style={{'--zoom':zoom} as CSSProperties}
      onPointerDown={e=>{
        if(!e.isPrimary){pointer.current=null;forgetTap();return}
        if(e.button!==0||e.target instanceof Element&&e.target.closest('button,figcaption'))return
        const drag=e.pointerType==='mouse'&&zoom>1
        if(drag)e.currentTarget.setPointerCapture(e.pointerId)
        pointer.current={x:e.clientX,y:e.clientY,left:e.currentTarget.scrollLeft,top:e.currentTarget.scrollTop,drag}
      }}
      onPointerCancel={()=>{pointer.current=null;forgetTap()}}
      onPointerMove={e=>{
        const start=pointer.current
        if(start?.drag&&e.buttons===1)e.currentTarget.scrollTo(start.left+start.x-e.clientX,start.top+start.y-e.clientY)
      }}
      onPointerUp={e=>{
        const start=pointer.current;pointer.current=null
        if(!start||e.target instanceof Element&&e.target.closest('button,figcaption'))return
        const x=e.clientX,y=e.clientY,dx=x-start.x,dy=y-start.y
        if(layout!=='long'&&zoom<=1&&Math.abs(dx)>60&&Math.abs(dx)>Math.abs(dy)*1.5){move((dx<0)!==rtl?1:-1);return}
        if(Math.abs(dx)>7||Math.abs(dy)>7){forgetTap();return}
        const last=tap.current
        forgetTap()
        if(last&&Math.hypot(x-last.x,y-last.y)<36){
          anchor.current=captureAnchor(e.currentTarget,current,{x,y})
          setZoom(zoom>1?1:2)
          return
        }
        const at=x/window.innerWidth
        tap.current={x,y,timer:window.setTimeout(()=>{
          tap.current=null
          if(layout!=='long'&&zoom<=1&&(at<.25||at>.75))move((at<.25)===rtl?1:-1)
          else setClean(v=>!v)
        },245)}
      }}>
      <div className={'paper '+(layout==='double'&&rtl?'rtl':'')}>{visible.map(p=><PageImage key={p.position+'-'+(showTranslation?p.translatedUrl:'original')+'-'+(layout!=='long'||Math.abs(p.position-current-1)<=1)} page={p} enabled={Math.abs(p.position-current-1)<=1 || layout!=='long'} translated={showTranslation} onRead={()=>setReady(v=>v.has(p.position)?v:new Set([...v,p.position]))}/>)}</div>
      {layout==='long'&&<div className="end"><span>第 {data.chapter.number} 話完</span>{next?<button className="primary" onClick={()=>openChapter(next.id)}>第 {next.number} 話</button>:<button className="secondary" onClick={exit}>返回目錄</button>}</div>}
    </div>
    {!clean&&<nav aria-label="閱讀進度" className="reader-footer">
      <IconButton label="頁面目錄" onClick={()=>setModal('index')}><LayoutGrid/></IconButton>
      <IconButton label={atStart&&previous?'上一話':'上一頁'} disabled={atStart&&!previous} onClick={()=>move(-1)}><ChevronLeft/></IconButton>
      <input aria-label="跳到指定頁" type="range" value={current+1} min={1} max={pageCount} onChange={e=>jump(Number(e.target.value)-1)}/>
      <button className="page-counter" onClick={()=>setModal('index')}>{spread.after-spread.first>1?(spread.first+1)+'–'+spread.after:current+1} / {pageCount}</button>
      <IconButton label={atEnd&&next?'下一話':'下一頁'} disabled={atEnd&&!next} onClick={()=>move(1)}><ChevronRight/></IconButton>
    </nav>}
    {notice&&<div role="status" className="toast">{notice}</div>}
    {modal==='index'&&<PageDirectory id={chapterId} pages={data.pages} current={current} jump={jump} close={()=>setModal('')}/>}
    {modal==='settings'&&<Dialog title="閱讀設定" close={()=>setModal('')}>
      <div className="form-row">閱讀模式{switcher}</div>
      <div className="form-row">縮放{zoomer}</div>
      <LanguageSelect name="譯文語言" status={status} value={language} change={v=>{
        setLanguage(v);setTarget(v);writeLocal('language',v);setTranslated(true);writeLocal('translated',true)
        setEdition('standard');writeLocal('edition','standard');setModal('')
      }}/>
      {images&&standard&&<div className="form-row">顯示譯文<GlassSelect label="顯示譯文" value={edition} onChange={value=>{
        const v=value==='image'?'image':'standard'
        setEdition(v);writeLocal('edition',v);setTranslated(true);writeLocal('translated',true)
      }}><option value="standard">標準譯文</option><option value="image">優先顯示譯圖</option></GlassSelect></div>}
      {layout!=='long'&&<div className="form-row">翻頁方向<GlassSelect label="翻頁方向" value={rtl?'rtl':'ltr'} onChange={v=>{setRtl(v==='rtl');writeLocal('rtl',v==='rtl')}}><option value="rtl">從右至左</option><option value="ltr">從左至右</option></GlassSelect></div>}
      <div className="sheet-actions"><button className="secondary" onClick={()=>{setReload(v=>v+1);setModal('')}}>更新譯文</button>
        {status?.premium.allowed&&<button className="secondary" onClick={imageDialog}>圖片翻譯</button>}
        <button className="secondary" onClick={()=>{setClean(true);setModal('')}}>隱藏工具列</button></div>
      <p>輕觸中央可顯示或隱藏工具列，連按兩下可放大或還原。</p>
    </Dialog>}
    {modal==='studio'&&status?.premium.allowed&&<Studio data={data} current={current} refresh={refresh} viewImage={viewImage} close={()=>setModal('')}/>}
    {modal==='translation'&&<Dialog title="翻譯這一話" busy={submitting} close={()=>setModal('')}>
      <h3>{name}</h3><p>第 {data.chapter.number} 話 · {pageCount} 頁</p>
      <LanguageSelect status={status} value={gpt?'zh-Hant':target} change={setTarget} disabled={submitting||gpt}/>
      {status?.premium.automatic&&<div className="form-row">翻譯方式<GlassSelect label="翻譯方式" value={gpt?'gpt':'standard'} onChange={v=>setGpt(v==='gpt')} disabled={submitting}>
        <option value="standard">{status.freeOnly?'標準翻譯（免費）':'標準翻譯'}</option><option value="gpt">GPT 圖片翻譯</option>
      </GlassSelect></div>}
      {gpt&&<p>{data.pages.every(p=>p.premiumUrl)?'這一話已有譯圖，會直接沿用。':'使用 API 額度。未能安全嵌字時，譯文會顯示在原圖下方。'}</p>}
      {!gpt&&!status?.configured&&<Message>標準翻譯暫未開放。</Message>}
      {status?.premium.allowed&&<button className="quiet" disabled={submitting} onClick={()=>setModal('studio')}>{status.premium.automatic?'選頁校訂':'手動合圖'}</button>}
      <div className="dialog-actions"><button className="secondary" disabled={submitting} onClick={()=>setModal('')}>取消</button><button className="primary" disabled={submitting||(gpt?!status?.premium.automatic:!status?.configured)} onClick={()=>void submit()}>{submitting?'提交中…':gpt&&data.pages.every(p=>p.premiumUrl)?'使用現有譯文':'開始翻譯'}</button></div>
    </Dialog>}
  </div>
}
