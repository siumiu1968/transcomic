import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import sharp from 'sharp'
import { Store } from './db.js'
import { SourcePause } from './comix.js'
import { LibraryMedia } from './media.js'
import { MangaDex, isMangaDexChapter, isMangaDexCover, isMangaDexHid, isMangaDexPage, mangaDexTitleId } from './mangadex.js'
import { MangaDexNetwork, validDeliveryBase, type MangaDexFetch } from './mangadex-network.js'

const titleId = 'e4e77400-1122-3344-8899-1234567890ab'
const chapterId = 'ffeedd11-2233-4455-9900-012345678abc'
const otherId = 'abcd0000-1122-3344-8899-000000000000'
const titleUrl = 'https://mangadex.org/title/' + titleId
const chapterUrl = 'https://mangadex.org/chapter/' + chapterId
const baseUrl = 'https://cd1.mangadex.network/temporary-session'
const cover = 'https://uploads.mangadex.org/covers/' + titleId + '/' + otherId + '.png.512.jpg'
const hash = 'f'.repeat(32)
const title = {
  type: 'manga', id: titleId, attributes: {
    contentRating: 'safe', title: { en: 'Daylight', ja: '昼光' }, altTitles: [{ 'zh-hk': '日光' }],
    description: { en: 'A story.' }, originalLanguage: 'ja', status: 'ongoing', year: 2026,
    tags: [{ attributes: { name: { en: 'Adventure' } } }],
  },
  relationships: [{ type: 'cover_art', attributes: { fileName: otherId + '.png' } }, { type: 'author', attributes: { name: 'Author' } }],
}
const chapter = {
  type: 'chapter', id: chapterId,
  attributes: { chapter: '1.5', pages: 2, translatedLanguage: 'en', title: 'Morning', volume: '1', externalUrl: null },
  relationships: [
    { type: 'manga', id: titleId }, { type: 'scanlation_group', attributes: { name: 'Team A' } },
    { type: 'scanlation_group', attributes: { name: 'Team B' } },
  ],
}
function collection(data: unknown[], url: URL, total = data.length) {
  return Response.json({ result: 'ok', data, total, limit: Number(url.searchParams.get('limit')), offset: Number(url.searchParams.get('offset')) })
}
const manifest = (base = baseUrl, revision = hash) => Response.json({
  result: 'ok', baseUrl: base, chapter: { hash: revision, data: ['S1-original.png', 'S2-spread.png'] },
})

function fixture(t: TestContext, handler?: (url: URL, options: RequestInit) => Response | undefined | Promise<Response | undefined>) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'tc-mdx-'))
  const store = new Store(root)
  const calls: URL[] = []
  const reports: Record<string, unknown>[] = []
  const send: MangaDexFetch = async (raw, options) => {
    const url = new URL(raw)
    calls.push(url)
    const headers = new Headers(options.headers)
    assert.equal(options.redirect, 'manual')
    assert.equal(options.credentials, 'omit')
    assert.equal(headers.has('authorization') || headers.has('cookie'), false)
    assert.match(headers.get('user-agent')!, /^TransComic\//)
    if (url.href === 'https://api.mangadex.network/report') {
      assert.equal(options.method, 'POST')
      assert.equal(headers.get('content-type'), 'application/json')
      reports.push(JSON.parse(String(options.body)))
      return new Response(null, { status: 204 })
    }
    const response = await handler?.(url, options)
    if (response) return response
    if (url.hostname === 'api.mangadex.org') {
      if (url.pathname === '/manga') return collection([title], url)
      if (url.pathname === '/manga/' + titleId) return Response.json({ result: 'ok', data: title })
      if (url.pathname === '/chapter') return collection([chapter], url)
      if (url.pathname === '/at-home/server/' + chapterId) return manifest()
    }
    assert.ok([cover, baseUrl + '/data/' + hash + '/S1-original.png'].includes(raw), 'unexpected media URL')
    const image = await sharp({ create: { width: 33, height: 58, channels: 3, background: 'white' } }).png().toBuffer()
    return new Response(new Uint8Array(image), { headers: { 'content-type': 'image/png', 'x-cache': 'HIT from edge' } })
  }
  const source = new MangaDex(store, send)
  t.after(async () => { await source.close(); store.db.close(); rmSync(root, { recursive: true, force: true }) })
  return { source, store, calls, reports, root, send }
}

test('only canonical MangaDex links, safe cover URLs and official HTTPS delivery nodes are accepted', () => {
  assert.equal(mangaDexTitleId(titleUrl + '/a-title?lang=en'), titleId)
  assert.equal(mangaDexTitleId('mangadex.org/title/' + titleId), titleId)
  assert.equal(mangaDexTitleId('https://mangadex.org.example/title/' + titleId), undefined)
  assert.equal(mangaDexTitleId('https://name@mangadex.org/title/' + titleId), undefined)
  assert.ok(isMangaDexCover(cover))
  assert.ok(!isMangaDexCover(cover + '?redirect'))
  assert.ok(validDeliveryBase(baseUrl))
  assert.ok(validDeliveryBase('https://uploads.mangadex.org'))
  for (const base of ['http://cd1.mangadex.network', 'https://mangadex.network.evil.test', 'https://localhost',
    'https://cd1.mangadex.network:9443', 'https://127.0.0.1', baseUrl + '/../file', baseUrl + '?foo',
    'https://api.mangadex.network', 'https://host@uploads.mangadex.org', baseUrl + '/%2e%2e']) {
    assert.equal(validDeliveryBase(base), false)
  }
})

test('search keeps source pagination and ratings, pasting a link looks up exactly one UUID without title fallback', async t => {
  const other = { ...title, id: otherId }
  const adult = { ...title, id: chapterId, attributes: { ...title.attributes, contentRating: 'pornographic' } }
  const { source, calls, store } = fixture(t, url => collection([title, other, adult], url, 15_000))
  const found = await source.search('Daylight', 2, { sort: 'score:desc', content_rating: 'safe' })
  assert.equal(found.items.length, 2)
  assert.equal(found.meta.total, 10_000)
  const params = calls[0].searchParams
  assert.equal(params.get('offset'), '28')
  assert.equal(params.get('order[rating]'), 'desc')
  assert.equal(params.get('availableTranslatedLanguage[]'), 'en')
  assert.deepEqual(params.getAll('contentRating[]'), ['safe'])
  assert.equal(store.db.prepare('SELECT 1 FROM mdx_titles WHERE uuid=?').get(chapterId), undefined)
  const one = await source.search(titleUrl + '/daylight')
  assert.deepEqual(one.items.map(row => row.url), [titleUrl])
  assert.equal(one.meta.total, 1)
  assert.equal(calls[1].searchParams.get('ids[]'), titleId)
  assert.equal(calls[1].searchParams.has('title'), false)
  assert.equal((await source.search('https://mangadex.org/title/' + chapterId)).items.length, 0)
  assert.equal((await source.search('https://mangadex.org/title/bad')).items.length, 0)
  await assert.rejects(source.search('', 1, { content_rating: 'unknown' }), /篩選/)
  await assert.rejects(source.search('', 1, { genres_in: '8' }), /篩選/)
  await assert.rejects(source.search('x', 359), /範圍/)
  assert.equal(calls.length, 3)
})

test('MangaDex scopes explicit ratings to search, direct links, discovery and chapter queries', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => (now += 600))
  const ratings = ['safe', 'suggestive', 'erotica', 'pornographic']
  const rows = [...ratings, 'unknown'].map((contentRating, index) => ({
    ...title, id: index === 3 ? titleId : index + titleId.slice(1), attributes: { ...title.attributes, contentRating },
  }))
  const { source, calls } = fixture(t, url => {
    if (url.pathname === '/manga') return collection(rows, url)
    if (url.pathname === '/manga/' + titleId) return Response.json({ result: 'ok', data: rows[3] })
  })
  const all = await source.search('Daylight', 1, { content_rating: ratings.join(',') })
  assert.deepEqual(all.items.map(item => item.contentRating), ratings)
  assert.deepEqual(calls.at(-1)?.searchParams.getAll('contentRating[]'), ratings)
  const only = { content_rating: 'pornographic' }
  assert.deepEqual((await source.search(titleUrl)).items, [])
  const found = await source.search(titleUrl, 1, only)
  assert.deepEqual(found.items.map(item => item.contentRating), ['pornographic'])
  assert.deepEqual(calls.at(-1)?.searchParams.getAll('contentRating[]'), ['pornographic'])
  const hid = found.items[0].hid
  assert.equal((await source.book(hid, 1, '', only)).chapters.length, 1)
  assert.deepEqual(calls.at(-1)?.searchParams.getAll('contentRating[]'), ['pornographic'])
  await assert.rejects(source.book(hid), /範圍/)
  assert.equal(calls.filter(url => url.pathname === '/chapter').length, 1)
  const shelf = await source.discover({ content_rating: 'safe,erotica' })
  for (const items of [shelf.trending, shelf.updates, shelf.newTitles]) {
    assert.deepEqual(items.map(item => item.contentRating), ['safe', 'erotica'])
  }
  assert.deepEqual((await source.search('Daylight')).items.map(item => item.contentRating), ['safe', 'suggestive'])
})

test('registered titles, releases, source pages, credits and real image dimensions survive reader restarts', async t => {
  const { source, store, root, calls, reports, send } = fixture(t)
  const hid = source.resolveTitle(titleUrl)!
  assert.ok(isMangaDexHid(hid))
  assert.equal(source.titleUrl(hid), titleUrl)
  assert.equal(source.acceptsCover(cover), false)
  const book = await source.book(hid, 1, '1.5')
  assert.equal(book.series.hid, hid)
  assert.deepEqual(book.series.altTitles, ['昼光', '日光'])
  assert.deepEqual(book.series.authors, ['Author'])
  assert.deepEqual(book.series.genres, ['Adventure'])
  assert.equal(book.series.status, 'releasing')
  assert.equal(book.series.poster.medium, cover)
  assert.ok(source.acceptsCover(cover))
  assert.equal(calls[1].searchParams.get('chapter'), '1.5')
  assert.equal(calls[1].searchParams.get('includeExternalUrl'), '0')
  const first = book.chapters[0]
  assert.ok(isMangaDexChapter(first.id))
  assert.equal(first.number, 1.5)
  assert.equal(first.group, 'Team A / Team B')
  assert.equal(first.url, chapterUrl)
  assert.ok(source.validChapter(chapterUrl, first.id, hid))
  assert.equal(source.validChapter(chapterUrl, first.id, source.resolveTitle('https://mangadex.org/title/' + otherId)!), false)
  store.upsertSeries(book.series)
  store.upsertChapters(hid, book.chapters)
  await assert.rejects(source.getChapterPages({ id: first.id, url: chapterUrl.replace(chapterId, otherId) }), /資料/)
  const [pages, again] = await Promise.all([source.getChapterPages(first), source.getChapterPages(first)])
  assert.deepEqual(pages, again)
  assert.equal(calls.filter(url => url.pathname.startsWith('/at-home/')).length, 1)
  assert.equal(calls.at(-1)?.searchParams.get('forcePort443'), 'true')
  assert.equal(pages.length, 2)
  assert.ok(pages.every(page => isMangaDexPage(page.url) && !page.url.includes('temporary')))
  assert.notEqual(pages[0].url, pages[1].url)
  store.upsertPages(first.id, pages)
  await assert.rejects(source.downloadSource(pages[0].url, { chapterUrl, pagePosition: 2 }), /來源/)
  await assert.rejects(source.downloadSource(cover.replace(otherId, chapterId)), /來源/)
  assert.equal(source.dimensions(pages[0].url), undefined)
  const media = new LibraryMedia(root, store, source)
  const data = await media.original(first.id, 1)
  assert.equal((await sharp(data).metadata()).format, 'webp')
  assert.equal(reports.length, 1)
  assert.deepEqual(Object.keys(reports[0]).sort(), ['bytes', 'cached', 'duration', 'success', 'url'])
  assert.equal(reports[0].url, baseUrl + '/data/' + hash + '/S1-original.png')
  assert.equal(reports[0].success, true)
  assert.equal(reports[0].cached, true)
  assert.ok(Number(reports[0].bytes) > 0)
  await source.downloadSource(cover)
  assert.equal(reports.length, 1)
  const reloaded = new MangaDex(store, send)
  t.after(() => reloaded.close())
  assert.deepEqual({ ...reloaded.dimensions(pages[0].url) }, { width: 33, height: 58 })
  assert.equal(reloaded.resolveTitle(titleUrl), hid)
  assert.ok(reloaded.validChapter(chapterUrl, first.id, hid))
  assert.equal(store.getPage(first.id, 1)?.width, 0, 'translation source identity must not change')
  assert.deepEqual(await new LibraryMedia(root, store, reloaded).original(first.id, 1), data)
  assert.equal(reports.length, 1)
})

test('legacy identifiers are never reused and external, inaccessible and foreign chapters never reach the reader', async t => {
  const { source: first } = fixture(t)
  const original = await first.book(first.resolveTitle(titleUrl)!)
  const { source, store } = fixture(t, url => url.pathname === '/chapter' ? collection([
    chapter, ...[{ externalUrl: 'https://publisher.example/' }, { pages: 0 }, { translatedLanguage: 'fr' },
      { isUnavailable: true }, { readableAt: '2099-01-01' }].map(attrs =>
      ({ ...chapter, id: otherId, attributes: { ...chapter.attributes, ...attrs } })),
  ], url) : undefined)
  store.db.prepare('INSERT INTO series(hid,title) VALUES(?,?)').run(original.series.hid, 'Older title')
  store.db.prepare('INSERT INTO chapters(id,series_hid,source_url) VALUES(?,?,?)')
    .run(original.chapters[0].id, original.series.hid, '/title/legacy/1')
  const hid = source.resolveTitle(titleUrl)!
  const book = await source.book(hid)
  assert.notEqual(hid, original.series.hid)
  assert.equal(book.chapters.length, 1)
  assert.notEqual(book.chapters[0].id, original.chapters[0].id)
  assert.equal(store.getSeries(original.series.hid)?.title, 'Older title')
  assert.equal(store.getChapter(original.chapters[0].id)?.source_url, '/title/legacy/1')
})

test('rejects a restricted title before looking up chapters and ignores untrusted delivery instructions', async t => {
  const { source, calls } = fixture(t, () => Response.json({ result: 'ok', data: {
    ...title, attributes: { ...title.attributes, contentRating: 'erotica' },
  } }))
  await assert.rejects(source.book(source.resolveTitle(titleUrl)!), /範圍/)
  assert.equal(calls.length, 1)
  const other = fixture(t, url => url.pathname.startsWith('/at-home/') ? manifest('https://example.org') : undefined)
  const book = await other.source.book(other.source.resolveTitle(titleUrl)!)
  await assert.rejects(other.source.getChapterPages(book.chapters[0]), /頁面/)
  assert.equal(other.calls.length, 3)
  assert.equal(other.reports.length, 0)
})

test('a different original on a new delivery session cannot be attached to an older translation', async t => {
  const { source, store, calls } = fixture(t)
  const book = await source.book(source.resolveTitle(titleUrl)!)
  const pages = await source.getChapterPages(book.chapters[0])
  const fresh = new MangaDex(store, async () => manifest(baseUrl, 'a'.repeat(32)))
  t.after(() => fresh.close())
  await assert.rejects(fresh.downloadSource(pages[0].url, { chapterUrl, pagePosition: 1 }), /更換/)
  const reordered = new MangaDex(store, async () => Response.json({
    result: 'ok', baseUrl, chapter: { hash, data: ['S2-spread.png', 'S1-original.png'] },
  }))
  t.after(() => reordered.close())
  await assert.rejects(reordered.downloadSource(pages[0].url, { chapterUrl, pagePosition: 1 }), /更換/)
  assert.equal(calls.length, 3)
})

test('enforces response size caps and rejects redirects, then honours the longer rate limit without replay', async () => {
  let calls = 0
  const network = new MangaDexNetwork(async () => {
    calls++
    if (calls === 1) return new Response('x', { headers: { 'content-length': String(30 * 1024 * 1024) } })
    if (calls === 2) return new Response('', { status: 302, headers: { location: 'https://example.org' } })
    return new Response('', { status: 429, headers: { 'retry-after': '180' } })
  })
  await assert.rejects(network.image('https://malformed.example/picture.png'), /來源/)
  await assert.rejects(network.json('.invalid/chapter', new URLSearchParams()), /接口/)
  assert.equal(calls, 0)
  await assert.rejects(network.image(cover), /大小/)
  await assert.rejects(network.image(cover), /302/)
  const start = Date.now()
  await assert.rejects(network.image(cover), e => e instanceof SourcePause && e.until >= start + 180_000)
  await assert.rejects(network.json('/manga', new URLSearchParams()), SourcePause)
  assert.equal(calls, 3)
  await network.close()
})

test('an unsuccessful @Home image download reports only the attempted transfer and stops on denial', async t => {
  const { source, calls, reports } = fixture(t, url =>
    url.hostname === 'cd1.mangadex.network' ? new Response('denied', { status: 403 }) : undefined)
  const book = await source.book(source.resolveTitle(titleUrl)!)
  const pages = await source.getChapterPages(book.chapters[0])
  await assert.rejects(source.downloadSource(pages[0].url, { chapterUrl, pagePosition: 1 }), SourcePause)
  await assert.rejects(source.getChapterPages(book.chapters[0]), SourcePause)
  assert.equal(calls.filter(url => url.pathname.startsWith('/at-home/')).length, 1)
  assert.equal(reports[0].success, false)
  assert.equal(reports[0].cached, false)
  assert.equal(reports[0].bytes, 6)
  assert.equal(reports.length, 1)
})

test('a challenge cancels queued discover calls and a mismatched image type is rejected', async t => {
  const blocked = fixture(t, () => new Response('not a catalogue', {
    status: 200, headers: { 'cf-mitigated': 'challenge', 'content-type': 'text/html' },
  }))
  await assert.rejects(blocked.source.discover(), SourcePause)
  await assert.rejects(blocked.source.search('another'), SourcePause)
  assert.equal(blocked.calls.length, 1)
  const png = await sharp({ create: { width: 10, height: 10, channels: 3, background: 'white' } }).png().toBuffer()
  const bad = new MangaDexNetwork(async () => new Response(new Uint8Array(png), { headers: { 'content-type': 'image/jpeg' } }))
  await assert.rejects(bad.image(cover), /圖片格式/)
  await bad.close()
})

test('the source catalogue and chapter feed use bounded pages and match the selected work', async t => {
  const { source, calls } = fixture(t, url => {
    if (url.pathname === '/chapter') return collection([{ ...chapter, relationships: [{ type: 'manga', id: otherId }] }], url)
  })
  const shelf = await source.discover()
  assert.deepEqual([shelf.trending.length, shelf.updates.length, shelf.newTitles.length], [1, 1, 1])
  assert.ok(calls.every(url => url.searchParams.get('limit') === '28'))
  assert.deepEqual(calls.map(url => [...url.searchParams.keys()].find(k => k.startsWith('order['))),
    ['order[followedCount]', 'order[latestUploadedChapter]', 'order[createdAt]'])
  await assert.rejects(source.book(shelf.updates[0].hid, 2), /資料/)
  const params = calls.at(-1)!.searchParams
  assert.equal(params.get('limit'), '20')
  assert.equal(params.get('offset'), '20')
  assert.equal(params.get('translatedLanguage[]'), 'en')
})
