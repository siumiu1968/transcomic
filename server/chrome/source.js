// Ignore all normal browsing. The extension worker recognizes only the tab
// it created for an explicit request in the user's own TransComic window.
;(async()=>{
  const send=msg=>chrome.runtime.sendMessage(msg)
  const request=await send({kind:'ready'}).catch(()=>null)
  if(!request?.page)return
  const initial=location.pathname
  const until=Date.now()+14*60_000
  let last=0,stopped=false
  const heartbeat=setInterval(async()=>{
    const answer=await send({kind:'waiting'}).catch(()=>null)
    if(!answer?.ok){stopped=true;clearInterval(heartbeat)}
  },12_000)
  function check(){
    if(stopped||location.pathname!==initial||Date.now()>until)throw Error('closed')
  }
  async function wait(read,limit=until){
    while(Date.now()<limit){
      check()
      const result=read()
      if(result)return result
      await new Promise(resolve=>setTimeout(resolve,300))
    }
    throw Error('timeout')
  }
  const ready=()=>![...document.querySelectorAll('dialog[open], [role="dialog"][aria-modal="true"],iframe[src*="challenges.cloudflare.com"]')].some(el=>el.getClientRects().length&&el.getBoundingClientRect().height>0) &&
    !/Verify you.re human|Please complete the check below|驗證您是人類/i.test(document.body.innerText.slice(-4000))
  try{
    if(!request.chapter){
      const find=()=>document.querySelector('.mpage__chapters')
      const number=root=>Number(root.querySelector('[aria-current="page"]')?.textContent)||1
      const firstLink=root=>root.querySelector('.mchap-row__primary')?.getAttribute('href')
      const loaded=()=>ready()&&find()&&firstLink(find())&&find()
      let root=await wait(loaded)
      const totalOf=el=>Number(el.textContent.match(/of\s+([\d,]+)\s+items?/i)?.[1].replace(/,/g,''))||
        (!el.querySelector('[aria-label="Next page"]:not(:disabled)')&&number(el)===1?el.querySelectorAll('.mchap-item').length:0)
      const total=totalOf(root),lastPage=Math.ceil(total/20)
      if(!total||lastPage<request.page||lastPage>1000)throw Error('no such page')
      const first=[...document.querySelectorAll('a[href*="-chapter-"]')].find(a=>/Start reading|開始閱讀/i.test(a.innerText))?.getAttribute('href')
      const title=(document.querySelector('h1')?.innerText||document.title).trim().slice(0,400)
      // Only use the visible pagination controls of the title selected by the reader.
      for(let page=request.page;page<=lastPage;page++){
        while(number(root)!==page){
          check()
          await wait(ready)
          const old=firstLink(root), at=number(root)
          const candidates=[...root.querySelectorAll('nav[aria-label="Pagination"] button:enabled')].map(button=>({
            button,n:Number(button.textContent.trim())||({'First page':1,'Last page':lastPage})[button.getAttribute('aria-label')]
          })).filter(t=>t.n>0&&Math.abs(t.n-page)<Math.abs(at-page))
          const next=candidates.sort((a,b)=>Math.abs(a.n-page)-Math.abs(b.n-page))[0]
          if(!next)throw Error('no such page')
          next.button.click()
          root=await wait(()=>loaded()&&number(find())===next.n&&firstLink(find())!==old&&find())
        }
        if(totalOf(root)!==total)throw Error('catalogue changed')
        const links=Array.from(root.querySelectorAll('.mchap-item'),el=>{
          const a=el.querySelector('.mchap-row__primary')
          return {href:a?.getAttribute('href'),name:a?.querySelector('.mchap-row__name,.mchap-row__title')?.textContent?.trim().slice(0,240),
            group:el.querySelector('.mchap-row__group')?.textContent?.trim().slice(0,100)||'Unknown Group',official:!!el.querySelector('.is-official')}
        })
        check()
        if(!(await send({kind:'catalogue',page,links,total,first,title}))?.ok)return
      }
      return
    }
    const rows=await wait(()=>{
      const items=[...document.querySelectorAll('.rpage-page[data-page]')]
      return items.length&&items.length<=1000&&ready()&&items.every((r,i)=>Number(r.dataset.page)===i+1)&&items
    })
    const sizes=rows.map(el=>el.style.aspectRatio.split('/').map(Number))
    if(sizes.some(s=>s.length!==2||!s.every(n=>Number.isSafeInteger(n)&&n>0)))throw Error('size')
    if(!(await send({kind:'sizes',sizes}))?.ok)return
    let group=8
    while(last<rows.length){
      const images=[]
      for(let n=last;n<Math.min(rows.length,last+group);n++){
        check()
        if(!rows[n].isConnected)throw Error('navigated')
        await wait(ready)
        rows[n].scrollIntoView({behavior:'instant',block:'center'})
        const src=await wait(()=>{
          const img=rows[n].querySelector('img')
          return img?.complete&&img.naturalWidth===sizes[n][0]&&img.naturalHeight===sizes[n][1]&&img.currentSrc
        },Date.now()+45000)
        images.push(src)
      }
      check()
      await wait(ready)
      const result=await send({kind:'images',start:last+1,images})
      if(result?.smaller){group=1;continue}
      if(!result?.ok)return
      last+=images.length
    }
  }catch{
    if(!stopped)await send({kind:'error'}).catch(()=>{})
  }finally{
    clearInterval(heartbeat)
  }
})()
