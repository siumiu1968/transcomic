import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import { config } from './config.js'
import { editionTerms } from './glossary.js'
import { validLanguage, variant } from './variants.js'
import { protectArtwork, annotate } from './lettering.js'
import { soundBoxes, soundNotes } from './effects.js'
import { noStoryText } from './story.js'
import { visionAvailable } from './local-vision.js'
import { adjacentStrips, jointDialogue, repairJoint, withJoinedNote } from './strip-dialogue.js'
import { cachedOriginalPath } from './premium.js'
import { reusablePage, type Store } from './db.js'
import type { ComicSource } from './comix.js'
import { isTranslationCompletenessError, parseTranslationOutput, type MangaTranslator, type TranslationContext } from './translator.js'
import type { JobRow, SourcePage, TranslationMode, TranslationResult } from './types.js'
import { detectOcrWordsDetailed, type OcrDetection } from './ocr.js'
import { solidPage } from './page-plan.js'
import { findResidualSourceText, renderTranslationDetailed } from './renderer.js'

async function atomicWrite(target: string, content: Buffer): Promise<void> {
  await fs.mkdir(path.dirname(target), { recursive: true })
  const temporary = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`
  await fs.writeFile(temporary, content)
  await fs.rename(temporary, target)
}

function translationContext(values: string[], seriesTitle: string, synopsis: string): TranslationContext {
  const previousRegions = values.flatMap((value) => {
    try {
      return parseTranslationOutput(value).regions.map(({ source, translation }) => ({ source, translation }))
    } catch {
      return []
    }
  })
  return { seriesTitle, synopsis, previousRegions, seriesMemory: [] }
}

export function completionStatus(needsRetranslation: boolean): Pick<JobRow, 'status' | 'error'> {
  return needsRetranslation
    ? { status: 'failed', error: '部分頁面未能安全完成嵌字' }
    : { status: 'completed', error: '' }
}

export function presentJobError(value: string): string {
  const compact = value.replace(/\s+/gu, ' ').trim()
  if (!compact) return ''
  if (/ENOENT|no such file|codex.+not found/iu.test(compact)) return '翻譯服務暫時不可用，請重試'
  if (compact.length > 120 || /PROVIDED MEMORY|OCR CHECKLIST|EXISTING REGIONS|UNCOVERED OCR|只輸出符合 schema|輸出前必須/iu.test(compact)) {
    return '翻譯服務回應異常，請重試'
  }
  return compact
}

export type OcrDetector = (image: Buffer, psm?: number) => Promise<OcrDetection>

export class TranslationQueue {
  private readonly pending: string[] = []
  private readonly scheduled = new Set<string>()
  private readonly activeTasks = new Set<Promise<void>>()
  private readonly activeChapterIds = new Set<number>()
  private readonly activeSeriesHids = new Set<string>()
  private readonly workerLimit: number
  private stopping = false
  private drainTask?: Promise<void>
  private stopTask?: Promise<void>
  private wakeDrain?: () => void

  constructor(
    private readonly store: Store,
    private readonly comix: ComicSource,
    private readonly translator: MangaTranslator,
    concurrency = config.translationChapterConcurrency,
    private readonly detectOcr: OcrDetector = detectOcrWordsDetailed,
    private readonly renderVariant: typeof variant = variant,
  ) {
    this.workerLimit = Number.isSafeInteger(concurrency) && concurrency > 0 ? Math.min(concurrency, 4) : 1
  }

  start(): void {
    for (const job of this.store.queuedJobs()) this.schedule(job.id)
  }

  stop(): Promise<void> {
    this.stopTask ??= (async () => {
      this.stopping = true
      this.wakeDrain?.()
      await this.drainTask
    })()
    return this.stopTask
  }

  enqueue(chapterIds: number[], mode: TranslationMode, forceChapterIds: ReadonlySet<number> = new Set()): JobRow[] {
    const profile = this.translator.profileFor(mode)
    const jobs: JobRow[] = []
    const normalSchedules: string[] = []
    const prioritySchedules: string[] = []
    const chapters = chapterIds.flatMap((chapterId) => {
      const chapter = this.store.getChapter(chapterId)
      return chapter ? [chapter] : []
    }).sort((left, right) => (
      left.series_hid.localeCompare(right.series_hid)
      || left.number - right.number
      || left.id - right.id
    ))
    for (const chapter of chapters) {
      const chapterId = chapter.id
      const active = this.store.activeJobForChapter(chapterId)
      if (active) {
        jobs.push(active)
        continue
      }
      if (forceChapterIds.has(chapterId)) this.store.resetChapterTranslation(chapterId)
      const id = crypto.randomUUID()
      this.store.createJob({ id, chapter_id: chapterId, model: profile.model, reasoning_effort: profile.effort })
      const job = this.store.getJob(id)
      if (job) jobs.push(job)
      if (forceChapterIds.has(chapterId)) prioritySchedules.push(id)
      else normalSchedules.push(id)
    }
    normalSchedules.forEach((id) => this.schedule(id))
    // schedule(priority) prepends, so reverse iteration preserves chapter order.
    prioritySchedules.reverse().forEach((id) => this.schedule(id, true))
    return jobs
  }

  cancel(id: string): boolean {
    const job = this.store.getJob(id)
    if (!job || (job.status !== 'queued' && job.status !== 'running')) return false
    this.store.updateJob(id, { status: 'cancelled', finished_at: new Date().toISOString() })
    for (const page of this.store.listPages(job.chapter_id)) {
      if (page.status === 'translating') this.store.updatePage(job.chapter_id, page.position, { status: 'pending', error: '' })
    }
    this.store.setChapterStatus(job.chapter_id, 'ready')
    return true
  }

  private schedule(id: string, priority = false): void {
    if (this.stopping) return
    if (this.scheduled.has(id)) return
    this.scheduled.add(id)
    if (priority) this.pending.unshift(id)
    else this.pending.push(id)
    this.ensureDrain()
    this.wakeDrain?.()
  }

  private ensureDrain(): void {
    if (this.stopping || this.drainTask) return
    // Start on the next microtask so a batch enqueue can fill all workers at once.
    this.drainTask = Promise.resolve().then(() => this.drain()).finally(() => {
      this.drainTask = undefined
      // A request can enqueue work while the previous drain promise is settling.
      if (!this.stopping && this.pending.length > 0) this.ensureDrain()
    })
  }

  private async drain(): Promise<void> {
    while (true) {
      if (this.stopping) {
        await Promise.allSettled([...this.activeTasks])
        return
      }

      while (this.activeTasks.size < this.workerLimit) {
        const job = this.takeNextEligibleJob()
        if (!job) break
        this.startJob(job)
      }

      if (this.activeTasks.size === 0) return
      await this.waitForWorkerOrSchedule()
    }
  }

  private async waitForWorkerOrSchedule(): Promise<void> {
    let wake = () => {}
    const scheduled = new Promise<void>((resolve) => { wake = resolve })
    this.wakeDrain = wake
    try {
      await Promise.race([
        scheduled,
        ...[...this.activeTasks].map((task) => task.catch(() => undefined)),
      ])
    } finally {
      if (this.wakeDrain === wake) this.wakeDrain = undefined
    }
  }

  private takeNextEligibleJob(): JobRow | undefined {
    let selected: JobRow | undefined
    let selectedIndex = -1
    for (let index = 0; index < this.pending.length;) {
      const id = this.pending[index]
      const job = id ? this.store.getJob(id) : undefined
      if (!job || job.status !== 'queued') {
        this.pending.splice(index, 1)
        if (id) this.scheduled.delete(id)
        continue
      }
      const chapter = this.store.getChapter(job.chapter_id)
      if (!chapter) {
        this.pending.splice(index, 1)
        this.scheduled.delete(job.id)
        continue
      }
      if (this.activeChapterIds.has(job.chapter_id) || this.activeSeriesHids.has(chapter.series_hid)) {
        index += 1
        continue
      }
      // Keep priority between series, but always finish earlier queued chapters
      // first so a forced retry or restart cannot reverse dialogue context.
      if (!selected || (job.series_hid === selected.series_hid && (
        job.chapter_number < selected.chapter_number
        || (job.chapter_number === selected.chapter_number && job.chapter_id < selected.chapter_id)
      ))) {
        selected = job
        selectedIndex = index
      }
      index += 1
    }
    if (selected) {
      this.pending.splice(selectedIndex, 1)
      this.scheduled.delete(selected.id)
    }
    return selected
  }

  private startJob(job: JobRow): void {
    const seriesHid = this.store.getChapter(job.chapter_id)?.series_hid
    this.activeChapterIds.add(job.chapter_id)
    if (seriesHid) this.activeSeriesHids.add(seriesHid)
    const task = this.process(job).finally(() => {
      this.activeTasks.delete(task)
      this.activeChapterIds.delete(job.chapter_id)
      if (seriesHid) this.activeSeriesHids.delete(seriesHid)
    })
    this.activeTasks.add(task)
  }

  private async cachedSourcePages(chapterId: number): Promise<SourcePage[] | undefined> {
    // getChapter().page_count is an aggregate of saved rows, so compare against
    // the persisted source count to avoid accepting an incomplete snapshot.
    const metadata = this.store.db.prepare('SELECT page_count FROM chapters WHERE id=?').get(chapterId) as { page_count: number } | undefined
    const pages = this.store.listPages(chapterId)
    if (!metadata || !Number.isSafeInteger(metadata.page_count) || metadata.page_count < 1 || metadata.page_count !== pages.length) return
    if (pages.some((page, index) => page.position !== index + 1 || !page.source_url.trim() || !page.original_path.trim()
      || (page.scramble !== 0 && page.scramble !== 1)
      || !Number.isFinite(page.width) || page.width <= 0 || !Number.isFinite(page.height) || page.height <= 0)) return
    try {
      await Promise.all(pages.map((page) => fs.access(path.join(config.dataDir, page.original_path))))
    } catch {
      return
    }
    return pages.map((page) => ({ url: page.source_url, width: page.width, height: page.height, scramble: page.scramble === 1 }))
  }

  private async process(job: JobRow): Promise<void> {
    const chapter = this.store.getChapter(job.chapter_id)
    if (!chapter) return
    let activePosition = 0
    let needsRetranslation = false
    let providerFailures=0, pageFailure='', skippedPages=0, reusedPages=0
    this.store.updateJob(job.id, { status: 'running', started_at: new Date().toISOString(), error: '' })
    this.store.setChapterStatus(chapter.id, 'translating')
    try {
      const glossary=await editionTerms(config.dataDir,chapter.series_hid)
      const cachedPages = await this.cachedSourcePages(chapter.id)
      const sourcePages = cachedPages ?? await this.comix.getChapterPages({ id: chapter.id, url: chapter.source_url })
      if (sourcePages.length === 0) throw new Error('章節未有可用圖片')
      if (!cachedPages) this.store.upsertPages(chapter.id, sourcePages)
      this.store.updateJob(job.id, { total_pages: sourcePages.length })
      const pages = this.store.listPages(chapter.id)
      const series = this.store.getSeries(chapter.series_hid)
      const priorChapterContext = this.store.recentSeriesTranslationJson(chapter.series_hid, chapter.number, 2)
      const currentChapterContext: string[] = []
      for (const page of pages) {
        activePosition = page.position
        if (this.stopping) {
          this.requeueAfterShutdown(job, chapter.id, activePosition)
          return
        }
        if (this.store.getJob(job.id)?.status === 'cancelled') return
        if (reusablePage(page)) {
          try {
            await fs.access(path.join(config.dataDir, page.translated_path))
            if (this.stopping) {
              this.requeueAfterShutdown(job, chapter.id, activePosition)
              return
            }
            if (this.store.getJob(job.id)?.status === 'cancelled') return
            currentChapterContext.push(page.translation_json)
            this.store.updateJob(job.id, { current_page: page.position, reused_pages:++reusedPages })
            continue
          } catch {
            if (this.stopping) {
              this.requeueAfterShutdown(job, chapter.id, activePosition)
              return
            }
            this.store.updatePage(chapter.id, page.position, { translated_path: '', status: 'pending', error: '' })
          }
        }
        this.store.updatePage(chapter.id, page.position, { status: 'translating', error: '' })
        const folder = path.join('media', String(chapter.id))
        const originalRelative = page.original_path || path.join(folder, 'original', `${String(page.position).padStart(3, '0')}.webp`)
        const translatedRelative = path.join(folder, 'translated', `${String(page.position).padStart(3, '0')}.webp`)
        const originalPath = path.join(config.dataDir, originalRelative)
        let original: Buffer
        if (page.original_path) {
          try {
            original = await fs.readFile(originalPath)
          } catch {
            const download = await this.comix.downloadSource(page.source_url, {
              chapterUrl: chapter.source_url,
              pagePosition: page.position,
              scramble: page.scramble === 1,
            })
            original = await sharp(download.body).rotate().webp({ quality: 92 }).toBuffer()
            await atomicWrite(originalPath, original)
          }
        } else {
          const download = await this.comix.downloadSource(page.source_url, {
            chapterUrl: chapter.source_url,
            pagePosition: page.position,
            scramble: page.scramble === 1,
          })
          original = await sharp(download.body).rotate().webp({ quality: 92 }).toBuffer()
          await atomicWrite(originalPath, original)
        }
        const metadata = await sharp(original).metadata()
        this.store.updatePage(chapter.id, page.position, {
          original_path: originalRelative,
          width: metadata.width ?? page.width,
          height: metadata.height ?? page.height,
        })
        if (this.stopping) {
          this.requeueAfterShutdown(job, chapter.id, activePosition)
          return
        }
        if (await solidPage(original)) {
          if (this.stopping) {
            this.requeueAfterShutdown(job, chapter.id, activePosition)
            return
          }
          if (this.store.getJob(job.id)?.status === 'cancelled') return
          this.store.completePageTranslation(chapter.id, page.position, originalRelative, JSON.stringify({ regions: [], skipped: 'solid' }))
          this.store.updateJob(job.id, { current_page: page.position, skipped_pages:++skippedPages })
          continue
        }
        let originalDetection = await this.detectOcr(original)
        // A reliable line already rules out an empty page, so retry only when
        // detector failure would force an unnecessary image-model request.
        const uncertain=originalDetection.failedEngines.length && !originalDetection.words.some(
          word=>word.confidence>=85 && /\p{L}{2}/u.test(word.text))
        if (uncertain && !this.stopping && this.store.getJob(job.id)?.status!=='cancelled') {
          const retry=await this.detectOcr(original)
          if(retry.successfulEngines.length>originalDetection.successfulEngines.length)originalDetection=retry
        }
        if (this.stopping) {
          this.requeueAfterShutdown(job, chapter.id, activePosition)
          return
        }
        if (this.store.getJob(job.id)?.status === 'cancelled') {
          this.store.updatePage(chapter.id, page.position, { status: 'pending', error: '' })
          return
        }
        if (originalDetection.successfulEngines.length === 0) {
          needsRetranslation = true
          this.store.updatePage(chapter.id, page.position, {
            translated_path: '',
            translation_json: '',
            status: 'needs_retranslation',
            error: 'OCR 引擎全部不可用，未能安全檢查原文，請重譯',
          })
          this.store.updateJob(job.id, { current_page: page.position })
          continue
        }
        const effects = await soundBoxes(original)
        if (noStoryText(originalDetection)) {
          // Graphic lettering is part of the artwork. It does not need a page edit.
          const notes = await soundNotes(original,effects,{regions:[]})
          if (this.stopping) { this.requeueAfterShutdown(job,chapter.id,activePosition); return }
          if (this.store.getJob(job.id)?.status==='cancelled') return
          const meta = effects.length ? {regions:[],verified:true,engine:'lettering'} : {regions:[],skipped:'no-text'}
          this.store.completePageTranslation(chapter.id,page.position,originalRelative,JSON.stringify(meta),[],
            effects.length ? JSON.stringify(notes) : '')
          if(!effects.length) skippedPages++
          this.store.updateJob(job.id, { current_page: page.position, skipped_pages:skippedPages })
          continue
        }
        const originalOcr = originalDetection.words
        const contextValues = [...priorChapterContext, ...currentChapterContext.slice(-2)]
        const context = translationContext(
          contextValues,
          series?.title ?? job.series_title,
          series?.synopsis ?? '',
        )
        context.seriesMemory = this.store.seriesMemory(chapter.series_hid, [
          context.seriesTitle,
          context.synopsis,
          ...context.previousRegions.flatMap(({ source, translation }) => [source, translation]),
          originalOcr.map(({ text }) => text).join(' ').slice(0, 4_000),
        ].join('\n'), 24)
        if(glossary['zh-Hant'])context.seriesMemory=[...glossary['zh-Hant'],...context.seriesMemory]
        let translation: TranslationResult
        try {
          translation = await this.translator.translate(original, job.model, job.reasoning_effort, context)
        } catch (error) {
          // A failed page must not discard later pages. Permanent provider
          // outages still stop after a pair of consecutive failures.
          if (!isTranslationCompletenessError(error)) {
            if (this.stopping || this.store.getJob(job.id)?.status==='cancelled' || ++providerFailures>=2) throw error
            pageFailure=presentJobError(error instanceof Error?error.message:'翻譯服務未能處理這一頁')
            this.store.updatePage(chapter.id, page.position, {status:'failed',error:pageFailure.slice(0,500)})
            this.store.updateJob(job.id,{current_page:page.position})
            needsRetranslation=true
            continue
          }
          if (this.stopping) {
            this.requeueAfterShutdown(job, chapter.id, activePosition)
            return
          }
          if (this.store.getJob(job.id)?.status === 'cancelled') {
            this.store.updatePage(chapter.id, page.position, { status: 'pending', error: '' })
            return
          }
          const partialJson = JSON.stringify(error.partialResult)
          needsRetranslation = true
          this.store.updatePage(chapter.id, page.position, {
            translated_path: '',
            translation_json: partialJson,
            status: 'needs_retranslation',
            error: `尚有 ${error.unresolvedHints.length} 個高信心原文區域未翻譯，請重譯`,
          })
          currentChapterContext.push(partialJson)
          this.store.updateJob(job.id, { current_page: page.position })
          continue
        }
        providerFailures=0
        await protectArtwork(original,translation)
        const translationJson = () => JSON.stringify({...translation,verified:true})
        const aggressiveRegionIds = new Set<number>()
        let rendered = await renderTranslationDetailed(original, translation, { ocrWordsOverride: originalOcr })
        if (this.stopping) {
          this.requeueAfterShutdown(job, chapter.id, activePosition)
          return
        }
        if (this.store.getJob(job.id)?.status === 'cancelled') {
          this.store.updatePage(chapter.id, page.position, { status: 'pending', error: '' })
          return
        }
        if (rendered.renderedRegions !== rendered.expectedRegions && rendered.skippedRegionIds.length > 0) {
          rendered.skippedRegionIds.forEach((id) => aggressiveRegionIds.add(id))
          rendered = await renderTranslationDetailed(original, translation, {
            ocrWordsOverride: originalOcr,
            aggressiveRegionIds,
          })
        }
        if (rendered.skippedRegionIds.length) {
          annotate(translation,rendered.skippedRegionIds)
          rendered = await renderTranslationDetailed(original,translation,{ocrWordsOverride:originalOcr,aggressiveRegionIds})
        }
        if (rendered.expectedRegions > 0) {
          const dimensions = {
            imageWidth: metadata.width ?? page.width ?? 1,
            imageHeight: metadata.height ?? page.height ?? 1,
          }
          let renderedDetection = await this.detectOcr(rendered.image)
          let ocrUnavailable = renderedDetection.successfulEngines.length === 0
          let residual = ocrUnavailable
            ? []
            : findResidualSourceText(originalOcr, renderedDetection.words, translation.regions, dimensions)
          if (!ocrUnavailable && residual.length > 0) {
            residual.forEach(({ regionId }) => aggressiveRegionIds.add(regionId))
            rendered = await renderTranslationDetailed(original, translation, {
              ocrWordsOverride: originalOcr,
              aggressiveRegionIds,
            })
            if (rendered.renderedRegions === rendered.expectedRegions) {
              renderedDetection = await this.detectOcr(rendered.image)
              ocrUnavailable = renderedDetection.successfulEngines.length === 0
              residual = ocrUnavailable
                ? []
                : findResidualSourceText(originalOcr, renderedDetection.words, translation.regions, dimensions)
            }
          }
          if (!ocrUnavailable && (rendered.skippedRegionIds.length || residual.length)) {
            // Rebuild from the original. Do not leave an erased speech box
            // behind when a translation has been moved out of the artwork.
            annotate(translation,[...rendered.skippedRegionIds,...residual.map(r=>r.regionId)])
            rendered = await renderTranslationDetailed(original,translation,{ocrWordsOverride:originalOcr,aggressiveRegionIds})
            if (rendered.expectedRegions) {
              renderedDetection = await this.detectOcr(rendered.image)
              ocrUnavailable = !renderedDetection.successfulEngines.length
              residual = findResidualSourceText(originalOcr,renderedDetection.words,translation.regions,dimensions)
            } else residual=[]
          }
          if (ocrUnavailable || rendered.renderedRegions !== rendered.expectedRegions || residual.length > 0) {
            needsRetranslation = true
            const detail = residual.slice(0, 3).map(({ residualText }) => residualText).join('／')
            this.store.updatePage(chapter.id, page.position, {
              translated_path: '',
              translation_json: translationJson(),
              status: 'needs_retranslation',
              error: ocrUnavailable
                ? 'OCR 引擎全部不可用，未能安全檢查嵌字結果，請重譯'
                : residual.length > 0
                ? `嵌字後仍檢測到英文殘留${detail ? `：${detail}` : ''}，請重譯`
                : `有 ${rendered.expectedRegions - rendered.renderedRegions} 個對白未能安全清除原文，請重譯`,
            })
            currentChapterContext.push(translationJson())
            this.store.updateJob(job.id, { current_page: page.position })
            continue
          }
        }
        if (this.stopping) {
          this.requeueAfterShutdown(job, chapter.id, activePosition)
          return
        }
        if (this.store.getJob(job.id)?.status === 'cancelled') {
          this.store.updatePage(chapter.id, page.position, { status: 'pending', error: '' })
          return
        }
        const effectNotes = effects.length ? JSON.stringify(await soundNotes(original,effects,translation)) : ''
        const output = translation.regions.length ? translatedRelative : originalRelative
        if (output !== originalRelative) await atomicWrite(path.join(config.dataDir, output), rendered.image)
        if (this.stopping) {
          this.requeueAfterShutdown(job, chapter.id, activePosition)
          return
        }
        if (this.store.getJob(job.id)?.status === 'cancelled') {
          this.store.updatePage(chapter.id, page.position, { status: 'pending', error: '' })
          return
        }
        this.store.completePageTranslation(
          chapter.id,
          page.position,
          output,
          translationJson(),
          translation.memory_delta ?? [],
          effectNotes,
        )
        currentChapterContext.push(translationJson())
        this.store.updateJob(job.id, { current_page: page.position })
      }
      if (this.stopping) {
        this.requeueAfterShutdown(job, chapter.id, activePosition)
        return
      }
      if (this.store.getJob(job.id)?.status === 'cancelled') return
      activePosition=0
      if (!needsRetranslation && reusedPages<pages.length && config.translationBackend==='openrouter' && visionAvailable()) {
        const rows=this.store.listPages(chapter.id)
        for (let i=0;i+1<rows.length;i++) {
          const a=rows[i], b=rows[i+1]
          if(!adjacentStrips(a,b) || (reusablePage(pages[i]) && reusablePage(pages[i+1]))) continue
          if(this.stopping) { this.requeueAfterShutdown(job,chapter.id,0); return }
          if(this.store.getJob(job.id)?.status==='cancelled') return
          const first=JSON.parse(a.translation_json), second=JSON.parse(b.translation_json)
          if (first.skipped==='solid' || second.skipped==='solid') continue
          const files=[a,b].map(p=>cachedOriginalPath(config.dataDir,p.original_path))
          if (!files[0] || !files[1]) continue
          const [top,bottom]=await Promise.all(files.map(file=>fs.readFile(file!).catch(()=>undefined)))
          if (!top || !bottom) continue
          const lines=await jointDialogue(top,bottom,this.detectOcr)
          if (!lines.length) continue
          const edit=await repairJoint(lines,first,second,series?.title??'Comic',glossary['zh-Hant'])
          if (this.stopping) { this.requeueAfterShutdown(job,chapter.id,0); return }
          if (this.store.getJob(job.id)?.status==='cancelled') return
          if (edit) {
            this.store.joinPageNotes(a,b,withJoinedNote(edit.upper,b.position),withJoinedNote(edit.lower,a.position))
            if(first.skipped==='no-text' && !reusablePage(pages[i]) && skippedPages>0) skippedPages--
            if(second.skipped==='no-text' && !reusablePage(pages[i+1]) && skippedPages>0) skippedPages--
            this.store.updateJob(job.id,{skipped_pages:skippedPages})
          }
        }
      }
      const renderedLanguages = new Set<string>()
      let variantProblem=''
      while (!needsRetranslation) {
        const requested:string[]=JSON.parse(this.store.getJob(job.id)?.languages??'[]')
        const lang=requested.find(l=>!renderedLanguages.has(l) && validLanguage(l))
        if (!validLanguage(lang)) break
        renderedLanguages.add(lang)
        this.store.updateJob(job.id,{variant_pages:0})
        const languagePages=this.store.listPages(chapter.id)
        const retry:typeof languagePages=[]
        let ready=0, failures=0
        // Revisit an isolated rejection after later pages. Stop for an outage.
        for (const pass of [languagePages,retry]) {
          for (const p of pass) {
            if (this.stopping) { this.requeueAfterShutdown(job,chapter.id,0); return }
            if (this.store.getJob(job.id)?.status==='cancelled') return
            try {
              await this.renderVariant(config.dataDir,p,lang,series?.title??'Comic',lang==='zh-Hans'?[]:glossary[lang])
              failures=0
              this.store.updateJob(job.id,{variant_pages:++ready})
            } catch {
              if (pass===languagePages) retry.push(p)
              if (++failures>=2) break
            }
          }
          if (failures>=2) break
        }
        if (ready<languagePages.length) variantProblem='繁中已完成，其他語言尚未完成，請重試。'
      }
      if(this.store.getJob(job.id)?.status==='cancelled')return
      this.store.updateJob(job.id, {
        ...completionStatus(needsRetranslation),
        ...(variantProblem && {status:'failed',error:variantProblem}),
        ...(pageFailure && {error:pageFailure.slice(0,500)}),
        current_page: sourcePages.length,
        finished_at: new Date().toISOString(),
      })
      this.store.setChapterStatus(chapter.id, needsRetranslation ? 'needs_retranslation' : 'completed')
    } catch (error) {
      if (this.stopping) {
        this.requeueAfterShutdown(job, chapter.id, activePosition)
        return
      }
      const message = error instanceof Error ? error.message : '翻譯工作失敗'
      if (this.store.getJob(job.id)?.status !== 'cancelled') {
        if (activePosition > 0) this.store.updatePage(chapter.id, activePosition, { status: 'failed', error: message.slice(0, 500) })
        this.store.updateJob(job.id, { status: 'failed', error: message.slice(0, 500), finished_at: new Date().toISOString() })
        this.store.setChapterStatus(chapter.id, 'failed')
      }
    }
  }

  private requeueAfterShutdown(job: JobRow, chapterId: number, activePosition: number): void {
    const current = this.store.getJob(job.id)
    if (!current || current.status === 'cancelled') return
    if (activePosition > 0) {
      const page = this.store.listPages(chapterId).find((item) => item.position === activePosition)
      if (page?.status === 'translating' || page?.status === 'failed') {
        this.store.updatePage(chapterId, activePosition, { status: 'pending', error: '' })
      }
    }
    this.store.updateJob(job.id, { status: 'queued', started_at: '', error: '' })
    this.store.setChapterStatus(chapterId, 'queued')
  }
}
