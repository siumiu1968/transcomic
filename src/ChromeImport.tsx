import { useEffect, useRef, useState } from 'react'
import { ExternalLink, LoaderCircle } from 'lucide-react'
import { api, errorText } from './api'
import type { Book } from './types'

interface Props {
  message:string
  retry:()=>void
  waiting?:boolean
  chapter?:number
  hid?:string
  page?:number
  query?:string
  onBook?:(book:Book)=>void
}
type Source = {hid:string;source:string}
type Task = {id:string;ctrl:AbortController;token?:string;count?:number;received:number}

export function ChromeImport({message,retry,waiting,chapter=0,hid,page=1,query='',onBook}:Props){
  const [source,setSource]=useState<Source>()
  const [connected,setConnected]=useState(document.documentElement.dataset.transcomicChrome==='1')
  const [error,setError]=useState('')
  const [progress,setProgress]=useState('')
  const task=useRef<Task|null>(null)
  const finish=useRef(()=>{})
  const path=chapter?source?.source:hid?'/title/'+hid:undefined
  const target=chapter?source?.hid:hid
  const done=useRef({retry,onBook})
  useEffect(()=>{done.current={retry,onBook}},[retry,onBook])
  useEffect(()=>{
    const ready=()=>setConnected(document.documentElement.dataset.transcomicChrome==='1')
    const observer=new MutationObserver(ready)
    observer.observe(document.documentElement,{attributes:true,attributeFilter:['data-transcomic-chrome']})
    ready()
    const ctrl=new AbortController()
    if(chapter)void api<Source>('/chrome/chapters/'+chapter,{signal:ctrl.signal}).then(s=>{
      if(!ctrl.signal.aborted)setSource(s)
    }).catch(()=>{})
    return ()=>{ctrl.abort();observer.disconnect()}
  },[chapter])
  useEffect(()=>{
    if(!target||!path||!connected)return
    const reply=(id:string,ack?:string)=>window.postMessage({transcomic:'reply',id,ack,cancel:!ack},location.origin)
    const stop=(reason='')=>{
      const t=task.current
      task.current=null
      if(t){
        t.ctrl.abort()
        reply(t.id)
        if(t.token)void api('/chrome/incoming/'+t.token,{method:'DELETE'}).catch(()=>{})
      }
      setProgress('')
      setError(reason)
    }
    finish.current=stop
    const receive=async(e:MessageEvent)=>{
      const m=e.data
      if(e.origin!==location.origin||e.source!==window||m?.transcomic!=='import'||typeof m.id!=='string')return
      if(m.kind==='start'&&m.path===path&&m.hid===target&&m.chapter===chapter&&m.page===page&&!task.current){
        setProgress('請在 Comix 開啟'+(chapter?'這一話':'目錄')+'，如有提示請完成驗證。')
        setError('')
        task.current={id:m.id,ctrl:new AbortController(),received:0}
        return
      }
      const t=task.current
      if(!t||t.id!==m.id)return
      const {signal}=t.ctrl
      try{
        if(m.kind==='error'){stop(String(m.message).slice(0,100));return}
        if(m.kind==='end')return
        if(typeof m.ack!=='string')throw Error('匯入資料不完整。')
        if(m.kind==='catalogue'&&!chapter&&m.page===page+t.received){
          const lastPage=Math.ceil(m.total/20)
          setProgress('正在匯入目錄 '+m.page+' / '+lastPage+' 頁')
          const {book}=await api<{book:Book}>('/chrome/books/'+target+'?'+query,{method:'POST',signal,
            body:JSON.stringify({page:m.page,total:m.total,links:m.links,title:m.title,first:m.first})})
          signal.throwIfAborted()
          reply(t.id,m.ack)
          t.received++
          if(m.page<lastPage)return
          task.current=null
          setProgress('')
          done.current.onBook?.(book)
          return
        }
        if(m.kind==='sizes'&&chapter&&!t.token&&Array.isArray(m.sizes)){
          const {token}=await api<{token:string}>('/chrome/chapters/'+chapter,{method:'POST',signal,
            body:JSON.stringify({path,sizes:m.sizes})})
          signal.throwIfAborted()
          t.token=token
          t.count=m.sizes.length
          setProgress('正在匯入 0 / '+t.count+' 頁')
        }else if(m.kind==='page'&&chapter&&t.token&&m.position===t.received+1&&typeof m.image==='string'&&m.image.length<=11184812){
          const binary=atob(m.image)
          const bytes=new Uint8Array(binary.length)
          for(let i=0;i<bytes.length;i++)bytes[i]=binary.charCodeAt(i)
          const receipt=await api<{received:number;complete:boolean}>('/chrome/incoming/'+t.token+'/'+m.position,{
            method:'PUT',signal,headers:{'Content-Type':'application/octet-stream'},body:bytes})
          signal.throwIfAborted()
          if(receipt.received!==m.position||receipt.complete!==(m.position===t.count))throw Error('匯入頁碼不符。')
          t.received=receipt.received
          if(receipt.complete){
            reply(t.id,m.ack)
            task.current=null
            setProgress('')
            done.current.retry()
            return
          }
          setProgress('正在匯入 '+t.received+' / '+t.count+' 頁')
        }else throw Error('匯入頁碼不符。')
        reply(t.id,m.ack)
      }catch(err){if(!signal.aborted)stop(errorText(err))}
    }
    window.addEventListener('message',receive)
    return ()=>{window.removeEventListener('message',receive);if(task.current)stop()}
  },[chapter,target,path,page,query,connected])
  const reason=chapter&&/驗證/.test(message)?'Comix 要求在原站確認存取權限。':message
  if(!message&&(!connected||!path))return null
  return <div className={message||progress||error?'notice verify-comix':'chrome-entry'} role="status">
    {(progress||error||reason)&&<span>{progress||error||reason}</span>}
    <div className="import-actions">
      {progress?<button type="button" className="secondary" onClick={()=>finish.current()}><LoaderCircle className="spin"/>取消匯入</button>:<>
        {path&&(connected?<button type="button" className="secondary" data-comix-hid={target} data-comix-path={path}
          data-comix-page={page} data-comix-chapter={chapter} onClick={()=>setError('')}>
          {chapter?'從 Chrome 匯入這一話':message?'從 Chrome 匯入目錄':'匯入目錄'}<ExternalLink/>
        </button>:<>
          <a className="secondary" target="_blank" rel="noreferrer" href={'https://comix.li'+path}>開啟 Comix<ExternalLink/></a>
          <a className="quiet" target="_blank" rel="noreferrer" href="https://github.com/siumiu1968/transcomic#chrome-import">安裝 Chrome 擴充功能</a>
        </>)}
        {message&&!waiting&&<button type="button" className="quiet" onClick={retry}>重試</button>}
      </>}
    </div>
  </div>
}
