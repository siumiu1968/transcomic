import { useEffect, useLayoutEffect, useRef } from 'react'
import { ConnectionError, recoveryDelay } from './api'

// A poll starts its next interval after the previous read has settled.
// Only call this with reads. Returning false ends the watch.
export function watchRead(read:(signal:AbortSignal)=>Promise<boolean>,interval:number,failed?:(e:unknown)=>void,onResume=false){
  const controller=new AbortController()
  const {signal}=controller
  let loading=false,timer=0,failures=0,deadline=0
  const schedule=(ms:number)=>{
    clearTimeout(timer)
    if(!signal.aborted&&!document.hidden)timer=window.setTimeout(run,Math.min(ms,2_147_483_647))
  }
  const run=async()=>{
    if(loading||signal.aborted||document.hidden)return
    if(navigator.onLine===false){schedule(8000);return}
    if(deadline>Date.now()){schedule(deadline-Date.now());return}
    clearTimeout(timer)
    loading=true
    try{
      const more=await read(signal)
      failures=deadline=0
      if(more)schedule(interval)
      else controller.abort()
    }catch(e){
      if(signal.aborted)return
      failed?.(e)
      if(!(e instanceof ConnectionError)){controller.abort();return}
      deadline=e.retryAt??0
      schedule(Math.max(deadline-Date.now(),recoveryDelay(failures++)))
    }finally{loading=false}
  }
  window.addEventListener('online',run,{signal})
  document.addEventListener('visibilitychange',run,{signal})
  // Some WebViews remain "visible" while a Custom Tab covers the reader.
  if(onResume)window.addEventListener('transcomic:resume',run,{signal})
  void run()
  return ()=>{controller.abort();clearTimeout(timer)}
}

// One timer per failed read. A new failure advances the delay, even if the
// intermediate loading view removed the error. Success clears the budget.
export function useAutoRecover(error:unknown, retry:()=>void, busy:boolean, active=true){
  const latest=useRef(retry)
  const attempts=useRef(0)
  useLayoutEffect(()=>{latest.current=retry},[retry])
  useEffect(()=>{
    if(busy)return
    if(!(error instanceof ConnectionError)){attempts.current=0;return}
    if(!active)return
    let timer=0,sent=false
    const resume=()=>{
      clearTimeout(timer)
      if(sent||document.hidden)return
      // WebView may update onLine without delivering another event.
      if(navigator.onLine===false){timer=window.setTimeout(resume,8000);return}
      const remaining=(error.retryAt??0)-Date.now()
      if(remaining>0){
        timer=window.setTimeout(resume,Math.min(remaining,2_147_483_647))
        return
      }
      sent=true
      attempts.current++
      latest.current()
    }
    if(!document.hidden)timer=window.setTimeout(resume,recoveryDelay(attempts.current))
    window.addEventListener('online',resume)
    document.addEventListener('visibilitychange',resume)
    return()=>{
      sent=true
      clearTimeout(timer)
      window.removeEventListener('online',resume)
      document.removeEventListener('visibilitychange',resume)
    }
  },[error,busy,active])
}

// Android can resume on a different network without emitting an online event.
export function useReconnect(failed:boolean, retry:()=>void, visible=false) {
  // A memoized page can fail in the background and later become visible.
  // Keep the latest committed handler without retrying on every error render.
  const restart=useRef<()=>void>(()=>{})
  useLayoutEffect(()=>{
    restart.current=()=>{if(failed&&!document.hidden&&navigator.onLine!==false)retry()}
  },[failed,retry])
  useEffect(()=>{if(visible)restart.current()},[visible])
  useEffect(()=>{
    if(!failed)return
    const resume=()=>restart.current()
    window.addEventListener('online',resume)
    window.addEventListener('transcomic:resume',resume)
    document.addEventListener('visibilitychange',resume)
    return()=>{
      window.removeEventListener('online',resume)
      window.removeEventListener('transcomic:resume',resume)
      document.removeEventListener('visibilitychange',resume)
    }
  },[failed])
}
