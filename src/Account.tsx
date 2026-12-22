import { useEffect, useRef, useState } from 'react'
import { ChevronDown, Download, House, LogOut, RefreshCw, UserRound, UserRoundCog, UsersRound } from 'lucide-react'
import { AulamaID, type AulamaUser } from './aulama-id'
import { membership } from './useAccount'
import { usePresence } from './motion'

export function Account({user,android}: {user?: AulamaUser; android:boolean}) {
  const [open,setOpen] = useState(false)
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  const [broken,setBroken] = useState('')
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const mounted = usePresence(open,panel)
  const name = user ? AulamaID.name(user) : 'Aulama ID'
  const photo = user && AulamaID.avatar(user,location.origin)
  const plan = user && membership()?.label(user)
  const avatar = <span className="account-avatar" aria-hidden="true" data-aulama-plan={user && membership()?.planOf(user)}>
    {photo && photo !== broken ? <img src={photo} alt="" referrerPolicy="no-referrer" onError={()=>setBroken(photo)}/> :
      user ? Array.from(name)[0]?.toUpperCase() : <UserRound/>}
  </span>
  useEffect(() => {
    if (!open) return
    const dismiss = (event:Event) => {
      if (root.current && !event.composedPath().includes(root.current)) setOpen(false)
    }
    const escape = (event:KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setOpen(false)
        trigger.current?.focus({preventScroll:true})
      }
    }
    document.addEventListener('pointerdown', dismiss, true)
    document.addEventListener('focusin', dismiss, true)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', dismiss, true)
      document.removeEventListener('focusin', dismiss, true)
      document.removeEventListener('keydown', escape)
    }
  },[open])

  function move(key:string,target?:EventTarget) {
    const items = Array.from(root.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? [])
    if(!items.length) return
    const index = items.indexOf(target as HTMLElement)
    const last = items.length - 1
    const next = key === 'Home' ? 0 : key === 'End' ? last :
      key === 'ArrowUp' ? (index <= 0 ? last : index-1) : (index+1) % items.length
    items[next].focus({preventScroll:!android})
  }
  async function logout() {
    setBusy(true)
    setError('')
    try { await AulamaID.signOut() }
    catch {
      setBusy(false)
      setError('未能登出，請稍後再試。')
    }
  }
  if (!user) return <a className="profile" aria-label="Aulama ID 帳戶設定" href="/account/">{avatar}</a>
  return <div className="account" ref={root} onBlur={e=>{
    if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setOpen(false)
  }} onKeyDown={e=>{
    if (!['ArrowDown','ArrowUp','Home','End'].includes(e.key)) return
    e.preventDefault()
    if (open) move(e.key,e.target)
    else {
      setOpen(true)
      requestAnimationFrame(()=>move(e.key))
    }
  }}>
    <button ref={trigger} type="button" className="profile" aria-label={name+' · Aulama ID'} aria-haspopup="menu"
      aria-controls={open?'account-menu':undefined} aria-expanded={open} onClick={event=>{
        setOpen(!open)
        if (!open && event.detail === 0) requestAnimationFrame(()=>move('Home'))
      }}>
      {avatar}
      <span className="identity"><b>{name}</b>{plan && <small translate="no">{plan}</small>}</span>
      <ChevronDown className="account-caret" aria-hidden="true"/>
    </button>
    {mounted && <div ref={panel} inert={!open} className="account-panel">
      <div className="account-info">
        {avatar}
        <div><strong>{name}</strong>{user.email && <span>{user.email}</span>}{plan && <small translate="no">{plan}</small>}</div>
      </div>
      <div id="account-menu" role="menu" aria-label="Aulama ID">
        <a role="menuitem" href="/account/"><UserRoundCog/>帳戶設定</a>
        {android && <a role="menuitem" href="/login.html?switch=1&next=%2Ftranscomic%2F"><UsersRound/>切換帳戶</a>}
        <a role="menuitem" href="/"><House/>Aulama 首頁</a>
        {android
          ? <a role="menuitem" href="https://aulama.org/transcomic-downloads/check" onClick={()=>setOpen(false)}><RefreshCw/>檢查更新</a>
          : <a role="menuitem" href="https://aulama.org/transcomic-downloads/"><Download/>下載中心</a>}
        <button type="button" role="menuitem" disabled={busy} onClick={()=>void logout()}><LogOut/>{busy?'登出中…':'登出'}</button>
      </div>
      {error && <div role="alert">{error}</div>}
    </div>}
  </div>
}
