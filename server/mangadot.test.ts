import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import sharp from 'sharp'
import { Store } from './db.js'
import { Catalogues } from './catalogues.js'
import { LibraryMedia } from './media.js'
import type { ComicSource } from './comix.js'
import { MangaDot } from './mangadot.js'
import { isMangaDotHid, isMangaDotChapter } from './mangadot-links.js'
import { allRatings } from './filters.js'
import type { SourceSeries } from './types.js'

const base = 'https://mangadot.net'
const all = { content_rating: allRatings }
const url = base + '/manga/47'
const work = { id: 47, title: 'Sky', status: 'Completed', authors: '["Writer"]', country_of_origin: 'KR',
  title_native: '하늘', photo: '/uploads/123456789.webp', chapter_count: 2, content_rating: 'safe', is_adult: false }
const entry = { id: 119, language: 'en', source: 'user', chapter_number: 1.5, page_count: 2, groups: [{ name: 'Blue' }] }
const pageUrl = '/chapters/manga_47/user_0_ch1_5_en_80ac/'
const reader = () => ({
  isVolume: false, source: 'user', chapter: { source: 'user', manga: { id: 47 },
    chapter: { ...entry, manga_id: 47, status: 'approved', type: 'chapter' },
    images: ['001','002'].map(id => ({ url: pageUrl + id + '.webp', w: 100, h: 120 })),
  },
})

function html(page: string, data: unknown) {
  const table: unknown[] = []
  const encode = (v: unknown): number => {
    const n = table.push(null)-1
    table[n] = Array.isArray(v) ? v.map(encode) : v && typeof v === 'object'
      ? Object.fromEntries(Object.entries(v).map(([k,value])=>['_'+encode(k),encode(value)])) : v
    return n
  }
  encode({ loaderData: { ['pages/'+page]: data } })
  return new Response('<script>window.__reactRouterContext.streamController.enqueue(' +
    JSON.stringify(JSON.stringify(table)+'\n') + ');</script>', { headers: { 'content-type': 'text/html; charset=utf-8' } })
}

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'tc-dot-'))
  const store = new Store(dir)
  let time = Date.now()
  t.mock.method(Date,'now',()=>time+=650)
  const data = await sharp({ create: { width: 100, height: 120, channels: 3, background: 'white' } }).webp().toBuffer()
  const calls: URL[] = []
  const state = {
    missing: 0, total: 4,
    detail: { ...work }, reader: reader(),
    list: [entry, { ...entry, id: 200, groups: [{name:'Sea'}] }, { ...entry, id: 118, language: 'jp' }],
    titles: [work, { ...work, id: 48, content_rating: 'erotica', is_adult: true },
      { ...work, id: 49, content_rating: 'unknown' }, { ...work, id: 50, is_adult: true }],
  }
  const source = new MangaDot(store, async input => {
    const uri = new URL(String(input))
    calls.push(uri)
    assert.equal(uri.origin,base)
    if (uri.pathname === '/api/search') return Response.json({ manga_list: state.titles,
      pagination: { current_page: 1, total_results: state.total, per_page: 28 } })
    if (uri.pathname === '/manga/47') return html('MangaDetailPage',{mangaData:{manga:state.detail}})
    if (uri.pathname === '/api/manga/47/chapters/list') return Response.json(state.list)
    if (uri.pathname === '/chapter/119') return html('ChapterReaderPage',state.reader)
    if (state.missing && uri.pathname.startsWith(pageUrl)) return new Response('', { status: state.missing })
    if (uri.pathname.endsWith('.webp')) return new Response(new Uint8Array(data),{headers:{'content-type':'image/webp'}})
    throw Error('unexpected request')
  })
  t.after(async () => { await source.close(); store.db.close(); rmSync(dir,{recursive:true,force:true}) })
  return { state, calls, source, store, dir }
}

async function reading(t: TestContext) {
  const { source, store, dir, state, calls } = await setup(t)
  const catalogues = new Catalogues(store, { async close() {} } as ComicSource, dir, { mangadot: source })
  const media = new LibraryMedia(dir, store, catalogues)
  const hid = (await source.search(url)).items[0].hid
  const book = await catalogues.mangadot.load(hid)
  const row = book.editions.find(c => c.source_url.endsWith('/chapter/119?source=user'))!
  store.upsertPages(row.id, await catalogues.getChapterPages(row))
  const reads = () => calls.filter(call => call.pathname === '/chapter/119').length
  return { id: row.id, state, media, store, reads }
}

test('parallel missing MangaDot images refresh one changed manifest and invalidate obsolete translations', async t => {
  const { id, state, media, store, reads } = await reading(t)
  store.updatePage(id, 1, { translated_path: 'old.webp', status: 'completed' })
  state.missing = 404
  for (const image of state.reader.chapter.images) image.url = image.url.replace('80ac', 'ffee')
  const pages = await Promise.all([media.original(id, 1), media.original(id, 2)])
  assert.ok(pages.every(p => p.length > 0))
  assert.equal(reads(), 2)
  assert.ok(store.listPages(id).every(p => p.source_url.includes('ffee') && p.original_path && !p.translated_path))
})

test('unchanged MangaDot manifests do not trigger a retry loop', async t => {
  const { id, state, media, reads } = await reading(t)
  state.missing = 410
  for (const n of [1, 2, 1]) await assert.rejects(media.original(id, n), /找不到/)
  assert.equal(reads(), 2)
})

test('a refused image is not retried as a missing manifest', async t => {
  const { id, state, media, reads } = await reading(t)
  state.missing = 403
  await assert.rejects(media.original(id, 1), /拒絕/)
  assert.equal(reads(), 1)
})

test('MangaDot discovery and search use explicit rating selections and supported sorts', async t => {
  const { source,calls,state } = await setup(t)
  state.total = 71000
  const ratings = (items: SourceSeries[]) => items.map(row => row.contentRating)
  const safe = await source.search('Sky & Sun')
  assert.equal(safe.meta.total,71000)
  assert.deepEqual(ratings(safe.items),['safe'])
  assert.equal(calls[0].searchParams.get('adult'),'0')
  assert.equal(calls[0].searchParams.get('search'),'Sky & Sun')
  const discovery = await source.discover(all)
  for (const rows of Object.values(discovery)) assert.deepEqual(ratings(rows),['safe','erotica'])
  assert.deepEqual(calls.slice(1).map(r=>r.searchParams.get('sortBy')),['views','latest','rating'])
  assert.ok(calls.slice(1).every(r=>r.searchParams.get('adult')==='both' && r.searchParams.get('content_rating')===allRatings))
  const selected = await source.search('',1,{content_rating:'erotica,pornographic'})
  assert.deepEqual(ratings(selected.items),['erotica'])
  assert.equal(calls.at(-1)?.searchParams.get('adult'),'1')
  await assert.rejects(source.search('',1,{sort:'year:desc'}),/不支援/)
  await assert.rejects(source.search('',1,{content_rating:'unknown'}),/無效/)
  assert.equal((await source.search('https://example.org/manga/47')).items.length,0)
  assert.equal(calls.length,5)
})

test('MangaDot pasted links, direct books and cover registration recheck the public title',async t=>{
  const { source, state, calls } = await setup(t)
  state.detail = { ...work, content_rating: 'pornographic', is_adult: true }
  assert.deepEqual((await source.search(url)).items,[])
  assert.ok(!source.acceptsCover(base+work.photo))
  const [title] = (await source.search(url+'?q=1',1,all)).items
  assert.ok(isMangaDotHid(title.hid))
  assert.equal(title.url,url)
  assert.deepEqual(title.authors,['Writer'])
  assert.equal(title.type,'manhwa')
  assert.equal(title.status,'finished')
  assert.ok(source.acceptsCover(base+work.photo))
  await source.downloadSource(base+work.photo)
  await assert.rejects(source.downloadSource(base+'/uploads/another12.webp'),/無效/)
  await assert.rejects(source.book(title.hid),/分級/)
  state.detail.id++
  await assert.rejects(source.book(title.hid,1,'',all),/不完整/)
  assert.ok(calls.every(r=>!r.pathname.includes('chapters')))
})

test('MangaDot preserves multiple groups per decimal chapter and binds downloads to the registered edition',async t=>{
  const { source, calls, state } = await setup(t)
  const hid = (await source.search(url)).items[0].hid
  const book = await source.book(hid,1,'1.5')
  assert.deepEqual(book.chapters.map(ch=>ch.group),['Sea','Blue'])
  const [second,first] = book.chapters
  assert.ok(isMangaDotChapter(first.id) && isMangaDotChapter(second.id))
  assert.notEqual(first.id,second.id)
  assert.ok(first.url.endsWith('/chapter/119?source=user'))
  await assert.rejects(source.getChapterPages({...first,url:second.url}))
  const pages = await source.getChapterPages(first)
  assert.equal(pages.length,2)
  assert.deepEqual({...source.dimensions(pages[1].url)},{width:100,height:120})
  const request = { chapterUrl:first.url, pagePosition:1 }
  assert.ok((await source.downloadSource(pages[0].url,request)).body.length)
  const before = calls.length
  await assert.rejects(source.downloadSource(pages[0].url,{...request,chapterUrl:second.url}))
  await assert.rejects(source.downloadSource(pages[1].url,request))
  await assert.rejects(source.downloadSource(pages[0].url))
  assert.equal(calls.length,before)
  state.list = [entry,entry]
  await assert.rejects(source.book(hid),/不完整/)
  assert.ok(source.validChapter(first.url,first.id,hid))
  assert.ok(source.validChapter(second.url,second.id,hid))
  state.list = [state.list[0]]
  await source.book(hid)
  assert.equal(source.validChapter(second.url,second.id,hid),false)
  state.list = [{ ...entry, page_count:3 }]
  await source.book(hid)
  await assert.rejects(source.downloadSource(pages[0].url,request))
  await assert.rejects(source.getChapterPages(first))
})

test('MangaDot rejects mismatched, unapproved and incomplete reader documents without registering pages',async t=>{
  const { source, state, store } = await setup(t)
  const hid = (await source.search(url)).items[0].hid
  const chapter = (await source.book(hid)).chapters.at(-1)!
  const invalid: ((v:ReturnType<typeof reader>)=>void)[] = [
    v=>v.isVolume=true, v=>v.source='chapter', v=>v.chapter.chapter.status='pending',
    v=>v.chapter.manga.id=40, v=>v.chapter.chapter.manga_id=40, v=>v.chapter.chapter.id++,
    v=>v.chapter.chapter.chapter_number=2, v=>v.chapter.images.pop(),
    v=>v.chapter.images.reverse(), v=>v.chapter.images[0].h=0,
    v=>v.chapter.images[1].url=v.chapter.images[1].url.replace('80ac','1234'),
    v=>v.chapter.images[1].url=v.chapter.images[1].url.replace('manga_47','manga_42'),
  ]
  for (const edit of invalid) {
    state.reader=reader()
    edit(state.reader)
    await assert.rejects(source.getChapterPages(chapter),/不完整/)
  }
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM dot_pages').get()?.n,0)
})
