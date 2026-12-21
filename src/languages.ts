import { readLocal } from './api'
import type { Language } from './types'

export const labels:Record<Language,string>={'zh-Hant':'繁體中文','zh-Hans':'简体中文',ja:'日本語',ko:'한국어'}
export function preferredLanguage():Language {
  const value=readLocal<string>('language','zh-Hant')
  return value==='ja'||value==='ko'||value==='zh-Hans'?value:'zh-Hant'
}
