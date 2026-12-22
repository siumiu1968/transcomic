/// <reference types="node" />
import assert from 'node:assert/strict'
import test from 'node:test'
import { hrefFor, parseRoute, searchParams } from './api'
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
