'use strict'

const message = document.getElementById('message')
const actions = document.getElementById('actions')
const button = document.getElementById('continue')
const state = location.hash.slice(1)
let request

function validPage() {
  return window.self === window.top && location.origin === 'https://aulama.org'
    && /^[A-Za-z0-9_-]{43}$/.test(state)
    && location.href === 'https://aulama.org/transcomic-downloads/signin.html#' + state
}

function expire() {
  request?.abort()
  request = undefined
  button.disabled = actions.hidden = true
  message.textContent = '這個登入連結已失效。請返回 TransComic 重新登入。'
}

async function handoff(event) {
  if (!event.isTrusted || button.disabled) return
  if (!validPage()) return expire()
  button.disabled = true
  message.textContent = '正在連接 TransComic…'
  const current = request = new AbortController()
  const timer = setTimeout(() => current.abort(), 12000)
  try {
    const response = await fetch('/hermes-auth/mobile-handoff', {
      method:'POST', mode:'same-origin', credentials:'same-origin', cache:'no-store',
      redirect:'error', referrerPolicy:'no-referrer', signal:current.signal,
      headers:{'Content-Type':'application/json', Accept:'application/json'},
      body:JSON.stringify({next:'/transcomic/'}),
    })
    if (!response.ok) throw new Error()
    const result = await response.json()
    if (result?.ok !== true || typeof result.code !== 'string' || !/^[A-Za-z0-9_-]{54}$/.test(result.code)) {
      throw new Error()
    }
    if (current !== request || current.signal.aborted || !validPage()) return expire()
    location.replace('https://aulama.org/transcomic-downloads/return#state=' + state + '&code=' + result.code)
  } catch {
    if (current !== request || !validPage()) return expire()
    message.textContent = '暫時未能登入，請再試一次。'
    button.textContent = '重試'
    button.disabled = false
    if (event.detail === 0) button.focus({preventScroll:true})
  } finally {
    clearTimeout(timer)
    request = undefined
  }
}

if (validPage()) {
  message.textContent = '要使用目前的 Aulama ID 繼續嗎？'
  button.disabled = actions.hidden = false
  button.addEventListener('click', handoff)
  window.addEventListener('hashchange', expire)
  window.addEventListener('pagehide', expire)
} else {
  expire()
}
