// These identifiers are local to TransComic. A matching public URL on its own
// grants no permission to fetch a chapter, cover or page.
const title = /^(?:https:\/\/)?mangadot\.net\/manga\/([1-9]\d{0,10})\/?(?:[?#][^\s]*)?$/
export const mangaDotChapterLink = /^https:\/\/mangadot\.net\/chapter\/([1-9]\d{0,10})(\?source=user)?$/
export const mangaDotPageLink = /^https:\/\/mangadot\.net\/chapters\/manga_([1-9]\d{0,10})\/((?:chapter|user)_(?![a-zA-Z0-9_.-]*\.\.)[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119})\/(\d{1,4})\.(?:webp|avif|jpe?g|png)$/
const cover = /^https:\/\/mangadot\.net\/uploads\/[a-zA-Z0-9_-]{8,125}\.(?:webp|avif|jpe?g|png)$/
export function mangaDotTitleId(url: string) {
  return url.length <= 1024 ? title.exec(url.trim())?.[1] : undefined
}
export const isMangaDotHid = (hid: string) => /^dot[a-z0-9]{20}$/.test(hid)
export const isMangaDotChapter = (id: number) => Number.isSafeInteger(id) && id >= 60_000_000_000_000 && id < 70_000_000_000_000
export const isMangaDotCover = (url: string) => cover.test(url)
export const isMangaDotPage = (url: string) => mangaDotPageLink.test(url)
export const isMangaDotHtml = (url: string) => mangaDotChapterLink.test(url) || /^https:\/\/mangadot\.net\/manga\/[1-9]\d{0,10}$/.test(url)

const search = 'https://mangadot.net/api/search?'
const searchFields = new Set(['lang', 'search', 'page', 'limit', 'adult', 'content_rating', 'sortBy', 'sortOrder'])
export function isMangaDotJson(url: string) {
  if (/^https:\/\/mangadot\.net\/api\/manga\/[1-9]\d{0,10}\/chapters\/list\?lang=en$/.test(url)) return true
  if (!url.startsWith(search) || url.length > 2048 || /[\s#\\]/.test(url)) return false
  const params = new URLSearchParams(url.slice(search.length))
  const keys = [...params.keys()]
  if (new Set(keys).size !== keys.length || !keys.every(key => searchFields.has(key))) return false
  const ratings = params.get('content_rating')?.split(',') ?? []
  const text = params.get('search') ?? ''
  return params.get('lang') === 'en' && text.length <= 100 && !/[\p{Cc}\uFFFD]/u.test(text) &&
    /^(?:[1-9]\d{0,2}|1000)$/.test(params.get('page') ?? '') &&
    /^(?:[1-9]\d?|100)$/.test(params.get('limit') ?? '') &&
    /^(?:0|1|both)$/.test(params.get('adult') ?? '') &&
    ratings.length > 0 && new Set(ratings).size === ratings.length &&
    ratings.every(r => /^(?:safe|suggestive|erotica|pornographic)$/.test(r)) &&
    ((!params.has('sortBy') && !params.has('sortOrder')) ||
      (/^(?:latest|views|rating|alphabetical)$/.test(params.get('sortBy') ?? '') &&
        /^(?:asc|desc)$/.test(params.get('sortOrder') ?? '')))
}
export const mangaDotSorts = ['relevance:desc', 'chapter_updated_at:desc', 'title:asc', 'title:desc', 'score:desc', 'views_total:desc'] as const
