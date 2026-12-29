import type { Filters, TermLabels } from '../server/filters'
import type { Catalogue } from './catalogue'
import type { Localizable } from './useChinese'

export interface Series extends Localizable {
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

export interface SearchSeries extends Localizable {
  hid: string
  url?: string
  title: string
  altTitles: string[]
  poster: { medium?: string; large?: string }
  originalLanguage: string
  status: string
  synopsis?: string
  latestChapter: number
  type?: string
  year?: number
  authors?: string[]
  rating?: number
  genres?: string[]
}

export interface Chapter {
  group?: string
  source_url?: string
  id: number
  series_hid: string
  number: number
  volume: number
  name: string
  language: string
  page_count: number
  premiumPages?: number
  premiumBusy?: boolean
  translated_pages: number
  status: 'ready' | 'queued' | 'translating' | 'completed' | 'failed' | 'needs_retranslation'
  updated_at: string
}

export interface Book {
  series: Series
  chapters: Chapter[]
  editions?: Chapter[]
  details: Partial<SearchSeries>
  saved: boolean
  complete: boolean
  lastPage: number
  nextPage: number | null
  chapterPages?: Record<number,number[]>
  loadedPages: number
  imported?: boolean
  refreshed: number
}
export const dialogueModels={
  'gpt-6-luna':'GPT-6 Luna',
  'gpt-5.4-mini':'GPT-5.4 mini',
  'gpt-5.4':'GPT-5.4',
} as const
export interface Job {
  group?: string
  poster_url?: string
  poster_medium?: string
  dialogue_model?:keyof typeof dialogueModels
  phase?: 'waiting_source' | 'loading_source'
  target_page?: number
  retry_at?: number
  problems?: {position:number;reason:string}[]
  retranslate?: number
  skipped_pages?: number
  reused_pages?: number
  canCancel?: boolean
  engine: 'image' | 'gpt'
  generated?: number
  printed?: number
  positions?: number[]
  id: string
  chapter_id: number
  series_hid: string
  series_title: string
  chapter_number: number
  model: string
  status: 'queued' | 'running' | 'completed' | 'review' | 'failed' | 'cancelled'
  current_page: number
  total_pages: number
  error: string
  created_at: string
}
export interface ReaderPage {
  position: number
  width: number
  height: number
  status: string
  originalUrl: string
  translatedUrl: string | null
  premiumUrl?: string
  editVersion?: string
  needsRetranslation?: boolean
}
export interface ChapterData { chapter: Chapter; series: Series; pages: ReaderPage[] }
export interface Mark { hid: string; id: number; number: number; page: number; total: number; time: number; title: string; cover: string }
export type Language = 'zh-Hant'|'zh-Hans'|'ja'|'ko'
export interface Status {
  languages?: Language[]
  provider: string
  configured: boolean
  model: string
  message?: string
  premium: { allowed: boolean; automatic: boolean; remaining?: number | null; editsRemaining?: number | null; model?: string; until?: string }
  source: { blocked: boolean; message?: string }
}
interface CacheStatus { stale?: boolean; cached?: boolean; retryAfter?: number; defaultRatings?: string }
export interface Feed extends CacheStatus { trending: SearchSeries[]; updates: SearchSeries[]; newTitles: SearchSeries[]; updated: number }
export interface Results extends CacheStatus { labels?: TermLabels; items: SearchSeries[]; meta: { page: number; total?: number; lastPage: number; hasNext: boolean }; updated?: number }
export type Route = { area: 'explore' | 'library' | 'jobs'; source?: Catalogue; q?: string; page?: number; filters?: Filters; book?: string; read?: number; shelf?: string; imagePage?: number; startAtEnd?: boolean }
export type Go = (to: Route, replace?: boolean) => void
