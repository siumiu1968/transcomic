// Browse parameters are shared by links, API requests and the private connector.
// Keep display names out of the cache key. A work may appear in many searches.
export const sorts = {
  'relevance:desc':'最佳配對', 'chapter_updated_at:desc':'最近更新', 'created_at:desc':'最新上架',
  'title:asc':'書名 A–Z', 'title:desc':'書名 Z–A', 'year:desc':'年份由新到舊', 'year:asc':'年份由舊到新',
  'score:desc':'評分最高', 'views_7d:desc':'最多瀏覽 · 7 日', 'views_30d:desc':'最多瀏覽 · 30 日',
  'views_90d:desc':'最多瀏覽 · 90 日', 'views_total:desc':'最多瀏覽 · 歷來', 'follows_total:desc':'最多人追蹤',
}
export const menus = {
  content_rating:{safe:'安全',suggestive:'暗示性',erotica:'情色',pornographic:'色情'},
  types:{manga:'日漫',manhwa:'韓漫',manhua:'華語漫畫',other:'其他'},
  demos:{'1':'少女','2':'少年','3':'女性','4':'青年'},
  statuses:{releasing:'連載中',finished:'已完結',on_hiatus:'休刊中',discontinued:'已停刊',not_yet_released:'尚未推出'},
}
export const baseRatings='safe,suggestive'
export const genres:Record<string,string>={
  6:'動作',87264:'成人',7:'冒險',8:'男男戀愛',9:'喜劇',10:'犯罪',11:'劇情',87265:'輕情色',12:'奇幻',
  13:'女女戀愛',40:'後宮',87266:'成人向漫畫',14:'歷史',15:'恐怖',16:'異世界',17:'魔法少女',87267:'成熟向',
  18:'機甲',19:'醫療',20:'懸疑',21:'哲學',22:'心理',23:'愛情',24:'科幻',25:'日常',87268:'情慾',
  26:'運動',27:'超級英雄',28:'驚悚',29:'悲劇',30:'武俠',
}
export const formats:Record<string,string>={
  93164:'四格',93165:'合輯',93166:'得獎作品',93167:'改編作品',93168:'同人誌',
  93169:'短篇',93170:'長條漫畫',93171:'網絡漫畫',93172:'全彩',
}
export const termTypes=['author','artist','tag'] as const
export type TermType=typeof termTypes[number]
export interface Term {id:string;label:string}
export type TermLabels=Partial<Record<TermType,Record<string,string>>>
export function parseTerms(result:unknown):Term[] {
  if(!Array.isArray(result))throw Error('Comix 暫時未能提供搜尋選項。')
  return result.flatMap(row=>/^[1-9]\d{0,8}$/.test(String(row?.id))&&typeof row?.label==='string'&&row.label.trim()
    ?[{id:String(row.id),label:row.label.trim().slice(0,180)}]:[])
}
export function selectedTerms(filters:Filters):Record<TermType,string[]> {
  return {
    author:split(filters.authors),artist:split(filters.artists),
    tag:[...split(filters.genres_in),...split(filters.genres_ex)].filter(id=>!genres[id]&&!formats[id]),
  }
}
export function isTermType(kind:unknown):kind is TermType {
  return termTypes.some(v=>v===kind)
}
export function validTerm(text:unknown):text is string {
  return typeof text==='string' && text.trim().length>0 && text.length<=80 && !/[\p{Cc}]/u.test(text)
}
const scalarKeys=['sort','genres_mode','min_chap','max_chap','year_from','year_to'] as const
const listKeys=['content_rating','types','demos','statuses','genres_in','genres_ex','authors','artists'] as const
export type ListKey=typeof listKeys[number]
export const filterKeys=[...scalarKeys,...listKeys]
export type Filters=Partial<Record<typeof filterKeys[number],string>>
export const split=(value?:string)=>value?value.split(','):[]
export const ratingsFor=(filters:Filters)=>split(filters.content_rating??baseRatings)

export function parseFilters(input:Record<string,unknown>):Filters {
  const values:Filters={}
  for(const key of filterKeys) {
    const raw=input[key]
    if(raw===undefined||raw==='')continue
    if(typeof raw!=='string'||raw.length>640)throw Error('篩選條件無效。')
    if(key==='sort'){
      if(!Object.hasOwn(sorts,raw))throw Error('排序方式無效。')
      values.sort=raw
    }else if(key==='genres_mode'){
      if(raw!=='or'&&raw!=='and')throw Error('題材配對方式無效。')
      if(raw==='or')values.genres_mode=raw
    }else if(key==='min_chap'||key==='max_chap'||key==='year_from'||key==='year_to'){
      const year=key.startsWith('year')
      if(!(year?/^[1-9]\d{3}$/:/^\d{1,6}$/).test(raw))throw Error(year?'請輸入四位數年份。':'請輸入有效話數。')
      values[key]=String(Number(raw))
    }else{
      const options=menus[key as keyof typeof menus]
      const ids=[...new Set(split(raw))]
      if(options){
        const list=Object.keys(options).filter(id=>ids.includes(id))
        if(list.length!==ids.length)throw Error('篩選選項無效。')
        values[key]=list.join(',')
      }else{
        if(ids.length>(key.startsWith('genres_')?60:20)||ids.some(id=>!(/^[1-9]\d{0,8}$/).test(id)))throw Error('請檢查所選分類或創作者。')
        values[key]=ids.sort((a,b)=>Number(a)-Number(b)).join(',')
      }
    }
  }
  if(values.content_rating===baseRatings)delete values.content_rating
  if(Number(values.min_chap)>Number(values.max_chap))throw Error('最少話數不能多於最多話數。')
  if(Number(values.year_from)>Number(values.year_to))throw Error('開始年份不能遲於結束年份。')
  if(split(values.genres_in).some(v=>split(values.genres_ex).includes(v)))throw Error('同一題材不可同時包含及排除。')
  if(!values.genres_in&&!values.genres_ex)delete values.genres_mode
  return values
}
export function filterKey(filters:Filters={}){
  return new URLSearchParams(parseFilters(filters)).toString()
}
export function validFilters(input:unknown):input is Filters {
  if(!input||typeof input!=='object'||Array.isArray(input)||!Object.keys(input).every(key=>filterKeys.some(k=>k===key)))return false
  try { parseFilters(input as Filters);return true } catch { return false }
}
export function readFilters(params:URLSearchParams):Filters {
  const fields:Filters={}
  for(const key of filterKeys)if(params.has(key))fields[key]=params.get(key)!
  try{return parseFilters(fields)}catch{return {}}
}
