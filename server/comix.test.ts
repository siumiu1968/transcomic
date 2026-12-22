import assert from 'node:assert/strict'
import test from 'node:test'
import { imageType, isAllowedSourceUrl } from './comix.js'
import { allowedCover, browsePath, parseChapter, parseSeries, preferredChapters, validChapter } from './catalog.js'

test('Browse URLs preserve Unicode, punctuation and page without injecting parameters', () => {
  const url = new URL(browsePath('  海賊王 & x=1  ', 2), 'https://comix.ws')
  assert.equal(url.pathname, '/browse')
  assert.equal(url.searchParams.get('q'), '海賊王 & x=1')
  assert.equal(url.searchParams.get('page'), '2')
  assert.equal(url.searchParams.get('sort'), 'relevance:desc')
  assert.equal(url.searchParams.has('x'), false)
})

test('legacy JPG response type is normalised without accepting non-images', () => {
  assert.equal(imageType('image/jpg; charset=binary'),'image/jpeg')
  assert.throws(()=>imageType('text/html'),/圖片格式無效/)
})

test('only actual Comix cover paths are public image inputs', () => {
  const filename = '21/3a/213a54c1362076bc19cfde4c6c6f95f52f630550@280.jpg'
  const url = 'https://comix.ws/images/covers/' + filename
  assert.equal(allowedCover(url),true)
  for (const candidate of [url + '?token=x',url.replace('ws/', 'ws.example/'),url.replace('ws/', 'ws:8000/'), url.replace('//', '//user@'), 'https://comix.ws/api/v1/user', 'https://static.comix.to/a.jpg']) assert.equal(allowedCover(candidate),false)
  const entry = { hid:'pvry', title:'One Piece', poster:{medium:'/images/covers/'+filename}, contentRating:'safe' }
  assert.equal(parseSeries(entry)?.poster.medium,url.replace('comix.ws','comix.li'))
  assert.ok(allowedCover(url.replace('comix.ws','comix.st')))
  assert.ok(allowedCover(url.replace('comix.ws','comix.li')))
  assert.equal(parseSeries({...entry,contentRating:'explicit'}),null)
  assert.equal(parseSeries({...entry,poster:{medium:'https://example.com/x'}})?.poster.medium,undefined)
})

test('chapter identities and duplicate editions are validated before merging', () => {
  const a = parseChapter('pvry',{href:'/title/pvry-one-piece/80-chapter-5.5',official:true})!
  const b = parseChapter('pvry',{href:'/title/pvry-one-piece/81-chapter-5.5',label:'Ch.5.5'})!
  assert.equal(a.number,5.5)
  assert.deepEqual(preferredChapters([b,a]),[a])
  assert.equal(validChapter(a.url,81),false)
  assert.equal(validChapter(a.url,80,'other'),false)
  assert.equal(parseChapter('pvry',{href:'//evil.example/80-chapter-5.5'}),undefined)
  assert.equal(validChapter('/title/pvry/../../chapter-3'), false)
})

test('source image allowlist accepts the verified chapter CDN and its subdomains', () => {
  for (const url of [
    'https://flux-data-hub-3.site/page.webp',
    'https://j24n.flux-data-hub-3.site/page.webp',
    'https://images.j24n.flux-data-hub-3.site/page.webp?token=example',
    'https://J24N.FLUX-DATA-HUB-3.SITE/page.webp',
    'https://static.comix.to/poster.webp',
    'https://j24n.wowpic2.store/page.webp',
  ]) assert.equal(isAllowedSourceUrl(url), true, url)
})

test('source image allowlist rejects CDN lookalikes and untrusted URL authorities', () => {
  for (const url of [
    'https://flux-data-hub-3.site.example.com/page.webp',
    'https://evil-flux-data-hub-3.site/page.webp',
    'https://flux-data-hub-4.site/page.webp',
    'https://unrelated.site/page.webp',
    'https://flux-data-hub-3.site@evil.example/page.webp',
    'https://user@j24n.flux-data-hub-3.site/page.webp',
    'https://user:password@flux-data-hub-3.site/page.webp',
    'https://user@static.comix.to/poster.webp',
    'https://user@j24n.wowpic2.store/page.webp',
    'http://j24n.flux-data-hub-3.site/page.webp',
    'https://127.0.0.1/page.webp',
    '//j24n.flux-data-hub-3.site/page.webp',
    'not a URL',
  ]) assert.equal(isAllowedSourceUrl(url), false, url)
})
