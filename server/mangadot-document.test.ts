import test from 'node:test'
import assert from 'node:assert/strict'
import { mangaDotDocument } from './mangadot-document.js'

const enqueue = 'window.__reactRouterContext.streamController.enqueue('
const chunk = (value: string) => '<script nonce="example">' + enqueue + JSON.stringify(value) + ');</script>'
const document = (table: unknown[]) => chunk(JSON.stringify(table) + '\n')
const detail = (manga: unknown, ...values: unknown[]) => [
  { _1: 2 }, 'loaderData', { _3: 4 }, 'pages/MangaDetailPage', { _5: 6 }, 'mangaData', { _7: 8 }, 'manga', manga, ...values,
]
const reject = (html: string) => assert.throws(() => mangaDotDocument(html, 'MangaDetailPage'),
  { message: 'MangaDot 頁面資料不完整。' })

test('decodes a split first line, skips unrelated graph branches and preserves text and literal numbers', () => {
  const title = '藍天 “Blue” \\ "sky"\nSun'
  const data = JSON.stringify([
    { _1: 2, _13: 0 }, 'loaderData', { _3: 4, _14: 2 }, 'pages/MangaDetailPage', { _5: 6, _15: 500 },
    'mangaData', { _7: 8, _11: 12, _15: 6 }, 'manga', { _9: 10 }, 'title', title,
    'latest_chapter_number', 10.5, 'actionData', 'root', 'suggestions',
  ])
  const html = '<script>unrelated()</script>' + chunk(data.slice(0, 17)) + chunk(data.slice(17) + '\nnot JSON') +
    '<script>' + enqueue + 'notData());</script>'
  assert.deepEqual(mangaDotDocument(html, 'MangaDetailPage'), {
    mangaData: { manga: { title }, latest_chapter_number: 10.5 },
  })
  assert.throws(() => mangaDotDocument(html, 'ChapterReaderPage'), /頁面資料不完整/)
})

test('decodes reader metadata, preserves repeated references and rejects oversized image lists', () => {
  const reader = (images: number[]) => document([
    { _1: 2 }, 'loaderData', { _3: 4 }, 'pages/ChapterReaderPage', { _5: 6, _7: 8, _9: 10 }, 'chapter',
    { _5: 11, _9: 10, _12: 13, _14: 15 }, 'isVolume', false, 'source', 'user', 1,
    'manga', { _16: 17 }, 'images', images, 'id', 87, { _19: 20, _21: -5, _22: -7 },
    'number', 3, 'note', 'optional',
  ])
  const page = mangaDotDocument<{ chapter: { images: unknown[] } }>(reader([18, 18]), 'ChapterReaderPage')
  assert.deepEqual(page, { isVolume: false, source: 'user', chapter: {
    chapter: 1, source: 'user', manga: { id: 87 },
    images: Array(2).fill({ number: 3, note: null, optional: undefined }),
  } })
  assert.equal(page.chapter.images[0], page.chapter.images[1])
  assert.throws(() => mangaDotDocument(reader(Array(1001).fill(18)), 'ChapterReaderPage'), /頁面資料不完整/)
  reject(reader([]))
})

test('rejects cyclic, malformed, out-of-range, duplicate and prototype keys in selected data', () => {
  for (const key of ['__proto__', 'constructor', 'prototype']) reject(document(detail({ _9: 10 }, key, 1)))
  for (const ref of [0, 6, 8, -99, 3.14, '9', {}, 50]) reject(document(detail({ _9: ref }, 'key')))
  reject(document(detail({ _9: 10, _11: 12 }, 'name', 'first', 'name', 'last')))
  reject(document(detail({ _09: 10 }, 'name', 'value')))
  reject(document(detail({ _9: 10 }, 23, true)))
  reject(document(detail([9], [8])))
  reject(document(detail({ _9: 10 }, 'title', 'x'.repeat(256 * 1024 + 1))))
  reject(document(detail([9], ...Array.from({ length: 60 }, (_, i) => [i + 10]), true)))
})

test('rejects non-data scripts, incomplete streams and large input without evaluating expressions', () => {
  reject('<script>' + enqueue + 'globalThis.__mangaDotTestMarker = 1);</script>')
  assert.equal(Object.hasOwn(globalThis, '__mangaDotTestMarker'), false)
  reject('<script>' + enqueue + '"[]\\n");doSomething();</script>')
  reject(chunk(JSON.stringify(detail({}))))
  reject(chunk('[truncated\n'))
  reject(document([]))
  reject('雪'.repeat(2 * 1024 * 1024) + document(detail({})))
  reject('<script>' + enqueue + '"' + '\\'.repeat(1024 * 1024) + ');</script>')
})
