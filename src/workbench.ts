import type { Chapter, Job } from './types'

export type TranslationMode = 'fast' | 'balanced' | 'quality'
export type ChapterFilter = 'all' | 'pending' | 'completed' | 'failed'
export function isBusy(chapter: Chapter): boolean {
  return chapter.status === 'queued' || chapter.status === 'translating'
}
export function eligibleSelection(chapters: Chapter[], selected: Set<number>): Chapter[] {
  return chapters.filter((chapter) => selected.has(chapter.id) && !isBusy(chapter))
}
export function filterChapters(chapters: Chapter[], filter: ChapterFilter, query: string): Chapter[] {
  const term = query.trim().toLocaleLowerCase()
  return chapters.filter((chapter) => {
    const matchesStatus = filter === 'all' || (filter === 'pending' ? chapter.status !== 'completed' && !isBusy(chapter) : filter === 'failed' ? ['failed', 'needs_retranslation'].includes(chapter.status) : chapter.status === filter)
    return matchesStatus && (!term || `${chapter.number} ${chapter.name}`.toLocaleLowerCase().includes(term))
  })
}
export function statusLabel(status: Chapter['status'] | Job['status']): string {
  return ({ ready: '未翻譯', queued: '等候中', translating: '翻譯中', running: '翻譯中', review: '待核對', completed: '已完成', failed: '失敗', cancelled: '已取消', needs_retranslation: '需要重譯' })[status] ?? status
}
export function seriesStatusLabel(status: string): string {
  return ({ releasing: '連載中', finished: '已完結', on_hiatus: '休刊中', cancelled: '已取消' })[status] ?? status ?? '未知狀態'
}
export function synopsisText(value: string): string {
  return value.replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/gu, '$1').replace(/[*_~`#>]+/gu, '').replace(/\s+/gu, ' ').trim()
}
