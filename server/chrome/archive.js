// The archive never leaves the extension. Match the rendered page image exactly,
// ignore all other resources and headers, and never forward a resource location.
export function extractPages(archive, images) {
  const boundary = archive.slice(0, 4096).match(/\bboundary\s*=\s*"([^"\r\n]{1,180})"/i)?.[1]
  if (!boundary) throw Error('Chrome 未能儲存這一頁。')
  const wanted = new Map(images.map((src,i)=>[src,i]))
  const pages = new Map()
  for (const part of archive.split('\n--'+boundary)) {
    const end = part.search(/\r?\n\r?\n/)
    if (end < 0 || end > 8192) continue
    const headers = part.slice(0,end).replace(/\r?\n[ \t]+/g,' ')
    if (!/^Content-Type:\s*image\/(?:webp|png|jpeg|avif)\s*$/im.test(headers) ||
        !/^Content-Transfer-Encoding:\s*base64\s*$/im.test(headers)) continue
    const url = headers.match(/^Content-Location:[ \t]*([^\r\n]+)/im)?.[1].trim()
    const i = wanted.get(url)
    if (i === undefined) continue
    const data = part.slice(end).replace(/\s+/g,'')
    if (!data || data.length > 11184812 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(data))
      throw Error('圖片過大或未能完整讀取。')
    pages.set(i,data)
  }
  return pages
}

export function checkTarget(request) {
  const {hid,path,chapter,page} = request ?? {}
  if (typeof hid !== 'string' || !/^[a-z0-9]{2,24}$/.test(hid) || typeof path!=='string' ||
      path.length>520 || /%(?:2f|5c|2e|25)/i.test(path)) return false
  if (chapter === 0) return path === '/title/'+hid && Number.isSafeInteger(page) && page>=1 && page<=1000
  const link = /^\/title\/([a-z0-9]{2,24})(?:-[\p{L}\p{N}_%.~-]+)?\/(\d+)(?:-chapter-[\d.-]+)?$/u.exec(path)
  return Number.isSafeInteger(chapter) && chapter>0 && link?.[1]===hid && Number(link[2])===chapter
}

export function sameTarget(url,request) {
  try {
    const u = new URL(url)
    if (u.origin!=='https://comix.li' || u.username || u.password) return false
    const m = /^\/title\/([a-z0-9]{2,24})(?:-[^/]+)?(?:\/(\d+)(?:-chapter-[\d.-]+)?)?\/?$/u.exec(u.pathname)
    return !!m && m[1]===request.hid && Number(m[2]??0)===request.chapter
  } catch {return false}
}
