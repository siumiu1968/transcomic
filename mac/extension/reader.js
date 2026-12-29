// The worker addresses only its own tab. Never initiate a read on navigation.
;(()=>{
  if(window!==top||location.origin!=='https://comix.li')return
  const bookPath=/^\/title\/([a-z0-9]{2,24})(?:-[\p{L}\p{N}_%.~-]+)?\/?$/u
  const chapterPath=/^\/title\/([a-z0-9]{2,24})(?:-[\p{L}\p{N}_%.~-]+)?\/(\d+)(?:-chapter-(\d+(?:\.\d+)?))?\/?$/u
  const chapter=path=>typeof path==='string'&&path.length<=520&&!/%(?:2f|5c|25|2e)/i.test(path)&&chapterPath.exec(path)
  const valid=n=>Number.isSafeInteger(n)&&n>=1&&n<=1000
  const visible=el=>el.getClientRects().length&&el.getBoundingClientRect().height>0&&getComputedStyle(el).visibility==='visible'
  const loading={error:'loading'}, invalid={error:'invalid'}

  function matches(task){
    if(task?.op==='cover')return location.href===task.url&&/^\/images\/covers\/[a-f0-9]{2}\/[a-f0-9]{2}\/[a-f0-9]{16,80}(?:@\d{2,4})?\.(?:jpe?g|webp|png|avif)$/i.test(location.pathname)&&!location.search&&!location.hash
    if(task?.op==='book')return task.hid===bookPath.exec(location.pathname)?.[1]&&typeof task.hid==='string'&&!/%(?:2f|5c|25|2e)/i.test(location.pathname)&&
      valid(task.page)&&typeof task.query==='string'&&/^(?:\d{1,6}(?:\.\d{1,4})?)?$/.test(task.query)
    const path=task?.op==='pages'?task.chapter?.url:task?.chapter
    const from=chapter(path),here=chapter(location.pathname)
    if(!from||!here||from[1]!==here[1]||from[2]!==here[2]||!Number.isSafeInteger(+from[2])||+from[2]<1)return false
    return task.op==='pages'?task.chapter.id===+from[2]:task.op==='page'&&valid(task.position)
  }

  // Leave every interstitial, modal and challenge frame to the human.
  const empty=root=>!!root&&/^\s*(?:(?:no chapters|no results|chapters? not found)\b|找不到章節|沒有符合條件的章節)/im.test(root.innerText)
  function probe(task){
    if(!matches(task))return invalid
    const root=task.op==='book'&&document.querySelector('.mpage__chapters')
    const ready=task.op==='book'?root&&(root.querySelector('.mchap-row__primary')||empty(root)):document.querySelector('.rpage-page[data-page]')
    const notice=[...document.querySelectorAll('[role="alert"],.cf-error-details,#cf-error-details')].find(visible)
    const text=[notice?.innerText,ready?'':document.title,ready?'':document.body?.innerText?.slice(0,500)].join('\n')
    if(/too many requests|rate limit(?:ed| exceeded)|請求次數過多|(?:^|\n)\s*429(?:\s|$)/i.test(text))return {error:'rate'}
    if([...document.querySelectorAll('dialog[open],[role="dialog"][aria-modal="true"],iframe[src*="challenges.cloudflare.com"]')].some(visible)||
      /just a moment|verif(?:y|ying) (?:that )?you(?: are|.re) (?:a )?human|security verification|complete the check below|人機驗證|驗證您是人類|安全驗證|請稍候[.…]/i.test(text))return {error:'verification'}
    if(/access denied|you (?:have been blocked|are unable to access)|^\s*forbidden(?:\s*$|\s+[-|])|拒絕存取|禁止存取|^\s*403(?:\s|$)/im.test(text))return {error:'denied'}
    if(task.op==='cover'){
      if(!/^image\/(?:jpeg|png|webp|avif)$/.test(document.contentType))return invalid
      const img=document.images[0]
      if(!img?.complete)return loading
      return img.currentSrc===task.url&&img.naturalWidth&&img.naturalHeight&&visible(img)?{data:true}:invalid
    }
    if(root&&(root.matches('[aria-busy="true"]')||[...root.querySelectorAll('[aria-busy="true"],[aria-label="Loading"]')].some(visible)))return loading
    return ready?{data:true}:loading
  }

  const trim=(el,limit)=>el&&visible(el)?el.innerText.trim().slice(0,limit):''
  const count=s=>Number(s?.replace(/,/g,''))
  function details(heading,root){
    const info={}
    if(!heading||!visible(heading))return info
    // Accept a complete metadata row only. Never infer ratings from a
    // description, a chapter name, recommendations or user comments.
    const badges=/^(manga|manhwa|manhua|other)(?: (safe|suggestive|erotica|pornographic))?(?: ([12]\d{3}))? (releasing|finished|on hiatus|discontinued|not yet released) ([a-z]{2})$/i
    const section=heading.closest('.mpage,main')||document.body
    const beforeChapters=el=>heading.compareDocumentPosition(el)&Node.DOCUMENT_POSITION_FOLLOWING&&
      root.compareDocumentPosition(el)&Node.DOCUMENT_POSITION_PRECEDING&&!el.contains(heading)&&!el.contains(root)&&visible(el)
    for(const el of section.querySelectorAll('div,ul,header,.mpage__meta')){
      if(!beforeChapters(el)||el.closest('p,.mpage__description,.mpage__synopsis,[itemprop="description"]'))continue
      const clean=text=>text.trim().replace(/[\s·•|]+/g,' ').match(badges)
      const row=clean(el.innerText)||(el.childElementCount>=3&&el.childElementCount<=9&&
        clean([...el.children].map(child=>trim(child,60)).join(' ')))
      if(!row)continue
      info.type=row[1].toLowerCase()
      if(row[2])info.contentRating=row[2].toLowerCase()
      if(row[3])info.year=Number(row[3])
      info.status=row[4].toLowerCase().replaceAll(' ','_')
      info.originalLanguage=row[5].toLowerCase()
      break
    }
    const summary=[...section.querySelectorAll('.mpage__synopsis,.mpage__description,[itemprop="description"]')].find(beforeChapters)
    if(summary)info.synopsis=trim(summary,3500)
    return info
  }
  let changing,filtering
  function catalogue({hid,page,query}){
    const root=document.querySelector('.mpage__chapters')
    const heading=[...document.querySelectorAll('h1')].find(visible)
    const title=trim(heading,400)||document.title.trim().slice(0,400)
    const input=root.querySelector('input[inputmode="numeric"]')
    const current=Number(root.querySelector('[aria-current="page"]')?.textContent)||1
    const rows=[...root.querySelectorAll('.mchap-item')].filter(visible)
    if(!rows.length&&empty(root)&&query&&input?.value===query&&filtering?.query===query&&filtering.hid===hid){
      return {data:{title,page:1,total:0,links:[]}}
    }
    const links=rows.map(row=>{
      const a=row.querySelector('.mchap-row__primary')
      return {href:a?.getAttribute('href'),name:trim(a?.querySelector('.mchap-row__name,.mchap-row__title'),240),
        group:trim(row.querySelector('.mchap-row__group'),100)||'Unknown Group',official:!!row.querySelector('.is-official')}
    })
    if(links.some(l=>!l.href))return loading
    const paths=links.map(l=>chapter(l.href))
    if(paths.some(path=>!path||path[1]!==hid||!path[3])||new Set(paths.map(p=>p[2])).size!==links.length)return invalid
    const text=root.innerText
    const total=count(text.match(/of\s+([\d,]+)\s+items?/i)?.[1])||
      (current===1&&!root.querySelector('[aria-label="Next page"]:not(:disabled)')?links.length:0)
    const start=count(text.match(/Showing\s+([\d,]+)/i)?.[1])
    const firstHref=links[0]?.href
    // SPA pagination may highlight the new number before replacing the rows.
    if(changing?.hid===hid&&(current!==changing.page||firstHref===changing.first))return loading
    changing=undefined
    const selected=query?links.filter((_,i)=>Number(paths[i][3])===Number(query)):links
    if((!query&&input?.value)||(query&&!selected.length)){
      if(!input||!visible(input)||input.disabled)return invalid
      if(input.value!==query){
        filtering={hid,query,first:firstHref,total}
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,query)
        input.dispatchEvent(new Event('input',{bubbles:true}))
      }
      return loading
    }
    if(!links.length||filtering?.hid===hid&&filtering.query===query&&filtering.first===firstHref&&filtering.total===total)return loading
    filtering=undefined
    if(!total||total>20_000||start&&start!==(current-1)*20+1||links.length!==Math.min(20,total-(current-1)*20))return loading
    if(!query&&current!==page){
      const last=Math.ceil(total/20)
      if(page>last)return invalid
      const buttons=[...root.querySelectorAll('nav[aria-label="Pagination"] button:enabled')].filter(visible)
      const choices=buttons.map(button=>({button,n:Number(button.textContent.trim())||
        ({'First page':1,'Last page':last,'Next page':current+1,'Previous page':current-1})[button.getAttribute('aria-label')]}))
        .filter(c=>valid(c.n)&&c.n<=last&&Math.abs(c.n-page)<Math.abs(current-page))
      const next=choices.sort((a,b)=>Math.abs(a.n-page)-Math.abs(b.n-page))[0]
      if(!next)return loading
      changing={hid,page:next.n,first:firstHref}
      next.button.click()
      return loading
    }
    const first=[...document.querySelectorAll('a[href*="-chapter-"]')].find(a=>visible(a)&&/Start reading|開始閱讀/i.test(a.innerText))?.getAttribute('href')
    const cover=[...document.querySelectorAll('img[src*="/images/covers/"]')].find(img=>visible(img)&&img.alt.trim()===title)?.currentSrc
    const data={title,page:query?1:page,total:query?selected.length:total,links:selected,...details(heading,root)}
    if(chapter(first)?.[1]===hid)data.first=first
    if(/^https:\/\/comix\.li\/images\/covers\/[\da-f]{2}\/[\da-f]{2}\/[\da-f]{16,80}(?:@\d{2,4})?\.(?:jpe?g|webp|png|avif)$/i.test(cover))data.cover=cover
    return {data}
  }

  function reader(task,peek){
    const rows=[...document.querySelectorAll('.rpage-page[data-page]')]
    if(!valid(rows.length)||rows.some((row,i)=>Number(row.dataset.page)!==i+1))return invalid
    const sizes=rows.map(r=>r.style.aspectRatio.replace(/^auto\s+/,'').split('/').map(Number))
    if(sizes.some(s=>s.length!==2||!s.every(n=>Number.isSafeInteger(n)&&n>0)||s[0]>8192||s[1]>32768||s[0]*s[1]>32_000_000))return invalid
    if(task.op==='pages')return {data:{sizes}}
    const row=rows[task.position-1]
    if(!row)return invalid
    const [width,height]=sizes[task.position-1]
    const img=row.querySelector('img')
    if(img?.complete&&img.naturalWidth===width&&img.naturalHeight===height&&img.currentSrc&&visible(img)){
      const src=img.currentSrc
      if(src.length>4096||!/^https:\/\/[a-z0-9.-]+\/hi\/[A-Za-z0-9_%-]+(?:\?[^\s#]*)?$/.test(src))return invalid
      return {data:{src,width,height}}
    }
    const canvas=row.querySelector('canvas')
    if(canvas&&canvas.width===width&&canvas.height===height&&visible(canvas)){
      const png=canvas.toDataURL('image/png')
      if(!png.startsWith('data:image/png;base64,')||png.length>11184834)return invalid
      return {data:{image:png.slice(22),contentType:'image/png',width,height}}
    }
    if(row.classList.contains('is-errored'))return invalid
    if(!peek)row.scrollIntoView({behavior:'instant',block:'center'})
    return loading
  }

  chrome.runtime.onMessage.addListener((message,sender,reply)=>{
    if(sender.id!==chrome.runtime.id||sender.tab||!['probe','read','peek'].includes(message?.kind)||
      (message.kind==='peek'&&message.task?.op!=='page')||
      !['book','pages','page','cover'].includes(message?.task?.op)||message.task.op==='cover'&&!message.task.url)return
    try{
      const task=message.task,state=probe(task)
      reply(message.kind==='probe'||state.error?state:task.op==='book'?catalogue(task):
        task.op==='cover'?renderCover():reader(task,message.kind==='peek'))
    }catch{reply(invalid)}
    return true
  })

  function renderCover(){
    const img=document.images[0]
    const w=img.naturalWidth,h=img.naturalHeight
    if(w>8192||h>8192||w*h>20_000_000)return invalid
    const canvas=document.createElement('canvas')
    canvas.width=Math.min(w,560)
    canvas.height=Math.max(1,Math.round(canvas.width*h/w))
    canvas.getContext('2d').drawImage(img,0,0,canvas.width,canvas.height)
    const png=canvas.toDataURL()
    return png.startsWith('data:image/png;base64,')&&png.length<=11184834?{image:png.slice(22)}:invalid
  }
})()
