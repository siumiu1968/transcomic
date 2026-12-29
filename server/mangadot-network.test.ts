import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import { SourcePause } from './comix.js'
import { isMangaDotPage, mangaDotPageLink } from './mangadot-links.js'
import { MangaDotNetwork } from './mangadot-network.js'

const origin = 'https://mangadot.net'
const search = origin + '/api/search?lang=en&page=1&limit=28&adult=both&content_rating=safe%2Csuggestive'
const chapters = origin + '/api/manga/194/chapters/list?lang=en'
const manga = origin + '/manga/194'
const chapter = origin + '/chapter/9181?source=user'
const page = origin + '/chapters/manga_194/chapter_1_en_g9181/001.webp'
const cover = origin + '/uploads/cover_194.webp'

test('MangaDot accepts canonical public paths and separates HTML, JSON and verified images', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => (now += 600))
  const data = await sharp({ create: { width: 10, height: 20, channels: 3, background: 'white' } }).webp().toBuffer()
  const calls: string[] = []
  const client = new MangaDotNetwork(async (url, options) => {
    calls.push(String(url))
    assert.equal(options?.method, 'GET')
    assert.equal(options.redirect, 'manual')
    assert.equal(options.credentials, 'omit')
    const headers = new Headers(options.headers)
    assert.deepEqual([...headers.keys()], ['accept', 'user-agent'])
    if (headers.get('accept') === 'text/html') return new Response('<html>OK</html>', { headers: { 'content-type': 'text/html; charset=utf-8' } })
    if (headers.get('accept') === 'application/json') return Response.json(url === chapters ? [] : { total: 0 })
    assert.equal(headers.get('accept'), 'image/*')
    return new Response(new Uint8Array(data), { headers: { 'content-type': 'image/webp' } })
  })
  t.after(() => client.close())
  assert.deepEqual(await client.json(search), { total: 0 })
  assert.deepEqual(await client.json(search + '&search=Blue+Sky&sortBy=latest&sortOrder=desc'), { total: 0 })
  assert.deepEqual(await client.json(chapters), [])
  assert.equal(await client.html(chapter), '<html>OK</html>')
  assert.equal(await client.html(manga), '<html>OK</html>')
  for (const url of [page, cover]) assert.deepEqual(await client.image(url), { body: data, contentType: 'image/webp' })
  assert.equal(calls.length, 7)
  for (const dir of ['chapter_1_en_g9181', 'chapter_1.5_g17425', 'user_0_ch223_9_en_917f61f399d20fde']) {
    const url = page.replace('chapter_1_en_g9181', dir)
    assert.ok(isMangaDotPage(url))
    assert.deepEqual(mangaDotPageLink.exec(url)?.slice(1), ['194', dir, '001'])
  }
})

test('MangaDot rejects unrelated hosts, traversal, repeated parameters and cross-kind reads before any request', async () => {
  let calls = 0
  const client = new MangaDotNetwork(async () => { calls++; throw Error('unexpected request') })
  for (const url of [search + '&page=2', search + '&redirect=x', search + '&sortBy=views', search + '&search=%00',
    search.replace('limit=28', 'limit=500'), search.replace('safe', 'no'), chapters + '#x', chapters.replace('lang=en', 'lang=xx'),
    manga, chapter, page]) await assert.rejects(client.json(url), /網址無效/)
  for (const url of [manga + '/', manga.replace('194', '0'), chapter + '&admin=1', manga.replace('https:', 'http:'),
    manga.replace('mangadot.net', 'admin@mangadot.net'), chapters, page]) await assert.rejects(client.html(url), /網址無效/)
  for (const url of [page + '?x', page.replace('net/', 'net.invalid/'), page.replace('chapter_1', 'chapter_1..5'),
    page.replace('chapter_1', 'directory'), page.replace('001', '%2f001'), page.replace('webp', 'svg'),
    cover + '#', cover.replace('net/', 'net:443/'), manga, search]) await assert.rejects(client.image(url), /圖片來源無效/)
  assert.equal(calls, 0)
  client.close()
})

test('MangaDot observes refusals and challenges across API, HTML and image reads without replaying', async () => {
  for (const response of [
    new Response(null, { status: 403 }), new Response(null, { status: 429, headers: { 'retry-after': '610' } }),
    new Response(null, { headers: { 'cf-mitigated': 'challenge' } }),
    new Response('<title>Just a moment...</title>', { headers: { 'content-type': 'text/html' } }),
  ]) {
    let calls = 0
    const client = new MangaDotNetwork(async () => { calls++; return response })
    const before = Date.now()
    await assert.rejects(client.html(manga), SourcePause)
    await assert.rejects(client.json(search), SourcePause)
    await assert.rejects(client.image(page), (e: unknown) =>
      e instanceof SourcePause && e.until >= before + (response.status === 429 ? 610_000 : 300_000))
    assert.equal(calls, 1)
    client.close()
  }
})

test('MangaDot bounds streamed data, validates image data and rejects redirects without exposing response contents', async () => {
  const bad = (body: BodyInit, type: string, length?: number) => new Response(body, {
    headers: { 'content-type': type, ...(length ? { 'content-length': String(length) } : {}) },
  })
  for (const [method, url, response] of [
    ['html', manga, new Response(null, { status: 302, headers: { location: 'https://example.invalid' } })],
    ['html', manga, bad(new Uint8Array(6 * 1024 * 1024 + 1), 'text/html')],
    ['json', chapters, bad('{}', 'application/json', 12 * 1024 * 1024 + 1)],
    ['json', search, bad('private value', 'application/json')],
    ['json', search, bad('private value', 'text/html')],
    ['image', page, bad('private value', 'image/webp')],
    ['image', cover, bad(new Uint8Array(await sharp({ create: { width: 2, height: 3, channels: 3, background: 'red' } }).png().toBuffer()), 'image/jpeg')],
  ] as const) {
    let calls = 0
    const client = new MangaDotNetwork(async () => { calls++; return response })
    await assert.rejects(client[method](url), (e: unknown) =>
      e instanceof Error && /^MangaDot /.test(e.message) && !e.message.includes('private value'))
    assert.equal(calls, 1)
    client.close()
  }
})

test('MangaDot shares one rate limit across JSON and HTML and stops queued reads on refusal', async () => {
  let sent = 0
  const client = new MangaDotNetwork(async () => {
    sent++
    return new Response(null, { status: 403 })
  })
  const work = [client.json(search), client.html(manga)]
  assert.equal(sent, 1)
  await Promise.all(work.map(p => assert.rejects(p, SourcePause)))
  assert.equal(sent, 1)
  client.close()
})

test('MangaDot bounds simultaneous images and cancels queued work on close', async () => {
  let sent = 0
  const client = new MangaDotNetwork(async (_url, options) => {
    sent++
    return new Promise((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(Error('end'))))
  })
  const work = Array.from({ length: 6 }, () => client.image(page))
  assert.equal(sent, 4)
  client.close()
  const results = await Promise.allSettled(work)
  assert.ok(results.every(result => result.status === 'rejected'))
  assert.equal(sent, 4)
})
