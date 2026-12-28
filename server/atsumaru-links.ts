// Source IDs are case-sensitive. A recognised URL still needs a matching
// registered release or page before the server will fetch any image.
const id = '[a-zA-Z0-9_-]{2,32}'
const title = new RegExp('^(?:https://)?atsu\\.moe/manga/(' + id + ')/?(?:[?#][^\\s]*)?$')
const cover = /^https:\/\/cdn\.atsu\.moe\/static\/posters\/[a-zA-Z0-9_-]{2,120}\.(?:avif|jpe?g|webp|png)$/
export const atsumaruId = new RegExp('^' + id + '$')
export const atsumaruChapterLink = new RegExp('^https://atsu\\.moe/read/(' + id + ')/(' + id + ')$')
export const atsumaruPageLink = new RegExp('^https://cdn\\.atsu\\.moe/static/pages/(' + id + ')/(' + id + ')/(0|[1-9][0-9]{0,3})\\.(?:avif|jpe?g|webp|png)$')

export function atsumaruTitleId(url: string) {
  return url.length <= 1024 ? title.exec(url.trim())?.[1] : undefined
}
export const isAtsumaruHid = (hid: string) => /^ats[a-z0-9]{20}$/.test(hid)
export const isAtsumaruChapter = (id: number) => Number.isSafeInteger(id) && id >= 70_000_000_000_000 && id < 80_000_000_000_000
export const isAtsumaruCover = (url: string) => cover.test(url)
export const isAtsumaruPage = (url: string) => atsumaruPageLink.test(url)
export const validAtsumaruChapter = (url: string, id: number, hid: string) =>
  isAtsumaruHid(hid) && isAtsumaruChapter(id) && atsumaruChapterLink.test(url)

export const atsumaruSorts = ['relevance:desc', 'created_at:desc', 'title:asc', 'title:desc',
  'year:desc', 'year:asc', 'score:desc', 'views_total:desc'] as const
