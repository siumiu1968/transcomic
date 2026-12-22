import { useState } from 'react'
import { ChevronDown, ChevronRight, ListChecks, LoaderCircle, RotateCw, X } from 'lucide-react'
import { api, errorText, writeLocal } from './api'
import { Segments, IconButton, Message, Dialog } from './Shared'
import { dialogueModels, type Go, type Job, type Status } from './types'
import { groupJobs, jobBusy, progressOf, statusLabel } from './workbench'

function Meter({label,value}:{label:string;value:ReturnType<typeof progressOf>}){
  return <div className="job-bar">
    <span>{value.unit==='話'&&'已完成 '}{value.done}/{value.total} {value.unit}</span>
    <progress aria-label={label} value={value.percent} max={100}/>
    <strong>{value.unit==='話'&&value.percent>0&&'約 '}{value.percent}%</strong>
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

export function Jobs({ items,active,go,status,refresh,stale=false }: { stale?:boolean; items:Job[];active:number;go:Go;status?:Status;refresh:()=>void }) {
  const [filter,setFilter]=useState('all')
  const [expanded,setExpanded]=useState<Set<string>>(()=>new Set())
  const [error,setError]=useState('')
  const [pending,setPending]=useState('')
  const [retry,setRetry]=useState<{job:Job;page?:number}>()
  const [limit,setLimit]=useState(60)
  const groups=groupJobs(items)
  const filtered=groups.map(g=>({...g,visible:g.rows.filter(j=>filter==='all'||(filter==='active'?jobBusy(j):j.status===filter))}))
    .filter(g=>g.visible.length)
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
  const visible=new Set(filtered.flatMap(g=>g.visible).slice(0,limit))
  return <>
    <div className="title-line"><h1>翻譯進度</h1>
      <Segments label="翻譯狀態">{filters.map(([key,label])=><button key={key} aria-pressed={filter===key} onClick={()=>{setLimit(60);setFilter(key)}}>{label}{key==='active'&&active>0&&<b>{active}</b>}</button>)}</Segments>
    </div>
    {error&&<Message>{error}</Message>}
    {!filtered.length && <div className="empty"><ListChecks/><h2>{!items.length?'未有翻譯紀錄':'沒有符合條件的翻譯紀錄'}</h2>{!items.length&&<button className="primary" onClick={()=>go({area:'explore'})}>探索漫畫</button>}</div>}
    <div className="jobs">{filtered.map(group=>{
      if(!visible.has(group.visible[0]))return null
      const first=group.rows[0], sheets=first.engine==='image'
      const running=group.rows.filter(j=>j.status==='running').length
      const pages=group.rows.reduce((sum,j)=>sum+j.current_page,0)
      return <section className="job-group" key={group.key}>
        <header className="job-summary">
          <div className="job-title">
            <button onClick={()=>go({area:'jobs',book:first.series_hid})}>{first.series_title}</button>
            <span>{sheets?'選頁校訂':group.summary.unit==='話'?'已完成 '+pages+' 頁':'已完成 '+group.summary.completed+'/'+group.rows.length+' 話'}
              {!!running&&!stale&&' · '+running+' 話處理中'}</span>
          </div>
          <Meter label={first.series_title+(sheets?'校訂進度':'翻譯進度')} value={group.summary}/>
        </header>
        {group.visible.filter(j=>visible.has(j)).map(job=>{
          const name='第 '+job.chapter_number+' 話'
          const count=job.problems?.length??0
          const open=expanded.has(job.id)
          return <article key={job.id} className="job">
            <div className="job-name"><b>{name}{sheets&&' · 第 '+job.positions?.join('、')+' 頁'}</b>
              <JobState job={job} stale={stale}/>
              {job.dialogue_model&&job.dialogue_model!=='gpt-6-luna'&&<small>{dialogueModels[job.dialogue_model]}</small>}
              {!!job.target_page&&jobBusy(job)&&<small>第 {job.target_page} 頁</small>}
              {!!job.total_pages&&job.reused_pages===job.total_pages&&<small>沿用譯文</small>}
              {count>1&&<button className="job-toggle" aria-expanded={open} aria-label={name+' · '+count+' 頁待核對'}
                onClick={()=>setExpanded(current=>{
                  const next=new Set(current)
                  if(next.has(job.id))next.delete(job.id)
                  else next.add(job.id)
                  return next
                })}>{count} 頁待核對<ChevronDown aria-hidden="true"/></button>}
            </div>
            {!job.total_pages?<span className="job-unknown">等候頁數</span>:<Meter label={name+'進度'} value={progressOf([job])}/>}
            <div className="job-actions">
              {!sheets&&status?.premium.allowed&&(jobBusy(job)?job.canCancel!==false&&
                <IconButton label="取消翻譯" disabled={!!pending} onClick={()=>void update(job)}><X/></IconButton>:
                job.status!=='completed'&&(job.status!=='review'||!job.problems?.length)&&<IconButton label="重新翻譯" disabled={!!pending||!status.premium.automatic} onClick={()=>setRetry({job})}><RotateCw/></IconButton>)}
              <IconButton label={'閱讀'+name} onClick={()=>{
                writeLocal('translated',true)
                go({area:'jobs',book:job.series_hid,read:job.chapter_id,imagePage:job.positions?.[0]})
              }}><ChevronRight/></IconButton>
            </div>
            {!!job.error&&(job.status!=='review'||!job.problems?.length)&&<div className="job-error">{job.error}</div>}
            {!!job.problems?.length&&(count===1||open)&&<div className="job-problems">
              {job.problems.map(({position,reason})=><div key={position}>
                <button className="job-jump" onClick={()=>go({area:'jobs',book:job.series_hid,read:job.chapter_id,imagePage:position})}>第 {position} 頁</button>
                <span>{reason}</span>
                {(job.status==='review'||job.status==='cancelled')&&job.canCancel&&status?.premium.allowed&&
                  <button className="quiet" aria-label={name+'重試第 '+position+' 頁'} disabled={!!pending||!status.premium.automatic}
                    onClick={()=>setRetry({job,page:position})}><RotateCw/>重試此頁</button>}
              </div>)}
            </div>}
          </article>
        })}
      </section>
    })}</div>
    {limit<filtered.reduce((n,g)=>n+g.visible.length,0)&&<button className="more" onClick={()=>setLimit(v=>v+30)}>顯示更多紀錄</button>}
    {retry&&<Dialog title={retry.page?'重試此頁':'重新翻譯'} close={()=>setRetry(undefined)} busy={!!pending}>
      <h3>{retry.job.series_title} · 第 {retry.job.chapter_number} 話</h3>
      <p>{retry.page?'只翻譯第 '+retry.page+' 頁。':retry.job.retranslate?'重新翻譯整話，通過校對後才會取代現有譯文。':'只翻譯未完成的頁面。'}會使用 GPT API 額度。</p>
      <div className="dialog-actions"><button className="secondary" disabled={!!pending} onClick={()=>setRetry(undefined)}>取消</button>
        <button className="primary" disabled={!!pending} onClick={()=>void update(retry.job,retry.page)}>{retry.page?'重試此頁':'重新翻譯'}</button></div>
    </Dialog>}
  </>
}
