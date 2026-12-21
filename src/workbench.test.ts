/// <reference types="node" />
import assert from 'node:assert/strict'
import test from 'node:test'
import type { Chapter } from './types'
import { eligibleSelection, filterChapters } from './workbench'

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
  assert.equal(groups.length,3)
  assert.deepEqual(groups[0].summary,{completed:1,total:90,done:53,percent:59,unit:'頁'})
  assert.equal(progressOf([running]).percent,68)
  assert.equal(progressOf([job(1,28,28,'review')]).percent,99)
  assert.equal(progressOf([done,job(2,0,0,'queued')]).unit,'話')
  assert.equal(progressOf([done,job(2,0,0,'queued')]).percent,50)
  assert.equal(progressOf([done,job(2,28,28,'completed'),job(3,28,28,'completed')]).percent,100)
})
