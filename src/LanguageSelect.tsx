import type { Language, Status } from './types'
import { labels } from './languages'

export function LanguageSelect({value,change,status,disabled=false,name='目標語言'}:{
  value:Language;change:(value:Language)=>void;status?:Status;disabled?:boolean;name?:string
}){
  const options:Language[]=status?.languages??['zh-Hant','zh-Hans']
  return <label className="form-row">{name}<select aria-label={name} value={value} disabled={disabled}
    onChange={e=>change(e.target.value as Language)}>
    {[...new Set([...options,value])].map(code=><option value={code} key={code}>{labels[code]}</option>)}
  </select></label>
}
