// Only inspect the worker's current, fully rendered public search. Never read
// settings, account data or recommendations from the visitor's other tabs.
;(()=>{
  if(window!==top||location.origin!=='https://comix.li'||location.pathname!=='/browse')return
  const invalid={error:'invalid'},loading={error:'loading'}
  const ratings=['safe','suggestive','erotica','pornographic']
  const perPage=28
  const visible=el=>!!el?.getClientRects().length&&getComputedStyle(el).visibility==='visible'
  const text=(el,n=100)=>visible(el)?el.innerText.trim().slice(0,n):''
  const find=(root,selector)=>[...root.querySelectorAll(selector)].find(visible)
  function matches(task){
    if(typeof task.path!=='string'||!task.path.startsWith('/browse?')||typeof task.query!=='string'||task.query.length>100||
      !Number.isSafeInteger(task.page)||task.page<1||task.page>1000||location.pathname!=='/browse')return false
    // The Browse screen may omit page=1 or reorder query parameters.
    const expected=new URL(task.path,location.origin),current=new URL(location.href)
    for(const url of [expected,current]){
      const p=url.searchParams
      if(url.hash||url.username||url.password||new Set(p.keys()).size!==p.size)return false
      if((p.get('q')??'')!==task.query.trim()||(p.get('page')??'1')!==String(task.page))return false
      if((p.get('content_rating')??'safe,suggestive')!==(task.filters?.content_rating??'safe,suggestive'))return false
      if(p.get('page')==='1')p.delete('page')
      p.sort()
    }
    return expected.href===current.href
  }
  function probe(task){
    if(!matches(task))return invalid
    const root=find(document,'.list-wrap')
    const alert=find(document,'[role="alert"],#cf-error-details,.cf-error-details')
    const notice=[document.title,text(alert,500),root?'':text(document.body,500)].join('\n')
    if(/too many requests|rate limit(?:ed| exceeded)|請求次數過多|^\s*429(?:\s|$)/im.test(notice))return {error:'rate'}
    if(/access denied|you (?:have been blocked|are unable to access)|^\s*forbidden(?:\s*$|\s+[-|])|拒絕存取|禁止存取/im.test(notice))return {error:'denied'}
    if(find(document,'dialog[open],[role="dialog"][aria-modal="true"],iframe[src*="challenges.cloudflare.com"]')||
      /just a moment|verif(?:y|ying) (?:that )?you(?: are|.re) (?:a )?human|security verification|complete the check below|人機驗證|驗證您是人類|安全驗證|請稍候[.…]/i.test(notice))return {error:'verification'}
    if(/^\s*403(?:\s|$)/m.test(notice))return {error:'denied'}
    if(!root||root.matches('[aria-busy="true"]')||find(root,'[aria-label="Loading"],[aria-busy="true"]'))return loading
    const search=find(root,'input[type="search"]')
    if(!search||search.value.trim()!==task.query.trim())return invalid
    if(!find(root,'.lrow,a.card')&&!find(root,'.list-empty'))return loading
    return {data:true}
  }

  // A card's star score is not a content rating. Inspect the public filter's
  // actual selected options; its collapsed “Safe + 1” label is ambiguous.
  async function selected(task,root){
    const opened=[]
    async function expand(button){
      if(!visible(button)||button.disabled||button.getAttribute('aria-expanded')!=='false')return
      button.click()
      opened.push(button)
      await Promise.resolve()
    }
    try{
      await expand(find(root,'button.filter-adv-toggle'))
      const advanced=probe(task)
      if(advanced.error)return advanced
      const section=[...root.querySelectorAll('.fdrop')].find(el=>text(el.querySelector('.fdrop__label')).toLowerCase()==='content rating')
      if(!section)return invalid
      await expand(find(section,'button.fdrop__btn'))
      const state=probe(task)
      if(state.error)return state
      const options=[...section.querySelectorAll('[role="option"]')].filter(visible)
      if(!options.length)return loading
      const labels=options.map(el=>text(el).toLowerCase())
      if(labels.length!==ratings.length||!ratings.every(r=>labels.includes(r))||
        options.some(el=>!['true','false'].includes(el.getAttribute('aria-selected'))))return invalid
      const chosen=ratings.filter(r=>options[labels.indexOf(r)].getAttribute('aria-selected')==='true')
      const requested=(task.filters?.content_rating??'safe,suggestive').split(',')
      if(!chosen.length||chosen.length!==requested.length||chosen.some(r=>!requested.includes(r)))return invalid
      return {data:chosen}
    }finally{
      for(const button of opened.reverse()){
        if(!probe(task).error&&visible(button)&&button.getAttribute('aria-expanded')==='true')button.click()
      }
    }
  }

  function item(row,chosen){
    const title=text(find(row,'.lrow__title,.card__title'),400)
    const anchor=row.matches('a.card')?row:find(row,'a.lrow__title-link')
    const url=anchor?.getAttribute('href')
    const hid=url&&/^\/title\/([a-z0-9]{2,24})(?:-[\p{L}\p{N}_%.~-]+)?\/?$/u.exec(url)?.[1]
    if(!hid||!title||url.length>520||/%(?:25|2f|5c|2e)/i.test(url))return
    const cover=find(row,'.lrow__poster img,.card__poster-wrap img')?.src
    const poster=/^https:\/\/comix\.li\/images\/covers\/[a-f0-9]{2}\/[a-f0-9]{2}\/[a-f0-9]{16,80}(?:@\d{2,4})?\.(?:jpe?g|webp|png|avif)$/i.test(cover)?{medium:cover}:{}
    const type=text(find(row,'.lrow__type')).toLowerCase()
    const status=text(find(row,'.lrow__status')).toLowerCase().replace(/\s+/g,'_')
    const year=text(find(row,'.lrow__year'))
    const rating=Number(text(find(row,'.lrow__rating')))
    const chapter=text(find(row,'.lrow__ch,.card__ch')).match(/^ch\.?\s*(\d{1,6}(?:\.\d{1,4})?)$/i)
    return {hid,title,url,poster,type,status,altTitles:[],originalLanguage:'',latestChapter:chapter?Number(chapter[1]):0,
      synopsis:text(find(row,'.lrow__desc'),3500),...(/^[1-9]\d{3}$/.test(year)&&{year:Number(year)}),
      ...(rating>0&&rating<=10&&{rating}),...(chosen.length===1&&{contentRating:chosen[0]})}
  }

  async function read(task){
    const root=find(document,'.list-wrap')
    const selectedRatings=await selected(task,root)
    if(selectedRatings.error)return selectedRatings
    const state=probe(task)
    if(state.error||!root.isConnected)return state.error?state:loading
    const count=text(find(root,'.list-toolbar .list-count')).match(/^(\d+|\d{1,3}(?:,\d{3})+)\s+items?$/i)
    if(!count)return invalid
    const total=Number(count[1].replaceAll(',','')),page=task.page,lastPage=Math.max(1,Math.ceil(total/perPage))
    const nav=find(root,'nav[aria-label="Pagination"]')
    if(!Number.isSafeInteger(total)||page>lastPage||(!nav&&lastPage>1)||
        nav&&Number(text(find(nav,'[aria-current="page"]')))!==page)return invalid
    const rows=[...root.querySelectorAll('.lrow,a.card')].filter(visible)
    if(rows.length!==Math.min(perPage,total-(page-1)*perPage))return loading
    if(!total&&!/no comics match your filters/i.test(text(find(root,'.list-empty'))))return invalid
    const items=rows.map(row=>item(row,selectedRatings.data))
    if(items.some(i=>!i)||new Set(items.map(i=>i.hid)).size!==rows.length)return invalid
    return {data:{items,selectedRatings:selectedRatings.data,meta:{page,total,lastPage,hasNext:page<lastPage}}}
  }
  let busy=false
  chrome.runtime.onMessage.addListener((message,sender,reply)=>{
    if(sender.id!==chrome.runtime.id||sender.tab||message?.task?.op!=='search'||!['probe','read'].includes(message.kind))return
    try{
      const task=message.task,state=probe(task)
      if(message.kind==='probe'||state.error)reply(state)
      else if(busy)reply(loading)
      else{
        busy=true
        read(task).then(reply,()=>reply(invalid)).finally(()=>{busy=false})
      }
    }catch{reply(invalid)}
    return true
  })
})()
