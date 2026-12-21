import { Children, isValidElement, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Check, ChevronDown } from 'lucide-react'

interface Option { value: string; children: string; disabled?: boolean }
interface Props {
  label: string
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  children: ReactNode
}

// Keep focus on the combobox. The top layer lets a long list escape a scrolling dialog.
export function GlassSelect({label,value,onChange,disabled,children}:Props) {
  const options=Children.toArray(children).flatMap(child=>isValidElement<Option>(child)?[child.props]:[])
  const selected=Math.max(0,options.findIndex(o=>o.value===value))
  const [active,setActive]=useState(-1)
  const open=active>=0&&active<options.length&&!disabled
  const id=useId()
  const trigger=useRef<HTMLButtonElement>(null)
  const list=useRef<HTMLDivElement>(null)
  const close=()=>setActive(-1)
  const choose=(index:number)=>{
    const item=options[index]
    if(!item||item.disabled)return
    close()
    trigger.current?.focus({preventScroll:true})
    onChange(item.value)
  }
  useLayoutEffect(()=>{
    if(!open)return
    const button=trigger.current!,popup=list.current!
    const place=()=>{
      const box=button.getBoundingClientRect()
      const width=Math.min(Math.max(208,box.width),window.innerWidth-24)
      const below=window.innerHeight-box.bottom-18,above=box.top-18
      const up=below<Math.min(popup.scrollHeight+2,320)&&above>below
      Object.assign(popup.style,{
        width:width+'px',left:Math.max(12,Math.min(box.right-width,window.innerWidth-12-width))+'px',
        maxHeight:Math.min(320,Math.max(64,up?above:below))+'px',
        top:up?'auto':box.bottom+6+'px',bottom:up?window.innerHeight-box.top+6+'px':'auto',
        transformOrigin:up?'bottom right':'top right',
      })
    }
    const outside=(e:Event)=>{
      const path=e.composedPath()
      if(!path.includes(button)&&!path.includes(popup))close()
    }
    popup.showPopover?.()
    place()
    const root=button.getRootNode()
    root.addEventListener('scroll',place,true)
    window.addEventListener('resize',place)
    window.addEventListener('scroll',place,true)
    window.addEventListener('pointerdown',outside,true)
    window.addEventListener('focusin',outside,true)
    return ()=>{
      root.removeEventListener('scroll',place,true)
      window.removeEventListener('resize',place)
      window.removeEventListener('scroll',place,true)
      window.removeEventListener('pointerdown',outside,true)
      window.removeEventListener('focusin',outside,true)
      if(popup.isConnected)popup.hidePopover?.()
    }
  },[open])
  useLayoutEffect(()=>{
    if(open)list.current?.children[active]?.scrollIntoView({block:'nearest',behavior:'instant'})
  },[active,open])
  const navigate=(event:KeyboardEvent<HTMLButtonElement>)=>{
    const key=event.key
    if(key==='Tab'){close();return}
    if(key==='Escape'&&!open)return
    if(!['Escape','Enter',' ','Home','End','ArrowUp','ArrowDown'].includes(key))return
    event.preventDefault()
    event.stopPropagation()
    if(key==='Escape'){close();return}
    if(key==='Enter'||key===' '){
      if(!event.repeat){if(open)choose(active);else setActive(selected)}
      return
    }
    const enabled=options.flatMap((item,i)=>item.disabled?[]:[i])
    if(!enabled.length)return
    const index=enabled.indexOf(active)
    const next=key==='Home'?enabled[0]:key==='End'?enabled.at(-1)!:!open?selected:
      enabled[Math.max(0,Math.min(enabled.length-1,index+(key==='ArrowDown'?1:-1)))]
    setActive(next)
  }
  return <>
    <button ref={trigger} type="button" role="combobox" className="glass-select-trigger" disabled={disabled}
      aria-label={label} aria-haspopup="listbox" aria-expanded={open} aria-controls={open?id:undefined}
      aria-activedescendant={open?id+'-'+active:undefined} onClick={()=>setActive(open?-1:selected)} onKeyDown={navigate}>
      <span>{options[selected]?.children}</span>{!disabled&&<ChevronDown aria-hidden="true"/>}
    </button>
    {open&&<div ref={list} id={id} role="listbox" aria-label={label} popover="manual" className="glass-select-popup">
      {options.map((o,i)=><div role="option" id={id+'-'+i} key={o.value} aria-selected={i===selected}
        aria-disabled={!!o.disabled} data-active={i===active} onMouseDown={event=>event.preventDefault()}
        onClick={()=>choose(i)}><span>{o.children}</span>{i===selected&&<Check aria-hidden="true"/>}</div>)}
    </div>}
  </>
}
