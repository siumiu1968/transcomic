import { AccessCheckError, api, ConnectionError, retryDeadline, sourceImage, temporaryResponse, waitForRetry } from './api'

// Leave room on the shared source connection for searches and chapter requests.
const limit = 6
const waiting = new Set<() => void>()
let active = 0

export function queueCover(signal: AbortSignal, load: () => Promise<void>) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted()
    const cancel = () => { waiting.delete(start); reject(signal.reason) }
    const start = () => {
      waiting.delete(start)
      signal.removeEventListener('abort', cancel)
      active++
      void Promise.resolve().then(() => {
        signal.throwIfAborted()
        return load()
      }).then(resolve, reject).finally(() => {
        active--
        waiting.values().next().value?.()
      })
    }
    if (active < limit) start()
    else {
      waiting.add(start)
      signal.addEventListener('abort', cancel, { once: true })
    }
  })
}

export function coverSources(primary?: string, alternate?: string) {
  return [...new Set([sourceImage(primary), sourceImage(alternate)].filter(Boolean))]
}

class MissingCover extends Error {}
class MacVerification extends AccessCheckError {}

// Share one check across the visible covers. It reads the existing Mac tab
// without focusing it, opening a new one or requesting the refused URL.
async function waitForMac(signal:AbortSignal) {
  for(let i=0;i<180;i++){
    await waitForRetry(3000,signal)
    const state=await api<{pending:boolean;completed?:boolean;mac?:boolean}>('/comix/verification',{
      method:'POST',body:JSON.stringify({focus:false}),signal,
    })
    if(state.mac!==true)break
    if(state.pending===true)continue
    if(state.pending===false&&state.completed===true)return
    break
  }
  throw new AccessCheckError()
}
let verification:{controller:AbortController;done:Promise<void>;count:number}|undefined
function resumeCovers(signal:AbortSignal) {
  signal.throwIfAborted()
  if(!verification){
    const controller=new AbortController()
    verification={controller,done:waitForMac(controller.signal),count:0}
  }
  const check=verification
  check.count++
  return new Promise<void>((resolve,reject)=>{
    const cancel=()=>reject(signal.reason)
    signal.addEventListener('abort',cancel,{once:true})
    const settle=()=>signal.removeEventListener('abort',cancel)
    check.done.then(()=>{settle();resolve()},()=>{settle();reject(new AccessCheckError())})
  }).finally(()=>{
    if(--check.count===0){
      check.controller.abort()
      if(verification===check)verification=undefined
    }
  })
}

// A plain img.onerror cannot distinguish an outage from a refused request.
// Only fetch local proxy URLs produced by coverSources. Never follow a login.
export async function readCover(url:string,signal:AbortSignal) {
  if(!url.startsWith('/transcomic/api/source-image?url='))throw new MissingCover()
  signal.throwIfAborted()
  const request=new AbortController()
  const abort=()=>request.abort()
  const timer=setTimeout(abort,15_000)
  signal.addEventListener('abort',abort,{once:true})
  try{
    const response=await fetch(url,{signal:request.signal,redirect:'manual',credentials:'same-origin'})
    if(response.type==='opaqueredirect'||response.headers.get('cf-mitigated')==='challenge')throw new AccessCheckError()
    if(!response.ok){
      if(response.status===404)throw new MissingCover()
      const until=retryDeadline(response.headers.get('Retry-After'))
      if(!temporaryResponse(response.status,until))throw new AccessCheckError()
      if(response.status===503&&!until&&response.headers.get('X-Transcomic-Verification')==='mac')throw new MacVerification()
      // The proxy can also report upstream denials inside a 503 response.
      const detail=await response.json().catch(()=>null)
      if(/403|拒絕|驗證|已暫停|權限/.test(detail?.error??''))throw new AccessCheckError()
      throw new ConnectionError(undefined,until)
    }
    if(!/^image\/(webp|png|jpeg)(;|$)/i.test(response.headers.get('content-type')??''))throw new AccessCheckError()
    return await response.blob()
  }catch(e){
    signal.throwIfAborted()
    if(request.signal.aborted)throw new ConnectionError(undefined,0)
    if(e instanceof TypeError)throw new ConnectionError()
    throw e
  }finally{
    clearTimeout(timer)
    signal.removeEventListener('abort',abort)
  }
}

// Only a broken image warrants a cache verification. A network timeout or
// rate limit must not start a second request for another size.
export async function drawCover(img:HTMLImageElement,src:string,signal:AbortSignal){
  for(const suffix of ['', '&retry='+Date.now()]){
    const blob=await readCover(src+suffix,signal)
    signal.throwIfAborted()
    const url=URL.createObjectURL(blob)
    try{
      await loadImage(img,url,signal,8000)
      return url
    }catch{
      URL.revokeObjectURL(url)
      signal.throwIfAborted()
    }
  }
  throw new MissingCover()
}

export async function loadCover(sources: string[], signal: AbortSignal, draw: (url: string) => Promise<void>) {
  if (!sources.length) throw new Error('未有封面')
  let resumed=false
  for(const [index,url] of sources.entries()){
    for(let attempt=0;attempt<2;attempt++){
      if(attempt)await waitForRetry(350+Math.random()*120,signal)
      try {
        await queueCover(signal, () => draw(url))
        return
      } catch (error) {
        signal.throwIfAborted()
        if(error instanceof MacVerification&&!resumed){
          resumed=true
          await resumeCovers(signal)
          attempt--
          continue
        }
        if(error instanceof AccessCheckError || (error instanceof ConnectionError && error.retryAt!==undefined))throw error
        if(error instanceof MissingCover||attempt){
          if(index===sources.length-1)throw error
          break
        }
      }
    }
  }
}

export function loadImage(img: HTMLImageElement, src: string, signal: AbortSignal, timeoutMs=15_000) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted()
    const finish = (ok: boolean) => {
      clearTimeout(timeout)
      signal.removeEventListener('abort', fail)
      img.onload = img.onerror = null
      if (ok) resolve()
      else {
        img.removeAttribute('src')
        reject(new Error('圖片暫時無法載入'))
      }
    }
    const fail = () => finish(false)
    const timeout = setTimeout(fail, timeoutMs)
    signal.addEventListener('abort', fail, { once: true })
    img.onload = () => finish(img.naturalWidth > 0)
    img.onerror = fail
    img.src = src
  })
}
