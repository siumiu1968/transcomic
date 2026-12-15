import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { cachedOriginalPath, canUsePremium, PremiumStore, validImageSize } from './premium.js'

async function image(width: number, height: number, color: string): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: color } }).png().toBuffer()
}

test('Premium requires exact highest-admin assertion, never role strings, arrays or empty defaults', () => {
  assert.equal(canUsePremium({}, 'x-admin', 'secret'), false)
  assert.equal(canUsePremium({ 'x-admin': ['secret'] }, 'x-admin', 'secret'), false)
  assert.equal(canUsePremium({ 'x-admin': 'admin' }, 'x-admin', 'secret'), false)
  assert.equal(canUsePremium({ 'x-admin': '' }, 'x-admin', ''), false)
  assert.equal(canUsePremium({ 'x-admin': 'secret' }, 'x-admin', 'secret'), true)
})

test('Image sizes enforce documented edge, aspect ratio, pixel and 16px constraints', () => {
  assert.equal(validImageSize(2160, 3840), true)
  assert.equal(validImageSize(3840, 3840), false)
  assert.equal(validImageSize(512, 3840), false)
  assert.equal(validImageSize(1568, 2336), true)
  assert.equal(validImageSize(1000, 1000), false)
  assert.equal(validImageSize(16, 16), false)
})

test('Two-page sheets preserve source pixels and recover exact pages without touching free outputs', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'transcomic-premium-'))
  try {
    const store = new PremiumStore(root)
    const red = await image(784, 1145, '#ff0000')
    const blue = await image(1568, 1145, '#0000ff')
    const sheet = await store.prepare(42, [{ position: 8, image: blue }, { position: 7, image: red }])
    assert.deepEqual(sheet.pages.map(p => p.position), [7, 8])
    assert.equal(sheet.width, 1568)
    assert.equal(sheet.height, 2336)
    const source = await store.image(sheet.id, 'source')
    await assert.rejects(store.importResult(sheet.id, await image(1024, 1024, '#fff')), /圖片必須維持/)
    assert.equal((await store.read(sheet.id)).state, 'prepared')
    const ready = await store.importResult(sheet.id, source)
    assert.equal(ready.state, 'review')
    for (const [position, original] of [[7, red], [8, blue]] as const) {
      assert.deepEqual(await sharp(await store.image(sheet.id, 'result', position)).raw().toBuffer(), await sharp(original).raw().toBuffer())
    }
    await assert.rejects(store.importResult(sheet.id, source), /已有譯圖/)
    await assert.rejects(store.image(sheet.id, 'result', 99), /找不到/)
    await assert.rejects(store.read('../private'), /識別碼無效/)
    assert.equal((await store.list(42)).length, 1)
    assert.equal((await store.list(43)).length, 0)
    assert.deepEqual(await fs.readdir(root), ['premium'])
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})

test('Oversized combined pages fail rather than shrinking the dialogue to unreadable text', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'transcomic-premium-'))
  try {
    const store = new PremiumStore(root)
    await assert.rejects(store.prepare(42, [{ position: 1, image: await image(1568, 3000, '#fff') }, { position: 2, image: await image(1568, 3000, '#fff') }]), /超過圖片尺寸/)
    await assert.rejects(store.prepare(42, [{ position: 1, image: await image(100, 100, '#fff') }, { position: 1, image: await image(100, 100, '#fff') }]), /1 至 2 頁/)
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})

 test('Persisted relative source paths resolve under data directory without a network fetch', () => {
  assert.equal(cachedOriginalPath('/srv/data', 'media/42/original/007.webp'), '/srv/data/media/42/original/007.webp')
  assert.equal(cachedOriginalPath('/srv/data', '/srv/data/media/page.png'), '/srv/data/media/page.png')
  assert.equal(cachedOriginalPath('/srv/data', '../private.env'), undefined)
  assert.equal(cachedOriginalPath('/srv/data', '/etc/passwd'), undefined)
  assert.equal(cachedOriginalPath('/srv/data', ''), undefined)
 })
