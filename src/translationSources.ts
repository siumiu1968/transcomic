import { batchChapters, editionRows, gptReady } from './workbench'
import type { Book, Chapter } from './types'

export function existingTranslations(book:Book|undefined, selected:Chapter[]) {
  if(!book||!selected.length)return []
  const wanted=new Set(selected.filter(c=>c.series_hid===book.series.hid&&!gptReady(c)).map(c=>c.number))
  const selectedIds=new Set(selected.filter(c=>!gptReady(c)).map(c=>c.id))
  return editionRows(book).filter(c=>c.series_hid===book.series.hid&&wanted.has(c.number)&&
    !selectedIds.has(c.id)&&gptReady(c)).sort((a,b)=>a.number-b.number)
}

export function translationPlan(book:Book|undefined, requested:Chapter[], whole:boolean, source:string|undefined) {
  const single=!whole&&requested.length===1
  const numbers=new Set(requested.map(c=>c.number))
  const options:{value:string;label:string;disabled?:boolean}[]=[]
  let chapters=requested
  let value=''
  if(book&&requested.every(c=>c.series_hid===book.series.hid)){
    const editions=editionRows(book).filter(c=>c.series_hid===book.series.hid&&(whole||numbers.has(c.number)))
    const groups=new Map<string,Set<number>>()
    for(const c of editions){
      if(!c.group)continue
      const set=groups.get(c.group)??new Set<number>()
      set.add(c.number)
      groups.set(c.group,set)
    }
    const names=[...groups.keys()].sort((a,b)=>a.localeCompare(b,'en'))
    if(single){
      const current=editions.find(c=>c.id===requested[0].id&&gptReady(c))??requested[0]
      const rows=[current,...editions.filter(c=>c.id!==current.id)]
      rows.sort((a,b)=>(a.group??'').localeCompare(b.group??'','en'))
      const chosen=source===undefined?current:rows.find(c=>String(c.id)===source)
      value=String(chosen?.id??'')
      chapters=chosen?[chosen]:[]
      for(const c of rows){
        const label=c.group||'未標示來源'
        const suffix=rows.some(r=>r.group===c.group&&r.id!==c.id)?' · '+(c.name||'#'+c.id):''
        options.push({value:String(c.id),label:label+suffix+(gptReady(c)?' · 已譯':'')})
      }
    }else{
      const initial=requested[0]?.group
      const same=!!initial&&requested.every(c=>c.group===initial)
      if(whole||!same||numbers.size!==requested.length)options.push({value:'',label:whole?'自動選擇':'沿用所選版本'})
      for(const group of names){
        const missing=whole?0:numbers.size-groups.get(group)!.size
        options.push({value:group,label:group+(missing?' · 缺 '+missing+' 話':''),disabled:missing>0})
      }
      value=source??(!whole&&same&&requested.length===numbers.size?initial:'')
      if(value&&options.some(o=>o.value===value&&!o.disabled)){
        if(whole||source!==undefined)chapters=batchChapters(book,value).filter(c=>c.series_hid===book.series.hid&&(whole||numbers.has(c.number)))
      }else if(value)chapters=[]
    }
  }else if(source!==undefined){
    chapters=[]
  }
  const existing=existingTranslations(book,chapters)
  const skipped=new Set(existing.map(c=>c.number))
  return {value,options,chapters,existing,skipped}
}

export function translationSelection(plan:ReturnType<typeof translationPlan>,skip:boolean){
  return skip?plan.chapters.filter(c=>gptReady(c)||!plan.skipped.has(c.number)):plan.chapters
}

export function translationScope(book:Book|undefined,whole:boolean,source:string,chapters:Chapter[]) {
  const chapterIds=chapters.map(c=>c.id)
  const all=whole&&!source&&book?.complete&&book.chapters.length===chapters.length&&
    book.chapters.every((c,i)=>c.id===chapterIds[i])
  return {wholeSeries:all?book.series.hid:undefined,chapterIds}
}
