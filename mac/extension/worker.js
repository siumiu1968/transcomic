import {checkTarget,extractPages,sameTarget} from './archive.js'

const home='https://aulama.org/transcomic/mac.html'
const origin='https://comix.li'
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms))
const invalid={error:'invalid'}
const valid=n=>Number.isSafeInteger(n)&&n>0&&n<=1000
let owner,opening
async function openControl(focus=false){
  if(opening)return opening
  opening=(async()=>{
    if(owner){
      if(focus)await activate(owner.sender.tab.id)
      return
    }
    const tab=await chrome.tabs.create({url:home,active:focus,pinned:true})
    await chrome.tabs.update(tab.id,{autoDiscardable:false})
  })().finally(()=>{opening=null})
  return opening
}
chrome.runtime.onInstalled.addListener(()=>void openControl())
chrome.runtime.onStartup.addListener(()=>setTimeout(()=>void openControl(),2500))
chrome.action.onClicked.addListener(()=>void openControl(true))
async function activate(id){
  const tab=await chrome.tabs.update(id,{active:true})
  await chrome.windows.update(tab.windowId,{focused:true})
}

// Build a fixed-origin navigation, never a generic proxy or an arbitrary URL.
function targetOf(task){
  if(task?.op==='cover'){
    if(typeof task.url!=='string'||!task.url.startsWith(origin+'/images/covers/'))return
    const path=task.url.slice(origin.length)
    if(!/^\/images\/covers\/[a-f0-9]{2}\/[a-f0-9]{2}\/[a-f0-9]{16,80}(?:@\d{2,4})?\.(?:jpe?g|webp|png|avif)$/i.test(path))return
    return {cover:true,path,key:path}
  }
  if(task?.op==='search'){
    if(!valid(task.page)||typeof task.query!=='string'||task.query.length>100||
       typeof task.path!=='string'||!/^\/browse\?[a-zA-Z0-9_%.+*=&~-]{1,2048}$/.test(task.path))return
    const params=new URLSearchParams(task.path.slice(8))
    if((params.get('q')??'')!==task.query.trim()||params.get('page')!==String(task.page))return
    return {path:task.path,key:task.path}
  }
  if(task?.op==='book'){
    if(typeof task.query!=='string'||!/^(?:\d{1,6}(?:\.\d{1,4})?)?$/.test(task.query))return
    const t={hid:task.hid,chapter:0,path:'/title/'+task.hid,page:task.page}
    if(checkTarget(t))return {...t,key:t.path+'?'+task.query}
  }
  if(task?.op!=='pages'&&task?.op!=='page')return
  const path=task.op==='pages'?task.chapter?.url:task.chapter
  const parts=typeof path==='string'&&/^\/title\/([a-z0-9]+)[^/]*\/(\d+)/.exec(path)
  if(!parts||(task.op==='page'?!valid(task.position):task.chapter.id!==Number(parts[2])))return
  const t={path,hid:parts[1],chapter:Number(parts[2])}
  if(checkTarget(t))return {...t,key:path}
}

function matches(url,t){
  if(t.cover)return url===origin+t.path
  if(t.hid)return sameTarget(url,t)
  try{
    const u=new URL(url)
    return u.origin===origin&&u.pathname==='/browse'&&!u.username&&!u.password
  }catch{return false}
}
// Start the read inside Chrome's callback while the temporary file is
// available. A missing snapshot must not invalidate nearby canvas pages.
function snapshot(tabId){
  return new Promise((resolve,reject)=>{
    chrome.pageCapture.saveAsMHTML({tabId},file=>{
      if(chrome.runtime.lastError||!file?.size){resolve('');return}
      if(file.size>256*1024*1024){reject(Error('size'));return}
      file.text().then(resolve,()=>resolve(''))
    })
  })
}
function owned(tab,slot){
  return !!tab&&tab.windowId===slot.windowId&&(slot.type!=='reader'||tab.active)
}
async function current(slot){
  const tab=await chrome.tabs.get(slot.id).catch(()=>null)
  return owned(tab,slot)&&matches(tab.url,slot.target)&&(!tab.pendingUrl||matches(tab.pendingUrl,slot.target))
}
async function release(slot){
  if(!slot)return
  clearTimeout(slot.timer)
  if(await current(slot))await chrome.tabs.remove(slot.id).catch(()=>{})
}

chrome.runtime.onConnect.addListener(port=>{
  const sender=port.sender
  if(port.name!=='mac-reader'||sender?.id!==chrome.runtime.id||sender.frameId!==0||
     sender.url!==home||!sender.tab?.id||sender.tab.incognito){port.disconnect();return}
  if(owner&&owner!==port){
    port.postMessage({kind:'duplicate'})
    return
  }
  owner=port
  const live=()=>owner===port
  const send=msg=>{if(live())port.postMessage(msg)}
  let blocked,completed=false,chain=Promise.resolve(),cooldown=0,pauseReason,coverUntil=0,dismissed
  function pause(slot,reason){
    if(slot.type==='cover'&&reason==='denied')coverUntil=Date.now()+300_000
    else {cooldown=Date.now()+300_000;pauseReason=reason}
    return {error:reason}
  }
  const tabs=new Map(),pages=new Map()
  const retire=slot=>{
    if(tabs.get(slot.type)===slot)tabs.delete(slot.type)
    return release(slot)
  }
  function idle(slot){
    clearTimeout(slot.timer)
    slot.timer=setTimeout(()=>{if(slot!==blocked)void retire(slot)},90_000)
  }
  port.onDisconnect.addListener(()=>{
    if(!live())return
    owner=null
    pages.clear()
    for(const slot of tabs.values())void retire(slot)
  })
  async function tabFor(target,task){
    const type=target.cover?'cover':target.chapter?'reader':target.hid?'title':'browse'
    const url=origin+target.path
    let slot=tabs.get(type)
    if(slot){
      clearTimeout(slot.timer)
      // During a chapter change Chrome still shows the previous URL until
      // navigation commits. Keep waiting in the same owned tab. Only message()
      // may read it, after the committed URL matches and pendingUrl has cleared.
      const tab=await chrome.tabs.get(slot.id).catch(()=>null)
      if(!owned(tab,slot)||!matches(tab.pendingUrl||tab.url,slot.target)){
        tabs.delete(type)
        if(type==='reader')dismissed=slot.target.key
        else if(type!=='cover'||tab)return
      }else if(slot.target.key===target.key){slot.task=task;return slot}
      else if(type==='reader'||type==='cover'){
        if(!live())return
        await chrome.tabs.update(slot.id,{url})
        slot.target=target
        slot.task=task
        return slot
      }else await retire(slot)
    }
    if(!live())return
    let tab
    if(type==='reader'){
      // Comix stops lazy loading in hidden tabs. Keep one selected reader in
      // its own unfocused window, without selecting anything in the user's.
      if(dismissed===target.key&&task.op==='page')return
      dismissed=undefined
      const popup=await chrome.windows.create({url,type:'popup',focused:false,width:480,height:760})
      tab=popup?.tabs?.[0]
      if(!tab?.id)return
    }else{
      // sender.tab is a snapshot from when the control port was opened.
      const control=await chrome.tabs.get(sender.tab.id).catch(()=>null)
      if(!live()||!control||control.incognito)return
      tab=await chrome.tabs.create({url,active:false,windowId:control.windowId})
    }
    slot={type,id:tab.id,windowId:tab.windowId,target,task}
    if(!live()){void release(slot);return}
    tabs.set(type,slot)
    return slot
  }
  async function message(slot,kind,task=slot.task){
    if(!live())return invalid
    const tab=await chrome.tabs.get(slot.id).catch(()=>null)
    if(!owned(tab,slot)||tab.pendingUrl&&!matches(tab.pendingUrl,slot.target))return invalid
    if(!tab.url||tab.url==='about:blank'||tab.pendingUrl)return tab.status==='complete'&&!tab.pendingUrl?invalid:{error:'loading'}
    if(!matches(tab.url,slot.target))return invalid
    return chrome.tabs.sendMessage(slot.id,{kind,task},{frameId:0}).catch(()=>({error:'loading'}))
  }
  // Only the first position may scroll. Inspect requested neighbours already
  // displayed in this chapter without moving the source out from under it.
  async function readPages(slot,id){
    const peers=[...pages.values()].filter(j=>j.id!==id&&j.expires>Date.now()&&
      j.task.chapter===slot.task.chapter).slice(0,3)
    const [first,...rest]=await Promise.all([message(slot,'read'),...peers.map(j=>message(slot,'peek',j.task))])
    const results=[first,...rest]
    const stop=results.find(r=>['denied','rate','verification'].includes(r?.error))
    if(stop)return stop
    if(!results.some(r=>r?.data))return first
    if(!live()||!await current(slot))return invalid
    const sources=[...new Set(results.map(r=>r?.data?.src).filter(Boolean))]
    // One local snapshot for all requested, fully rendered images. Neither
    // the archive nor an address is returned, and no off-site fetch is made.
    let captured=new Map()
    if(sources.length){
      // Chrome can report an image as decoded just before it appears in
      // the local snapshot. Recheck that tab without reloading it.
      const archive=await snapshot(slot.id)
      if(archive)captured=extractPages(archive,sources)
    }
    if(!live()||!await current(slot))return invalid
    const page=r=>{
      if(!r?.data)return r??invalid
      const image=r.data.image??captured.get(sources.indexOf(r.data.src))
      if(!image&&r.data.src)return {error:'snapshot'}
      return image&&image.length<=11184812?{image}:invalid
    }
    for(const [i,job] of peers.entries()){
      const result=page(rest[i])
      if(result.image&&job.expires>Date.now()&&pages.delete(job.id))send({kind:'reply',id:job.id,result})
    }
    return page(first)
  }
  async function verify(focus){
    const slot=blocked
    if(!slot)return {data:{pending:false,completed}}
    if(focus&&await current(slot))await activate(slot.id)
    const result=await message(slot,'probe')
    if(blocked!==slot)return {data:{pending:!!blocked,completed}}
    if(['verification','loading'].includes(result?.error))return {data:{pending:true}}
    blocked=null
    completed=result?.data===true
    if(completed){
      idle(slot)
      slot.verified=true
    }
    else void retire(slot)
    send({kind:'verify',pending:false})
    if(result?.error==='denied'||result?.error==='rate'){
      const error=pause(slot,result.error)
      if(result.error==='rate'||slot.type!=='cover')return error
    }
    return {data:{pending:false,completed}}
  }
  async function read(task,expires,id){
    if(!live())return invalid
    if(Date.now()>=expires)return {error:'timeout'}
    if(task?.op==='verification')return verify(task.focus===true)
    if(cooldown>Date.now())return {error:pauseReason}
    if(task?.op==='cover'&&coverUntil>Date.now())return {error:'denied'}
    if(blocked){
      const state=await verify(false)
      if(state.error)return state
      if(state.data.pending)return {error:'verification'}
      if(task.op==='cover'&&coverUntil>Date.now())return {error:'denied'}
    }
    const target=targetOf(task)
    if(!target)return invalid
    const slot=await tabFor(target,task)
    if(!slot)return invalid
    let missed=0
    try{
      while(live()&&Date.now()<expires){
        const result=task.op==='page'?await readPages(slot,id):await message(slot,'read')
        if(result?.error==='loading'){await wait(task.op==='page'?180:350);continue}
        if(!live()||!await current(slot))return invalid
        if(result?.error==='snapshot'&&missed<2){
          await wait(++missed===1?180:540)
          continue
        }
        if(result?.error==='verification'){
          blocked=slot;completed=false
          send({kind:'verify',pending:true})
          await activate(slot.id).catch(()=>{})
          return {error:'verification'}
        }
        if(result?.error==='denied'||result?.error==='rate')return pause(slot,result.error)
        return result?.data||result?.image?result:invalid
      }
      return {error:'timeout'}
    }finally{
      if(live()&&blocked!==slot){
        if(slot.type==='cover'&&slot.verified)await retire(slot)
        else idle(slot)
      }
    }
  }
  port.onMessage.addListener(msg=>{
    if(!live())return
    if(msg.kind==='focus'){if(blocked)void verify(true).catch(()=>{});return}
    if(msg.kind==='heartbeat'){if(blocked)void verify(false).catch(()=>{});return}
    if(msg.kind!=='job'||typeof msg.id!=='string')return
    const expires=Date.now()+Math.min(25_000,Math.max(0,msg.ttl))
    const isPage=msg.task?.op==='page'
    if(isPage){
      if(!targetOf(msg.task)||pages.has(msg.id)||pages.size>=8){send({kind:'reply',id:msg.id,result:invalid});return}
      pages.set(msg.id,{id:msg.id,task:msg.task,expires})
    }
    const work=async()=>{
      if(!live()||isPage&&!pages.has(msg.id))return
      let result
      try{result=await read(msg.task,expires,msg.id)}catch{result=invalid}
      if(isPage)pages.delete(msg.id)
      send({kind:'reply',id:msg.id,result})
    }
    if(msg.task?.op==='verification')void work()
    else chain=chain.then(work,work)
  })
  // Reloading the page alone can leave Chrome using the previous manifest.
  const covers=chrome.runtime.getManifest().content_scripts?.some(script=>
    script.matches.includes(origin+'/images/covers/*')&&script.js?.includes('reader.js'))
  send({kind:'ready',covers})
})
