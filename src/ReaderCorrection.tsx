import { useEffect, useRef, useState } from 'react'
import { LoaderCircle, X } from 'lucide-react'
import { api, errorText } from './api'
import { Dialog } from './Shared'
import type { ReaderPage } from './types'

export type Selection=Map<number,string>
type Task={id:string;position:number}

export function useCorrections(id:number,notify:(text:string)=>void,reload:()=>void){
  const [selected,select]=useState<Selection>()
  const [pending,track]=useState<Task[]>([])
  const [note,change]=useState('')
  const reloadRef=useRef(reload)
  useEffect(()=>{reloadRef.current=reload},[reload])
  const end=()=>{select(undefined);change('')}
  const toggle=(page:ReaderPage)=>{
    if(!selected||!page.editVersion)return
    const next=new Map(selected)
    if(next.has(page.position))next.delete(page.position)
    else if(next.size===12){notify('一次最多可選 12 頁。');return}
    else next.set(page.position,page.editVersion)
    select(next)
  }
  const submitted=(jobs:Task[])=>{
    end();track(jobs)
    notify('已送出 '+jobs.length+' 頁，修圖期間可繼續閱讀。')
    reloadRef.current()
  }
  useEffect(()=>{
    if(!pending.length)return
    const ctrl=new AbortController()
    let timer=0
    const check=async()=>{
      if(ctrl.signal.aborted)return
      try{
        const {jobs}=await api<{jobs:{id:string;status:string}[]}>('/premium/chapters/'+id+'?jobs=1',{signal:ctrl.signal})
        if(ctrl.signal.aborted)return
        const statuses=new Map(jobs.map(j=>[j.id,j.status]))
        if(pending.every(j=>['completed','review','failed'].includes(statuses.get(j.id)??''))){
          const kept=pending.filter(j=>statuses.get(j.id)!=='completed').map(j=>j.position)
          track([]);reloadRef.current()
          notify(kept.length?'第 '+kept.join('、')+' 頁保留原有版本，詳情見翻譯進度。':'已更新 '+pending.length+' 頁。')
          return
        }
      }catch{if(ctrl.signal.aborted)return}
      timer=window.setTimeout(check,4000)
    }
    void check()
    return()=>{ctrl.abort();window.clearTimeout(timer)}
  },[pending,id,notify])
  return {selected,select,toggle,end,submitted,pending:!!pending.length,note,change}
}

export function CorrectionDialog({chapter,corrections,close}:{chapter:number;corrections:ReturnType<typeof useCorrections>;close:()=>void}){
  const {selected,note,change,select,submitted}=corrections
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const lock=useRef(false)
  if(!selected)return null
  const pages=[...selected].sort(([a],[b])=>a-b).map(([position,version])=>({position,version}))
  const send=async()=>{
    if(lock.current||!note.trim()||!pages.length)return
    lock.current=true;setBusy(true);setError('')
    try{
      const {jobs}=await api<{jobs:Task[]}>('/premium/chapters/'+chapter+'/corrections',{
        method:'POST',body:JSON.stringify({pages,instruction:note.trim()}),
      })
      submitted(jobs);close()
    }catch(e){setError(errorText(e));setBusy(false);lock.current=false}
  }
  return <Dialog title="AI 修圖" close={close} busy={busy} className="reader-correction">
    <div className="edit-picks" aria-label="已選頁面">
      {pages.map(p=><button key={p.position} disabled={busy} aria-label={'移除第 '+p.position+' 頁'} onClick={()=>{
        const next=new Map(selected);next.delete(p.position);select(next)
        if(!next.size)close()
      }}>第 {p.position} 頁<X aria-hidden="true"/></button>)}
    </div>
    <label>修正要求
      <textarea value={note} disabled={busy} onChange={e=>change(e.target.value)} maxLength={800} rows={4}
        placeholder="例如，將「王子」改為「王世子」，保留原來的字體。"/>
    </label>
    <p>每頁分開修圖及核對，按用量收費。未通過核對會保留原有版本。</p>
    {error&&<div className="notice" role="alert">{error}</div>}
    <div className="dialog-actions">
      <button className="secondary" disabled={busy} onClick={close}>返回選頁</button>
      <button className="primary" disabled={busy||!note.trim()} onClick={send}>{busy?<><LoaderCircle className="spin"/>送出中</>:'送出修圖'}</button>
    </div>
  </Dialog>
}
