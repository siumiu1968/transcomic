import { useEffect, useLayoutEffect, useRef } from 'react'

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
    document.addEventListener('visibilitychange',resume)
    return()=>{
      window.removeEventListener('online',resume)
      document.removeEventListener('visibilitychange',resume)
    }
  },[failed])
}
