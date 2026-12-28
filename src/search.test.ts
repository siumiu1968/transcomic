/// <reference types="node" />
import assert from 'node:assert/strict'
import test from 'node:test'
import { hrefFor, parseRoute, searchParams } from './api'
import { bookCatalogue, catalogueFilters, catalogueId, chapterCatalogue, defaultSort, titleLink, titleQuery } from './catalogue'
import { seriesStatusLabel } from './workbench'

test('a shared search link keeps the applied filters through a book and back to the same page',t=>{
  const location=new URL('https://example.test/transcomic/?q=summer&types=manhwa&authors=51&genres_ex=23&genres_in=27,6&page=5')
  Object.defineProperty(globalThis,'location',{configurable:true,value:location})
  t.after(()=>Reflect.deleteProperty(globalThis,'location'))
  const route=parseRoute()
  assert.deepEqual(route.filters,{types:'manhwa',authors:'51',genres_in:'6,27',genres_ex:'23'})
  const link=hrefFor(route)
  location.href=new URL(hrefFor({...route,book:'abc12',read:41,imagePage:4}),location).href
  assert.equal(hrefFor({...parseRoute(),book:undefined,read:undefined}),link)
  assert.equal(searchParams(parseRoute()),searchParams(route))
  assert.equal(searchParams(route),'q=summer&page=5&types=manhwa&genres_in=6%2C27&genres_ex=23&authors=51')
  assert.equal(hrefFor({area:'explore'}),'/transcomic/')
  location.href=new URL(hrefFor({area:'explore',filters:{types:'manga'}}),location).href
  assert.equal(parseRoute().q,undefined)
  assert.equal(parseRoute().page,1)
  assert.deepEqual(parseRoute().filters,{types:'manga'})
})

test('remaining publication options have localized card labels',()=>{
  assert.equal(seriesStatusLabel('discontinued'),'已停刊')
  assert.equal(seriesStatusLabel('not_yet_released'),'尚未推出')
})

test('MangaDex links retain the catalogue but cannot replay filters from a different one',t=>{
  const location=new URL('https://example.test/transcomic/?source=mangadex&q=sky&page=2&authors=10&types=manga&sort=views_7d:desc&content_rating=safe')
  Object.defineProperty(globalThis,'location',{configurable:true,value:location})
  t.after(()=>Reflect.deleteProperty(globalThis,'location'))
  const route=parseRoute()
  assert.deepEqual(route.filters,{content_rating:'safe'})
  assert.equal(searchParams(route),'q=sky&page=2&source=mangadex&content_rating=safe')
  const book='mdx1234567890abcdef1234',read=80_000_000_000_012
  location.href=new URL(hrefFor({...route,book,read}),location).href
  assert.equal(hrefFor({...parseRoute(),book:undefined,read:undefined}),hrefFor(route))
  location.search='?read='+read
  assert.equal(parseRoute().source,'mangadex')
  location.search='?book='+book
  assert.equal(parseRoute().source,'mangadex')
  location.href=new URL(hrefFor({area:'library',source:'comix',book}),location).href
  assert.equal(parseRoute().source,'comix')
  assert.equal(catalogueId('constructor'),'comix')
  assert.equal(catalogueId('https://example.org'),'comix')
})

test('only canonical title links are attributed to MangaDex',()=>{
  const book='mdx1234567890abcdef1234'
  const url='https://mangadex.org/title/12345678-1234-1234-1234-123456789abc'
  assert.equal(titleLink(book,url+'/title?foo=bar'),url)
  assert.equal(titleQuery(url+'/title?foo=bar','mangadex'),url)
  assert.equal(titleLink(book,url.replace('.org/','.org.example.com/')),'https://mangadex.org/')
  assert.equal(titleLink('abc12',url),'https://comix.li/title/abc12')
})

test('Atsumaru keeps case-sensitive titles and only its supported filters',()=>{
  const book='ats1234567890abcdef1234',url='https://atsu.moe/manga/jRidO'
  assert.equal(bookCatalogue(book),'atsumaru')
  assert.equal(chapterCatalogue(70_000_000_000_012),'atsumaru')
  assert.equal(defaultSort('atsumaru'),'created_at:desc')
  assert.equal(titleLink(book,url),url)
  assert.equal(titleQuery(url,'atsumaru'),url)
  assert.equal(titleLink(book,'https://example.test/manga/jRidO'),'https://atsu.moe/')
  assert.deepEqual(catalogueFilters('atsumaru',{sort:'views_total:desc',content_rating:'safe',types:'manga'}),{sort:'views_total:desc',content_rating:'safe'})
  assert.deepEqual(catalogueFilters('atsumaru',{sort:'chapter_updated_at:desc',content_rating:'erotica'}),{})
})
