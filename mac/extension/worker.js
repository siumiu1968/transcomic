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
  if(t.hid)return sameTarget(url,t)
  try{
    const u=new URL(url)
    return u.origin===origin&&u.pathname==='/browse'&&!u.username&&!u.password
  }catch{return false}
}
async function current(slot){
  const tab=await chrome.tabs.get(slot.id).catch(()=>null)
  return !!tab&&matches(tab.url,slot.target)&&(!tab.pendingUrl||matches(tab.pendingUrl,slot.target))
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
  let blocked,completed=false,chain=Promise.resolve(),cooldown=0
  const tabs=new Map()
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
    for(const slot of tabs.values())void retire(slot)
  })
  async function tabFor(target,task){
    const type=target.chapter?'reader':target.hid?'title':'browse'
    let slot=tabs.get(type)
    if(slot){
      clearTimeout(slot.timer)
      if(!await current(slot)){tabs.delete(type);return}
      if(slot.target.key===target.key){slot.task=task;return slot}
      await retire(slot)
    }
    if(!live())return
    const tab=await chrome.tabs.create({url:origin+target.path,active:false,windowId:sender.tab.windowId})
    slot={type,id:tab.id,target,task}
    if(!live()){void release(slot);return}
    tabs.set(type,slot)
    return slot
  }
  async function message(slot,kind){
    if(!live())return invalid
    const tab=await chrome.tabs.get(slot.id).catch(()=>null)
    if(!tab||tab.pendingUrl&&!matches(tab.pendingUrl,slot.target))return invalid
    if(!tab.url||tab.url==='about:blank'||tab.pendingUrl)return tab.status==='complete'&&!tab.pendingUrl?invalid:{error:'loading'}
    if(!matches(tab.url,slot.target))return invalid
    return chrome.tabs.sendMessage(slot.id,{kind,task:slot.task},{frameId:0}).catch(()=>({error:'loading'}))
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
    if(completed)idle(slot)
    else void retire(slot)
    send({kind:'verify',pending:false})
    if(result?.error==='denied'||result?.error==='rate'){cooldown=Date.now()+300_000;return result}
    return {data:{pending:false,completed}}
  }
  async function read(task,expires){
    if(!live()||Date.now()>=expires)return invalid
    if(task?.op==='verification')return verify(task.focus===true)
    if(cooldown>Date.now())return {error:'denied'}
    if(blocked){
      const state=await verify(false)
      if(state.error)return state
      if(state.data.pending)return {error:'verification'}
    }
    const target=targetOf(task)
    if(!target)return invalid
    const slot=await tabFor(target,task)
    if(!slot)return invalid
    try{
      while(live()&&Date.now()<expires){
        const result=await message(slot,'read')
        if(result?.error==='loading'){await wait(350);continue}
        if(!live()||!await current(slot))return invalid
        if(result?.error==='verification'){
          blocked=slot;completed=false
          send({kind:'verify',pending:true})
          await activate(slot.id).catch(()=>{})
          return {error:'verification'}
        }
        if(result?.error==='denied'||result?.error==='rate'){cooldown=Date.now()+300_000;return result}
        if(!result?.data)return invalid
        if(task.op!=='page')return result
        // The archive and all resource addresses stay on this Mac.
        let image=result.data.image
        if(result.data.src){
          const archive=await chrome.pageCapture.saveAsMHTML({tabId:slot.id})
          if(!archive||archive.size>256*1024*1024)return invalid
          image=extractPages(await archive.text(),[result.data.src]).get(0)
        }
        if(!live()||!image||image.length>11184812||!await current(slot))return invalid
        return {image}
      }
      return {error:'timeout'}
    }finally{
      if(live()&&blocked!==slot)idle(slot)
    }
  }
  port.onMessage.addListener(msg=>{
    if(!live())return
    if(msg.kind==='focus'){if(blocked)void verify(true).catch(()=>{});return}
    if(msg.kind==='heartbeat'){if(blocked)void verify(false).catch(()=>{});return}
    if(msg.kind!=='job'||typeof msg.id!=='string')return
    const expires=Date.now()+Math.min(25_000,Math.max(0,msg.ttl))
    const work=async()=>{
      let result
      try{result=await read(msg.task,expires)}catch{result=invalid}
      send({kind:'reply',id:msg.id,result})
    }
    if(msg.task?.op==='verification')void work()
    else chain=chain.then(work,work)
  })
  send({kind:'ready'})
})
