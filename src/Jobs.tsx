import { useState } from 'react'
import { ChevronRight, ListChecks, RotateCw, X } from 'lucide-react'
import { api, errorText, writeLocal } from './api'
import { Segments, IconButton, Message, Dialog } from './Shared'
import type { Go, Job, Status } from './types'
import { groupJobs, jobBusy, progressOf, statusLabel } from './workbench'

function Meter({label,value}:{label:string;value:ReturnType<typeof progressOf>}){
  return <div className="job-bar">
    <span>{value.done}/{value.total} {value.unit}</span>
    <progress aria-label={label} value={value.percent} max={100}/>
    <strong>{value.percent}%</strong>
  </div>
}

export function Jobs({ items,active,go,status,refresh }: { items:Job[];active:number;go:Go;status?:Status;refresh:()=>void }) {
  const [filter,setFilter]=useState('all')
  const [error,setError]=useState('')
  const [pending,setPending]=useState('')
  const [retry,setRetry]=useState<Job>()
  const [limit,setLimit]=useState(30)
  const groups=groupJobs(items)
  const filtered=groups.map(g=>({...g,visible:g.rows.filter(j=>filter==='all'||(filter==='active'?jobBusy(j):j.status===filter))}))
    .filter(g=>g.visible.length)
  const filters=[['all','全部'],['active','處理中'],['completed','已完成']]
  if(filter==='review'||items.some(j=>j.status==='review'))filters.push(['review','待核對'])
  filters.push(['failed','失敗'])
  const update=async(job:Job)=>{
    if(pending||!status?.premium.allowed)return
    setPending(job.id);setError('')
    try{
      if(jobBusy(job))await api('/jobs/'+encodeURIComponent(job.id)+'/cancel',{method:'POST'})
      else await api('/premium/batch',{method:'POST',body:JSON.stringify({
        chapterIds:[job.chapter_id],language:'zh-Hant',retranslate:!!job.retranslate,
      })})
      refresh()
    }catch(e){setError(errorText(e))}finally{setPending('');setRetry(undefined)}
  }
  const visible=new Set(filtered.flatMap(g=>g.visible).slice(0,limit))
  return <>
    <div className="title-line"><h1>翻譯進度</h1>
      <Segments label="翻譯狀態">{filters.map(([key,label])=><button key={key} aria-pressed={filter===key} onClick={()=>{setLimit(30);setFilter(key)}}>{label}{key==='active'&&active>0&&<b>{active}</b>}</button>)}</Segments>
    </div>
    {error&&<Message>{error}</Message>}
    {!filtered.length && <div className="empty"><ListChecks/><h2>{!items.length?'未有翻譯紀錄':'沒有符合條件的翻譯紀錄'}</h2>{!items.length&&<button className="primary" onClick={()=>go({area:'explore'})}>探索漫畫</button>}</div>}
    <div className="jobs">{filtered.map(group=>{
      if(!visible.has(group.visible[0]))return null
      const first=group.rows[0], sheets=first.engine==='image'
      return <section className="job-group" key={group.key}>
        <header className="job-summary">
          <div className="job-title">
            <button onClick={()=>go({area:'jobs',book:first.series_hid})}>{first.series_title}</button>
            <span>{sheets?'選頁校訂':'GPT 圖片翻譯 · 已完成 '+group.summary.completed+'/'+group.rows.length+' 話'}</span>
          </div>
          <Meter label={first.series_title+(sheets?'校訂進度':'翻譯進度')} value={group.summary}/>
        </header>
        {group.visible.filter(j=>visible.has(j)).map(job=>{
          const name='第 '+job.chapter_number+' 話'
          return <article key={job.id} className="job">
            <div className="job-name"><b>{name}{sheets&&' · 第 '+job.positions?.join('、')+' 頁'}</b>
              <span className={'status '+job.status}>{job.retranslate?'重譯 · ':''}{statusLabel(job.status)}</span>
              {!!job.total_pages&&job.reused_pages===job.total_pages&&<small>沿用譯文</small>}
              {!!job.printed&&<small>旁譯 {job.printed} 頁</small>}
            </div>
            {!job.total_pages?<span className="job-unknown">等候頁數</span>:<Meter label={name+'進度'} value={progressOf([job])}/>}
            <div className="job-actions">
              {!sheets&&status?.premium.allowed&&(jobBusy(job)?job.canCancel!==false&&
                <IconButton label="取消翻譯" disabled={!!pending} onClick={()=>void update(job)}><X/></IconButton>:
                job.status!=='completed'&&<IconButton label="重新翻譯" disabled={!!pending||!status.premium.automatic} onClick={()=>setRetry(job)}><RotateCw/></IconButton>)}
              <IconButton label={'閱讀'+name} onClick={()=>{
                writeLocal('translated',true)
                go({area:'jobs',book:job.series_hid,read:job.chapter_id,imagePage:job.positions?.[0]})
              }}><ChevronRight/></IconButton>
            </div>
            {(job.status==='failed'||job.status==='review')&&job.error&&<div className="job-error">{job.error}</div>}
          </article>
        })}
      </section>
    })}</div>
    {limit<filtered.reduce((n,g)=>n+g.visible.length,0)&&<button className="more" onClick={()=>setLimit(v=>v+30)}>顯示更多紀錄</button>}
    {retry&&<Dialog title="重新翻譯" close={()=>setRetry(undefined)} busy={!!pending}>
      <h3>{retry.series_title} · 第 {retry.chapter_number} 話</h3>
      <p>{retry.retranslate?'重新翻譯整話，通過校對後才會取代現有譯文。':'只翻譯未完成的頁面。'}會使用 GPT API 額度。</p>
      <div className="dialog-actions"><button className="secondary" disabled={!!pending} onClick={()=>setRetry(undefined)}>取消</button>
        <button className="primary" disabled={!!pending} onClick={()=>void update(retry)}>重新翻譯</button></div>
    </Dialog>}
  </>
}
