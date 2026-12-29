import { menus, sorts, split, type Filters } from '../server/filters'
import { isMangaDexChapter, isMangaDexCover, isMangaDexHid, mangaDexChapterLink, mangaDexSorts, mangaDexTitleId } from '../server/mangadex-links'
import { isAtsumaruChapter, isAtsumaruCover, isAtsumaruHid, atsumaruChapterLink, atsumaruSorts, atsumaruTitleId } from '../server/atsumaru-links'
import { isMangaDotChapter, isMangaDotCover, isMangaDotHid, mangaDotChapterLink, mangaDotSorts, mangaDotTitleId } from '../server/mangadot-links'

export const catalogues={
  comix:{name:'Comix',home:'https://comix.li/',sorts:Object.keys(sorts)},
  mangadex:{
    name:'MangaDex',home:'https://mangadex.org/',sorts:mangaDexSorts,
    titlePath:'title/',titleId:mangaDexTitleId,chapterLink:mangaDexChapterLink,
    isChapter:isMangaDexChapter,isBook:isMangaDexHid,isCover:isMangaDexCover,
  },
  atsumaru:{
    name:'Atsumaru',home:'https://atsu.moe/',sorts:atsumaruSorts,
    titlePath:'manga/',titleId:atsumaruTitleId,chapterLink:atsumaruChapterLink,
    isChapter:isAtsumaruChapter,isBook:isAtsumaruHid,isCover:isAtsumaruCover,
  },
  mangadot:{
    name:'MangaDot',home:'https://mangadot.net/',sorts:mangaDotSorts,
    titlePath:'manga/',titleId:mangaDotTitleId,chapterLink:mangaDotChapterLink,
    isChapter:isMangaDotChapter,isBook:isMangaDotHid,isCover:isMangaDotCover,
  },
} as const
export type Catalogue = keyof typeof catalogues
const providers=(Object.keys(catalogues) as Catalogue[]).filter(id=>id!=='comix')

export function catalogueId(value:unknown):Catalogue {
  return typeof value==='string'&&Object.hasOwn(catalogues,value)?value as Catalogue:'comix'
}

export function bookCatalogue(hid?:string):Catalogue {
  return providers.find(id=>hid&&catalogues[id].isBook(hid))??'comix'
}

export function chapterCatalogue(chapter:number):Catalogue {
  return providers.find(id=>catalogues[id].isChapter(chapter))??'comix'
}

export function catalogueCover(url:string) {
  return /^https:\/\/comix\.(?:li|st|ws)\/images\/covers\//.test(url)||url.startsWith('https://static.comix.to/')||
    providers.some(id=>catalogues[id].isCover(url))
}

export function titleLink(hid:string,url?:string) {
  const source=bookCatalogue(hid)
  if(source==='comix')return catalogues.comix.home+'title/'+hid
  const provider=catalogues[source]
  const id=url&&provider.titleId(url)
  return provider.home+(id?provider.titlePath+id:'')
}

export function defaultSort(source:Catalogue,keyword='') {
  if(keyword)return 'relevance:desc'
  return catalogues[source].sorts.some(sort=>sort==='chapter_updated_at:desc')?'chapter_updated_at:desc':'created_at:desc'
}

export function catalogueFilters(source:Catalogue,filters:Filters):Filters {
  if(source==='comix')return filters
  const options:Filters={}
  if(catalogues[source].sorts.some(sort=>sort===filters.sort))options.sort=filters.sort
  if(filters.content_rating&&split(filters.content_rating).every(id=>Object.hasOwn(menus.content_rating,id)))
    options.content_rating=filters.content_rating
  return options
}

export function titleQuery(text:string,source:Catalogue) {
  const provider=catalogues[source]
  if('titleId' in provider){
    const id=provider.titleId(text)
    if(id)return provider.home+provider.titlePath+id
  }
  return text.trim().slice(0,100)
}
