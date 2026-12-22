import { useId, useRef, useState, type ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'
import { usePresence } from './motion'

type FoldProps={open:boolean;children:ReactNode;className?:string;id?:string;label?:string}
export function Fold({open,children,className='',id,label}:FoldProps){
  const ref=useRef<HTMLDivElement>(null)
  const mounted=usePresence(open,ref)
  return <div ref={ref} id={id} className={'fold '+className} role={label?'region':undefined}
    aria-label={label} hidden={!mounted} inert={!open}>
    {mounted&&<div className="fold-body">{children}</div>}
  </div>
}

export function Disclosure({title,className,children}:{title:string;className:string;children:ReactNode}){
  const [open,setOpen]=useState(false)
  const id=useId()
  return <div className={className}>
    <button type="button" className="disclosure" aria-expanded={open} aria-controls={id} onClick={()=>setOpen(v=>!v)}>
      {title}<ChevronDown aria-hidden="true"/>
    </button>
    <Fold id={id} open={open}>{children}</Fold>
  </div>
}
