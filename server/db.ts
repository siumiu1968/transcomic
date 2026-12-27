import fs from 'node:fs'
import { comixTitle } from './catalog.js'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assertTranslationModel, config, isFreeOpenRouterModel } from './config.js'
import type {
  ChapterRow,
  JobRow,
  PageRow,
  SeriesMemoryEntry,
  SeriesRow,
  SourceChapter,
  SourcePage,
  SourceSeries,
  TranslationMemoryCategory,
  TranslationMemoryDelta,
} from './types.js'

const memoryCategories = new Set<TranslationMemoryCategory>(['character', 'place', 'term', 'address', 'voice'])

export function canonicalSourceKey(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
}

export function hasTranslationOutput(page: Pick<PageRow, 'translated_path' | 'translation_json' | 'status'>): boolean {
  return page.status === 'completed' && Boolean(page.translated_path && page.translation_json.trim())
}

// Old empty responses were sometimes missed dialogue. Check those once when
// a reader requests the chapter, leaving the stored output available until then.
export function reusablePage(page: Pick<PageRow, 'translated_path' | 'translation_json' | 'status'>) {
  if (!hasTranslationOutput(page)) return false
  try {
    const saved = JSON.parse(page.translation_json)
    return Array.isArray(saved.regions) && (saved.regions.length > 0 || saved.verified === true ||
      saved.skipped === 'solid' || saved.skipped === 'no-text' || !!saved.notes?.length)
  } catch { return false }
}

export function sourceImageIdentity(value: string): string {
  try {
    const url = new URL(value)
    // Keep the original identity used in stored translation hashes across mirrors.
    if(comixTitle(value))url.hostname='comix.ws'
    url.hash = ''
    // Expiring access signatures do not change the image. Preserve all other
    // parameters, since sources can identify or transform an image by query.
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:token|expires?|exp|signature|sig|policy|key-pair-id|auth_key|x-amz-.+|x-goog-.+)$/iu.test(key)) {
        url.searchParams.delete(key)
      }
    }
    url.searchParams.sort()
    return url.href
  } catch {
    return value
  }
}

export class Store {
  readonly db: DatabaseSync

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true })
    this.db = new DatabaseSync(path.join(dataDir, 'transcomic.sqlite'))
    // Keep persisted model constraints identical to the application validator.
    this.db.function('transcomic_model_allowed', { deterministic: true }, (value) => {
      if (typeof value !== 'string') return 0
      try { assertTranslationModel(value); return 1 } catch { return 0 }
    })
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;')
    this.migrate()
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS series (
        hid TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        alt_titles TEXT NOT NULL DEFAULT '[]',
        poster_url TEXT NOT NULL DEFAULT '',
        source_language TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT '',
        synopsis TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS book_state (
        hid TEXT PRIMARY KEY REFERENCES series(hid) ON DELETE CASCADE,
        saved INTEGER NOT NULL DEFAULT 0,
        details TEXT NOT NULL DEFAULT '{}',
        catalogue TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE IF NOT EXISTS series_memory (
        series_hid TEXT NOT NULL REFERENCES series(hid) ON DELETE CASCADE,
        category TEXT NOT NULL CHECK(category IN ('character','place','term','address','voice')),
        source_key TEXT NOT NULL,
        source TEXT NOT NULL,
        translation TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(series_hid, category, source_key)
      );
      CREATE INDEX IF NOT EXISTS series_memory_series_created
        ON series_memory(series_hid, created_at DESC);
      CREATE TABLE IF NOT EXISTS chapters (
        id INTEGER PRIMARY KEY,
        series_hid TEXT NOT NULL REFERENCES series(hid) ON DELETE CASCADE,
        number REAL NOT NULL DEFAULT 0,
        volume REAL NOT NULL DEFAULT 0,
        name TEXT NOT NULL DEFAULT '',
        language TEXT NOT NULL DEFAULT '',
        source_url TEXT NOT NULL,
        page_count INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'ready',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS chapters_series_number ON chapters(series_hid, number DESC);
      CREATE TABLE IF NOT EXISTS pages (
        chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        source_url TEXT NOT NULL,
        original_path TEXT NOT NULL DEFAULT '',
        translated_path TEXT NOT NULL DEFAULT '',
        width INTEGER NOT NULL DEFAULT 0,
        height INTEGER NOT NULL DEFAULT 0,
        scramble INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        error TEXT NOT NULL DEFAULT '',
        PRIMARY KEY(chapter_id, position)
      );
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
        model TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        current_page INTEGER NOT NULL DEFAULT 0,
        total_pages INTEGER NOT NULL DEFAULT 0,
        error TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        started_at TEXT NOT NULL DEFAULT '',
        finished_at TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS jobs_status_created ON jobs(status, created_at);
    `)
    const pageColumns = this.db.prepare('PRAGMA table_info(pages)').all() as unknown as Array<{ name: string }>
    if (!pageColumns.some((column) => column.name === 'translation_json')) {
      this.db.exec("ALTER TABLE pages ADD COLUMN translation_json TEXT NOT NULL DEFAULT ''")
    }
    if (!pageColumns.some((column) => column.name === 'effects_json')) {
      this.db.exec("ALTER TABLE pages ADD COLUMN effects_json TEXT NOT NULL DEFAULT ''")
    }
    if (!pageColumns.some((column) => column.name === 'scramble')) {
      // NULL marks rows created before scramble metadata existed, so they are refreshed once.
      this.db.exec('ALTER TABLE pages ADD COLUMN scramble INTEGER')
    }
    const jobColumns = this.db.prepare('PRAGMA table_info(jobs)').all() as unknown as Array<{ name: string }>
    for (const column of ['skipped_pages','reused_pages','variant_pages']) {
      if (!jobColumns.some(c=>c.name===column)) this.db.exec(`ALTER TABLE jobs ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`)
    }
    if (!jobColumns.some(c=>c.name==='languages')) this.db.exec("ALTER TABLE jobs ADD COLUMN languages TEXT NOT NULL DEFAULT '[]'")
    if (!jobColumns.some((column) => column.name === 'reasoning_effort')) {
      this.db.exec("ALTER TABLE jobs ADD COLUMN reasoning_effort TEXT NOT NULL DEFAULT 'max'")
    }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.exec(`
        DROP TRIGGER IF EXISTS jobs_luna_only_insert;
        DROP TRIGGER IF EXISTS jobs_luna_only_model_update;
        CREATE TRIGGER IF NOT EXISTS jobs_supported_model_insert
        BEFORE INSERT ON jobs WHEN transcomic_model_allowed(NEW.model)=0
        BEGIN SELECT RAISE(ABORT, '翻譯工作模型不受支援'); END;
        CREATE TRIGGER IF NOT EXISTS jobs_supported_model_update
        BEFORE UPDATE OF model ON jobs WHEN transcomic_model_allowed(NEW.model)=0
        BEGIN SELECT RAISE(ABORT, '翻譯工作模型不受支援'); END;
      `)
      const pending = this.db.prepare("SELECT id, chapter_id, model FROM jobs WHERE status IN ('queued','running')").all() as unknown as Array<Pick<JobRow, 'id' | 'chapter_id' | 'model'>>
      const incompatible = pending.filter((job) => config.translationBackend === 'openrouter'
        ? !isFreeOpenRouterModel(job.model)
        : job.model !== 'gpt-5.6-luna')
      const message = config.translationBackend === 'openrouter'
        ? '服務已改用免費模型，此舊工作已停止自動恢復；請重新以免費模型提交'
        : '此工作模型與目前翻譯服務不相容，請重新提交'
      const stop = this.db.prepare("UPDATE jobs SET status='failed', error=?, finished_at=CURRENT_TIMESTAMP WHERE id=?")
      for (const job of incompatible) stop.run(message, job.id)
      // Preserve both model identity and completed history. Resuming a job must
      // never silently change its provider or turn a free request into a charge.
      this.db.prepare("UPDATE jobs SET status='queued', started_at='' WHERE status='running'").run()
      this.db.prepare("UPDATE chapters SET status='queued' WHERE status='translating'").run()
      const stopChapter = this.db.prepare(`
        UPDATE chapters SET status='failed', updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND status='queued' AND NOT EXISTS (
          SELECT 1 FROM jobs WHERE chapter_id=chapters.id AND status IN ('queued','running')
        )
      `)
      for (const chapterId of new Set(incompatible.map((job) => job.chapter_id))) stopChapter.run(chapterId)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    // A pre-region renderer could write a translated image without recording any
    // translation output. Keep the file intact, but prevent it being presented as
    // a real translation or silently skipped by a later manual retry.
    this.db.prepare(`
      UPDATE pages
      SET status='needs_retranslation', error='舊版本未有翻譯資料，請手動重譯'
      WHERE translated_path!='' AND TRIM(translation_json)='' AND status='completed'
    `).run()
    this.db.prepare(`
      UPDATE chapters
      SET status='needs_retranslation', updated_at=CURRENT_TIMESTAMP
      WHERE status='completed' AND EXISTS (
        SELECT 1 FROM pages WHERE pages.chapter_id=chapters.id AND pages.status='needs_retranslation'
      )
    `).run()
  }

  upsertSeries(series: SourceSeries): void {
    this.db.prepare(`
      INSERT INTO series (hid, title, alt_titles, poster_url, source_language, status, synopsis)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(hid) DO UPDATE SET
        title=excluded.title, alt_titles=excluded.alt_titles, poster_url=excluded.poster_url,
        source_language=excluded.source_language, status=excluded.status, synopsis=excluded.synopsis,
        updated_at=CURRENT_TIMESTAMP
    `).run(series.hid, series.title, JSON.stringify(series.altTitles ?? []), series.poster?.large ?? series.poster?.medium ?? '', series.originalLanguage ?? '', series.status ?? '', series.synopsis ?? '')
  }

  upsertChapters(seriesHid: string, chapters: SourceChapter[], prune = true): void {
    const statement = this.db.prepare(`
      INSERT INTO chapters (id, series_hid, number, volume, name, language, source_url)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        series_hid=excluded.series_hid, number=excluded.number, volume=excluded.volume,
        name=excluded.name, language=excluded.language, source_url=excluded.source_url,
        updated_at=CURRENT_TIMESTAMP
    `)
    this.db.exec('BEGIN')
    try {
      for (const chapter of chapters) {
        statement.run(chapter.id, seriesHid, chapter.number ?? 0, chapter.volume ?? 0, chapter.name ?? '', chapter.language ?? '', chapter.url)
      }
      if (prune && chapters.length > 0) {
        const placeholders = chapters.map(() => '?').join(',')
        this.db.prepare(`
          DELETE FROM chapters
          WHERE series_hid=? AND id NOT IN (${placeholders})
            AND id NOT IN (SELECT chapter_id FROM pages)
            AND id NOT IN (SELECT chapter_id FROM jobs)
        `).run(seriesHid, ...chapters.map((chapter) => chapter.id))
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  setSaved(hid: string, saved: boolean): void {
    this.db.prepare('INSERT INTO book_state (hid,saved) VALUES (?,?) ON CONFLICT(hid) DO UPDATE SET saved=excluded.saved').run(hid, Number(saved))
  }

  listSeries(): SeriesRow[] {
    return this.db.prepare(`
      SELECT s.*,
        COUNT(DISTINCT c.number) AS chapter_count,
        COUNT(DISTINCT CASE WHEN c.status='completed' THEN c.number END) AS translated_count
      FROM series s LEFT JOIN chapters c ON c.series_hid=s.hid
      LEFT JOIN book_state b ON b.hid=s.hid
      WHERE COALESCE(b.saved,1)=1
      GROUP BY s.hid ORDER BY s.updated_at DESC
    `).all() as unknown as SeriesRow[]
  }

  getSeries(hid: string): SeriesRow | undefined {
    return this.db.prepare(`
      SELECT s.*,
        COUNT(DISTINCT c.number) AS chapter_count,
        COUNT(DISTINCT CASE WHEN c.status='completed' THEN c.number END) AS translated_count
      FROM series s LEFT JOIN chapters c ON c.series_hid=s.hid
      WHERE s.hid=? GROUP BY s.hid
    `).get(hid) as unknown as SeriesRow | undefined
  }

  listChapters(seriesHid: string): ChapterRow[] {
    return this.db.prepare(`
      SELECT c.*, COUNT(p.position) AS page_count,
        COALESCE(SUM(CASE WHEN p.status='completed' THEN 1 ELSE 0 END), 0) AS translated_pages
      FROM chapters c LEFT JOIN pages p ON p.chapter_id=c.id
      WHERE c.series_hid=? GROUP BY c.id ORDER BY c.number DESC, c.id DESC
    `).all(seriesHid) as unknown as ChapterRow[]
  }

  getChapter(id: number): ChapterRow | undefined {
    return this.db.prepare(`
      SELECT c.*, COUNT(p.position) AS page_count,
        COALESCE(SUM(CASE WHEN p.status='completed' THEN 1 ELSE 0 END), 0) AS translated_pages
      FROM chapters c LEFT JOIN pages p ON p.chapter_id=c.id
      WHERE c.id=? GROUP BY c.id
    `).get(id) as unknown as ChapterRow | undefined
  }

  upsertPages(chapterId: number, pages: SourcePage[]): void {
    const existingPages = new Map(this.listPages(chapterId).map((page) => [page.position, page]))
    const changed = new Set<number>()
    const statement = this.db.prepare(`
      INSERT INTO pages (chapter_id, position, source_url, width, height, scramble)
      VALUES ($chapterId, $position, $url, $width, $height, $scramble)
      ON CONFLICT(chapter_id, position) DO UPDATE SET
        source_url=excluded.source_url, width=excluded.width, height=excluded.height,
        scramble=excluded.scramble,
        original_path=CASE WHEN $invalidate THEN '' ELSE original_path END,
        translated_path=CASE WHEN $invalidate THEN '' ELSE translated_path END,
        translation_json=CASE WHEN $invalidate THEN '' ELSE translation_json END,
        effects_json=CASE WHEN $invalidate THEN '' ELSE effects_json END,
        status=CASE WHEN $invalidate THEN 'pending' ELSE status END,
        error=CASE WHEN $invalidate THEN '' ELSE error END
    `)
    this.db.exec('BEGIN')
    try {
      pages.forEach((page, index) => {
        const previous = existingPages.get(index + 1)
        const scramble = page.scramble ? 1 : 0
        // A reader link identifies the same legacy chapter and position. Keep
        // the previous bytes when its dimensions match the rendered page.
        const sameEdition = previous && comixTitle(page.url)
          && !comixTitle(previous.source_url)
          && !!previous.original_path && previous.width === page.width && previous.height === page.height
          && page.url.split('/').at(-1)?.startsWith(String(chapterId) + '-chapter-')
          && page.url.endsWith('#page=' + String(index + 1))
        const invalidate = previous && !sameEdition && (
          sourceImageIdentity(previous.source_url) !== sourceImageIdentity(page.url)
          || (previous.scramble ?? 0) !== scramble
        )
        if (invalidate) changed.add(index+1)
        statement.run({
          chapterId,
          position: index + 1,
          url: page.url,
          width: page.width ?? 0,
          height: page.height ?? 0,
          scramble,
          invalidate: invalidate ? 1 : 0,
        })
      })
      // An adjacent slice may contain the other half of a repaired sentence.
      // Preserve its original bytes and invalidate only the dependent translation.
      if (existingPages.has(pages.length+1)) changed.add(pages.length+1)
      for (const n of changed) for (const pos of [n-1,n+1]) {
        const previous=existingPages.get(pos)
        if (!previous?.translation_json || changed.has(pos) || pos>pages.length) continue
        let related:unknown
        try { related=JSON.parse(previous.translation_json).joined } catch { continue }
        if (Array.isArray(related) && related.includes(n)) {
          this.db.prepare("UPDATE pages SET translated_path='',translation_json='',effects_json='',status='pending',error='' WHERE chapter_id=? AND position=?")
            .run(chapterId,pos)
        }
      }
      this.db.prepare('DELETE FROM pages WHERE chapter_id=? AND position>?').run(chapterId, pages.length)
      this.db.prepare(`
        UPDATE chapters SET page_count=?, updated_at=CURRENT_TIMESTAMP,
          status=CASE WHEN status='completed' AND EXISTS (
            SELECT 1 FROM pages WHERE chapter_id=chapters.id AND status!='completed'
          ) THEN 'ready' ELSE status END
        WHERE id=?
      `).run(pages.length, chapterId)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  listPages(chapterId: number): PageRow[] {
    return this.db.prepare('SELECT * FROM pages WHERE chapter_id=? ORDER BY position').all(chapterId) as unknown as PageRow[]
  }

  getPage(chapterId:number,position:number):PageRow|undefined {
    return this.db.prepare('SELECT * FROM pages WHERE chapter_id=? AND position=?').get(chapterId,position) as unknown as PageRow|undefined
  }

  updatePage(chapterId: number, position: number, values: Partial<Pick<PageRow, 'original_path' | 'translated_path' | 'status' | 'error' | 'width' | 'height' | 'translation_json'>>): void {
    const entries = Object.entries(values)
    if (entries.length === 0) return
    const fields = entries.map(([key]) => `${key}=?`).join(', ')
    this.db.prepare(`UPDATE pages SET ${fields} WHERE chapter_id=? AND position=?`).run(...entries.map(([, value]) => value), chapterId, position)
  }

  /**
   * Makes a page visible as completed and records its series-level terminology
   * in the same write transaction. Existing keys are immutable by design.
   */
  // Save the new sentence and remove its old fragments together. A cancelled
  // or replaced page must never receive one half of an earlier edit.
  joinPageNotes(a:PageRow,b:PageRow,first:string,second:string) {
    if(a.chapter_id!==b.chapter_id || b.position!==a.position+1) throw Error('頁碼不連續')
    const write=this.db.prepare("UPDATE pages SET translation_json=? WHERE chapter_id=? AND position=? AND status='completed' AND translation_json=? AND source_url=?")
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const [row,value] of [[a,first],[b,second]] as const) {
        if (write.run(value,row.chapter_id,row.position,row.translation_json,row.source_url).changes!==1)
          throw Error('頁面已更新，未儲存跨頁譯文')
      }
      this.db.exec('COMMIT')
      a.translation_json=first
      b.translation_json=second
    } catch(error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  completePageTranslation(
    chapterId: number,
    position: number,
    translatedPath: string,
    translationJson: string,
    memoryDelta: readonly TranslationMemoryDelta[] = [],
    effectsJson = '',
  ): number {
    const chapter = this.db.prepare('SELECT series_hid FROM chapters WHERE id=?').get(chapterId) as { series_hid: string } | undefined
    if (!chapter) throw new Error(`章節 ${chapterId} 不存在`)
    const update = this.db.prepare(`
      UPDATE pages SET translated_path=?, translation_json=?, effects_json=?, status='completed', error=''
      WHERE chapter_id=? AND position=?
    `)
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO series_memory (series_hid, category, source_key, source, translation, note)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    let inserted = 0
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = update.run(translatedPath, translationJson, effectsJson, chapterId, position)
      if (Number(result.changes) !== 1) throw new Error(`頁面 ${chapterId}/${position} 不存在`)
      for (const raw of memoryDelta) {
        const category = raw.category
        if (!memoryCategories.has(category)) continue
        const source = typeof raw.source === 'string' ? raw.source.trim().slice(0, 160) : ''
        const translation = typeof raw.translation === 'string' ? raw.translation.trim().slice(0, 160) : ''
        const note = typeof raw.note === 'string' ? raw.note.trim().slice(0, 240) : ''
        const sourceKey = canonicalSourceKey(source)
        if (!sourceKey) continue
        if (category === 'voice' ? !note : !translation) continue
        inserted += Number(insert.run(chapter.series_hid, category, sourceKey, source, translation, note).changes)
      }
      this.db.exec('COMMIT')
      return inserted
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  seriesMemory(seriesHid: string, relevanceText = '', limit = 24): SeriesMemoryEntry[] {
    const boundedLimit = Number.isSafeInteger(limit) ? Math.max(1, Math.min(limit, 48)) : 24
    const relevanceKey = canonicalSourceKey(relevanceText)
    const relevant = relevanceKey ? this.db.prepare(`
      SELECT series_hid, category, source_key, source, translation, note, created_at, rowid AS memory_rowid
      FROM series_memory
      WHERE series_hid=? AND INSTR(?, source_key)>0
      ORDER BY created_at DESC, rowid DESC LIMIT 48
    `).all(seriesHid, relevanceKey) as unknown as Array<SeriesMemoryEntry & { memory_rowid: number }> : []
    const recent = this.db.prepare(`
      SELECT series_hid, category, source_key, source, translation, note, created_at, rowid AS memory_rowid
      FROM series_memory WHERE series_hid=?
      ORDER BY created_at DESC, rowid DESC LIMIT 48
    `).all(seriesHid) as unknown as Array<SeriesMemoryEntry & { memory_rowid: number }>
    const candidates = [...relevant, ...recent.filter((entry) => !relevant.some((match) => (
      match.category === entry.category && match.source_key === entry.source_key
    )))]
    const scored = candidates.map((entry, index) => {
      const translationKey = canonicalSourceKey(entry.translation)
      const sourceMatch = entry.source_key.length >= 2 && relevanceKey.includes(entry.source_key)
      const translationMatch = translationKey.length >= 2 && relevanceKey.includes(translationKey)
      return { entry, index, score: sourceMatch ? 2 : translationMatch ? 1 : 0 }
    })
    const selected = scored
      .filter(({ score }) => score > 0)
      .sort((left, right) => right.score - left.score || left.index - right.index)
      .map(({ entry }) => entry)
    const seen = new Set(selected.map((entry) => `${entry.category}\0${entry.source_key}`))
    // A small recent baseline keeps recurring names available when the next
    // image cannot be searched before model vision runs; matched entries win.
    for (const entry of candidates) {
      if (selected.length >= Math.min(8, boundedLimit)) break
      const key = `${entry.category}\0${entry.source_key}`
      if (seen.has(key)) continue
      selected.push(entry)
      seen.add(key)
    }
    return selected.slice(0, boundedLimit).map(({ series_hid, category, source_key, source, translation, note, created_at }) => ({
      series_hid,
      category,
      source_key,
      source,
      translation,
      note,
      created_at,
    }))
  }

  setChapterStatus(id: number, status: ChapterRow['status']): void {
    this.db.prepare('UPDATE chapters SET status=?, updated_at=CURRENT_TIMESTAMP WHERE id=?').run(status, id)
  }

  resetChapterTranslation(id: number): void {
    this.db.exec('BEGIN')
    try {
      this.db.prepare("UPDATE pages SET translated_path='', translation_json='', effects_json='', status='pending', error='' WHERE chapter_id=?").run(id)
      this.setChapterStatus(id, 'ready')
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  createJob(job: Pick<JobRow, 'id' | 'chapter_id' | 'model' | 'reasoning_effort'>): void {
    this.db.prepare('INSERT INTO jobs (id, chapter_id, model, reasoning_effort) VALUES (?, ?, ?, ?)').run(job.id, job.chapter_id, assertTranslationModel(job.model), job.reasoning_effort)
    this.setChapterStatus(job.chapter_id, 'queued')
  }

  recentSeriesTranslationJson(seriesHid: string, beforeChapterNumber: number, limit = 2): string[] {
    const rows = this.db.prepare(`
      SELECT p.translation_json
      FROM pages p JOIN chapters c ON c.id=p.chapter_id
      WHERE c.series_hid=? AND c.number<? AND p.translation_json!=''
      ORDER BY c.number DESC, p.position DESC LIMIT ?
    `).all(seriesHid, beforeChapterNumber, limit) as unknown as Array<{ translation_json: string }>
    return rows.reverse().map((row) => row.translation_json)
  }

  activeJobForChapter(chapterId: number): JobRow | undefined {
    return this.db.prepare(`
      SELECT j.*, c.series_hid, s.title AS series_title, c.number AS chapter_number
      FROM jobs j JOIN chapters c ON c.id=j.chapter_id JOIN series s ON s.hid=c.series_hid
      WHERE j.chapter_id=? AND j.status IN ('queued','running') ORDER BY j.created_at DESC LIMIT 1
    `).get(chapterId) as unknown as JobRow | undefined
  }

  isComplete(id:number,root:string) {
    const chapter=this.getChapter(id)
    if(!chapter || chapter.status!=='completed' || chapter.page_count<1 || chapter.translated_pages!==chapter.page_count)return false
    const count=this.db.prepare("SELECT page_count n FROM chapters WHERE id=?").get(id) as {n:number}
    const pages=this.listPages(id)
    return count.n===pages.length && pages.length===chapter.page_count && pages.every((p,i)=>{
      const target=path.resolve(root,p.translated_path)
      return p.position===i+1 && reusablePage(p) && target.startsWith(path.resolve(root)+path.sep)
        && !!fs.statSync(target,{throwIfNoEntry:false})?.isFile()
    })
  }

  activeJobs(ids:string[]) {
    const row=this.db.prepare(`SELECT COUNT(*) n FROM jobs WHERE status IN ('running','queued')
      AND id IN (SELECT value FROM json_each(?))`).get(JSON.stringify(ids)) as {n:number}
    return row.n
  }

  listJobs(limit = 100, ids?:string[]): JobRow[] {
    return this.db.prepare(`
      SELECT j.*, c.series_hid, s.title AS series_title, c.number AS chapter_number
      FROM jobs j JOIN chapters c ON c.id=j.chapter_id JOIN series s ON s.hid=c.series_hid
      WHERE ? IS NULL OR j.id IN (SELECT value FROM json_each(?))
      ORDER BY CASE j.status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END,
        CASE WHEN j.status IN ('running','queued') THEN j.created_at END ASC, j.created_at DESC, j.rowid ASC
      LIMIT ?
    `).all(ids?1:null,JSON.stringify(ids??[]),limit) as unknown as JobRow[]
  }

  queuedJobs(): JobRow[] {
    return this.db.prepare(`
      SELECT j.*, c.series_hid, s.title AS series_title, c.number AS chapter_number
      FROM jobs j JOIN chapters c ON c.id=j.chapter_id JOIN series s ON s.hid=c.series_hid
      WHERE j.status='queued'
      ORDER BY j.created_at, c.series_hid, c.number, c.id, j.rowid
    `).all() as unknown as JobRow[]
  }

  getJob(id: string): JobRow | undefined {
    return this.db.prepare(`
      SELECT j.*, c.series_hid, s.title AS series_title, c.number AS chapter_number
      FROM jobs j JOIN chapters c ON c.id=j.chapter_id JOIN series s ON s.hid=c.series_hid WHERE j.id=?
    `).get(id) as unknown as JobRow | undefined
  }

  addLanguage(id:string, language:string) {
    const job=this.getJob(id)
    if(!job) return
    const languages=new Set<string>(JSON.parse(job.languages??'[]'))
    languages.add(language)
    this.db.prepare('UPDATE jobs SET languages=? WHERE id=?').run(JSON.stringify([...languages]),id)
  }

  updateJob(id: string, values: Partial<Pick<JobRow, 'skipped_pages'|'reused_pages'|'variant_pages'|'status' | 'current_page' | 'total_pages' | 'error' | 'started_at' | 'finished_at'>>): void {
    const entries = Object.entries(values)
    if (entries.length === 0) return
    const fields = entries.map(([key]) => `${key}=?`).join(', ')
    this.db.prepare(`UPDATE jobs SET ${fields} WHERE id=?`).run(...entries.map(([, value]) => value), id)
  }
}
