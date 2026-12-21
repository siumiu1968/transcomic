import type { Book, Chapter, Job } from './types'

export type ChapterFilter = 'all' | 'pending' | 'completed' | 'failed'
export function gptReady(c: Chapter): boolean {
  return c.page_count > 0 && c.premiumPages === c.page_count
}
export function translatedChapter(c: Chapter): boolean {
  return gptReady(c) || c.status === 'completed'
}
export function isBusy(chapter: Chapter): boolean {
  return !!chapter.premiumBusy || chapter.status === 'queued' || chapter.status === 'translating'
}
export function eligibleSelection(chapters: Chapter[], selected: Set<number>): Chapter[] {
  return chapters.filter((chapter) => selected.has(chapter.id) && !isBusy(chapter))
}
export function filterChapters(chapters: Chapter[], filter: ChapterFilter, query: string): Chapter[] {
  const term = query.trim().toLocaleLowerCase()
  return chapters.filter((chapter) => {
    const matchesStatus = filter === 'all' ||
      (filter === 'pending' ? !translatedChapter(chapter) && !isBusy(chapter) :
        filter === 'failed' ? !isBusy(chapter) && !gptReady(chapter) &&
          (!!chapter.premiumPages || ['failed','needs_retranslation'].includes(chapter.status)) :
        translatedChapter(chapter))
    return matchesStatus && (!term || `${chapter.number} ${chapter.name}`.toLocaleLowerCase().includes(term))
  })
}

// A title can have several releases of one chapter, plus isolated rows from
// searches and Start reading. Only reveal pages contiguous with the chosen end.
export function chapterList(book:Book,ascending:boolean,filter:ChapterFilter,query:string){
  let nextPage:number|null=null
  let rows=book.chapters
  if(!book.complete&&!query.trim()&&(filter==='all'||filter==='pending')){
    const included=new Set<number>()
    let page=ascending&&book.lastPage?book.lastPage:1
    while(page>=1&&page<=book.lastPage&&book.chapterPages?.[page]){
      for(const n of book.chapterPages[page])included.add(n)
      page+=ascending?-1:1
    }
    nextPage=page>=1&&page<=Math.max(book.lastPage,1)?page:null
    rows=rows.filter(c=>included.has(c.number))
  }
  const matching=filterChapters(rows,filter,query)
  matching.sort((a,b)=>ascending?a.number-b.number:b.number-a.number)
  return {matching,nextPage}
}

export async function moreChapters(initial:Book,ascending:boolean,filter:ChapterFilter,load:(page:number)=>Promise<Book>){
  let book=initial
  let list=chapterList(book,ascending,filter,'')
  const count=list.matching.length
  const visited=new Set<number>()
  // A source page can consist entirely of alternate releases of the same
  // chapter. On a first visit, avoid stopping on an isolated chapter 0.
  const goal=count===0&&ascending&&filter==='all'?2:count+1
  while(list.nextPage!==null&&list.matching.length<goal){
    const page=list.nextPage
    if(page<1||page>1000||visited.has(page))throw new Error('目錄未有更新，請再試。')
    visited.add(page)
    book=await load(page)
    list=chapterList(book,ascending,filter,'')
  }
  return book
}
export function statusLabel(status: Chapter['status'] | Job['status']): string {
  return ({ ready: '未翻譯', queued: '等候中', translating: '翻譯中', running: '翻譯中', review: '待核對', completed: '已完成', failed: '失敗', cancelled: '已取消', needs_retranslation: '需要重譯' })[status] ?? status
}
export function seriesStatusLabel(status: string): string {
  return ({ releasing: '連載中', finished: '已完結', on_hiatus: '休刊中', cancelled: '已取消' })[status] ?? status ?? '未知狀態'
}
export function synopsisText(value: string): string {
  return value.replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/gu, '$1').replace(/[*_~`#>]+/gu, '').replace(/\s+/gu, ' ').trim()
}

export function jobBusy(job:Job) {
  return job.status==='queued'||job.status==='running'
}

export function progressOf(jobs:Job[]){
  const completed=jobs.filter(j=>j.status==='completed').length
  const byPage=jobs.every(j=>j.total_pages>0)
  const total=byPage?jobs.reduce((n,j)=>n+j.total_pages,0):jobs.length
  const done=byPage?jobs.reduce((n,j)=>n+Math.min(j.total_pages,Math.max(0,j.current_page)),0):completed
  const percent=total?Math.min(completed===jobs.length?100:99,Math.round(100*done/total)):0
  return {completed,total,done,percent,unit:byPage?'頁':'話'}
}

// Count each requested chapter once, irrespective of retries, status filters or pagination.
// Individual page corrections are separate from chapter translations.
export function groupJobs(items:Job[]){
  const groups=new Map<string,Job[]>()
  const seen=new Set<string>()
  for(const job of items){
    const key=job.series_hid+'/'+job.engine
    const unit=key+'/'+job.chapter_id+(job.engine==='image'?'/'+job.positions?.join(','):'')
    if(seen.has(unit))continue
    seen.add(unit)
    if(!groups.has(key))groups.set(key,[])
    groups.get(key)!.push(job)
  }
  return [...groups].map(([key,rows])=>({key,rows,summary:progressOf(rows)}))
}
