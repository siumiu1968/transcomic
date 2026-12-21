import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import { pagePlan, solidPage } from './page-plan.js'

const make = (svg: string) => sharp(Buffer.from('<svg width="800" height="2400" xmlns="http://www.w3.org/2000/svg"><rect width="800" height="2400" fill="#fff"/>' + svg + '</svg>')).png().toBuffer()

test('even one faint pixel on the edge is content, blank and solid color are not', async () => {
  for (const fill of ['#fff', '#000', '#ae3600']) {
    const blank = await make('<rect width="800" height="2400" fill="' + fill + '"/>')
    assert.equal(await solidPage(blank), true)
    assert.deepEqual((await pagePlan(blank)).fragments, [])
  }
  const mark = await make('<rect width="1" height="1" x="799" y="2399" fill="#fffefe"/>')
  assert.equal(await solidPage(mark), false)
  assert.deepEqual((await pagePlan(mark)).fragments, [{ x: 767, y: 2367, width: 33, height: 33, top: 0 }])
})

test('compact webtoon keeps white breathing room and never cuts an inked row', async () => {
  const image = await make('<rect x="80" y="100" width="100" height="120" fill="#111"/><rect x="390" y="2000" width="70" height="400" fill="#111"/>')
  assert.deepEqual((await pagePlan(image)).fragments, [
    { x: 48, y: 68, width: 444, height: 184, top: 0 },
    { x: 48, y: 1968, width: 444, height: 432, top: 184 },
  ])
  const line = await make('<path stroke="black" d="M1 0L1 2400"/>')
  assert.equal((await pagePlan(line)).fragments.length, 1)
})
