import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import { bestLayout, outputEstimate, separateEstimate, validImageSize } from './image-layout.js'
import { pagePlan } from './page-plan.js'
import { PremiumStore } from './premium.js'

const page = (position:number, width:number, height:number) => ({ position, width, height, fragments:[{ x:0, y:0, width, height, top:0 }] })

test('packs single and double spreads without downsampling or the large vertical margin', () => {
  const packed = bestLayout([page(7,784,1145), page(8,1568,1145)])!
  assert.deepEqual([packed.width,packed.height],[2384,1152])
  assert.ok(packed.width * packed.height <= 1568 * 2336 * .75)
  assert.equal(packed.rects[1].left,816)
  assert.equal(packed.rects[0].top,3)
  assert.equal(packed.continuous,false)
  assert.equal(bestLayout([page(1,2500,2200),page(2,2500,2200)]),undefined)
  assert.equal(bestLayout([page(1,200,4000)]),undefined)
})

test('uses high output estimates, rounding ties to even, and chooses the lower-cost natural layout', () => {
  assert.equal(outputEstimate({width:1024,height:1024}),1756)
  assert.equal(outputEstimate({width:2384,height:1152}),1310)
  assert.equal(outputEstimate({width:1568,height:2336}),2175)
  assert.equal(outputEstimate({width:1536,height:720}),Math.ceil(48 * 22 * (2_000_000+1536*720)/4_000_000))
  assert.throws(()=>outputEstimate({width:1023,height:512}),RangeError)
  const pages=[page(4,800,1334),page(5,800,1334)]
  const packed=bestLayout(pages)!
  assert.equal(packed.rects[1].left,packed.rects[0].left)
  assert.equal(separateEstimate(pages),undefined)
  assert.deepEqual(separateEstimate([page(1,1280,2400),page(2,1280,2400)]),{combined:4341,separate:3166})
  assert.equal(separateEstimate([page(1,1280,2400),page(2,1280,196)]),undefined)
})

test('joins adjacent compatible tall webtoon cuts in order, pads tiny strips safely', () => {
  const packed = bestLayout([page(7,1280,2400), page(8,1280,196)])!
  assert.equal(packed.continuous,true)
  assert.equal(packed.rects[1].top,2400)
  assert.equal(bestLayout([page(7,1280,2400), page(9,1280,196)])!.continuous,false)
  const tall = bestLayout([page(1,1280,2400),page(2,1280,2400)])!
  assert.equal(tall.rects[1].left,1312)
  for (const [w,h] of [[1,1],[1280,23],[37,3800],[3840,25],[784,1145]]) {
    const l = bestLayout([page(1,w,h)])!
    assert.ok(validImageSize(l.width,l.height))
    assert.ok(l.width>=w && l.height>=h)
  }
})

test('split restores all original pixels and whitespace with reversed selections and internal gaps', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(),'tc-layout-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const store = new PremiumStore(root)
  const originals = await Promise.all([1200,760].map(async (w,i) => {
    const image = await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="'+w+'" height="1640"><rect width="100%" height="100%" fill="#fff"/><circle cx="190" cy="310" r="90" fill="#d31"/><rect x="120" y="950" width="'+(w-250)+'" height="510" fill="#373"/></svg>')).png().toBuffer()
    return { position:4-i, image, ...await pagePlan(image) }
  }))
  const sheet=await store.prepareAuto(42, originals, 'gpt-image-2.5-sunburst')
  assert.deepEqual(sheet.pages.map(p=>p.position),[3,4])
  const source=await store.image(sheet.id,'source')
  await assert.rejects(store.importResult(sheet.id,source),/匯入方式/)
  const result = await store.importResult(sheet.id,source,true)
  assert.equal(result.state, 'review')
  for (const o of originals) {
    const page = await store.image(sheet.id,'result',o.position)
    assert.deepEqual(await sharp(page).removeAlpha().raw().toBuffer(),await sharp(o.image).removeAlpha().raw().toBuffer())
  }
})
