import { GlassSelect } from './GlassSelect'
import type { Language, Status } from './types'
import { labels } from './languages'

export function LanguageSelect({value,change,status,disabled=false,name='目標語言'}:{
  value:Language;change:(value:Language)=>void;status?:Status;disabled?:boolean;name?:string
}){
  const options:Language[]=status?.languages??['zh-Hant','zh-Hans']
  return <div className="form-row">{name}<GlassSelect label={name} value={value} disabled={disabled}
    onChange={v=>change(v as Language)}>
    {[...new Set([...options,value])].map(code=><option value={code} key={code}>{labels[code]}</option>)}
  </GlassSelect></div>
}
