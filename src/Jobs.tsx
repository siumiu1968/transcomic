import { useState } from 'react'
import { Check, ChevronRight, ListChecks, RotateCw, X } from 'lucide-react'
import { api, errorText, writeLocal } from './api'
import { Segments, IconButton, Message } from './Shared'
import { labels } from './languages'
import type { Go, Job, Status, Language } from './types'
import { statusLabel } from './workbench'

function targetOf(job:Job):Language {
  const language=JSON.parse(job.languages??'[]').at(-1)
  return language==='zh-Hans'||language==='ja'||language==='ko'?language:'zh-Hant'
}

export function Jobs({ items,active,go,status,refresh }: { items:Job[];active:number;go:Go;status?:Status;refresh:()=>void }) {
  const [filter,setFilter]=useState('all')
  const [error,setError]=useState('')
  const [pending,setPending]=useState('')
  const [limit,setLimit]=useState(30)
  const busy=(job:Job)=>job.status==='running'||job.status==='queued'
  const filtered=items.filter(j=>filter==='all'||(filter==='active'?busy(j):j.status===filter))
  const filters=[['all','全部'],['active','處理中'],['completed','已完成']]
  if(filter==='review'||items.some(j=>j.status==='review'))filters.push(['review','待核對'])
  filters.push(['failed','失敗'])
  const update=async(job:Job)=>{
    if(pending)return
    setPending(job.id);setError('')
    try{
      const retry=job.engine==='gpt'?'/premium/batch':'/translate'
      const body={chapterIds:[job.chapter_id],language:targetOf(job),engine:job.engine==='gpt'?undefined:'standard'}
      await api(busy(job)?'/jobs/'+encodeURIComponent(job.id)+'/cancel':retry,{method:'POST',body:busy(job)?undefined:JSON.stringify(body)})
      refresh()
    }catch(e){setError(errorText(e))}finally{setPending('')}
  }
  return <>
    <div className="title-line"><h1>翻譯進度</h1>
      <Segments label="翻譯狀態">{filters.map(([key,label])=><button key={key} aria-pressed={filter===key} onClick={()=>{setLimit(30);setFilter(key)}}>{label}{key==='active'&&active>0&&<b>{active}</b>}</button>)}</Segments>
    </div>
    {error&&<Message>{error}</Message>}
    {!filtered.length && <div className="empty"><ListChecks/><h2>{!items.length?'未有翻譯紀錄':'沒有符合條件的翻譯紀錄'}</h2>{!items.length&&<button className="primary" onClick={()=>go({area:'explore'})}>探索漫畫</button>}</div>}
    <div className="jobs">{filtered.slice(0,limit).map(job=><article key={job.id} className="job">
      <div className="job-title"><button onClick={()=>go({area:'jobs',book:job.series_hid})}>{job.series_title}</button><span>第 {job.chapter_number} 話{job.engine==='gpt'?' · GPT 圖片翻譯':job.engine!=='image'&&' · '+labels[targetOf(job)]}{job.engine==='image'&&'，圖片翻譯第 '+job.positions?.join('、')+' 頁'}</span></div>
      <div className="job-bar">
        <strong className={'status '+job.status}>{job.status==='completed'&&<Check/>}{statusLabel(job.status)}</strong>
        {!!job.total_pages && <span>{job.current_page} / {job.total_pages} 頁</span>}
        {!!job.generated&&<span>嵌字 {job.generated} 頁</span>}
        {!!job.printed&&<span>圖外譯文 {job.printed} 頁</span>}
        {!!job.skipped_pages&&<span>略過 {job.skipped_pages} 頁</span>}
        {!!job.reused_pages&&<span>沿用 {job.reused_pages} 頁</span>}
        {busy(job)&&job.current_page===job.total_pages&&!!job.languages&&job.languages!=='[]'&&<span>排版 {job.variant_pages??0} / {job.total_pages}</span>}
        {busy(job)&&!!job.total_pages&&<progress value={job.current_page} max={job.total_pages}/>}
      </div>
      <div className="job-actions">
        {job.engine==='image'||(busy(job)&&job.canCancel===false)?null:busy(job)?<IconButton label="取消翻譯" disabled={!!pending} onClick={()=>void update(job)}><X/></IconButton>:job.status!=='completed'&&<IconButton label="重新翻譯" disabled={!!pending||(job.engine==='gpt'?!status?.premium.automatic:!status?.configured)||items.some(j=>j.chapter_id===job.chapter_id&&busy(j))} onClick={()=>void update(job)}><RotateCw/></IconButton>}
        <IconButton label={'閱讀第 '+job.chapter_number+' 話'} onClick={()=>{
          writeLocal('language',targetOf(job));writeLocal('translated',true)
          writeLocal('edition',job.engine==='image'||job.engine==='gpt'?'image':'standard')
          go({area:'jobs',book:job.series_hid,read:job.chapter_id,imagePage:job.positions?.[0]})
        }}><ChevronRight/></IconButton>
      </div>
      {(job.status==='failed'||job.status==='review')&&job.error&&<div className="job-error">{job.error}</div>}
    </article>)}</div>
    {limit<filtered.length&&<button className="more" onClick={()=>setLimit(v=>v+30)}>顯示更多紀錄</button>}
  </>
}
