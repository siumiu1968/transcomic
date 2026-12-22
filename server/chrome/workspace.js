// Installed only in the top-level TransComic workspace. The isolated world
// starts one operation on a real button press, never on a page message.
let task
function ready(){document.documentElement?.setAttribute('data-transcomic-chrome','1')}
ready()
document.addEventListener('DOMContentLoaded',ready,{once:true})
document.addEventListener('click',event=>{
  if (!event.isTrusted || task || window!==top || location.pathname!=='/transcomic/') return
  const button=event.composedPath().find(e=>e instanceof HTMLButtonElement&&e.hasAttribute('data-comix-path'))
  if (!button || button.disabled) return
  const p=new URLSearchParams(location.search), d=button.dataset
  const request={hid:d.comixHid,path:d.comixPath,page:Number(d.comixPage),chapter:Number(d.comixChapter)}
  if (request.chapter!==Number(p.get('read')) || (p.has('book')&&p.get('book')!==request.hid)) return
  const id=crypto.randomUUID()
  const port=chrome.runtime.connect({name:'import'})
  const send=payload=>window.postMessage({transcomic:'import',id,...payload},location.origin)
  const stop=()=>{
    if (task!==port) return
    task=null
    window.removeEventListener('message',answer)
    port.disconnect()
  }
  function answer(e) {
    if (e.source!==window || e.origin!==location.origin || e.data?.transcomic!=='reply'||e.data.id!==id) return
    if (e.data.cancel) stop()
    else port.postMessage({ack:e.data.ack})
  }
  task=port
  window.addEventListener('message',answer)
  port.onMessage.addListener(payload=>{
    send(payload)
    if (payload.kind==='end'||payload.kind==='error') stop()
  })
  port.onDisconnect.addListener(()=>{
    if (task!==port) return
    send({kind:'error',message:'Chrome 連線已中斷，請重新匯入。'})
    stop()
  })
  send({kind:'start',...request})
  port.postMessage(request)
},true)
