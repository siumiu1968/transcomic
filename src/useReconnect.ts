import { useEffect, useEffectEvent } from 'react'

// Android can resume on a different network without emitting an online event.
export function useReconnect(failed:boolean, retry:()=>void, visible=false) {
  const restart=useEffectEvent(()=>{if(failed&&!document.hidden&&navigator.onLine!==false)retry()})
  useEffect(()=>{if(visible)restart()},[visible])
  useEffect(()=>{
    if(!failed)return
    const resume=()=>restart()
    window.addEventListener('online',resume)
    document.addEventListener('visibilitychange',resume)
    return()=>{
      window.removeEventListener('online',resume)
      document.removeEventListener('visibilitychange',resume)
    }
  },[failed])
}
