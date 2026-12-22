import { Children, isValidElement, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useMenuPosition } from './useMenuPosition'
import { Check, ChevronDown } from 'lucide-react'

interface Option { value: string; children: string; disabled?: boolean }
interface Props {
  label: string
  maxHeight?: number
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  children: ReactNode
}

// Keep focus on the combobox. The top layer lets a long list escape a scrolling dialog.
export function GlassSelect({label,value,onChange,disabled,children,maxHeight}:Props) {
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
  const mounted=useMenuPosition(open, trigger, list, close, 208, maxHeight)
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
    {mounted&&<div ref={list} inert={!open} id={id} role="listbox" aria-label={label} popover="manual" className="glass-select-popup">
      {options.map((o,i)=><div role="option" id={id+'-'+i} key={o.value} aria-selected={i===selected}
        aria-disabled={!!o.disabled} data-active={i===active} onMouseDown={event=>event.preventDefault()}
        onClick={()=>choose(i)}><span>{o.children}</span>{i===selected&&<Check aria-hidden="true"/>}</div>)}
    </div>}
  </>
}
