import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import https from 'node:https'
import { Readable } from 'node:stream'
import test from 'node:test'
import { SocksProxyAgent } from 'socks-proxy-agent'
import { catalogueTransport } from './catalogue-transport.js'

const local = 'socks5h://127.0.0.1:40000'
const url = 'https://atsu.moe/api/manga/page?mangaId=AbC'
const mangaDot = 'https://mangadot.net'
const dotPaths = [
  '/api/search?lang=en&search=Blue&page=1&limit=28&adult=0&content_rating=safe',
  '/api/manga/194/chapters/list?lang=en', '/manga/194', '/chapter/71?source=user',
  '/chapters/manga_194/chapter_1_en_g9181/001.webp', '/uploads/12345678.webp',
]
const options: RequestInit = { method: 'GET', credentials: 'omit', redirect: 'manual' }

test('catalogue transport is opt-in, isolated, and accepts only plain SOCKS endpoints', () => {
  assert.equal(catalogueTransport().fetch, fetch)
  for (const invalid of ['https://localhost:1234', 'socks5://user@localhost:1234',
    'socks5h://localhost', local + '/path', local + '?q=1', local + '#fragment']) {
    assert.throws(() => catalogueTransport(invalid), /連線設定無效/)
  }
})

test('refuses arbitrary origins, unrecognised paths and credentialed or redirected requests before connecting', async t => {
  const get = t.mock.method(https, 'get', () => { throw Error('unexpected network request') })
  const client = catalogueTransport(local)
  t.after(() => client.close())
  for (const input of [url.replace('atsu.moe', 'atsu.moe.invalid'), url.replace('https:', 'http:'),
    url.replace('atsu.', 'u@atsu.'), url.replace('page', 'delete'), url + '#a',
    'https://cdn.atsu.moe/static/pages/bad', 'https://api.mangadex.org/manga',
    mangaDot + '/api/search?url=x', mangaDot + '/manga/194/admin', mangaDot + '/chapter/71?source=x',
    mangaDot + '/api/manga/194/chapters/list?lang=en&key=x', mangaDot + '/x/../manga/194',
    mangaDot + '/chapters/manga_194/chapter_1/001.svg', mangaDot + '/uploads/picture123.webp?x']) {
    await assert.rejects(client.fetch(input, options), /目錄網址/)
  }
  for (const changed of [{ method: 'POST' }, { body: 'q' }, { credentials: 'include' }, { redirect: 'follow' }]) {
    await assert.rejects(client.fetch(url, { ...options, ...changed } as RequestInit), /目錄請求/)
  }
  assert.equal(get.mock.callCount(), 0)
})

test('sends only public headers, streams successful data, and never follows or retries refusals', async t => {
  const client = catalogueTransport(local)
  t.after(() => client.close())
  let status = 200, challenge = false
  const get = t.mock.method(https, 'get', (target: URL, opts: https.RequestOptions, callback: (r: Readable) => void) => {
    assert.ok(opts.agent instanceof SocksProxyAgent)
    assert.deepEqual(Object.keys(opts.headers ?? {}).sort(), ['accept', 'accept-encoding', 'user-agent'])
    assert.ok(opts.signal)
    const stream = Object.assign(Readable.from([Buffer.from('payload')]), {
      statusCode: status, headers: {
        'set-cookie': 'ignored', 'location': 'https://example.org/', 'retry-after': '12',
        'content-type': target.hostname === 'atsu.moe' ? 'application/json' : 'image/webp',
        ...(challenge ? { 'cf-mitigated': 'challenge' } : {}),
      },
    })
    callback(stream)
    return new EventEmitter()
  })
  for (const input of [url, 'https://cdn.atsu.moe/static/pages/AbC/ch1/0.webp', 'https://cdn.atsu.moe/static/posters/AbC.webp',
    ...dotPaths.map(path => mangaDot + path)]) {
    const res = await client.fetch(input, { ...options, headers: { cookie: 'ignored', authorization: 'ignored' } })
    assert.equal(await res.text(), 'payload')
    assert.equal(res.headers.get('set-cookie'), null)
  }
  for (const code of [302, 403, 429, 200]) {
    status = code
    challenge = code === 200
    const res = await client.fetch(url, options)
    assert.equal(res.status, code)
    assert.equal(res.body, null)
    assert.equal(res.headers.get('location'), null)
    assert.equal(res.headers.get('retry-after'), '12')
    if (challenge) assert.equal(res.headers.get('cf-mitigated'), 'challenge')
  }
  assert.equal(get.mock.callCount(), 7 + dotPaths.length)
})
