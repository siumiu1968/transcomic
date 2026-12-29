import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import sharp from 'sharp'
import { Catalogues } from './catalogues.js'
import { ChineseBooks } from './chinese-books.js'
import { Atsumaru } from './atsumaru.js'
import { MangaDex } from './mangadex.js'
import { MangaDot } from './mangadot.js'
import { Store } from './db.js'
import { LibraryMedia } from './media.js'
import type { ComicSource } from './comix.js'
import type { SourceSeries } from './types.js'
import type { Catalogue } from './books.js'

const names = ['comix', 'mangadex', 'atsumaru', 'mangadot'] as const
const uuid = 'aa000000-1122-3344-8899-000000000000'
const release = 'ff000000-1122-3344-8899-000000000000'
const posters = {
  comix: 'https://comix.li/images/covers/21/3a/213a54c1362076bc19cfde4c6c6f95f52f630550@280.jpg',
  mangadex: 'https://uploads.mangadex.org/covers/' + uuid + '/' + release + '.jpg.512.jpg',
  atsumaru: 'https://cdn.atsu.moe/static/posters/sun.avif',
  mangadot: 'https://mangadot.net/uploads/sunrise123.webp',
}
const title = 'Sunrise'
const series: SourceSeries = {
  hid: 'cm12', url: '/title/cm12-sun', title, type: 'manga', status: 'releasing', altTitles: ['Sunrise'],
  contentRating: 'safe', originalLanguage: 'ja', poster: { medium: posters.comix }, latestChapter: 1,
}
const chapter = { id: 18, mangaId: 0, url: series.url + '/18-chapter-1', number: 1, name: '', volume: 1, language: 'en' }
const comicPage = { series, chapters: [chapter], page: 1, lastPage: 1, sourceCount: 1, complete: true }
const dot = { ...series, hid: 'dot' + '1'.repeat(20), url: 'https://mangadot.net/manga/194', poster: { medium: posters.mangadot } }
const dotChapter = { ...chapter, id: 60_000_000_000_001, url: 'https://mangadot.net/chapter/217' }
const dotPage = { url: 'https://mangadot.net/chapters/manga_194/chapter_1_en_g9181/001.webp', width: 26, height: 37 }
const dex = {
  id: uuid, type: 'manga', attributes: { title: { en: title }, originalLanguage: 'ja', status: 'ongoing', contentRating: 'safe' },
  relationships: [{ type: 'cover_art', attributes: { fileName: release + '.jpg' } }],
}
const ats = {
  id: 'AbC', title, hidden: false, isAdult: false, medium: 'Comic', type: 'Manga', mbContentRating: 'Safe',
  chapterCount: 1, posterMedium: '/static/posters/sun.avif', lockedChapters: [], scanlators: [],
}

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'tc-catalogues-'))
  const store = new Store(root)
  let time = Date.now()
  t.mock.method(Date, 'now', () => (time += 600))
  const calls: string[] = []
  const state = { offline: false }
  const log = (key: string) => {
    calls.push(key)
    if (state.offline) throw Error('offline')
  }
  const data = await sharp({ create: { width: 26, height: 37, channels: 3, background: 'white' } }).webp().toBuffer()
  const comix: ComicSource = {
    async discover() { log('comix:discover'); return { trending: [series], updates: [], newTitles: [] } },
    async search() { log('comix:search'); return { items: [series], meta: { page: 1, total: 1 } } },
    async suggest() { return [] },
    async book() { log('comix:book'); return comicPage },
    async getChapterPages() {
      log('comix:pages')
      return [{ url: 'https://comix.li' + chapter.url + '#page=1', width: 26, height: 37, scramble: false }]
    },
    async downloadSource(url) { log(url); return { contentType: 'image/webp', body: data } },
    async close() {},
  }
  const send: typeof fetch = async input => {
    const url = new URL(String(input))
    log(url.href)
    if (url.hostname === 'api.mangadex.org') {
      const list = (row: unknown) => Response.json({
        result: 'ok', data: [row], total: 1, offset: 0, limit: Number(url.searchParams.get('limit')),
      })
      switch (url.pathname) {
        case '/manga': return list(dex)
        case '/manga/' + uuid: return Response.json({ result: 'ok', data: dex })
        case '/chapter': return list({
          id: release, type: 'chapter', relationships: [{ type: 'manga', id: uuid }],
          attributes: { translatedLanguage: 'en', chapter: '1', pages: 1 },
        })
        case '/at-home/server/' + release: return Response.json({
          result: 'ok', baseUrl: 'https://uploads.mangadex.org', chapter: { hash: 'a'.repeat(32), data: ['page.webp'] },
        })
      }
    }
    if (url.hostname === 'atsu.moe') {
      switch (url.pathname) {
        case '/collections/manga/documents/search': return Response.json({ page: 1, found: 1, hits: [{ document: ats }] })
        case '/api/home2/recentlyUpdated': return Response.json({ items: [ats] })
        case '/api/manga/page': return Response.json({ mangaPage: ats })
        case '/api/manga/allChapters': return Response.json({ chapters: [{ id: 'one', number: 1, pageCount: 1 }] })
        case '/api/read/chapter': return Response.json({
          readChapter: { id: 'one', pages: [{ number: 0, image: '/static/pages/AbC/one/0.webp', width: 26, height: 37 }] },
        })
      }
    }
    assert.ok(['cdn.atsu.moe', 'uploads.mangadex.org'].includes(url.hostname), 'unknown provider')
    return new Response(new Uint8Array(data), { headers: { 'content-type': 'image/webp' } })
  }
  const mangadot = new MangaDot(store, send)
  // Feed the registry synthetic adapter results without contacting the site.
  const dotTitle = () => {
    store.db.prepare('INSERT OR IGNORE INTO dot_titles(raw,hid) VALUES(?,?)').run('194', dot.hid)
    store.db.prepare('INSERT OR IGNORE INTO dot_covers(url,hid) VALUES(?,?)').run(posters.mangadot, dot.hid)
    return dot
  }
  t.mock.method(mangadot, 'search', async () => {
    log('mangadot:search')
    return { items: [dotTitle()], meta: { page: 1, total: 1 } }
  })
  t.mock.method(mangadot, 'discover', async () => {
    log('mangadot:discover')
    return { trending: [dotTitle()], updates: [], newTitles: [] }
  })
  t.mock.method(mangadot, 'book', async () => {
    log('mangadot:book')
    store.db.prepare('INSERT OR IGNORE INTO dot_releases(id,raw,hid,url,number,pages) VALUES(?,?,?,?,?,?)')
      .run(dotChapter.id, '217', dot.hid, dotChapter.url, 1, 1)
    return { ...comicPage, series: dot, chapters: [dotChapter] }
  })
  t.mock.method(mangadot, 'getChapterPages', async () => {
    log('mangadot:pages')
    store.db.prepare('INSERT OR IGNORE INTO dot_pages(url,chapter,position,width,height) VALUES(?,?,?,?,?)')
      .run(dotPage.url, dotChapter.id, 1, dotPage.width, dotPage.height)
    return [dotPage]
  })
  t.mock.method(mangadot, 'downloadSource', async (url: string) => {
    assert.ok(url === posters.mangadot || url === dotPage.url)
    log(url)
    return { contentType: 'image/webp', body: data }
  })
  const registry = new Catalogues(store, comix, root, { mangadex: new MangaDex(store, send), atsumaru: new Atsumaru(store, send), mangadot })
  const media = new LibraryMedia(root, store, registry)
  t.after(async () => { await registry.close(); store.db.close(); rmSync(root, { recursive: true, force: true }) })
  async function open(name: Catalogue) {
    const books = registry.forSource(name)
    const item = (await books.results(title, 1)).items[0]
    const book = await registry.forBook(item.hid).load(item.hid)
    const row = book.chapters[0]
    const sourcePages = await registry.getChapterPages(row)
    store.upsertPages(row.id, sourcePages)
    return { item, book, row, page: store.getPage(row.id, 1)! }
  }
  return { root, registry, media, store, calls, state, open, expire: () => { time += 16 * 60_000 } }
}

test('the same search in every catalogue translates each title and supplied synopsis across pages once', async t => {
  const { registry, store } = await setup(t)
  const translated: string[] = []
  const chinese = new ChineseBooks(store, { key: 'test', end: Infinity, until: 'period', limit: null }, async tasks => {
    translated.push(...tasks.map(item => item.hid))
    return { books: tasks.map(item => ({
      title: '日出', synopsis: item.synopsis ? '太陽升起了。' : '',
    })), input: 1, output: 1 }
  })
  const results = await Promise.all(names.map(async name => {
    const books = registry.forSource(name)
    const first = await books.results(title, 1)
    const item = { ...first.items[0], synopsis: 'The sun rises.' }
    const next = { ...item, hid: item.hid.slice(0, -1) + (item.hid.endsWith('0') ? '1' : '0') }
    const pages = t.mock.method(books, 'searchPages', async function* () { yield [item, next] })
    return { books, pages, item, next, first: { ...first, items: [item], meta: { ...first.meta, lastPage: 2, total: 29 } } }
  }))
  for (const { first, books } of results) {
    chinese.pretranslate(title, first, books)
    chinese.pretranslate(title, first, books)
  }
  await chinese.idle()
  for (const { pages, item, next } of results) {
    assert.equal(pages.mock.callCount(), 1)
    for (const original of [item, next]) {
      const complete = chinese.card(original, true, false)
      assert.equal(complete.originalTitle, title)
      assert.equal(complete.title, '日出')
      assert.equal(complete.synopsis, '太陽升起了。')
    }
  }
  assert.deepEqual(translated.sort(), results.flatMap(r => [r.item.hid, r.next.hid]).sort())
})

test('each catalogue owns its snapshots, search requests, previews and offline results for the same title', async t => {
  const { registry, state, expire, root } = await setup(t)
  assert.equal(registry.forSource(), registry.comix)
  for (const invalid of ['constructor', '__proto__', null, ['atsumaru'], '', 'other']) assert.throws(() => registry.forSource(invalid), /來源/)
  const found = await Promise.all(names.map(name => registry.forSource(name).results(title, 1)))
  const ids = found.map(result => result.items[0].hid)
  assert.equal(new Set(ids).size, names.length)
  for (const [index, name] of names.entries()) {
    const books = registry.forSource(name)
    const [item] = (await books.discover()).trending
    assert.equal(item.hid, ids[index])
    assert.equal(books.preview(item.hid, title, 1, {})?.hid, item.hid)
    assert.equal(books.preview(ids[(index + 1) % names.length], title, 1, {}), undefined)
    await books.load(item.hid)
  }
  expire()
  state.offline = true
  for (const [index, name] of names.entries()) {
    const books = registry.forSource(name)
    const shelf = books.snapshot('discover')
    assert.ok(shelf && 'trending' in shelf && shelf.trending[0].hid === ids[index])
    const results = await books.results(title, 1, false, true)
    assert.equal(results.stale, true)
    assert.equal(results.items[0].hid, ids[index])
    const offline = await books.results('Sunr', 1)
    assert.equal(offline.cached, true)
    assert.deepEqual(offline.items.map(x => x.hid), [ids[index]])
    assert.equal(offline.items[0].url, name === 'comix' ? series.url : found[index].items[0].url)
  }
  const folder = join(root, 'catalog-v2')
  copyFileSync(join(folder, 'discover.json'), join(folder, 'mangadex/discover.json'))
  assert.equal(registry.mangadex.snapshot('discover'), undefined)
})

test('only registered covers reach a transport and the cache cannot bypass revocation', async t => {
  const { registry, media, calls, store } = await setup(t)
  for (const name of names) {
    const url = posters[name]
    await assert.rejects(media.cover(url), /網域/)
    await registry.forSource(name).search(title, 1)
    assert.ok(media.acceptsCover(url))
    await media.cover(url)
    await media.cover(url)
    assert.equal(calls.filter(s => s === url).length, 1)
    await assert.rejects(media.cover(url + '?redirect=1'), /網域/)
  }
  store.db.prepare('DELETE FROM ats_covers WHERE url=?').run(posters.atsumaru)
  await assert.rejects(media.cover(posters.atsumaru), /網域/)
  store.db.prepare('DELETE FROM dot_covers WHERE url=?').run(posters.mangadot)
  await assert.rejects(media.cover(posters.mangadot), /網域/)
  const legacy = 'https://static.comix.to/1234/i/a/ab/abcdef1234567.jpg'
  assert.ok(!media.acceptsCover(legacy))
  store.upsertSeries({ ...series, poster: { large: legacy } })
  assert.ok(media.acceptsCover(legacy))
})

test('all readers keep separate chapter and image identities even for the same book name and chapter number', async t => {
  const { registry, media, open, calls, store } = await setup(t)
  const records = await Promise.all(names.map(open))
  assert.equal(new Set(records.map(r => r.row.id)).size, names.length)
  for (const [index, { row, page }] of records.entries()) {
    const sibling = records[(index + 1) % names.length]
    assert.ok(registry.validChapter(row))
    assert.ok(registry.validPage(row, page))
    assert.ok(!registry.validChapter({ ...row, source_url: sibling.row.source_url }))
    assert.ok(!registry.validPage(row, { ...page, source_url: sibling.page.source_url }))
    assert.ok(!registry.validPage(row, { ...page, position: 2 }))
    assert.equal(registry.forBook(row.series_hid).info(sibling.row.series_hid), undefined)
    assert.equal(registry.forBook(row.series_hid).catalogue, names[index])
    await assert.rejects(registry.getChapterPages({ ...row, id: sibling.row.id }), /來源/)
    const size = calls.length
    assert.equal((await sharp(await media.original(row.id, 1)).metadata()).format, 'webp')
    assert.ok(await media.preview(row.id, 1))
    await media.original(row.id, 1)
    assert.equal(calls.length, size + 1)
  }
  const [, mdx, atsRow, dotRow] = records
  assert.deepEqual({ ...registry.dimensions(dotRow.page.source_url) }, { width: 26, height: 37 })
  store.db.prepare('DELETE FROM dot_pages WHERE chapter=?').run(dotRow.row.id)
  await assert.rejects(media.original(dotRow.row.id, 1), /不屬於/)
  assert.equal(await media.preview(dotRow.row.id, 1), undefined)
  assert.deepEqual({ ...registry.dimensions(mdx.page.source_url) }, { width: 26, height: 37 })
  assert.equal(store.getPage(mdx.row.id, 1)?.width, 0)
  assert.ok(!registry.validPage(mdx.row, { ...mdx.page, source_url: mdx.page.source_url.replace(/\/[a-f0-9]{32}\//, '/' + 'b'.repeat(32) + '/') }))
  store.db.prepare('UPDATE ats_releases SET pages=0 WHERE id=?').run(atsRow.row.id)
  assert.equal(registry.atsumaru.info(atsRow.item.hid)?.editions.length, 0)
  await assert.rejects(media.original(atsRow.row.id, 1), /不屬於/)
  assert.equal(await media.preview(atsRow.row.id, 1), undefined)
})

test('MangaDot ratings are validated without weakening cover, chapter or page ownership', async t => {
  const { registry, open, store } = await setup(t)
  const { row, page } = await open('mangadot')
  const book = { ...comicPage, series: dot, chapters: [dotChapter] }
  for (const contentRating of ['safe', 'suggestive', 'erotica', 'pornographic']) {
    const result = registry.mangadot.record({ ...book, series: { ...dot, contentRating } })
    assert.equal(result.details.contentRating, contentRating)
  }
  for (const contentRating of ['unknown', 'constructor', '__proto__', undefined]) {
    assert.throws(() => registry.mangadot.record({ ...book, series: { ...dot, contentRating } }), /來源/)
  }
  assert.throws(() => registry.comix.record({ ...comicPage, series: dot }, '', true), /不屬於/)
  assert.throws(() => registry.comix.record({ ...comicPage, chapters: [
    { ...chapter, id: row.id, url: series.url + '/' + row.id + '-chapter-1' },
  ] }, '', true), /不屬於/)
  const other = 'dot' + '2'.repeat(20)
  store.db.prepare('INSERT INTO dot_titles(raw,hid) VALUES(?,?)').run('195', other)
  store.db.prepare('UPDATE dot_covers SET hid=? WHERE hid=?').run(other, dot.hid)
  assert.equal(registry.coverSource(posters.mangadot), registry.mangadot.source)
  assert.throws(() => registry.mangadot.record(book), /來源/)
  store.db.prepare('UPDATE dot_pages SET position=2 WHERE chapter=?').run(row.id)
  assert.ok(!registry.validPage(row, page))
  const invalid = 'https://example.invalid/001.webp'
  store.db.prepare('UPDATE dot_pages SET position=1, url=? WHERE chapter=?').run(invalid, row.id)
  store.upsertPages(row.id, [{ ...dotPage, url: invalid }])
  assert.ok(!registry.validPage(row, store.getPage(row.id, 1)!))
})

test('pasted IDs remain case-sensitive and a Comix import cannot reserve or replace a foreign release', async t => {
  const { registry, calls, open, store } = await setup(t)
  const upper = await registry.atsumaru.search('https://atsu.moe/manga/AbC', 1)
  const lower = await registry.atsumaru.search('https://atsu.moe/manga/abc', 1)
  assert.equal(upper.items.length, 1)
  assert.equal(lower.items.length, 0)
  const mdx = await open('mangadex')
  const count = calls.length
  await assert.rejects(registry.comix.load(mdx.item.hid), /編號/)
  await assert.rejects(registry.mangadex.load('mdx' + 'x'.repeat(20)), /編號/)
  assert.throws(() => registry.comix.record({ ...comicPage, series: mdx.item }, '', true), /不屬於/)
  assert.throws(() => registry.comix.record({ ...comicPage, chapters: [
    { ...chapter, id: mdx.row.id, url: series.url + '/' + mdx.row.id + '-chapter-1' },
  ] }, '', true), /不屬於/)
  const original = { ...chapter, id: mdx.row.id, url: mdx.row.source_url }
  assert.throws(() => registry.mangadex.record({ ...comicPage, series: mdx.item, chapters: [original] }, '', true), /不屬於/)
  assert.throws(() => registry.mangadex.record({ ...comicPage, series: { ...mdx.item, poster: series.poster }, chapters: [original] }), /來源/)
  assert.equal(store.getChapter(mdx.row.id)?.series_hid, mdx.item.hid)
  assert.equal(calls.length, count)
})

test('only saved legacy Comix pages can use the CDN identity and existing mirror slugs remain readable', async t => {
  const { registry, open, store } = await setup(t)
  const { row, page } = await open('comix')
  const mirror = 'https://comix.ws/title/cm12-older-slug/18-chapter-1#page=1'
  const previous = 'https://static.comix.to/stored/1.webp'
  for (const url of [mirror, previous]) {
    assert.equal(registry.validPage(row, { ...page, source_url: url }), false)
    store.upsertPages(row.id, [{ url, width: 26, height: 37 }])
    assert.ok(registry.validPage(row, store.getPage(row.id, 1)!))
  }
  for (const url of [posters.comix, 'https://static.comix.to.example/page.webp', mirror.replace('/18-', '/19-')]) {
    store.upsertPages(row.id, [{ url, width: 26, height: 37 }])
    assert.equal(registry.validPage(row, store.getPage(row.id, 1)!), false)
  }
  t.mock.method(registry.comix.source, 'getChapterPages', async () => [{ url: previous, width: 26, height: 37 }])
  await assert.rejects(registry.getChapterPages(row), /來源/)
})

test('a registered image cannot be reused after its edition was swapped during a download', async t => {
  const { registry, open, media, store } = await setup(t)
  const { row } = await open('comix')
  const foreign = await open('mangadex')
  const download = registry.comix.source.downloadSource
  t.mock.method(registry.comix.source, 'downloadSource', async (url: string) => {
    store.db.prepare('UPDATE chapters SET source_url=? WHERE id=?').run(foreign.row.source_url, row.id)
    return download(url)
  })
  await assert.rejects(media.original(row.id, 1), /更新/)
  assert.equal(store.getPage(row.id, 1)?.original_path, '')
  assert.equal(registry.comix.info(row.series_hid)?.editions.length, 0)
  await assert.rejects(media.original(row.id, 1), /不屬於/)
})
