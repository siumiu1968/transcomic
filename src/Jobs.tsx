import { Fragment, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Check, ChevronDown, ListChecks, LoaderCircle, RotateCw, X } from 'lucide-react'
import { api, errorText, writeLocal } from './api'
import { Cover, Segments, IconButton, Message, Dialog } from './Shared'
import { GlassSelect } from './GlassSelect'
import { Disclosure, Fold } from './Fold'
import { dialogueModels, type Go, type Job, type Status } from './types'
import { groupJobs, jobBusy, jobSource, progressOf, sourceLabel, statusLabel } from './workbench'

type SeriesJobs=ReturnType<typeof groupJobs>[number]
function JobActivity({activity,stale,prefix=''}:{activity:SeriesJobs['activity'];stale:boolean;prefix?:string}){
  const {running,queued,review,failed}=activity
  return <>
    {(running||queued)&&stale?<span>{prefix}等待同步</span>:<>
      {!!running&&<span className="status running"><LoaderCircle aria-hidden="true" className="spin"/>{running} 項{prefix}處理中</span>}
      {!!queued&&<span>{queued} 項{prefix}等候中</span>}
    </>}
    {!!review&&<span className="status review">{review} 項{prefix}待核對</span>}
    {!!failed&&<span className="status failed">{failed} 項{prefix}失敗</span>}
  </>
}

function JobSummary({group,stale}:{group:SeriesJobs;stale:boolean}){
  const {summary,first,count,versions,activity,editActivity}=group
  const unit=!count?'項校訂':versions?'個版本':'話'
  return <div className="job-overview">
    <div className="job-totals">
      <span>{summary.completed}/{count||group.editCount} {unit}</span>
      <strong>{summary.unit==='話'&&summary.percent>0&&'約 '}{summary.percent}%</strong>
    </div>
    <progress aria-label={first.series_title+(count?'翻譯進度':'校訂進度')} value={summary.percent} max={100}/>
    <div className="job-metrics">
      <JobActivity activity={activity} stale={stale}/>
      {!Object.values(activity).some(Boolean)&&summary.unit==='頁'&&<span>{summary.done}/{summary.total} 頁</span>}
      {editActivity&&<JobActivity activity={editActivity} prefix="校訂" stale={stale}/>}
    </div>
  </div>
}

function JobState({job,stale}:{job:Job;stale:boolean}){
  const offline=stale&&jobBusy(job)
  const status=offline?'offline':job.status==='queued'&&job.retry_at?'retrying':job.status
  const source=status==='running'&&job.phase
  const label=offline?'等待同步':status==='retrying'?'等候重試':source==='waiting_source'?'等候原圖':
    source==='loading_source'?(job.total_pages?'讀取原圖':'讀取章節'):statusLabel(job.status)
  return <span className={'status '+status}>
    {status==='running'&&source!=='waiting_source'?<LoaderCircle aria-hidden="true" className="spin"/>:<i className="job-light" aria-hidden="true"/>}
    {job.retranslate?'重譯 · ':''}{label}
  </span>
}

// A closing book keeps its own page count while the next opens at the first 60.
function JobChapters({group,chapter}:{group:SeriesJobs;chapter:(job:Job,showSource:boolean)=>ReactNode}){
  const [limit,setLimit]=useState(60)
  const {rows,corrections,sources,source}=group
  const showSource=sources.length>1&&!source
  const pages=corrections.length>0&&<div className="job-chapters">{corrections.map(j=>chapter(j,showSource))}</div>
  return <>
    {!!rows.length&&<div className="job-chapters">{rows.slice(0,limit).map(j=>chapter(j,showSource))}</div>}
    {rows.length>limit&&<button className="more" onClick={()=>setLimit(v=>v+60)}>顯示更多章節</button>}
    {pages&&(rows.length?<Disclosure className="job-edits" title={'選頁校訂（'+corrections.length+'）'}>{pages}</Disclosure>:pages)}
  </>
}

export function Jobs({ items,active,go,status,refresh,stale=false }: { stale?:boolean; items:Job[];active:number;go:Go;status?:Status;refresh:()=>void }) {
  const [filter,setFilter]=useState('all')
  const [openBook,setOpenBook]=useState('')
  const anchor=useRef<{button:HTMLButtonElement;top:number}>(null)
  // A previous row can be several screens tall. Keep the newly pressed
  // toggle in place as that row shrinks, until the user starts scrolling.
  useLayoutEffect(()=>{
    const target=anchor.current
    anchor.current=null
    if(!target)return
    const {button,top}=target
    const shelf=button.closest('.jobs')
    if(!shelf)return
    const above=Array.from(shelf.querySelectorAll<HTMLElement>('.job-detail[inert]:not([hidden])'))
      .filter(el=>el.getBoundingClientRect().bottom<=button.getBoundingClientRect().top)
    if(!above.length)return
    const observer=new ResizeObserver(()=>{
      if(!button.isConnected||!button.getClientRects().length){stop();return}
      const offset=button.getBoundingClientRect().top-top
      if(Math.abs(offset)>.5)window.scrollBy({top:offset,behavior:'instant'})
      if(above.every(el=>!el.offsetHeight))stop()
    })
    const controller=new AbortController()
    function stop(){observer.disconnect();controller.abort()}
    for(const type of ['wheel','touchmove','keydown','pointerdown']){
      window.addEventListener(type,stop,{signal:controller.signal,passive:true})
    }
    above.forEach(el=>observer.observe(el))
    return stop
  },[openBook])
  const [sources,setSources]=useState(new Map<string,string>())
  const [error,setError]=useState('')
  const [pending,setPending]=useState('')
  const [retry,setRetry]=useState<{job:Job;page?:number}>()
  const groups=groupJobs(items,filter,sources)
  const filters=[['all','全部'],['active','處理中'],['completed','已完成']]
  if(filter==='review'||items.some(j=>j.status==='review'))filters.push(['review','待核對'])
  filters.push(['failed','失敗'])
  const update=async(job:Job,page?:number)=>{
    if(pending||!status?.premium.allowed)return
    setPending(job.id);setError('')
    try{
      if(page)await api('/premium/jobs/'+encodeURIComponent(job.id)+'/retry-page',{method:'POST',body:JSON.stringify({position:page})})
      else if(jobBusy(job))await api('/jobs/'+encodeURIComponent(job.id)+'/cancel',{method:'POST'})
      else await api('/premium/batch',{method:'POST',body:JSON.stringify({
        chapterIds:[job.chapter_id],language:'zh-Hant',dialogueModel:job.dialogue_model,retranslate:!!job.retranslate,
      })})
      refresh()
    }catch(e){setError(errorText(e))}finally{setPending('');setRetry(undefined)}
  }
  const read=(job:Job,page=job.positions?.[0])=>{
    writeLocal('translated',true)
    if(job.group)writeLocal('group:'+job.series_hid,job.group)
    go({area:'jobs',book:job.series_hid,read:job.chapter_id,imagePage:page})
  }
  const chapter=(job:Job,showSource:boolean)=>{
    const sheets=job.engine==='image'
    const name='第 '+job.chapter_number+' 話'
    const pages=sheets&&job.positions?.length?'第 '+job.positions.join('、')+' 頁':''
    const source=showSource?sourceLabel(jobSource(job)):''
    const label=[name,pages,source].filter(Boolean).join(' · ')
    const count=job.problems?.length??0
    const busy=jobBusy(job)
    const done=job.status==='completed'
    const canUpdate=!sheets&&status?.premium.allowed
    return <article key={job.id} className="job">
      <button className="job-read" aria-label={'閱讀'+label+' · '+statusLabel(job.status)} onClick={()=>read(job)}>
        <span className="job-number"><b>{name}</b>
          {done?<Check className="job-done" aria-label="已完成"/>:<JobState job={job} stale={stale}/>}
        </span>
        {source&&<span className="job-edition">{source}</span>}
        {pages&&<span className="job-pages">{pages}</span>}
        {!sheets&&<span className="job-pages">{job.total_pages?
          (done?job.total_pages:job.current_page+'/'+job.total_pages)+' 頁':'等候頁數'}
          {!!job.target_page&&busy&&' · 第 '+job.target_page+' 頁'}
          {!!job.total_pages&&job.reused_pages===job.total_pages&&' · 沿用譯文'}
          {job.dialogue_model&&job.dialogue_model!=='gpt-6-luna'&&' · '+dialogueModels[job.dialogue_model]}
        </span>}
        {!done&&!!job.total_pages&&<progress aria-label={label+'進度'} max={100} value={progressOf([job]).percent}/>}
      </button>
      {canUpdate&&(busy?job.canCancel!==false&&
        <IconButton label={'取消翻譯'+label} disabled={!!pending} onClick={()=>void update(job)}><X/></IconButton>:
        !done&&(job.status!=='review'||!count)&&<IconButton label={'重新翻譯'+label} disabled={!!pending||!status.premium.automatic} onClick={()=>setRetry({job})}><RotateCw/></IconButton>)}
      {!!job.error&&(job.status!=='review'||!count)&&<div className="job-error">{job.error}</div>}
      {!!count&&<Disclosure className="job-problems" title={count+' 頁待核對'}>
        {job.problems?.map(({position,reason})=><div key={position}>
          <button className="job-jump" onClick={()=>read(job,position)}>第 {position} 頁</button>
          <span>{reason}</span>
          {(job.status==='review'||job.status==='cancelled')&&job.canCancel&&status?.premium.allowed&&
            <button className="quiet" aria-label={label+'重試第 '+position+' 頁'} disabled={!!pending||!status.premium.automatic}
              onClick={()=>setRetry({job,page:position})}><RotateCw/>重試此頁</button>}
        </div>)}
      </Disclosure>}
    </article>
  }
  return <>
    <div className="title-line"><h1>翻譯進度</h1>
      <Segments label="翻譯狀態">{filters.map(([key,label])=><button key={key} aria-pressed={filter===key} onClick={()=>setFilter(key)}>{label}{key==='active'&&active>0&&<b>{active}</b>}</button>)}</Segments>
    </div>
    {error&&<Message>{error}</Message>}
    {!groups.length && <div className="empty"><ListChecks/><h2>{!items.length?'未有翻譯紀錄':'沒有符合條件的翻譯紀錄'}</h2>{!items.length&&<button className="primary" onClick={()=>go({area:'explore'})}>探索漫畫</button>}</div>}
    <div className={'jobs'+(groups.length===1?' single':'')}>{groups.map(group=>{
      const {key,first,sources,source,rows}=group
      const open=openBook===key
      const title=first.series_title
      const panel='job-list-'+key
      const toggle=(open?'收合':'展開')+(rows.length?'章節':'校訂紀錄')
      const openSeries=()=>{
        writeLocal('group:'+key,source)
        go({area:'jobs',book:key})
      }
      return <Fragment key={key}>
        <section className="job-group" aria-label={title}>
          <button className="card" data-hid={key} data-poster={first.poster_url} title={title} aria-label={'開啟'+title} onClick={openSeries}>
            <Cover title={title} url={first.poster_url} alternate={first.poster_medium}/>
          </button>
          <div className="job-info">
            <div className="job-heading">
              <h2><button className="job-title" title={title} onClick={openSeries}>{title}</button></h2>
              {sources.length>1?<GlassSelect label={title+'翻譯來源'} value={source} onChange={value=>{
                setSources(prev=>new Map(prev).set(key,value))
              }}>
                <option value="">全部來源</option>
                {sources.map(name=><option key={name} value={name} disabled={!group.matchingSources.has(name)}>{sourceLabel(name)}</option>)}
              </GlassSelect>:<span className="job-source" title={sourceLabel(source)}>{sourceLabel(source)}</span>}
            </div>
            <JobSummary group={group} stale={stale}/>
            <button className="job-toggle" aria-expanded={open} aria-controls={panel} aria-label={toggle+' · '+title}
              onClick={({currentTarget:button})=>{
                if(!open&&openBook)anchor.current={button,top:button.getBoundingClientRect().top}
                setOpenBook(open?'':key)
              }}>
              {toggle}<ChevronDown aria-hidden="true"/>
            </button>
          </div>
        </section>
        <Fold id={panel} className="job-detail" label={title+'翻譯紀錄'} open={open}>
          {groups.length>1&&<h3>{title}</h3>}
          <JobChapters key={filter+':'+source} group={group} chapter={chapter}/>
        </Fold>
      </Fragment>
    })}</div>
    {retry&&<Dialog title={retry.page?'重試此頁':'重新翻譯'} close={()=>setRetry(undefined)} busy={!!pending}>
      <h3>{retry.job.series_title} · 第 {retry.job.chapter_number} 話{retry.job.group&&' · '+sourceLabel(retry.job.group)}</h3>
      <p>{retry.page?'只翻譯第 '+retry.page+' 頁。':retry.job.retranslate?'重新翻譯整話，通過校對後才會取代現有譯文。':'只翻譯未完成的頁面。'}會使用 GPT API 額度。</p>
      <div className="dialog-actions"><button className="secondary" disabled={!!pending} data-dismiss>取消</button>
        <button className="primary" disabled={!!pending} onClick={()=>void update(retry.job,retry.page)}>{retry.page?'重試此頁':'重新翻譯'}</button></div>
    </Dialog>}
  </>
}
