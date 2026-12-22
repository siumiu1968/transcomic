import { useLayoutEffect, useRef, type RefObject } from 'react'
import { usePresence } from './motion'

export function useMenuPosition(open:boolean,trigger:RefObject<HTMLButtonElement|null>,list:RefObject<HTMLDivElement|null>,close:()=>void,minWidth=208,maxHeight=320){
  const dismiss=useRef(close)
  const mounted=usePresence(open,list)
  useLayoutEffect(()=>{dismiss.current=close})
  useLayoutEffect(()=>{
    if(!mounted)return
    const button=trigger.current!,popup=list.current!
    const place=()=>{
      const box=button.getBoundingClientRect()
      const width=Math.min(Math.max(minWidth,box.width),window.innerWidth-24)
      const below=window.innerHeight-box.bottom-18,above=box.top-18
      const up=below<Math.min(popup.scrollHeight+2,maxHeight)&&above>below
      Object.assign(popup.style,{
        width:width+'px',left:Math.max(12,Math.min(box.right-width,window.innerWidth-12-width))+'px',
        maxHeight:Math.min(maxHeight,Math.max(64,up?above:below))+'px',
        top:up?'auto':box.bottom+6+'px',bottom:up?window.innerHeight-box.top+6+'px':'auto',
        transformOrigin:up?'bottom right':'top right',
      })
    }
    const outside=(e:Event)=>{
      const path=e.composedPath()
      if(!path.includes(button)&&!path.includes(popup))dismiss.current()
    }
    popup.showPopover?.()
    place()
    const observer=new ResizeObserver(place)
    observer.observe(popup)
    const root=button.getRootNode()
    root.addEventListener('scroll',place,true)
    window.addEventListener('resize',place)
    window.addEventListener('scroll',place,true)
    window.addEventListener('pointerdown',outside,true)
    window.addEventListener('focusin',outside,true)
    return ()=>{
      observer.disconnect()
      root.removeEventListener('scroll',place,true)
      window.removeEventListener('resize',place)
      window.removeEventListener('scroll',place,true)
      window.removeEventListener('pointerdown',outside,true)
      window.removeEventListener('focusin',outside,true)
      if(popup.isConnected)popup.hidePopover?.()
    }
  },[mounted,minWidth,maxHeight,trigger,list])
  return mounted
}
