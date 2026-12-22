export type TranslationMode = 'fast' | 'balanced' | 'quality'

export interface SourceSeries {
  contentRating?: string
  hid: string
  title: string
  altTitles: string[]
  type: string
  status: string
  originalLanguage: string
  poster: { medium?: string; large?: string }
  latestChapter: number
  rating?: number
  authors?: string[]
  genres?: string[]
  firstChapterUrl?: string
  latestChapterUrl?: string
  year?: number
  synopsis?: string
  url: string
}

export interface SourceChapter {
  id: number
  mangaId: number
  number: number
  volume: number
  name: string
  language: string
  group?: string
  isOfficial?: boolean
  createdAtFormatted?: string
  url: string
}

export interface SourcePage {
  width: number
  height: number
  url: string
  scramble?: boolean
}

export interface TranslationRegion {
  id: number
  bubble: TranslationBox
  safe: TranslationBox
  lines?: TranslationBox[]
  source: string
  translation: string
  kind: 'speech' | 'narration' | 'sfx'
}

export interface TranslationBox {
  x: number
  y: number
  width: number
  height: number
}

export interface PageNote {
  source: string
  translation: string
  position: string
}

export interface TranslationResult {
  notes?: PageNote[]
  engine?: string
  regions: TranslationRegion[]
  /** Optional only for reading translation JSON written before series memory existed. */
  memory_delta?: TranslationMemoryDelta[]
  /** Candidate numbers which the bounded OCR repair explicitly classified as non-dialogue. */
  ignored_ocr?: number[]
}

export type TranslationMemoryCategory = 'character' | 'place' | 'term' | 'address' | 'voice'

export interface TranslationMemoryDelta {
  category: TranslationMemoryCategory
  source: string
  translation: string
  note: string
}

export interface SeriesMemoryEntry extends TranslationMemoryDelta {
  series_hid: string
  source_key: string
  created_at: string
}

export interface SeriesRow {
  hid: string
  title: string
  alt_titles: string
  poster_url: string
  source_language: string
  status: string
  synopsis: string
  chapter_count: number
  translated_count: number
  created_at: string
  updated_at: string
}

export interface ChapterRow {
  id: number
  series_hid: string
  number: number
  volume: number
  name: string
  language: string
  source_url: string
  page_count: number
  translated_pages: number
  status: 'ready' | 'queued' | 'translating' | 'completed' | 'failed' | 'needs_retranslation'
  created_at: string
  updated_at: string
}

export interface PageRow {
  chapter_id: number
  position: number
  source_url: string
  original_path: string
  translated_path: string
  width: number
  height: number
  scramble: number | null
  status: 'pending' | 'translating' | 'completed' | 'failed' | 'needs_retranslation'
  error: string
  translation_json: string
  effects_json?: string
}

export interface JobRow {
  languages?: string
  skipped_pages?: number
  reused_pages?: number
  variant_pages?: number
  id: string
  chapter_id: number
  series_hid: string
  series_title: string
  chapter_number: number
  model: string
  reasoning_effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
  current_page: number
  total_pages: number
  error: string
  created_at: string
  started_at: string
  finished_at: string
}
