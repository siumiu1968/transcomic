// Shared by the browser and server. These only recognise identifiers and public
// links. The server checks the registered title, release and page before use.
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const title = new RegExp('^(?:https://)?(?:www\\.)?mangadex\\.org/title/('+uuid+')(?:/[^/?#\\\\\\s]*)?(?:[?#][^\\s]*)?$', 'i')
const cover = new RegExp('^https://uploads\\.mangadex\\.org/covers/'+uuid+'/'+uuid+'\\.(?:jpe?g|png|webp|avif)\\.(?:256|512)\\.jpg$')
export const mangaDexUuid = new RegExp('^'+uuid+'$')
export const mangaDexChapterLink = new RegExp('^https://mangadex\\.org/chapter/('+uuid+')$')
export const mangaDexPageLink = new RegExp('^mdx-media://chapter/('+uuid+')/([a-f0-9]{32})/([1-9][0-9]{0,2}|1000)$')

export function mangaDexTitleId(url: string) {
  return url.length <= 1024 ? title.exec(url.trim())?.[1].toLowerCase() : undefined
}
export const isMangaDexHid = (hid: string) => /^mdx[a-z0-9]{20}$/.test(hid)
export const isMangaDexChapter = (id: number) => Number.isSafeInteger(id) && id >= 80_000_000_000_000 && id < 90_000_000_000_000
export const isMangaDexCover = (url: string) => cover.test(url)
export const isMangaDexPage = (url: string) => mangaDexPageLink.test(url)
export const validMangaDexChapter = (url: string, id: number, hid: string) =>
  isMangaDexHid(hid) && isMangaDexChapter(id) && mangaDexChapterLink.test(url)

export const mangaDexSorts = ['relevance:desc', 'chapter_updated_at:desc', 'created_at:desc', 'title:asc',
  'title:desc', 'year:asc', 'year:desc', 'score:desc', 'follows_total:desc'] as const
