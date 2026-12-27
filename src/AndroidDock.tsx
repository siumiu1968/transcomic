import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { LucideIcon } from 'lucide-react'
import type { Go, Route } from './types'
import { ConnectionError } from './api'
import { useReconnect, watchRead } from './useReconnect'
import glass from './anime-glisse-nav-fc721839e2bd.css?inline'
import dock from './AndroidDock.css?inline'

interface Props {
  areas:readonly {id:Route['area'];label:string;icon:LucideIcon}[]
  selected:Route['area']
  active:number
  dark:boolean
  keyboard:boolean
  go:Go
}

interface Navigation {
  select:(index:number)=>void
  destroy:()=>void
}

declare global {
  interface Window {
    __aulamaGlisseNavigation:(nav:HTMLElement,options:{initialIndex:number;onSelect:(index:number)=>void})=>Navigation
  }
}

// The Anime bundle owns the inner React root, drag physics, lens and WebGL
// fallback. Its data-navigation-tabs option reads widths and accessible names.
function AnimeNavigation({areas,selected,active,go,dark,keyboard,slot}:Props & {slot:string}){
  const nav=useRef<HTMLElement>(null)
  const controller=useRef<Navigation|null>(null)
  const index=areas.findIndex(item=>item.id===selected)
  const latest=useRef({areas,go,index})
  useLayoutEffect(()=>{latest.current={areas,go,index}})
  useLayoutEffect(()=>{
    const navigation=window.__aulamaGlisseNavigation(nav.current!,{
      initialIndex:latest.current.index,
      onSelect:i=>{
        const {areas,go}=latest.current
        if(areas[i])go({area:areas[i].id})
      },
    })
    controller.current=navigation
    return ()=>{controller.current=null;navigation.destroy()}
  },[])
  useLayoutEffect(()=>{controller.current?.select(index)},[index])
  return <div slot={slot} className="anime-app is-native-shell tc-dock" data-theme={dark?'dark':'light'} data-keyboard={keyboard}>
    <style>{glass+dock}</style>
    <nav ref={nav} className="desktop-nav" aria-label="漫畫導覽" data-navigation-tabs="" data-reselect="true">
      {areas.map(({id,label,icon:Icon})=>
        <button key={id} type="button" hidden aria-label={id==='jobs'&&active>0?label+'，'+active+' 話處理中':label}>
          <Icon/><span>{label}</span>
        </button>)}
    </nav>
  </div>
}

// WebView remembers rejected module URLs until a full reload. Change the URL
// only after a failed load and keep the original Anime module Android-only.
const asset='/transcomic/assets/anime-glisse-nav-e3e30a4dffe0.js'
let revision=0
function hasNavigation(){return typeof window.__aulamaGlisseNavigation==='function'}

export default function AndroidDock({fallback,...props}:Props & {fallback:ReactNode}){
  const name=useId()
  const [slot,setSlot]=useState<HTMLSlotElement|null>(null)
  const [ready,setReady]=useState(hasNavigation)
  const [paused,setPaused]=useState(false)
  useReconnect(paused,()=>setPaused(false))
  useEffect(()=>{
    if(ready||paused)return
    let failures=0
    return watchRead(async signal=>{
      const url=revision?asset+'?retry='+revision:asset
      try{
        await import(/* @vite-ignore */ url)
      }catch(error){
        if(signal.aborted||!(error instanceof TypeError))return false
        revision++
        // Bound retries for a missing asset. A later reconnect or return to
        // the foreground can start a fresh attempt without restarting the app.
        if(++failures<3)throw new ConnectionError()
        setPaused(true)
        return false
      }
      if(!signal.aborted&&hasNavigation())setReady(true)
      return false
    },0)
  },[ready,paused])
  if(!ready)return fallback
  const root=slot?.getRootNode()
  // Anime installs its styles and SVG filters in the document. Keep the
  // navigation in that tree, slotted into the workspace's shadow layout.
  return <div className="dock-slot">
    <slot ref={setSlot} name={name}/>
    {props.active>0&&<b aria-hidden="true">{props.active>99?'99+':props.active}</b>}
    {root instanceof ShadowRoot&&createPortal(<AnimeNavigation {...props} slot={name}/>,root.host)}
  </div>
}
