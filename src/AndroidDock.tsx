import { useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { LucideIcon } from 'lucide-react'
import { TabBar } from 'glisse'
import type { Go, Route } from './types'
import './AndroidDock.css'

interface Props {
  areas:readonly {id:Route['area'];label:string;icon:LucideIcon}[]
  selected:Route['area']
  active:number
  dark:boolean
  keyboard:boolean
  go:Go
}

// Glisse moves the lens. As in Anime, let a long drag pull the entire rail by
// a few pixels. CSS handles the release, with no animation loop at rest.
function attachRail(bar:HTMLElement){
  const events=new AbortController()
  const {signal}=events
  const flat=matchMedia('(prefers-reduced-motion: reduce), (prefers-reduced-transparency: reduce), (forced-colors: active)')
  let pointer:{id:number;x:number;width:number}|undefined
  const release=(event?:PointerEvent)=>{
    if(!pointer||event&&pointer.id!==event.pointerId)return
    pointer=undefined
    bar.style.removeProperty('--rail-shift')
  }
  bar.addEventListener('pointerdown',e=>{
    if(flat.matches||pointer||e.button!==0||!e.isPrimary||e.altKey||e.ctrlKey||e.metaKey||e.shiftKey)return
    const tab=e.target instanceof Element&&e.target.closest('.lg-tab')
    if(tab&&tab.clientWidth)pointer={id:e.pointerId,x:e.clientX,width:tab.clientWidth}
  },{signal})
  window.addEventListener('pointermove',e=>{
    if(e.pointerId!==pointer?.id)return
    const distance=(e.clientX-pointer.x)/pointer.width
    const shift=Math.sign(distance)*5.5*-Math.expm1(-.29*distance*distance)
    bar.style.setProperty('--rail-shift',shift.toFixed(2)+'px')
  },{signal})
  window.addEventListener('pointerup',release,{signal})
  window.addEventListener('pointercancel',release,{signal})
  window.addEventListener('blur',()=>release(),{signal})
  document.addEventListener('visibilitychange',()=>release(),{signal})
  flat.addEventListener('change',()=>release(),{signal})
  return ()=>events.abort()
}

export default function AndroidDock({areas,selected,active,go,dark,keyboard}:Props){
  const name=useId()
  const [slot,setSlot]=useState<HTMLSlotElement|null>(null)
  const bar=useRef<HTMLDivElement>(null)
  const root=slot?.getRootNode()
  useLayoutEffect(()=>{
    if(bar.current)return attachRail(bar.current)
  },[slot])
  const items=areas.map(({id,label,icon:Icon})=>{
    const count=id==='jobs'&&active>0?active:0
    return {
      value:id,
      label:<>{label}{count>0&&<span className="dock-summary">，{count} 話處理中</span>}</>,
      icon:<><Icon/>{count>0&&<b>{count>99?'99+':count}</b>}</>,
    }
  })
  // Glisse installs its stylesheet and SVG filters in the document. Keep the
  // bar in that same tree, slotted into the workspace's shadow layout.
  return <div className="dock-slot">
    <slot ref={setSlot} name={name}/>
    {root instanceof ShadowRoot&&createPortal(
      <TabBar ref={bar} slot={name} className="tc-dock" aria-label="漫畫導覽"
        data-theme={dark?'dark':'light'} data-keyboard={keyboard} items={items} value={selected}
        onValueChange={value=>{
          const area=areas.find(item=>item.id===value)
          if(area)go({area:area.id})
        }}/>,root.host)}
  </div>
}
