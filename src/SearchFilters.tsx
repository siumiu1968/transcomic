import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Check, ChevronDown, Minus, RotateCcw, Search, X } from 'lucide-react'
import { api, errorText } from './api'
import { GlassSelect } from './GlassSelect'
import { useMenuPosition } from './useMenuPosition'
import { Segments } from './Shared'
import { allRatings, baseRatings, formats, genres, menus, sorts, split, type Filters, type Term, type TermLabels, type TermType } from '../server/filters'
import { catalogues, defaultSort, type Catalogue } from './catalogue'

const categories={...genres,...formats}
const termLabel={author:'作者',artist:'畫師',tag:'標籤'}
const SelectedNames=createContext<TermLabels>({})
const names=new Map<string,string>()
function remember(type:TermType,item:Term){
  const key=type+item.id
  names.set(key,item.label)
  try { sessionStorage.setItem('tc-term-'+key,item.label) } catch { /* The link still carries the ID. */ }
}
function nameOf(type:TermType,id:string,labels:TermLabels) {
  const key=type+id
  if(type==='tag'&&categories[id])return categories[id]
  if(labels[type]?.[id])return labels[type]![id]
  if(names.has(key))return names.get(key)!
  try { return sessionStorage.getItem('tc-term-'+key)||'#'+id } catch { return '#'+id }
}
const toggle=(list:string[],id:string)=>list.includes(id)?list.filter(v=>v!==id):[...list,id]
const summary=(labels:string[])=>!labels.length?'不限':labels[0]+(labels.length>1?' + '+(labels.length-1):'')

function Field({title,children}:{title:string;children:ReactNode}){
  return <div className="search-field"><span>{title}</span>{children}</div>
}
function Menu({title,value,width,children}:{title:string;value:string;width?:number;children:ReactNode}){
  const [open,setOpen]=useState(false)
  const trigger=useRef<HTMLButtonElement>(null),list=useRef<HTMLDivElement>(null)
  const id=useId()
  const close=()=>setOpen(false)
  const focusFirst=useRef(false)
  const mounted=useMenuPosition(open,trigger,list,close,width,width===520?540:360)
  useLayoutEffect(()=>{
    if(open&&focusFirst.current)list.current?.querySelector<HTMLElement>('input,button:enabled')?.focus({preventScroll:true})
  },[open])
  const keys=(event:KeyboardEvent)=>{
    if(event.key==='Escape'&&open){
      event.preventDefault();event.stopPropagation();close();trigger.current?.focus({preventScroll:true})
      return
    }
    if(event.target===trigger.current){
      if(['ArrowUp','ArrowDown'].includes(event.key)){
        event.preventDefault()
        focusFirst.current=true
        if(open)list.current?.querySelector<HTMLElement>('input,button:enabled')?.focus()
        else setOpen(true)
      }
      return
    }
    if(!['ArrowDown','ArrowUp'].includes(event.key))return
    const options=Array.from(list.current!.querySelectorAll<HTMLElement>('input,button:enabled'))
    const i=options.indexOf(event.target as HTMLElement)
    if(i<0||!options.length)return
    event.preventDefault()
    options[(i+(event.key==='ArrowDown'?1:-1)+options.length)%options.length].focus()
  }
  return <Field title={title}>
    <button type="button" ref={trigger} className="glass-select-trigger" aria-label={title+'，'+value}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={open?id:undefined} onKeyDown={keys}
      onClick={e=>{focusFirst.current=e.detail===0;setOpen(!open)}}>
      <span>{value}</span><ChevronDown aria-hidden="true"/>
    </button>
    {mounted&&<div id={id} ref={list} inert={!open} role="dialog" aria-label={title} className="glass-select-popup filter-pop" popover="manual" onKeyDown={keys}>
      {children}
    </div>}
  </Field>
}

function Choice({label,state,onClick,disabled}:{label:string;state:boolean|'mixed';onClick:()=>void;disabled?:boolean}){
  return <button type="button" className="filter-choice" role="checkbox" aria-checked={state} aria-label={state==='mixed'?'排除'+label:label}
    onClick={onClick} disabled={disabled}>
    <span aria-hidden="true">{state==='mixed'?<Minus/>:state?<Check/>:null}</span>{label}
  </button>
}
function FindTerm({type,add,selected}:{type:TermType;add:(id:string)=>void;selected:string[]}){
  const [text,setText]=useState('')
  const [results,setResults]=useState<{query:string;items:Term[];error?:string}>()
  const q=text.trim()
  const data=results?.query===q?results:undefined
  const field=useRef<HTMLInputElement>(null)
  const label=termLabel[type]
  useEffect(()=>{
    if(!q)return
    const controller=new AbortController()
    const timer=window.setTimeout(async()=>{
      try{
        const response=await api<{items:Term[]}>('/search/suggestions?'+new URLSearchParams({q,type}),{signal:controller.signal})
        if(!controller.signal.aborted)setResults({query:q,items:response.items})
      }catch(e){if(!controller.signal.aborted)setResults({query:q,items:[],error:errorText(e)})}
    },330)
    return ()=>{clearTimeout(timer);controller.abort()}
  },[type,q])
  const choose=(item:Term)=>{
    remember(type,item)
    add(item.id)
    setText('')
    field.current?.focus()
  }
  const items=data?.items.filter(t=>!selected.includes(t.id))
  return <>
    <label className="term-search"><Search/><input type="search" ref={field} value={text} aria-label={'搜尋'+label}
      placeholder={'搜尋'+label} maxLength={80} onChange={e=>setText(e.target.value)}
      onKeyDown={e=>{
        if(e.nativeEvent.isComposing)return
        if(e.key==='Enter'){e.preventDefault();if(items?.length)choose(items[0])}
        if(e.key==='Escape'&&text){e.preventDefault();e.stopPropagation();setText('')}
      }}/></label>
    {q&&(!items?.length?<span className="term-note" role="status">{!data?'搜尋中…':data.error||'找不到其他'+label}</span>:
      <div className="term-options">{items.map(item=><button key={item.id} type="button" onClick={()=>choose(item)}>{item.label}</button>)}</div>)}
  </>
}
function Creator({type,value,change}:{type:'author'|'artist';value?:string;change:(ids:string)=>void}){
  const labels=useContext(SelectedNames)
  const ids=split(value)
  const update=(id:string)=>change(toggle(ids,id).join(','))
  return <Menu title={termLabel[type]} width={300} value={summary(ids.map(id=>nameOf(type,id,labels)))}>
    <FindTerm type={type} selected={ids} add={update}/>
    {ids.map(id=><button type="button" className="chosen-term" key={id} onClick={event=>{
      if(event.detail===0)event.currentTarget.closest('.filter-pop')?.querySelector('input')?.focus()
      update(id)
    }}
      aria-label={'移除'+nameOf(type,id,labels)}>{nameOf(type,id,labels)}<X/></button>)}
  </Menu>
}

type Editor={value:Filters;change:(patch:Filters)=>void}
function Topics({value,change}:Editor){
  const labels=useContext(SelectedNames)
  const added=split(value.genres_in),excluded=split(value.genres_ex)
  const ids=[...added,...excluded]
  const extras=ids.filter(id=>!categories[id])
  const select=(id:string)=>{
    const include=added.includes(id),exclude=excluded.includes(id)
    change({genres_in:(exclude?added:toggle(added,id)).join(','),genres_ex:(include||exclude?toggle(excluded,id):excluded).join(',')})
  }
  const choice=(id:string)=><Choice key={id} label={nameOf('tag',id,labels)}
    state={excluded.includes(id)?'mixed':added.includes(id)} onClick={()=>select(id)}/>
  return <Menu title="題材與格式" width={520} value={summary(ids.map(id=>(excluded.includes(id)?'排除 ':'')+nameOf('tag',id,labels)))}>
    <div className="topic-head">
      <Segments label="題材配對"><button type="button" aria-pressed={value.genres_mode!=='or'} onClick={()=>change({genres_mode:'and'})}>全部符合</button>
        <button type="button" aria-pressed={value.genres_mode==='or'} onClick={()=>change({genres_mode:'or'})}>符合任一</button></Segments>
      <button type="button" className="quiet" disabled={!ids.length} onClick={()=>change({genres_in:'',genres_ex:'',genres_mode:''})}>清除</button>
    </div>
    <FindTerm type="tag" add={select} selected={ids}/>
    <div className="topic-hint"><Check/>包含<Minus/>再按排除</div>
    {extras.length>0&&<div className="topic-tags">{extras.map(choice)}</div>}
    <h3>題材</h3><div className="topic-grid">{Object.keys(genres).map(choice)}</div>
    <h3>作品格式</h3><div className="topic-grid">{Object.keys(formats).map(choice)}</div>
  </Menu>
}
function Range({year,value,change}:Editor&{year?:boolean}){
  const [from,to]=year?['year_from','year_to'] as const:['min_chap','max_chap'] as const
  const input=(key:typeof from|typeof to,label:string,placeholder:string)=>
    <input inputMode="numeric" autoComplete="off" aria-label={label} placeholder={placeholder} maxLength={year?4:6}
      value={value[key]??''} onChange={e=>change({[key]:e.target.value.normalize('NFKC').replace(/\D/g,'')})}/>
  return <Field title={year?'出版年份':'話數'}><div className="filter-range">
    {input(from,year?'開始年份':'最少話數',year?'由':'最少')}<span>–</span>
    {input(to,year?'結束年份':'最多話數',year?'至':'最多')}
  </div></Field>
}
export function SearchFilters({value,change,keyword,apply,reset,error,labels,source,isAdmin}:Editor&{
  source:Catalogue
  isAdmin?:boolean
  labels?:TermLabels
  keyword:string;apply:()=>void;reset:()=>void;error:string
}){
  const defaultRatings=isAdmin?allRatings:baseRatings
  const multi=(key:keyof typeof menus,title:string)=>{
    const labels:Record<string,string>=menus[key]
    const selected=split(value[key]??(key==='content_rating'?defaultRatings:''))
    const all=key==='content_rating'&&selected.length===Object.keys(labels).length
    return <Menu title={title} value={all?'全部':summary(selected.map(id=>labels[id]))}>
      {Object.entries(labels).map(([id,label])=><Choice label={label} key={id} state={selected.includes(id)}
        disabled={key==='content_rating'&&selected.length===1&&selected[0]===id}
        onClick={()=>change({[key]:toggle(selected,id).join(',')})}/>)}
    </Menu>
  }
  return <SelectedNames value={labels??{}}><form id="search-filters" className="search-filters" data-source={source} aria-label="進階篩選" onSubmit={e=>{e.preventDefault();apply()}}>
    <Field title="排序方式">
      <GlassSelect label="排序方式" value={value.sort||defaultSort(source,keyword)} onChange={sort=>change({sort})}>
        {Object.entries(sorts).filter(([key])=>catalogues[source].sorts.some(sort=>key===sort)).map(([key,label])=><option value={key} key={key}>{label}</option>)}
      </GlassSelect>
    </Field>
    {multi('content_rating','內容分級')}
    {source==='comix'&&<>
      {multi('types','漫畫類型')}<Topics value={value} change={change}/>
      {multi('demos','讀者群')}{multi('statuses','連載狀態')}
      <Range value={value} change={change}/><Range year value={value} change={change}/>
      <Creator type="author" value={value.authors} change={authors=>change({authors})}/>
      <Creator type="artist" value={value.artists} change={artists=>change({artists})}/>
    </>}
    <div className="search-actions">
      <button className="secondary" type="button" onClick={reset}><RotateCcw/>重設篩選</button>
      <button className="primary" type="submit">套用篩選</button>
    </div>
    {error&&<p className="filter-error" role="alert" ref={showError}>{error}</p>}
  </form></SelectedNames>
}

function showError(message:HTMLParagraphElement|null){
  message?.scrollIntoView({block:'nearest',behavior:'instant'})
}
