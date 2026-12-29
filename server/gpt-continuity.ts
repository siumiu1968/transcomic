import type { JournalEntry, Story } from './gpt-story.js'

// Keep the saved script format, but never ask the image model to copy a
// string containing both a placement hint and printable dialogue.
export function placedLine(line:string){
  const split=line.indexOf('・')
  return split>0?{at:line.slice(0,split),text:line.slice(split+1)}:{text:line}
}

export const writtenChinese='Use standard written Traditional Chinese (繁體中文書面語) throughout, including spoken dialogue, thoughts and captions. Never use vernacular Cantonese. Prefer 我們、他們、這個、沒有、不要、喜歡、甚麼時候. Keep emotional tone and natural interjections.'

// Match distinctive words only. 係 in 關係/係數 and a standalone 唔… are valid.
export function hasDialect(text:string){
  return /[嘅嗰佢哋啲喺冇咗咁嚟嘢睇搵攞㗎喎瞓]|唔(?!唔)\p{Script=Han}|只識講|老實講[，。]|自細就|係咪|真係|就係|都係|(?:^|[・「，。！？…])係[！。？…，」]|點解|幾時|而家|鍾意|邊個|邊度|有咩|咩事|做乜|聽日|咪住|好嬲/u.test(text)
}
const key=(s:string)=>s.normalize('NFKC').toLowerCase().replace(/[\s.,'’‐‑-]/gu,'')

// Keep the first confirmed spelling. A new alias can never merge unrelated
// people or turn an ambiguous title into a person's name.
export function glossary(terms:[string,string][],story:Story,journal:JournalEntry[]){
  const entries=new Map<string,[string,string]>()
  function add(source:string,choice:string,aliases:string[]=[]){
    const names=[source,...aliases].map(t=>t.trim()).filter(t=>key(t)&&t.length<=70)
    const existing=new Set(names.map(v=>entries.get(key(v))?.[1]).filter(Boolean))
    if(existing.size>1||!choice||hasDialect(choice))return
    const target=entries.get(key(source))?.[1]??[...existing][0]??choice
    if(existing.size&&choice!==target)return
    for(const name of names)if(!entries.has(key(name)))entries.set(key(name),[name,target])
  }
  for(const [name,choice] of terms)add(name,choice)
  for(const t of story.terms)add(t.source,entries.get(key(t.source))?.[1]??t.translation,t.aliases)
  for(const j of journal){
    if(!j.confirmed||j.choice.length>32)continue
    if(j.category==='name'||j.category==='place'||j.category==='term'||
       (!j.category&&/^(?:人名|角色名|地名|專有名詞)(?:[。 ，、]|$)/u.test(j.context)))
      add(j.anchor,j.choice,j.aliases)
  }
  const pairs=[...entries.values()]
  return pairs.length>90?[...pairs.slice(0,50),...pairs.slice(-40)]:pairs
}

export function notebook(history:{position:number;number:number;lines:string[];journal?:JournalEntry[]}[]){
  const seen=new Set<string>()
  const journal:JournalEntry[]=[],recent:string[]=[]
  for(const s of history){
    const lines=s.lines.map(v=>v.split('・').slice(1).join('・')).filter(t=>t&&!hasDialect(t))
    for(const j of s.journal??[]){
      if(!j.confirmed||!j.anchor||!j.choice||j.number!==s.number||j.position!==s.position||
        !lines.some(v=>v.includes(j.choice)))continue
      const id=key(j.anchor)+'|'+(j.category&&j.category!=='context'?j.category:j.context)
      if(!seen.has(id)){journal.push(j);seen.add(id)}
    }
    for(const v of lines)if(v!==recent.at(-1))recent.push(v.slice(0,140))
  }
  return {journal,recent:recent.slice(-5)}
}

// Flag only decisions backed by text on this page. A possible homonym needs
// a second look at the source, never a blind find-and-replace in dialogue.
export function conflictingTerms(row:{lines:string[];journal?:JournalEntry[]},terms:[string,string][]){
  const dictionary=new Map(terms.map(([name,translation])=>[key(name),translation]))
  return (row.journal??[]).flatMap(note=>{
    if(!note.confirmed||!note.category||note.category==='context'||!note.choice)return []
    const expected=dictionary.get(key(note.anchor))
    if(!expected||note.choice===expected)return []
    // Longer transliterations can share every character of the established
    // name. Only a separate form of address is safe to ignore here.
    const longer=note.choice.includes(expected)
    if(longer&&(note.category!=='name'||note.choice.startsWith(expected)&&
      /^(?:小姐|先生|女士|夫人|大人|殿下|陛下|閣下|少爺|公主|王子|公爵|侯爵|伯爵|子爵|男爵)$/u.test(note.choice.slice(expected.length))))return []
    const index=row.lines.findIndex(line=>{
      const text=line.split('・').slice(1).join('・')
      return longer?text.includes(note.choice):text.split(expected).some(part=>part.includes(note.choice))
    })
    return index<0?[]:[{line:index+1,source:note.anchor,proposed:note.choice,expected}]
  })
}
