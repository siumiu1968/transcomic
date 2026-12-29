import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import sharp from 'sharp'
import { Store } from './db.js'
import { SourcePause } from './comix.js'
import {
  Atsumaru, atsumaruTitleId, isAtsumaruChapter, isAtsumaruCover, isAtsumaruHid, isAtsumaruPage,
} from './atsumaru.js'

const title = {
  id: 'BcD4e', medium: 'Comic', isAdult: false, hidden: false, mbContentRating: 'Safe', chapterCount: 2,
  title: 'Sky', otherNames: ['Sky', '空'], authors: ['A. Writer'], status: 'Ongoing', type: 'Manga',
  releaseYear: 2020, mbRating: 8.5, posterMedium: '/static/posters/testPoster-w360.avif',
}
const titleUrl = 'https://atsu.moe/manga/' + title.id
const cover = 'https://cdn.atsu.moe' + title.posterMedium
const detail = {
  synopsis: 'A traveller watches the sky.',
  ...title, poster: { largeImage: 'posters/testPoster-large.avif' }, genres: [{ name: 'Adventure' }],
  scanlators: [{ id: 'group', name: 'Team A' }], lockedChapters: [{ id: 'locked12' }],
}
const release = { id: 'chapterA', number: 1.5, title: 'Hello', scanlationMangaId: 'group', official: true, pageCount: 2 }
const chapterUrl = 'https://atsu.moe/read/' + title.id + '/' + release.id
const pages = [0, 1].map(number => ({
  number, image: '/static/pages/' + title.id + '/' + release.id + '/' + number + '.webp', width: 32, height: 45,
}))
const pageUrl = 'https://cdn.atsu.moe' + pages[0].image
const imageRequest = { chapterUrl, pagePosition: 1 }
const search = '/collections/manga/documents/search'
const chapters = '/api/manga/allChapters'
const manifest = '/api/read/chapter'
const results = (rows: unknown[], page = 1, found = rows.length) => Response.json({
  page, found, hits: rows.map(document => ({ document })),
})

function fixture(t: TestContext, handler?: (url: URL) => Response | undefined) {
  const root = mkdtempSync(join(tmpdir(), 'tc-ats-'))
  const store = new Store(root)
  const calls: URL[] = []
  let now = Date.now()
  t.mock.method(Date, 'now', () => (now += 600))
  const send: typeof fetch = async (input, options) => {
    const url = new URL(String(input))
    calls.push(url)
    assert.equal(options?.credentials, 'omit')
    assert.equal(options?.method, 'GET')
    assert.equal(options?.redirect, 'manual')
    assert.deepEqual([...new Headers(options.headers).keys()], ['accept', 'user-agent'])
    assert.equal(url.protocol, 'https:')
    assert.ok(!url.pathname.startsWith('/read/'))
    const custom = handler?.(url)
    if (custom) return custom
    if (url.hostname === 'atsu.moe') {
      switch (url.pathname) {
        case search: return results([title])
        case '/api/manga/page': return Response.json({ mangaPage: detail })
        case chapters: return Response.json({ chapters: [release] })
        case manifest: return Response.json({ readChapter: { id: release.id, pages } })
      }
    }
    assert.ok([cover, pageUrl].includes(url.href))
    const image = sharp({ create: { width: 32, height: 45, channels: 3, background: 'white' } })
    const data = url.href === cover ? await image.avif().toBuffer() : await image.webp().toBuffer()
    return new Response(new Uint8Array(data), { headers: { 'content-type': url.href === cover ? 'image/avif' : 'image/webp' } })
  }
  const source = new Atsumaru(store, send)
  t.after(async () => { await source.close(); store.db.close(); rmSync(root, { recursive: true, force: true }) })
  return { source, store, send, calls }
}

test('Atsumaru recognises case-sensitive canonical links and reserved namespaces only', () => {
  assert.equal(atsumaruTitleId(titleUrl + '?lang=en'), title.id)
  assert.equal(atsumaruTitleId(titleUrl.slice(8)), title.id)
  for (const link of ['http://atsu.moe/manga/Ab', 'https://atsu.moe.evil/manga/Ab', 'https://name@atsu.moe/manga/Ab',
    'https://atsu.moe/manga/A%2fb', 'https://atsu.moe/manga/../a', chapterUrl, titleUrl + '/more']) {
    assert.equal(atsumaruTitleId(link), undefined)
  }
  assert.ok(isAtsumaruHid('ats' + 'a'.repeat(20)))
  assert.ok(!isAtsumaruHid('mdx' + 'a'.repeat(20)))
  assert.ok(isAtsumaruChapter(70_000_000_000_000) && isAtsumaruChapter(79_999_999_999_999))
  assert.ok(!isAtsumaruChapter(80_000_000_000_000) && !isAtsumaruChapter(7))
  assert.ok(isAtsumaruCover(cover) && !isAtsumaruCover(cover + '?next=x'))
  assert.ok(isAtsumaruPage(pageUrl) && !isAtsumaruPage(pageUrl.replace('0.webp', '../1.webp')))
  assert.ok(!isAtsumaruPage(pageUrl.replace('cdn.atsu.moe', 'cdn.atsu.moe.evil')))
})

test('ratings are checked twice and a pasted URL only matches the exact title', async t => {
  const rows = [title, { ...title, id: 'other' }, { ...title, id: 'adult', isAdult: true },
    { ...title, id: 'hidden', hidden: true }, { ...title, id: 'missing', mbContentRating: undefined },
    { ...title, id: 'explicit', mbContentRating: 'Erotica' }, { ...title, id: 'empty', chapterCount: 0 },
    { ...title, id: 'suggest', mbContentRating: 'Suggestive' }, { ...title, id: 'novel', medium: 'Novel' }]
  const { source, calls, store } = fixture(t, url => results(rows, Number(url.searchParams.get('page')), 12_000))
  const found = await source.search('Sky', 2, { sort: 'score:desc', content_rating: 'safe' })
  assert.equal(found.items.length, 2)
  assert.equal(found.meta.total, 10_000)
  assert.equal(calls[0].searchParams.get('sort_by'), 'mbRating:desc')
  assert.equal(calls[0].searchParams.get('per_page'), '28')
  assert.match(calls[0].searchParams.get('filter_by')!, /isAdult:=false.*mbContentRating:=\[`Safe`\]/)
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM ats_titles').get()?.n, 2)
  assert.deepEqual((await source.search(titleUrl)).items.map(item => item.url), [titleUrl])
  assert.ok(calls[1].searchParams.get('filter_by')?.includes('id:=[`BcD4e`]'))
  assert.equal((await source.search('https://invalid.example/manga/BcD4e')).items.length, 0)
  await assert.rejects(source.search('', 1, { content_rating: 'unknown' }), /篩選/)
  await assert.rejects(source.search('', 1, { sort: 'chapter_updated_at:desc' }))
  await assert.rejects(source.search('', 0))
  assert.equal(calls.length, 2)
})

test('Atsumaru uses exact MangaBaka ratings, including mixed and single selections, without changing defaults', async t => {
  const rows = [title, { ...title, id: 'other', mbContentRating: 'Suggestive' },
    { ...title, id: 'adult', mbContentRating: 'Erotica' },
    { ...title, id: 'explicit', mbContentRating: 'Pornographic', isAdult: true },
    { ...title, id: 'wrong', isAdult: true }, { ...title, id: 'unknown', mbContentRating: 'Other' },
    { ...title, id: 'badflag', isAdult: undefined }, { ...title, id: 'hidden', hidden: true }]
  const { source, calls } = fixture(t, () => results(rows))
  const content_rating = 'safe,suggestive,erotica,pornographic'
  const all = await source.search('Sky', 1, { content_rating })
  assert.deepEqual(all.items.map(item => item.contentRating), content_rating.split(','))
  const filter = calls[0].searchParams.get('filter_by')!
  assert.ok(filter.includes('mbContentRating:=[`Safe`,`Suggestive`,`Erotica`,`Pornographic`]'))
  assert.ok(!filter.includes('isAdult:=false'))
  for (const rating of content_rating.split(',')) {
    const list = await source.search('Sky', 1, { content_rating: rating })
    assert.deepEqual(list.items.map(item => item.contentRating), [rating])
    assert.ok(calls.at(-1)?.searchParams.get('filter_by')?.includes('mbContentRating:=[`' + rating[0].toUpperCase() + rating.slice(1) + '`]'))
  }
  assert.deepEqual((await source.search('Sky')).items.map(item => item.contentRating), ['safe', 'suggestive'])
  assert.ok(calls.at(-1)?.searchParams.get('filter_by')?.includes('isAdult:=false'))
})

test('Atsumaru applies opt-in to pasted URLs, book details and recent feed, rechecking classifications', async t => {
  const explicit = { ...title, mbContentRating: 'Pornographic', isAdult: true }
  const other = { ...title, id: 'other' }
  let changed = false
  const { source, calls } = fixture(t, url => {
    if (url.pathname === search) return results([explicit, other])
    if (url.pathname === '/api/home2/recentlyUpdated') return Response.json({ items: [explicit, other] })
    if (url.pathname === '/api/manga/page') return Response.json({ mangaPage: { ...detail, ...explicit,
      mbContentRating: changed ? 'Erotica' : explicit.mbContentRating } })
  })
  const only = { content_rating: 'pornographic' }
  assert.deepEqual((await source.search(titleUrl)).items, [])
  const hid = (await source.search(titleUrl, 1, only)).items[0].hid
  await assert.rejects(source.book(hid), /可閱讀範圍/)
  assert.equal((await source.book(hid, 1, '', only)).chapters.length, 1)
  assert.equal(calls.filter(url => url.pathname === chapters).length, 1)
  changed = true
  await assert.rejects(source.book(hid, 1, '', only), /可閱讀範圍/)
  assert.equal(calls.filter(url => url.pathname === chapters).length, 1)
  const shelf = await source.discover(only)
  for (const items of [shelf.trending, shelf.updates, shelf.newTitles]) assert.deepEqual(items.map(item => item.hid), [hid])
  const mixed = await source.discover({ content_rating: 'safe,pornographic' })
  assert.deepEqual(mixed.updates.map(item => item.contentRating), ['safe', 'pornographic'])
  const standard = await source.discover()
  for (const items of [standard.trending, standard.updates, standard.newTitles]) assert.deepEqual(items.map(item => item.contentRating), ['safe'])
  assert.deepEqual(calls.filter(url => url.pathname === '/api/home2/recentlyUpdated')
    .map(url => url.searchParams.get('adult')), ['1', null, '1', null])
})

test('discover uses real updates in feed order, with a single bounded rating lookup', async t => {
  const next = { ...title, id: 'other' }
  const { source, calls } = fixture(t, url => {
    if (url.pathname === '/api/home2/recentlyUpdated') {
      return Response.json({ items: [next, title, title, { ...title, id: 'bad', isAdult: true }] })
    }
    if (url.pathname === search) return results([title, next, { ...title, id: 'unrelated' }])
  })
  const shelves = await source.discover()
  assert.deepEqual(shelves.updates.map(item => item.url), ['https://atsu.moe/manga/other', titleUrl])
  assert.deepEqual(calls.map(url => url.searchParams.get('sort_by')).filter(Boolean), ['trending:desc', 'dateAdded:desc'])
  assert.ok(calls[3].searchParams.get('filter_by')?.includes('id:=[`other`,`BcD4e`]'))
  assert.equal(calls.length, 4)
})

test('direct book links cannot bypass an unavailable or unclassified title', async t => {
  const { source, calls } = fixture(t, () => results([{ ...title, mbContentRating: undefined }]))
  await assert.rejects(source.book(source.resolveTitle(titleUrl)!), /可閱讀範圍/)
  assert.deepEqual(calls.map(url => url.pathname), [search])
})

test('only eligible editions are retained, stale pages revoked and a restart preserves valid IDs', async t => {
  let locked = false
  const { source, store, send, calls } = fixture(t, url => {
    if (url.pathname === chapters) return Response.json({ chapters: [
      { ...release, locked }, { ...release, id: 'alternate', number: 2, official: false, language: 'en' },
      { ...release, id: 'locked12' }, { ...release, id: 'french', translatedLanguage: 'fr' },
      { ...release, id: 'remote', externalUrl: 'https://example.invalid' }, { ...release, id: 'long', pageCount: 1001 },
      { ...release, id: 'future', createdAt: Date.now() + 100_000 },
    ] })
  })
  const hid = source.resolveTitle(titleUrl)!
  assert.ok(isAtsumaruHid(hid))
  assert.equal(source.titleUrl(hid), titleUrl)
  assert.ok(!source.acceptsCover(cover))
  const book = await source.book(hid)
  assert.equal(book.complete, true)
  assert.equal(book.sourceCount, 2)
  assert.deepEqual(book.chapters.map(c => c.number), [2, 1.5])
  assert.equal(book.series.firstChapterUrl, chapterUrl)
  assert.equal(book.series.latestChapter, 2)
  assert.equal(book.series.originalLanguage, 'ja')
  assert.deepEqual(book.series.altTitles, ['空'])
  assert.equal(book.series.poster.large, 'https://cdn.atsu.moe/static/posters/testPoster-large.avif')
  assert.equal(book.series.synopsis, detail.synopsis)
  assert.ok(source.acceptsCover(cover))
  assert.equal((await source.downloadSource(cover)).contentType, 'image/avif')
  const c = book.chapters[1]
  assert.equal(c.group, 'Team A')
  assert.equal(c.isOfficial, true)
  assert.equal(c.language, 'en')
  assert.ok(isAtsumaruChapter(c.id) && source.validChapter(c.url, c.id, hid))
  const count = calls.length
  await assert.rejects(source.getChapterPages({ id: c.id, url: c.url.replace(title.id, 'other') }))
  await assert.rejects(source.downloadSource(pageUrl, imageRequest))
  assert.equal(calls.length, count)
  const list = await source.getChapterPages(c)
  assert.equal(calls.at(-1)?.searchParams.get('mangaId'), title.id)
  assert.equal(calls.at(-1)?.searchParams.get('chapterId'), release.id)
  assert.equal(list.length, 2)
  assert.equal(list[0].url, pageUrl)
  assert.equal(source.dimensions(pageUrl)?.width, 32)
  assert.equal((await source.downloadSource(pageUrl, imageRequest)).contentType, 'image/webp')
  await assert.rejects(source.downloadSource(pageUrl, { ...imageRequest, pagePosition: 2 }))
  await assert.rejects(source.downloadSource(pageUrl, { ...imageRequest, chapterUrl: book.chapters[0].url }))
  await assert.rejects(source.downloadSource(pageUrl))
  const restarted = new Atsumaru(store, send)
  assert.equal(restarted.resolveTitle(titleUrl), hid)
  assert.deepEqual((await restarted.book(hid, 1, '1.5')).chapters, [c])
  assert.deepEqual((await restarted.book(hid, 1, '42')).chapters, [])
  locked = true
  await restarted.book(hid)
  assert.equal(source.validChapter(c.url, c.id, hid), false)
  await assert.rejects(source.downloadSource(pageUrl, imageRequest))
  await restarted.close()
})

test('legacy title and release IDs are not reused', async t => {
  const { source, store } = fixture(t)
  const digest = (input: string) => createHash('sha256').update(input).digest('hex')
  const hid = 'ats' + digest('atsumaru:title:' + title.id + ':0').slice(0, 20)
  const key = digest('atsumaru:chapter:' + release.id + ':0').slice(0, 16)
  const chapter = 70_000_000_000_000 + Number(BigInt('0x' + key) % 10_000_000_000_000n)
  store.db.prepare('INSERT INTO series(hid,title) VALUES(?,?)').run(hid, 'Existing')
  store.db.prepare('INSERT INTO chapters(id,series_hid,source_url) VALUES(?,?,?)').run(chapter, hid, 'existing')
  const book = await source.book(source.resolveTitle(titleUrl)!)
  assert.notEqual(book.series.hid, hid)
  assert.notEqual(book.chapters[0].id, chapter)
  assert.equal(store.getChapter(chapter)?.source_url, 'existing')
})

test('a changed rating revokes old covers and pages without reassigning the title or edition', async t => {
  let visible = true
  const { source, calls } = fixture(t, url => {
    if (!visible && url.pathname === search) return results([])
  })
  const hid = source.resolveTitle(titleUrl)!
  const c = (await source.book(hid)).chapters[0]
  await source.getChapterPages(c)
  assert.ok(source.acceptsCover(cover))
  visible = false
  await assert.rejects(source.book(hid), /可閱讀範圍/)
  const count = calls.length
  assert.equal(source.acceptsCover(cover), false)
  await assert.rejects(source.downloadSource(cover))
  await assert.rejects(source.downloadSource(pageUrl, imageRequest))
  await assert.rejects(source.getChapterPages(c))
  assert.equal(calls.length, count)
  visible = true
  assert.equal((await source.book(hid)).chapters[0].id, c.id)
  await assert.rejects(source.downloadSource(pageUrl, imageRequest))
})

test('a narrower lookup cannot revoke another reader’s registered chapters or covers', async t => {
  const { source, store } = fixture(t)
  const hid = source.resolveTitle(titleUrl)!
  const book = await source.book(hid)
  store.upsertSeries(book.series)
  store.db.prepare('INSERT INTO book_state(hid,details) VALUES(?,?)').run(hid, JSON.stringify(book.series))
  const chapter = book.chapters[0]
  await source.getChapterPages(chapter)
  await assert.rejects(source.book(hid, 1, '', { content_rating: 'suggestive' }), /可閱讀範圍/)
  assert.ok(source.acceptsCover(cover))
  assert.ok(source.validChapter(chapter.url, chapter.id, hid))
  assert.equal(source.dimensions(pageUrl)?.width, pages[0].width)
})

test('manifest rejects wrong ownership, dimensions, page order, unexpected lengths and promo barriers', async t => {
  let rows = pages
  const { source, calls } = fixture(t, url => {
    if (url.pathname === manifest) return Response.json({ readChapter: { id: release.id, pages: rows } })
  })
  const c = (await source.book(source.resolveTitle(titleUrl)!)).chapters[0]
  for (rows of [[pages[0]], [pages[1], pages[0]], [pages[0], { ...pages[1], width: -1 }],
    [pages[0], { ...pages[1], image: pages[1].image.replace(title.id, 'other') }],
    [pages[0], { ...pages[1], image: 'https://example.invalid/picture.webp' }]]) {
    await assert.rejects(source.getChapterPages(c))
    await assert.rejects(source.downloadSource(pageUrl, imageRequest))
  }
  rows = [{ ...pages[0], image: '/static/promo/stop.webp' }]
  await assert.rejects(source.getChapterPages(c), SourcePause)
  const count = calls.length
  await assert.rejects(source.getChapterPages(c), SourcePause)
  assert.equal(calls.length, count)
  assert.ok(calls.every(url => [search, chapters, manifest, '/api/manga/page'].includes(url.pathname)))
})

test('refusals, rate limits and challenges stop later requests including image loads', async t => {
  for (const status of [401, 403, 429, 200]) {
    let refuse = false
    const { source, calls } = fixture(t, () => refuse ? new Response('ignored', {
      status, headers: status === 200 ? { 'cf-mitigated': 'challenge' } : { 'retry-after': '1200' },
    }) : undefined)
    await source.search('Sky')
    refuse = true
    const before = Date.now()
    await assert.rejects(source.search('Sky'), err => err instanceof SourcePause && err.until >= before + (status === 200 ? 300_000 : 1200_000))
    await assert.rejects(source.search('Sky'), SourcePause)
    await assert.rejects(source.downloadSource(cover), SourcePause)
    assert.equal(calls.length, 2)
  }
})

test('redirects and excessive or malformed responses fail without forwarding any content', async t => {
  const responses = [
    new Response(null, { status: 302, headers: { location: 'https://example.invalid/' } }),
    new Response('sensitive', { headers: { 'content-type': 'text/html' } }),
    new Response('sensitive', { headers: { 'content-type': 'application/json' } }),
    new Response('{}', { headers: { 'content-type': 'application/json', 'content-length': '9000000' } }),
    new Response(new Uint8Array(5 * 1024 * 1024 + 1), { headers: { 'content-type': 'application/json' } }),
  ]
  const { source, calls } = fixture(t, () => responses.shift())
  for (let i = 0; i < 5; i++) await assert.rejects(source.search('Sky'), error => error instanceof Error && !error.message.includes('sensitive'))
  assert.equal(calls.length, 5)
  await source.close()
  await assert.rejects(source.search('Sky'))
  assert.equal(calls.length, 5)
})
