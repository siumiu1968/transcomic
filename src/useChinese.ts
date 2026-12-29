import { useEffect, useState, type RefObject } from 'react'
import { api, ConnectionError, waitForRetry } from './api'

export interface Localizable {
  hid:string;title:string;originalTitle?:string;localizing?:boolean;sourceDigest?:string;synopsis?:string
}
interface Label extends Localizable {pending:boolean}
type Listener=(value:Label)=>void
const listeners=new Map<string,Set<Listener>>()
const waiting=new Set<string>()
const delivered=new Map<string,Label>()
const key=(id:string,details:boolean)=> (details?'d':'t')+id
let timer:number|undefined

async function load(ids:string[],details:boolean) {
  // A full book may replace a preview with the same id while a reply is in flight.
  const groups=new Map(ids.map(id=>[id,listeners.get(key(id,details))]))
  const current=(id:string)=>groups.get(id)?.size&&groups.get(id)===listeners.get(key(id,details))
  let failures=0
  try{
    for(let round=0;ids.length&&round<46;round++){
      if(round)await waitForRetry(Math.min(1300+round*180,3600))
      ids=ids.filter(current)
      if(!ids.length)return
      const result=await api<{items:Label[]}>('/catalogue/chinese',{
        method:'POST',body:JSON.stringify({ids,details,poll:round>0}),
      }).catch(async (error:unknown)=>{
        // The first POST may already have queued paid work. Only poll after a lost reply.
        if(!(error instanceof ConnectionError)||++failures>2)throw error
        const delay=(error.retryAt??0)-Date.now()
        if(delay>30_000)throw error
        if(delay>0)await waitForRetry(delay)
      })
      if(!result)continue
      const {items}=result
      for(const item of items)if(item.title&&current(item.hid)){
        const k=key(item.hid,details)
        const group=listeners.get(k)
        if(group){delivered.set(k,item);group.forEach(show=>show(item))}
      }
      ids=items.filter(item=>item.pending).map(item=>item.hid)
    }
  }catch{ /* Keep the original while the translation service is unavailable. */ }
}

function subscribe(id:string,details:boolean,show:Listener){
  const k=key(id,details)
  const group=listeners.get(k)??new Set<Listener>()
  if(!group.size){
    listeners.set(k,group)
    waiting.add(k)
    timer??=window.setTimeout(()=>{
      timer=undefined
      const titles=[]
      for(const item of waiting){
        if(item.startsWith('d'))void load([item.slice(1)],true)
        else titles.push(item.slice(1))
      }
      waiting.clear()
      for(let i=0;i<titles.length;i+=32)void load(titles.slice(i,i+32),false)
    },160)
  }
  group.add(show)
  const cached=delivered.get(k)
  if(cached)show(cached)
  return ()=>{
    group.delete(show)
    if(!group.size){listeners.delete(k);waiting.delete(k);delivered.delete(k)}
  }
}

// Only visible cards need live updates. Search pages also translate on the server.
export function useChinese<T extends Localizable|undefined>(item:T,ref?:RefObject<Element|null>,details=false):T {
  const [label,setLabel]=useState<Label>()
  const hid=item?.hid, title=item?.originalTitle, digest=item?.sourceDigest, active=item?.localizing
  useEffect(()=>{
    if(!hid||!active)return
    let off:(()=>void)|undefined
    const show=()=>{off??=subscribe(hid,details,setLabel)}
    const node=ref?.current
    if(!node||!('IntersectionObserver' in window)){
      show()
      return ()=>off?.()
    }
    const observer=new IntersectionObserver(([entry])=>{
      if(entry.isIntersecting&&entry.intersectionRatio>0){show();observer.disconnect()}
    },{threshold:0.01})
    observer.observe(node)
    return ()=>{observer.disconnect();off?.()}
  },[active,hid,title,digest,details,ref])
  if(!active||!item||!label||label.hid!==hid||label.originalTitle!==title)return item
  return {...item,title:label.title,...(details&&label.synopsis&&label.sourceDigest===digest&&{synopsis:label.synopsis})}
}
