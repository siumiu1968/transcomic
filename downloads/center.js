'use strict'

const download = document.getElementById('download')
const retry = document.getElementById('retry')
const version = document.getElementById('version')
const size = document.getElementById('size')
const changes = document.getElementById('changes')
const notes = document.getElementById('notes')
const checksum = document.getElementById('checksum')
const hash = document.getElementById('hash')

// Match the Android updater and only link to the named release on our origin.
function releaseUrl(item) {
  if (typeof item?.versionName !== 'string' || !/^\d{1,8}(?:\.\d{1,8}){2}$/.test(item.versionName)
    || !Number.isSafeInteger(item.versionCode) || item.versionCode < 1 || item.versionCode > 2147483647
    || !Number.isSafeInteger(item.size) || item.size < 1 || item.size > 64 * 1024 * 1024
    || typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(item.sha256)) throw new Error('Invalid release')
  const url = 'https://aulama.org/transcomic-downloads/aulama-transcomic-' + item.versionName + '.apk'
  if (item.url !== url) throw new Error('Unexpected release URL')
  return url
}

function fileSize(bytes) {
  if (bytes < 1000) return bytes + ' B'
  return bytes < 1000000 ? Math.ceil(bytes / 1000) + ' KB' : (bytes / 1000000).toFixed(1) + ' MB'
}

async function loadRelease(event) {
  const keyboard = event?.detail === 0
  retry.disabled = true
  version.textContent = '正在讀取版本資料…'
  const request = new AbortController()
  const timer = setTimeout(() => request.abort(), 12000)
  try {
    const response = await fetch('./aulama-transcomic.json', {
      cache:'no-store', credentials:'omit', redirect:'error', signal:request.signal,
    })
    if (response.status !== 200) throw new Error('Unavailable')
    const text = await response.text()
    if (text.length > 32 * 1024) throw new Error('Invalid release')
    const item = JSON.parse(text)
    download.href = releaseUrl(item)
    version.textContent = '版本 ' + item.versionName
    size.textContent = fileSize(item.size)
    hash.textContent = item.sha256
    checksum.hidden = false
    const note = item.notes?.['zh-Hant']
    notes.textContent = typeof note === 'string' ? note.trim() : ''
    changes.hidden = !notes.textContent
    retry.hidden = true
    download.hidden = false
    if (keyboard) download.focus({preventScroll:true})
  } catch {
    download.removeAttribute('href')
    download.hidden = changes.hidden = checksum.hidden = true
    size.textContent = ''
    version.textContent = '暫時未能取得版本資料。'
    retry.disabled = retry.hidden = false
    if (keyboard) retry.focus({preventScroll:true})
  } finally {
    clearTimeout(timer)
  }
}

retry.addEventListener('click', loadRelease)
checksum.addEventListener('pointerdown', event => {
  if (event.target.matches('summary:focus-visible')) event.target.blur()
})
loadRelease()
