import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { config } from './config.js'
import { Store } from './db.js'

const freeModel = 'qwen/qwen3.8-27b:free'
const paidModel = 'gpt-5.6-luna'

function seed(folder: string, chapterIds: number[]): Store {
  const store = new Store(folder)
  store.upsertSeries({
    hid: 'model-migration', title: '模型測試', altTitles: [], type: 'manga', status: 'releasing',
    originalLanguage: 'en', poster: {}, latestChapter: 1, synopsis: '', url: '/title/model-migration',
  })
  store.upsertChapters('model-migration', chapterIds.map((id) => ({
    id, mangaId: 1, number: id, volume: 1, name: '', language: 'en', url: `/title/model-migration/${id}`,
  })))
  return store
}

function restoreLegacyTriggers(store: Store): void {
  store.db.exec(`
    DROP TRIGGER jobs_supported_model_insert;
    DROP TRIGGER jobs_supported_model_update;
    CREATE TRIGGER jobs_luna_only_insert
      BEFORE INSERT ON jobs WHEN NEW.model!='gpt-5.6-luna'
      BEGIN SELECT RAISE(ABORT, 'legacy Luna only'); END;
    CREATE TRIGGER jobs_luna_only_model_update
      BEFORE UPDATE OF model ON jobs WHEN NEW.model!='gpt-5.6-luna'
      BEGIN SELECT RAISE(ABORT, 'legacy Luna only'); END;
  `)
}

test('migration replaces legacy Luna-only triggers and allows supported free job inserts and updates', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'transcomic-free-model-'))
  const previousBackend = config.translationBackend
  let store: Store | undefined
  try {
    config.translationBackend = 'openrouter'
    store = seed(folder, [1])
    restoreLegacyTriggers(store)
    store.db.close()
    store = new Store(folder)
    store.createJob({ id: 'free-job', chapter_id: 1, model: freeModel, reasoning_effort: 'low' })
    store.db.prepare('UPDATE jobs SET model=? WHERE id=?').run('openrouter/free', 'free-job')
    assert.equal(store.getJob('free-job')?.model, 'openrouter/free')
    assert.deepEqual(store.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'jobs_luna_only%'").all(), [])
    assert.throws(() => store!.db.prepare('UPDATE jobs SET model=? WHERE id=?').run('qwen/qwen3.8-27b', 'free-job'), /模型不受支援/)
    for (const invalid of ['qwen/model:free ', 'qwen/:free', 'qwen/model/extra:free', 'openai/gpt-4.1']) {
      assert.throws(() => store!.db.prepare('INSERT INTO jobs (id,chapter_id,model) VALUES (?,?,?)').run('invalid', 1, invalid), /模型不受支援/)
    }
    store.db.close()
    store = new Store(folder)
    assert.equal(store.getJob('free-job')?.model, 'openrouter/free')
    assert.equal(store.getJob('free-job')?.status, 'queued')
    store.db.prepare('UPDATE jobs SET model=? WHERE id=?').run(freeModel, 'free-job')
    assert.equal(store.getJob('free-job')?.model, freeModel)
  } finally {
    store?.db.close()
    config.translationBackend = previousBackend
    fs.rmSync(folder, { recursive: true, force: true })
  }
})

test('free backend stops old paid pending jobs while preserving models, history, and page results', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'transcomic-paid-history-'))
  const previousBackend = config.translationBackend
  let store: Store | undefined
  try {
    config.translationBackend = 'openai'
    store = seed(folder, [1, 2, 3, 4, 5])
    for (const [id, chapter, status] of [
      ['paid-queued', 1, 'queued'], ['paid-running', 2, 'running'], ['paid-done', 3, 'completed'], ['paid-cancelled', 4, 'cancelled'],
    ] as const) {
      store.createJob({ id, chapter_id: chapter, model: paidModel, reasoning_effort: 'max' })
      store.updateJob(id, { status, current_page: 2, total_pages: 5 })
      store.setChapterStatus(chapter, status === 'running' ? 'translating' : status === 'completed' ? 'completed' : 'queued')
    }
    store.upsertPages(3, [{ url: 'https://static.comix.to/saved.webp', width: 400, height: 600 }])
    store.updatePage(3, 1, { translated_path: 'existing.webp', translation_json: '{"regions":[]}', status: 'completed' })
    store.setChapterStatus(3, 'completed')
    store.createJob({ id: 'free-running', chapter_id: 5, model: freeModel, reasoning_effort: 'low' })
    store.updateJob('free-running', { status: 'running', started_at: '2026-01-01 00:00:00' })
    store.setChapterStatus(5, 'translating')
    const completed = store.getJob('paid-done')
    const cancelled = store.getJob('paid-cancelled')
    restoreLegacyTriggers(store)
    store.db.close()
    config.translationBackend = 'openrouter'
    store = new Store(folder)
    for (const id of ['paid-queued', 'paid-running']) {
      assert.equal(store.getJob(id)?.status, 'failed')
      assert.equal(store.getJob(id)?.model, paidModel)
      assert.equal(store.getJob(id)?.reasoning_effort, 'max')
      assert.equal(store.getJob(id)?.current_page, 2)
      assert.match(store.getJob(id)?.error ?? '', /免費模型/)
    }
    assert.equal(store.getChapter(1)?.status, 'failed')
    assert.equal(store.getChapter(2)?.status, 'failed')
    assert.deepEqual(store.getJob('paid-done'), completed)
    assert.deepEqual(store.getJob('paid-cancelled'), cancelled)
    assert.equal(store.getChapter(3)?.status, 'completed')
    assert.equal(store.listPages(3)[0]?.translated_path, 'existing.webp')
    assert.equal(store.listPages(3)[0]?.translation_json, '{"regions":[]}')
    assert.equal(store.getJob('free-running')?.model, freeModel)
    assert.equal(store.getJob('free-running')?.status, 'queued')
    assert.equal(store.getJob('free-running')?.started_at, '')
    assert.deepEqual(store.queuedJobs().map((job) => job.id), ['free-running'])
  } finally {
    store?.db.close()
    config.translationBackend = previousBackend
    fs.rmSync(folder, { recursive: true, force: true })
  }
})

for (const backend of ['codex', 'openai'] as const) {
  test(`${backend} backend does not rewrite or run pending free jobs`, () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'transcomic-backend-switch-'))
    const previousBackend = config.translationBackend
    let store: Store | undefined
    try {
      config.translationBackend = 'openrouter'
      store = seed(folder, [1])
      store.createJob({ id: 'free', chapter_id: 1, model: freeModel, reasoning_effort: 'low' })
      // A remaining compatible job keeps the chapter queued after migration.
      store.createJob({ id: 'explicit-luna', chapter_id: 1, model: paidModel, reasoning_effort: 'max' })
      store.db.close()
      config.translationBackend = backend
      store = new Store(folder)
      assert.equal(store.getJob('free')?.status, 'failed')
      assert.equal(store.getJob('free')?.model, freeModel)
      assert.match(store.getJob('free')?.error ?? '', /不相容/)
      assert.equal(store.getJob('explicit-luna')?.status, 'queued')
      assert.equal(store.getJob('explicit-luna')?.model, paidModel)
      assert.equal(store.getChapter(1)?.status, 'queued')
    } finally {
      store?.db.close()
      config.translationBackend = previousBackend
      fs.rmSync(folder, { recursive: true, force: true })
    }
  })
}
