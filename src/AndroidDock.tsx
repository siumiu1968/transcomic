import { useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { LucideIcon } from 'lucide-react'
import type { Go, Route } from './types'
import './anime-glisse-nav-fc721839e2bd.css'
import './AndroidDock.css'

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
    <nav ref={nav} className="desktop-nav" aria-label="漫畫導覽" data-navigation-tabs="" data-reselect="true">
      {areas.map(({id,label,icon:Icon})=>
        <button key={id} type="button" hidden aria-label={id==='jobs'&&active>0?label+'，'+active+' 話處理中':label}>
          <Icon/><span>{label}</span>
        </button>)}
    </nav>
  </div>
}

export default function AndroidDock(props:Props){
  const name=useId()
  const [slot,setSlot]=useState<HTMLSlotElement|null>(null)
  const root=slot?.getRootNode()
  // Anime installs its styles and SVG filters in the document. Keep the
  // navigation in that tree, slotted into the workspace's shadow layout.
  return <div className="dock-slot">
    <slot ref={setSlot} name={name}/>
    {props.active>0&&<b aria-hidden="true">{props.active>99?'99+':props.active}</b>}
    {root instanceof ShadowRoot&&createPortal(<AnimeNavigation {...props} slot={name}/>,root.host)}
  </div>
}
