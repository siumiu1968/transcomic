import { accountReturnPath, clearAccount, recoveryDelay, retryDeadline, temporaryResponse } from './api'

// Both web clients use the Aulama ID session. Only the server grants access.
export interface AulamaUser {
  uid?: string
  account_id?: string
  email?: string
  display_name?: string
  displayName?: string
  name?: string
  photo_url?: string
  photoURL?: string
  picture?: string
  avatar_url?: string
  plan?: string
  plan_label?: string
  role?: string
  is_super_admin?: boolean
}

export const AulamaID = (() => {
  const logoutKey = 'aulama:logout-at'
  const homeKey = 'aulama:home-account-cache'
  const profileKey = 'aulama:profile-sync'
  const barrier = 'aulama:logout-barrier'

  function avatar(profile: AulamaUser, origin: string) {
    for (const field of [profile.photo_url, profile.photoURL, profile.picture, profile.avatar_url]) {
      if (typeof field !== 'string') continue
      const value = field.trim()
      // Avatars must not contain ASCII control characters, even if a URL parser would strip them.
      // oxlint-disable-next-line no-control-regex
      if (value.length > 440_032 || /[\u0000-\u001f\u007f]/.test(value)) continue
      if (/^data:image\/(?:png|jpe?g|webp);base64,[a-z0-9+/]+={0,2}$/i.test(value)
          && value.length - value.indexOf(',') - 1 <= 440_000) return value
      if (value.length > 2048 || !/^(?:https:\/\/|\/(?![\\/]))/i.test(value)) continue
      try {
        const url = new URL(value, origin)
        if (!url.username && !url.password &&
            (value.startsWith('/') ? url.origin === origin : url.protocol === 'https:')) return value
      } catch { /* Try the next verified profile field. */ }
    }
    return ''
  }

  function profile(data: unknown): AulamaUser | undefined {
    if (!data || typeof data !== 'object') return
    const result = data as AulamaUser & {user?: AulamaUser; authenticated?: boolean; signed_in?: boolean}
    if (result.authenticated === false || result.signed_in === false) return
    const user = result.user ?? result
    if ([user.uid, user.email, user.account_id].some(id => typeof id === 'string' && id.trim())) return user
  }

  function name(user: AulamaUser) {
    return [user.display_name, user.displayName, user.name, user.email?.split('@')[0]]
      .find(value => typeof value === 'string' && value.trim())?.trim() || '我的帳戶'
  }

  function login(flag = '') {
    const next = accountReturnPath()
    try { sessionStorage.setItem(barrier, '1') } catch { /* Storage can be disabled. */ }
    clearAccount()
    location.replace('/login.html?' + flag + 'next=' + encodeURIComponent(next))
  }

  type FirebaseModules = {auth: unknown; authModule:{signOut:(auth:unknown)=>Promise<void>}}
  type Guard = {
    isFirebaseConfigured: () => boolean
    loadFirebase: () => Promise<FirebaseModules>
    waitForAuth: (module:FirebaseModules['authModule'],auth:unknown) => Promise<AulamaUser|null>
  }
  // Use the same provider as the Aulama homepage, only when needed.
  let guard: Promise<Guard> | undefined
  async function provider() {
    if (!guard) {
      guard = (async () => {
        if (!('AULYN_FIREBASE_CONFIG' in window)) {
          await new Promise<void>((yes,no) => {
            const script = document.createElement('script')
            script.src = '/firebase-config.js?v=20260508-cinema-sunflower-1'
            script.onload = () => yes()
            script.onerror = no
            document.head.appendChild(script)
          })
        }
        const path = '/auth-guard.js?v=20261118-logout-all-1'
        return await import(/* @vite-ignore */ path) as Guard
      })().catch(error => { guard = undefined; throw error })
    }
    const authGuard = await guard
    if (!authGuard.isFirebaseConfigured()) return
    const modules = await authGuard.loadFirebase()
    return {modules,authGuard}
  }

  function matchedPhoto(me:AulamaUser, providerUser:AulamaUser|null, origin = location.origin) {
    if (!providerUser || (me.uid && providerUser.uid && me.uid !== providerUser.uid)) return ''
    const email = me.email?.trim().toLowerCase()
    const other = providerUser.email?.trim().toLowerCase()
    if (email && other && email !== other) return ''
    if (!(me.uid && me.uid === providerUser.uid) && !(email && email === other)) return ''
    return avatar(providerUser, origin)
  }

  let leaving = false
  async function signOut() {
    if (leaving) return
    leaving = true
    try {
      const response = await fetch('/hermes-auth/logout-session', {
        method:'POST', credentials:'same-origin', redirect:'error', cache:'no-store',
        headers:{Accept:'application/json'}, signal:AbortSignal.timeout(10000),
      })
      const result = await response.json()
      if (!response.ok || result?.ok !== true || result.scope !== 'session') throw new Error()
    } catch {
      leaving = false
      throw new Error('未能登出，請稍後再試。')
    }
    clearAccount()
    try {
      const clear = async () => {
        const client = await provider()
        if (client) await client.modules.authModule.signOut(client.modules.auth)
      }
      await Promise.race([clear(),new Promise<void>(resolve=>setTimeout(resolve,2200))])
    } catch { /* The Aulama login page also clears provider state. */ }
    try { localStorage.removeItem(homeKey) } catch { /* Shared cookie was already revoked. */ }
    try { localStorage.setItem(logoutKey, String(Date.now())) } catch { /* Other tabs also check on focus. */ }
    // The central login page also signs out Firebase and the native client.
    login('logout=1&')
  }

  function watch(update: (me: AulamaUser) => void) {
    let pending: AbortController | undefined
    let channel: BroadcastChannel | undefined
    let delayed: number | undefined
    let lastCheck = 0
    let failures=0,notBefore=0
    let recovery:ReturnType<typeof setTimeout>|undefined
    const resume=()=>{
      if(leaving||document.hidden)return
      if(navigator.onLine===false){recovery=setTimeout(resume,8000);return}
      void check()
    }
    async function check() {
      if (leaving) return
      clearTimeout(recovery)
      if(notBefore>Date.now()){
        recovery=setTimeout(resume,Math.min(notBefore-Date.now(),2_147_483_647))
        return
      }
      pending?.abort()
      const request = pending = new AbortController()
      const timer = setTimeout(() => request.abort(), 10000)
      let retry=true
      try {
        const response = await fetch('/hermes-auth/me', {
          credentials:'same-origin', redirect:'error', cache:'no-store',
          headers:{Accept:'application/json'}, signal:request.signal,
        })
        if(request!==pending||leaving)return
        const until=retryDeadline(response.headers.get('Retry-After'))
        if(response.headers.get('cf-mitigated')==='challenge'){retry=false;return}
        retry=temporaryResponse(response.status,until)||response.ok
        if(retry&&!response.ok)notBefore=until
        const result = await response.json().catch(() => null)
        if (request.signal.aborted || leaving) return
        if (response.status === 401 || response.status === 403 ||
            (response.ok && (result?.authenticated === false || result?.signed_in === false))) {
          leaving = true
          login(result?.code === 'session_idle_timeout' ? 'idle=1&' : '')
          return
        }
        const me = response.ok && profile(result)
        if (me) {
          retry=false
          failures=notBefore=0
          lastCheck = Date.now()
          update(me)
          if (!avatar(me, location.origin)) {
            const client = await provider()
            if (client && !request.signal.aborted && !leaving) {
              const local = await client.authGuard.waitForAuth(client.modules.authModule,client.modules.auth)
              const photo = matchedPhoto(me,local)
              if (photo && !request.signal.aborted && !leaving) update({...me,photo_url:photo})
            }
          }
        }
      } catch { /* A temporary network error is not a sign-out. */ }
      finally {
        clearTimeout(timer)
        if(retry&&pending===request&&!leaving&&!document.hidden)
          recovery=setTimeout(resume,recoveryDelay(failures++))
      }
    }
    const focus = () => {
      if (!document.hidden && Date.now() - lastCheck > 1000) void check()
    }
    const show = (event: PageTransitionEvent) => {
      if (event.persisted) {
        leaving = false
        location.replace(accountReturnPath())
      }
    }
    const hide = (event: PageTransitionEvent) => {
      if (event.persisted) document.documentElement.style.visibility = 'hidden'
    }
    const sync = (event: StorageEvent) => {
      if (event.key !== null && ![logoutKey, homeKey, profileKey].includes(event.key)) return
      void check()
      // The account page may clear its cache just before it posts the logout.
      if (event.key === homeKey && !event.newValue) {
        window.clearTimeout(delayed)
        delayed = window.setTimeout(check, 1500)
      }
    }
    try {
      channel = new BroadcastChannel('aulama-profile')
      channel.onmessage = check
    } catch { /* Storage and focus listeners still work. */ }
    const timer = window.setInterval(focus, 10 * 60_000)
    window.addEventListener('storage', sync)
    window.addEventListener('pageshow', show)
    window.addEventListener('pagehide', hide)
    window.addEventListener('focus', focus)
    window.addEventListener('online', focus)
    document.addEventListener('visibilitychange', focus)
    window.addEventListener('aulama:check-session', check)
    void check()
    return () => {
      const request=pending
      pending=undefined
      request?.abort()
      clearTimeout(recovery)
      window.clearInterval(timer)
      window.clearTimeout(delayed)
      window.removeEventListener('storage', sync)
      window.removeEventListener('pageshow', show)
      window.removeEventListener('pagehide', hide)
      window.removeEventListener('focus', focus)
      window.removeEventListener('online', focus)
      document.removeEventListener('visibilitychange', focus)
      window.removeEventListener('aulama:check-session', check)
      channel?.close()
    }
  }
  return {avatar, profile, name, watch, signOut, matchedPhoto}
})()
