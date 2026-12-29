import https from 'node:https'
import { Readable } from 'node:stream'
import { SocksProxyAgent } from 'socks-proxy-agent'
import { isAtsumaruCover, isAtsumaruPage } from './atsumaru-links.js'
import { isMangaDotCover, isMangaDotPage, isMangaDotHtml, isMangaDotJson } from './mangadot-links.js'

// Only the catalogue adapter ever gets this transport. No global dispatcher,
// connector cookies, account headers or changes to the model API's routes.
export function catalogueTransport(endpoint?: string) {
  if (!endpoint) return { fetch, close() {} }
  const proxy = new URL(endpoint)
  if (!['socks5:', 'socks5h:'].includes(proxy.protocol) || !proxy.port || !proxy.hostname ||
      proxy.username || proxy.password || proxy.search || proxy.hash || (proxy.pathname && proxy.pathname !== '/')) {
    throw Error('目錄連線設定無效。')
  }
  const agent = new SocksProxyAgent('socks5h://' + proxy.host, {
    keepAlive: true, maxSockets: 5, maxFreeSockets: 2, timeout: 12_000,
  })
  const request: typeof fetch = async (input, options) => {
    if (typeof input !== 'string' || options?.method !== 'GET' || options.body != null ||
      options.redirect !== 'manual' || options.credentials !== 'omit') throw Error('不支援的目錄請求。')
    const url = new URL(input)
    if (url.username || url.password || url.hash || !(isAtsumaruCover(input) || isAtsumaruPage(input) ||
      isMangaDotCover(input) || isMangaDotPage(input) || isMangaDotHtml(input) || isMangaDotJson(input) ||
      (url.origin === 'https://atsu.moe' && /^\/(?:api\/(?:manga\/(?:page|allChapters)|home2\/recentlyUpdated|read\/chapter)|collections\/manga\/documents\/search)$/.test(url.pathname)))) {
      throw Error('無效的目錄網址。')
    }
    const h = new Headers(options.headers)
    const headers = {
      accept: h.get('accept') ?? '*/*', 'accept-encoding': 'identity',
      'user-agent': h.get('user-agent') ?? 'TransComic/1.1',
    }
    return new Promise<Response>((resolve, reject) => {
      const req = https.get(url, { agent, headers, signal: options.signal ?? AbortSignal.timeout(16_000) }, res => {
        const status = res.statusCode ?? 502
        const headers = new Headers()
        for (const name of ['content-type', 'content-length', 'retry-after', 'cf-mitigated']) {
          const value = res.headers[name]
          if (typeof value === 'string') headers.set(name, value)
        }
        // Only the adapter consumes successful bodies, subject to its byte
        // limit. Never follow a redirect or retry an HTTP response here.
        if (status !== 200 || headers.get('cf-mitigated') === 'challenge') {
          res.destroy()
          resolve(new Response(null, { status: status >= 200 && status <= 599 ? status : 502, headers }))
          return
        }
        resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers }))
      })
      req.on('error', reject)
    })
  }
  return { fetch: request, close: () => agent.destroy() }
}
