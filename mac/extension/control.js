;(()=>{
  if(window!==top||location.href!=='https://aulama.org/transcomic/mac.html')return
  const state=document.getElementById('state'),detail=document.getElementById('detail')
  const toggle=document.getElementById('toggle'),focus=document.getElementById('focus')
  if(!state||!detail||!toggle||!focus||document.title!=='Mac 轉接 · TransComic')return
  const base='/transcomic/api/mac/'
  const active='這部 Mac 正在處理同一帳戶的 Comix 搜尋、封面、目錄和漫畫頁。關閉分頁即可停止轉接。'
  const legacy='封面尚未轉接。請在 Chrome 的擴充功能頁面重新載入「TransComic · Mac 轉接」。'
  const device=crypto.randomUUID()
  // The worker port can outlive an HTTP connection. Only accept one reply
  // per ID dispatched on the current, authenticated connection.
  const dispatched=new Map()
  let port,scope,controller,timer,heartbeat,paused=false,waiting=false,retries=0,paired=false,covers=false
  const show=(key,label,text)=>{
    state.dataset.state=key
    if(state.textContent!==label)state.textContent=label
    detail.textContent=text
    focus.hidden=!waiting
    toggle.hidden=false
    toggle.textContent=paused?'繼續轉接':'暫停轉接'
  }
  const display=()=>waiting?show('verify','等待驗證','請在這部 Mac 的 Comix 分頁完成驗證，然後返回閱讀。'):
    show('online','已連線',covers?active:legacy)
  const headers=()=>({'X-Transcomic-Scope':scope,'X-Transcomic-Device':device})
  const stop=(notify=true,keepPort=false)=>{
    dispatched.clear()
    controller?.abort()
    controller=null
    clearTimeout(timer)
    clearInterval(heartbeat)
    if(port&&!keepPort){const p=port;port=null;p.disconnect()}
    if(notify&&paired&&scope)void fetch(base+'disconnect',{method:'POST',headers:headers(),keepalive:true,redirect:'error'}).catch(()=>{})
    paired=false
    if(!keepPort)waiting=false
  }
  const pause=message=>{
    paused=true
    stop()
    show('off','已暫停',message)
  }
  const reconnect=()=>{
    if(paused)return
    // Keep the owner and its chapter tab while the HTTP connection recovers.
    stop(false,true)
    show('off','正在重新連線','請保持 Chrome 開啟。連線恢復後會自動繼續。')
    timer=setTimeout(start,Math.min(15_000,1000*2**Math.min(retries++,4)))
  }
  async function request(action,signal,body,timeout=24_000){
    const response=await fetch(base+action,{
      method:action==='status'?'GET':'POST',
      headers:{...(scope?headers():{}),...(action==='poll'?{'X-Transcomic-Batch':'1'}:{}),
        ...(action==='poll'&&covers?{'X-Transcomic-Covers':'1'}:{}),
        ...(body?{'Content-Type':body instanceof Uint8Array?'application/octet-stream':'application/json'}:{})},
      credentials:'same-origin',redirect:'manual',cache:'no-store',body,
      signal:AbortSignal.any([signal,AbortSignal.timeout(timeout)])
    })
    if(signal.aborted)throw Error('已停止')
    if(response.status===409&&action==='poll'&&response.headers.get('X-Transcomic-Scope')===scope){
      // A tab reloaded before its final disconnect reached the server. Wait
      // for the previous lease to end instead of kicking off an active Mac.
      throw Error('正在等待原有連線結束')
    }
    if([401,403,409].includes(response.status)||response.type==='opaqueredirect'){
      pause(response.status===409?'帳戶已變更或另一部 Mac 正在轉接，請先檢查登入帳戶。':'請在 Chrome 登入原來的 TransComic 管理員帳戶，再繼續轉接。')
      throw Error('未連線')
    }
    if(!response.ok&&!(action.startsWith('reply/')&&response.status===410))throw Error('未收到回應')
    return response
  }
  async function postReply(msg,signal,uploadUntil){
    const data=msg.result
    const body=data?.image?(Uint8Array.fromBase64?.(data.image)??Uint8Array.from(atob(data.image),ch=>ch.charCodeAt(0))):JSON.stringify(data)
    const remaining=Math.min(data?.image?45_000:24_000,uploadUntil===undefined?24_000:uploadUntil-Date.now())
    if(remaining>0)await request('reply/'+msg.id,signal,body,remaining)
  }
  async function poll(signal){
    while(!signal.aborted){
      const res=await request('poll',signal)
      const job=await res.json()
      if(signal.aborted)return
      if(!paired){paired=true;retries=0;display()}
      if(job.id){
        const {others,...first}=job
        const now=Date.now()
        for(const [id,entry] of dispatched)if(entry.expires<=now)dispatched.delete(id)
        for(const item of [first,...(others??[]).slice(0,3)]){
          const uploadUntil=item.task?.op==='page'&&Number.isSafeInteger(item.uploadTtl)
            ?now+Math.min(45_000,Math.max(0,item.uploadTtl)):undefined
          dispatched.set(item.id,{expires:uploadUntil??now+45_000,uploadUntil})
          port.postMessage({...item,kind:'job'})
        }
      }
      else port.postMessage({kind:'heartbeat'})
    }
  }
  async function start(){
    stop(false,true)
    if(paused)return
    controller=new AbortController()
    const signal=controller.signal
    const failed=()=>{if(!signal.aborted)reconnect()}
    show('wait','正在連線','正在確認 TransComic 帳戶。')
    try{
      if(!port){
        covers=false
        const channel=port=chrome.runtime.connect({name:'mac-reader'})
        const ready=new Promise(resolve=>{
          channel.onDisconnect.addListener(()=>{
            if(port!==channel)return
            port=null
            waiting=false
            resolve(false)
            if(!controller?.signal.aborted)reconnect()
          })
          channel.onMessage.addListener(msg=>{
            if(port!==channel)return
            if(msg.kind==='duplicate'){
              pause('另一個分頁正在轉接。')
              resolve(false)
              return
            }
            if(msg.kind==='ready'){covers=msg.covers===true;resolve(true);return}
            // The owned tab can finish verification while the HTTP poll is
            // reconnecting. Keep its state without reporting a connection yet.
            if(msg.kind==='verify'){
              waiting=msg.pending===true
              if(paired)display()
              else focus.hidden=!waiting
              return
            }
            const connection=controller?.signal
            if(!connection||connection.aborted||!paired||msg.kind!=='reply')return
            const entry=dispatched.get(msg.id)
            if(!entry)return
            dispatched.delete(msg.id)
            if(entry.expires<=Date.now())return
            // An individual upload can fail after the server has received
            // it. Never replay it or abort sibling uploads. request() still
            // stops the entire connection on an account or permission error.
            void postReply(msg,connection,entry.uploadUntil).catch(()=>{})
          })
        })
        if(!await ready||signal.aborted)return
      }
      const res=await request('status',signal)
      const id=res.headers.get('X-Transcomic-Scope')
      if(!/^[a-f0-9]{64}$/.test(id)||!(await res.json()).available)throw Error('目前無法轉接')
      const stored=await chrome.storage.local.get('account')
      if(signal.aborted)return
      if(stored.account&&stored.account!==id){pause('這部 Mac 已配對其他帳戶。請登入原來的帳戶。');return}
      if(!stored.account)await chrome.storage.local.set({account:id})
      if(signal.aborted)return
      scope=id
      heartbeat=setInterval(()=>port?.postMessage({kind:'heartbeat'}),15_000)
      void poll(signal).catch(failed)
    }catch{failed()}
  }
  focus.onclick=event=>{if(event.isTrusted)port?.postMessage({kind:'focus'})}
  toggle.onclick=async event=>{
    if(!event.isTrusted)return
    if(paused){paused=false;await chrome.storage.local.set({paused:false});void start()}
    else {pause('已停止在這部 Mac 讀取新內容。');await chrome.storage.local.set({paused:true})}
  }
  window.addEventListener('pagehide',()=>stop())
  window.addEventListener('pageshow',e=>{if(e.persisted&&!paused)void start()})
  window.addEventListener('online',()=>{if(!paused&&!paired)void start()})
  chrome.storage.local.get('paused').then(value=>{
    if(value.paused)pause('已停止在這部 Mac 讀取新內容。')
    else void start()
  })
})()
