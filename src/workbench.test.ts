/// <reference types="node" />
import assert from 'node:assert/strict'
import test from 'node:test'
import type { Book, Chapter } from './types'
import { batchChapters, releaseGroups, readingSequence, editionRows, chapterBatch, chapterList, eligibleSelection, filterChapters, moreChapters } from './workbench'

function chapter(id: number, status: Chapter['status'], name = '', number = id): Chapter {
  return {
    id, status, name, number,
    series_hid: 'active-series',
    volume: 1,
    language: 'en',
    page_count: 3,
    translated_pages: status === 'completed' ? 3 : 0,
    updated_at: '2026-09-30T00:00:00.000Z',
  }
}

test('a paused source exposes all known chapters across a catalogue gap, without inventing the missing ones',()=>{
  const book={chapters:[chapter(5,'ready'),chapter(1,'ready')],complete:false,chapterPages:{1:[5]},lastPage:3} as unknown as Book
  assert.deepEqual(chapterList(book,false,'all','').matching.map(c=>c.number),[5])
  const local=chapterList(book,true,'all','','',true)
  assert.deepEqual(local.matching.map(c=>c.number),[1,5])
  assert.equal(local.nextPage,null)
})

test('source filtering preserves distinct release IDs for searches, selections and adjacent chapters',()=>{
  const edition=(id:number,number:number,group:string)=>({...chapter(id,id===5?'completed':'ready','',number),group})
  const editions=[edition(8,2,'South'),edition(7,2,'North'),edition(6,1,'South'),edition(5,1,'North'),edition(4,1,'North')]
  const book={chapters:[editions[0],editions[3]],editions,complete:true} as Book
  assert.deepEqual(releaseGroups(book),['North','South'])
  assert.equal(chapterList(book,false,'all','').matching.length,5)
  assert.deepEqual(chapterList(book,true,'all','','South').matching.map(c=>c.id),[6,8])
  assert.deepEqual(chapterList(book,true,'completed','1','North').matching.map(c=>c.id),[5])
  assert.deepEqual(eligibleSelection(editionRows(book,'South'),new Set([5,6])).map(c=>c.id),[6])
  assert.deepEqual(batchChapters(book,'').map(c=>c.id),[8,5])
  assert.deepEqual(batchChapters({...book,editions:[...editions].reverse()},'North').map(c=>c.id),[5,7])
  assert.deepEqual(readingSequence(book,4).map(c=>c.id),[7,4])
  assert.deepEqual(readingSequence(book,8).map(c=>c.id),[8,6])
  assert.deepEqual(editionRows({chapters:book.chapters} as Book),book.chapters)
})

test('switching books cannot submit chapter IDs retained from the previous book', () => {
  const activeChapters = [chapter(201, 'ready'), chapter(202, 'completed')]
  const oldSelection = new Set([101, 102])

  assert.deepEqual(eligibleSelection(activeChapters, oldSelection), [])
  assert.deepEqual(eligibleSelection(activeChapters, new Set([...oldSelection, 201])).map((item) => item.id), [201])
  assert.deepEqual(eligibleSelection([], new Set([201])), [])
})

test('a selected chapter becoming queued or translating is excluded before submission', () => {
  const selected = new Set([1, 2, 3, 4, 5, 6])
  const refreshedChapters = [
    chapter(1, 'ready'), chapter(2, 'queued'), chapter(3, 'translating'),
    chapter(4, 'failed'), chapter(5, 'needs_retranslation'), chapter(6, 'completed'),
  ]

  assert.deepEqual(eligibleSelection(refreshedChapters, selected).map((item) => item.id), [1, 4, 5, 6])
  assert.deepEqual([...selected], [1, 2, 3, 4, 5, 6], 'checking eligibility must not discard the stored selection')
})

test('shared GPT versions supersede old free failures without hiding partial or ongoing work',()=>{
  const done={...chapter(1,'failed'),premiumPages:3}
  const partial={...chapter(2,'ready'),premiumPages:1}
  const active={...chapter(3,'ready'),premiumPages:1,premiumBusy:true}
  const all=[done,partial,active]
  assert.deepEqual(filterChapters(all,'completed',''),[done])
  assert.deepEqual(filterChapters(all,'failed',''),[partial])
  assert.deepEqual(filterChapters(all,'pending',''),[partial])
  assert.deepEqual(eligibleSelection(all,new Set([1,2,3])),[done,partial])
})

const statuses = [
  chapter(1, 'ready', 'A new start'),
  chapter(2, 'queued', 'The waiting room'),
  chapter(3, 'translating', 'A new journey'),
  chapter(4, 'completed', 'A new friend'),
  chapter(5, 'failed', 'A new chance'),
  chapter(6, 'needs_retranslation', 'The return'),
]

test('pending shows chapters that need translation while excluding completed and active jobs', () => {
  assert.deepEqual(filterChapters(statuses, 'pending', '').map((item) => item.id), [1, 5, 6])
})

test('needs-attention filter contains failures and retranslation requests, but not untouched chapters', () => {
  assert.deepEqual(filterChapters(statuses, 'failed', '').map((item) => item.id), [5, 6])
  assert.deepEqual(filterChapters(statuses, 'completed', '').map((item) => item.id), [4])
  assert.deepEqual(filterChapters(statuses, 'all', '').map((item) => item.id), [1, 2, 3, 4, 5, 6])
})

test('chapter search trims whitespace and matches titles without case sensitivity', () => {
  assert.deepEqual(filterChapters(statuses, 'all', '  NEW  ').map((item) => item.id), [1, 3, 4, 5])
  assert.deepEqual(filterChapters(statuses, 'all', '  ').map((item) => item.id), [1, 2, 3, 4, 5, 6])
  assert.deepEqual(filterChapters(statuses, 'all', 'missing title'), [])
})

test('chapter query uses displayed chapter numbers, including fractional chapters, rather than database IDs', () => {
  const chapters = [chapter(90001, 'ready', '番外篇', 12.5), chapter(90002, 'ready', '重逢', 13)]

  assert.deepEqual(filterChapters(chapters, 'all', '12.5').map((item) => item.id), [90001])
  assert.deepEqual(filterChapters(chapters, 'all', '番外').map((item) => item.id), [90001])
  assert.deepEqual(filterChapters(chapters, 'all', '90001'), [])
})

test('chapter query narrows the status filter rather than reintroducing other statuses', () => {
  assert.deepEqual(filterChapters(statuses, 'pending', 'new').map((item) => item.id), [1, 5])
  assert.deepEqual(filterChapters(statuses, 'failed', 'new').map((item) => item.id), [5])
  assert.deepEqual(filterChapters(statuses, 'completed', 'return'), [])
})

test('series progress weights pages, counts the newest retry once, and preserves the scope of a filter',async()=>{
  const {groupJobs,progressOf}=await import('./workbench')
  const job=(n:number,current:number,total:number,status:import('./types').Job['status']):import('./types').Job=>({
    id:n+'-'+status,series_hid:'abc',series_title:'A',engine:'gpt',chapter_number:n,chapter_id:n,
    current_page:current,total_pages:total,status,model:'gpt',error:'',created_at:'',
  })
  const running=job(2,19,28,'running'),done=job(1,34,34,'completed')
  const groups=groupJobs([running,done,job(3,0,28,'queued'),job(2,18,28,'failed'),
    {...done,engine:'image',positions:[1]}, {...done,series_hid:'another'}])
  assert.equal(groups.length,2)
  assert.equal(groups[0].corrections.length,1)
  assert.equal(groups[0].rows.length,3)
  assert.deepEqual(groups[0].rows.map(j=>j.chapter_number),[1,2,3])
  assert.deepEqual(groups[0].summary,{completed:1,total:90,done:53,percent:59,unit:'頁'})
  assert.equal(progressOf([running]).percent,68)
  assert.equal(progressOf([job(1,28,28,'review')]).percent,99)
  assert.equal(progressOf([done,job(2,0,0,'queued')]).unit,'話')
  assert.equal(progressOf([done,job(2,0,0,'queued')]).percent,50)
  const waiting=Array.from({length:42},(_,i)=>job(i+3,0,0,'queued'))
  const some=progressOf([job(1,96,97,'review'),job(2,45,106,'running'),...waiting])
  assert.deepEqual(some,{completed:0,done:0,total:44,percent:3,unit:'話'})
  assert.equal(progressOf([job(1,96,97,'review'),job(2,104,106,'running'),...waiting]).percent,4)
  assert.equal(progressOf(waiting).percent,0)
  assert.equal(progressOf([done,job(2,28,28,'completed'),job(3,28,28,'completed')]).percent,100)
})

test('a cover groups releases by series ID and scopes chapter links, corrections and progress by source',async()=>{
  const {groupJobs}=await import('./workbench')
  const a:import('./types').Job={
    id:'a',series_hid:'one',series_title:'A',engine:'gpt',chapter_number:1,chapter_id:10,group:'A',
    current_page:20,total_pages:20,status:'completed',model:'gpt',error:'',created_at:'',
  }
  const b={...a,id:'b',chapter_id:11,group:'B',status:'running' as const,current_page:5,total_pages:40}
  const edit={...a,id:'c',engine:'image' as const,positions:[3],current_page:1,total_pages:1}
  const items=[b,a,edit,{...b,id:'old',status:'failed' as const},{...a,series_hid:'two'}]
  const all=groupJobs(items)
  assert.equal(all.length,2)
  assert.deepEqual(all[0].sources,['A','B'])
  assert.equal(all[0].versions,true)
  assert.equal(all[0].summary.total,60)
  assert.equal(all[0].summary.done,25)
  assert.equal(all[0].activity.failed,0)
  const picked=new Map([['one','B']])
  const [first,second]=groupJobs(items,'all',picked)
  assert.deepEqual(first.rows.map(j=>j.chapter_id),[11])
  assert.equal(first.corrections.length,0)
  assert.equal(first.summary.percent,13)
  assert.equal(first.summary.total,40)
  assert.equal(second.source,'A')
  assert.equal(second.summary.total,20)
  assert.equal(second.summary.percent,100)
  const [completed]=groupJobs(items,'completed',picked)
  assert.equal(completed.source,'')
  assert.deepEqual(completed.rows.map(j=>j.chapter_id),[10])
  assert.deepEqual([...completed.matchingSources],['A'])
  assert.equal(completed.summary.percent,42)
  assert.deepEqual(completed.corrections,[edit])
  assert.deepEqual(groupJobs(items,'failed'),[])
  assert.equal(groupJobs([edit,edit])[0].editCount,1)
  const failedEdit={...edit,status:'failed' as const,current_page:0}
  const [mixed]=groupJobs([a,failedEdit])
  assert.equal(mixed.summary.percent,100)
  assert.equal(mixed.summary.total,20)
  assert.equal(mixed.activity.failed,0)
  assert.equal(mixed.editActivity?.failed,1)
  assert.equal(groupJobs([a,edit,failedEdit])[0].editActivity?.failed,0)
  assert.equal(groupJobs([failedEdit])[0].activity.failed,1)
  assert.equal(groupJobs([failedEdit])[0].editActivity,undefined)
})

const numbers=(book:Book,ascending=false)=>chapterList(book,ascending,'all','').matching.map(c=>c.number)
function partial(pages:Record<number,number[]>,lastPage=6):Book{
  const all=new Set([...Object.values(pages).flat(),0,117,256])
  return {chapters:[...all].map((n,i)=>chapter(100+i,'ready','',n)),chapterPages:pages,lastPage,
    complete:Object.keys(pages).length===lastPage} as Book
}
test('oldest starts at the final source page and latest at the first, even with detached shortcuts and an exact search',async()=>{
  let book=partial({1:[256,255,254.5,254]})
  assert.deepEqual(numbers(book),[256,255,254.5,254])
  assert.deepEqual(numbers(book,true),[])
  assert.equal(chapterList(book,true,'all','').nextPage,6)
  assert.equal(chapterList(book,false,'all','').nextPage,2)
  assert.equal(chapterList(book,false,'all','117').matching[0].number,117)
  const calls:number[]=[]
  const load=async(page:number)=>{
    calls.push(page)
    const source:Record<number,number[]>={6:[2,1,0],5:[3,2.5,2],2:[254,253,252]}
    return book=partial({...book.chapterPages,[page]:source[page]})
  }
  book=await moreChapters(book,true,'all',3,load)
  assert.deepEqual(numbers(book,true),[0,1,2])
  book=await moreChapters(book,false,'all',6,load)
  assert.deepEqual(numbers(book),[256,255,254.5,254,253,252])
  book=await moreChapters(book,true,'all',5,load)
  assert.deepEqual(numbers(book,true),[0,1,2,2.5,3])
  assert.deepEqual(calls,[6,2,5])
  assert.equal(chapterList(book,false,'all','').nextPage,3)
  assert.equal(chapterList(book,true,'all','').nextPage,4)
})
test('one click advances past duplicate-only pages, stops on no progress and preserves order through completion',async()=>{
  const book=partial({1:[256,255],5:[2,1,0]},5)
  const pages={...book.chapterPages}
  const calls:number[]=[]
  const load=async(page:number)=>{
    calls.push(page)
    pages[page]=page===2?[255]:page===3?[255,254]:[117,2]
    return partial(pages,5)
  }
  const next=await moreChapters(book,false,'all',3,load)
  assert.deepEqual(calls,[2,3])
  assert.deepEqual(numbers(next),[256,255,254])
  const done=await moreChapters(next,true,'all',7,load)
  assert.deepEqual(numbers(done,true),[0,1,2,117,254,255,256])
  assert.deepEqual(numbers(done),numbers(done,true).reverse())
  assert.equal(chapterList(done,true,'all','').nextPage,null)
  await assert.rejects(moreChapters(book,false,'all',chapterBatch,async()=>book),/未有更新/)
  await assert.rejects(moreChapters(book,true,'all',chapterBatch,async()=>{throw Error('offline')}),/offline/)
})
test('a detached first chapter never jumps ahead of the second source page in either direction',async()=>{
  const newest=Array.from({length:20},(_,i)=>25-i)
  const book={...partial({1:newest},2),chapters:[...newest,1].map(n=>chapter(n,'ready','',n))}
  const all=Array.from({length:25},(_,i)=>1+i)
  assert.deepEqual(numbers(book),newest)
  assert.deepEqual(numbers(book,true),[])
  for(const ascending of [false,true]){
    const calls:number[]=[]
    const done=await moreChapters(book,ascending,'all',chapterBatch,async p=>{
      calls.push(p)
      return {...book,complete:true,chapters:all.map(n=>chapter(n,'ready','',n))}
    })
    assert.deepEqual(calls,[2])
    assert.deepEqual(numbers(done,ascending),ascending?all:[...all].reverse())
  }
})

test('both ends keep the same depth midway through a long catalogue and only append at the end',async()=>{
  const all=Array.from({length:257},(_,i)=>256-i)
  const pages:Record<number,number[]>={}
  for(let i=0;i<all.length;i+=6)pages[i/6+1]=all.slice(Math.max(0,i-1),i+6)
  const last=Object.keys(pages).length
  let book=partial({1:pages[1]},last)
  const load=async(p:number)=>{
    assert.equal(book.chapterPages?.[p],undefined)
    return book=partial({...book.chapterPages,[p]:pages[p]},last)
  }
  let previous:number[]=[]
  for(const goal of [chapterBatch,80,120]){
    book=await moreChapters(book,false,'all',goal,load)
    const visible=numbers(book).slice(0,goal)
    assert.deepEqual(visible.slice(0,previous.length),previous)
    assert.equal(visible.length-previous.length,40)
    assert.deepEqual(visible,all.slice(0,goal))
    previous=visible
  }
  const depth=previous.length
  for(const ascending of [true,false,true]){
    book=await moreChapters(book,ascending,'all',depth,load)
    assert.deepEqual(numbers(book,ascending).slice(0,depth),(ascending?[...all].reverse():all).slice(0,depth))
  }
  assert.equal(book.complete,false)
  book=await moreChapters(book,true,'all',depth+chapterBatch,load)
  assert.equal(book.complete,true)
  assert.deepEqual(numbers(book),all)
  assert.deepEqual(numbers(book,true),[...all].reverse())
})

test('long catalogues sort all available rows numerically before limiting either end',()=>{
  const book=partial({1:Array.from({length:256},(_,i)=>i+1)},1)
  assert.equal(numbers(book,true).slice(0,80).at(-1),79)
  assert.equal(numbers(book,false).slice(0,80).at(-1),177)
  assert.equal(numbers(book,false).slice(0,160).at(-1),97)
  assert.equal(new Set(numbers(book,true)).size,257)
  assert.equal(chapterList(book,true,'all','').nextPage,null)
})
