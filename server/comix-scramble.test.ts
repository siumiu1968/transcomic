import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Store, sourceImageIdentity } from './db.js'

test('official host moves preserve saved reader hashes without merging different editions',()=>{
  const key=(host:string,id=10)=>sourceImageIdentity('https://comix.'+host+'/title/ab12-test/'+id+'-chapter-1#page=1')
  assert.equal(key('li'),key('ws'))
  assert.equal(key('st'),key('ws'))
  assert.notEqual(key('li',11),key('ws'))
  assert.notEqual(key('li.example'),key('ws'))
})

test('scramble metadata invalidates a previously saved source and translation', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'transcomic-scramble-test-'))
  try {
    const store = new Store(folder)
    store.upsertSeries({
      hid: 'series', title: '測試', altTitles: [], type: 'manga', status: 'releasing', originalLanguage: '', poster: {}, latestChapter: 1, url: '/title/series',
    })
    store.upsertChapters('series', [{ id: 10, mangaId: 1, number: 1, volume: 1, name: '', language: '', url: '/title/series/10' }])
    store.upsertPages(10, [{ width: 1280, height: 2400, url: 'https://static.comix.to/1.webp' }])
    store.updatePage(10, 1, { original_path: 'media/10/original/001.webp', translated_path: 'media/10/translated/001.webp', translation_json: '{"regions":[]}', status: 'completed' })
    store.completePageTranslation(10,1,'media/10/translated/001.webp','{"regions":[]}',[],'[{"source":"サッ"}]')
    assert.ok(store.listPages(10)[0].effects_json)
    store.upsertPages(10, [{ width: 1280, height: 2400, url: 'https://static.comix.to/1.webp', scramble: true }])
    assert.deepEqual({ ...store.listPages(10)[0] }, {
      chapter_id: 10, position: 1, source_url: 'https://static.comix.to/1.webp', original_path: '', translated_path: '', width: 1280, height: 2400, scramble: 1, status: 'pending', error: '', translation_json: '', effects_json: '',
    })
    store.db.close()
  } finally {
    fs.rmSync(folder, { recursive: true, force: true })
  }
})

test('source refresh preserves signed image caches but invalidates different content', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'transcomic-source-refresh-'))
  const store = new Store(folder)
  try {
    store.upsertSeries({
      hid: 'series', title: '測試', altTitles: [], type: 'manga', status: 'releasing', originalLanguage: '', poster: {}, latestChapter: 1, url: '/title/series',
    })
    store.upsertChapters('series', [{ id: 10, mangaId: 1, number: 1, volume: 1, name: '', language: '', url: '/title/series/10' }])
    const first = 'https://static.comix.to/image.webp?page=1&token=old&expires=1'
    const renewed = 'https://static.comix.to/image.webp?expires=2&token=new&page=1'
    const saved = { original_path: 'original.webp', translated_path: 'translated.webp', translation_json: '{"regions":[]}', status: 'completed' as const }
    store.upsertPages(10, [{ url: first }])
    store.updatePage(10, 1, saved)
    store.setChapterStatus(10, 'completed')
    store.upsertPages(10, [{ url: renewed }])
    assert.equal(store.listPages(10)[0]?.translated_path, saved.translated_path)
    assert.equal(store.listPages(10)[0]?.source_url, renewed)
    assert.equal(store.getChapter(10)?.status, 'completed')

    for (const source of [
      { url: 'https://static.comix.to/replaced.webp?page=1', scramble: false },
      { url: 'https://static.comix.to/replaced.webp?page=2', scramble: false },
      { url: 'https://static.comix.to/replaced.webp?page=2', scramble: true },
      { url: 'https://static.comix.to/replaced.webp?page=2', scramble: false },
    ]) {
      store.upsertPages(10, [source])
      const refreshed = store.listPages(10)[0]
      assert.equal(refreshed?.original_path, '')
      assert.equal(refreshed?.translated_path, '')
      assert.equal(refreshed?.translation_json, '')
      assert.equal(refreshed?.status, 'pending')
      assert.equal(store.getChapter(10)?.status, 'ready')
      store.updatePage(10, 1, saved)
      store.setChapterStatus(10, 'completed')
    }
  } finally {
    store.db.close()
    fs.rmSync(folder, { recursive: true, force: true })
  }
})
