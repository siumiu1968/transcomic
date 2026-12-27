import { checkTarget, extractPages, sameTarget } from './archive.js'

// Match only rendered /hi/ resources in the selected tab's archive.
// This is not a list of destinations the server may request.
const pageImage=/^https:\/\/(?:(?:lov|wyr)\.[a-z0-9-]+\.site|(?:rxn|1xx)\.(?:[a-z0-9-]+\.site|kkplayer\.wtf))\/hi\/[A-Za-z0-9_%-]+(?:\?[^\s#]*)?$/

// No external messages, cookies, proxy, persistent storage or network requests.
// Bind an import to a user-created request, a single new tab and a single chapter.
function bridge(port,request) {
  const sender=port.sender
  const home=sender.tab.id
  let tabId, closed=false, waiting, position=0, count=0, cataloguePage=request.page, total
  const stop=async(success,message)=>{
    if(closed)return
    closed=true
    clearTimeout(timer)
    chrome.tabs.onRemoved.removeListener(removed)
    chrome.tabs.onUpdated.removeListener(changed)
    chrome.runtime.onMessage.removeListener(receive)
    waiting?.reject(new Error('已取消。'))
    if(success)port.postMessage({kind:'end'})
    else if(message)port.postMessage({kind:'error',message})
    if(tabId){
      const tab=await chrome.tabs.get(tabId).catch(()=>null)
      if(tab&&sameTarget(tab.url,request)){
        if(tab.active)await chrome.tabs.update(home,{active:true}).catch(()=>{})
        if(success)await chrome.tabs.remove(tabId).catch(()=>{})
      }
    }
  }
  const changed=(id,change)=>{
    if(id===tabId&&change.url&&!sameTarget(change.url,request))void stop(false,'Comix 已切換頁面，匯入已停止。')
  }
  const removed=id=>{if(id===tabId)void stop(false,'已關閉 Comix 分頁。')}
  const timer=setTimeout(()=>void stop(false,'匯入已逾時，請重新開始。'),15*60_000)
  port.onDisconnect.addListener(()=>void stop(false))
  port.onMessage.addListener(msg=>{
    if(waiting&&msg.ack===waiting.id){const ack=waiting;waiting=null;ack.resolve()}
  })
  const deliver=payload=>new Promise((resolve,reject)=>{
    if(closed||waiting)return reject(Error('匯入已中斷。'))
    const id=crypto.randomUUID()
    waiting={id,resolve,reject}
    port.postMessage({...payload,ack:id})
  })
  const process=async(msg)=>{
    if(msg.kind==='ready')return {page:cataloguePage,chapter:request.chapter}
    if(msg.kind==='waiting')return {ok:true}
    if(msg.kind==='error'){void stop(false,'Comix 頁面未能完整載入，請確認原站顯示正常。');return}
    if(msg.kind==='catalogue'&&!request.chapter&&msg.page===cataloguePage){
      total??=msg.total
      if(total!==msg.total||!Number.isSafeInteger(total)||total<1||total>20_000||
        !Array.isArray(msg.links)||msg.links.length!==Math.min(20,total-(cataloguePage-1)*20))throw Error('目錄頁碼不符。')
      // The only data sent back are public chapter links, the title and the indices.
      await deliver({kind:'catalogue',page:msg.page,links:msg.links,total:msg.total,title:msg.title,first:msg.first})
      cataloguePage++
      if(cataloguePage>Math.ceil(total/20))await stop(true)
      return {ok:true}
    }
    if(!request.chapter)throw Error('目錄不符。')
    if(msg.kind==='sizes'&&!count&&Array.isArray(msg.sizes)&&msg.sizes.length<=1000&&msg.sizes.length){
      count=msg.sizes.length
      await deliver({kind:'sizes',sizes:msg.sizes})
      return {ok:true}
    }
    if(msg.kind!=='images'||msg.start!==position+1||!Array.isArray(msg.images)||!msg.images.length||
      msg.images.length>12||position+msg.images.length>count||
      msg.images.some(src=>typeof src!=='string'||src.length>4096||!pageImage.test(src)))
      throw Error('找不到相符的漫畫圖片。')
    const active=await chrome.tabs.get(tabId)
    if(closed||!sameTarget(active.url,request))throw Error('Comix 已切換章節。')
    const archive=await chrome.pageCapture.saveAsMHTML({tabId})
    if(!archive||archive.size>256*1024*1024)throw Error('Chrome 未能完整儲存這一話。')
    const images=extractPages(await archive.text(),msg.images)
    if(closed||!sameTarget((await chrome.tabs.get(tabId)).url,request))throw Error('Comix 已切換章節。')
    if(images.size!==msg.images.length){
      if(msg.images.length>1)return {smaller:true}
      throw Error('第 '+(position+1)+' 頁未能儲存，請確認圖片已在原站顯示。')
    }
    for(let i=0;i<msg.images.length;i++){
      await deliver({kind:'page',position:position+1,image:images.get(i)})
      position++
    }
    if(position===count)await stop(true)
    return {ok:true}
  }
  let busy=false
  function receive(msg,from,reply){
    if(!tabId||closed||from.tab?.id!==tabId||from.frameId!==0||!sameTarget(from.url,request))return
    if(msg.kind==='waiting'){reply({ok:true});return}
    if(busy){reply({busy:true});return}
    busy=true
    process(msg).then(result=>{busy=false;reply(result)},err=>{
      busy=false
      void stop(false,/^(?:第 |Chrome |Comix |目錄|找不到)/u.test(err.message)?err.message:'Chrome 未能讀取此頁。')
      reply({error:true})
    })
    return true
  }
  chrome.tabs.onRemoved.addListener(removed)
  chrome.tabs.onUpdated.addListener(changed)
  chrome.runtime.onMessage.addListener(receive)
  chrome.tabs.create({url:'https://comix.li'+request.path,openerTabId:home,active:true,windowId:sender.tab.windowId})
    .then(tab=>{tabId=tab.id}).catch(()=>void stop(false,'未能開啟 Comix。'))
}

chrome.runtime.onConnect.addListener(port=>{
  const from=port.sender
  if(port.name!=='import'||!from?.tab?.id||from.frameId!==0||from.url?.split(/[?#]/)[0]!=='https://aulama.org/transcomic/'){
    port.disconnect()
    return
  }
  function start(request){
    port.onMessage.removeListener(start)
    if(!checkTarget(request)){port.disconnect();return}
    bridge(port,request)
  }
  port.onMessage.addListener(start)
})
