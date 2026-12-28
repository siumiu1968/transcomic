import { setTimeout as delay } from 'node:timers/promises'
import sharp from 'sharp'
import { SourcePause, type SourceImage } from './comix.js'
import { isMangaDexCover, mangaDexUuid } from './mangadex-links.js'

const api = 'https://api.mangadex.org'
const reportUrl = 'https://api.mangadex.network/report'
const headers = { 'user-agent': 'TransComic/1.1 (https://aulama.org/transcomic/)' }
export type MangaDexFetch = (url: string, options: RequestInit) => Promise<Response>
type Delivery = { url: string; success: boolean; cached: boolean; bytes: number; duration: number }

// @Home assigns the server and sometimes a short-lived path. Never substitute
// an unrelated mirror, follow redirects or forward user credentials.
export function validDeliveryBase(base: string) {
  if (typeof base !== 'string' || base.length > 2048 || base.startsWith('https://api.mangadex.network')) return false
  return /^https:\/\/(?:uploads\.mangadex\.org|(?:[a-z0-9][a-z0-9-]{0,62}\.){1,2}mangadex\.network)(?::443)?(?:\/[A-Za-z0-9_=~.-]+)*$/.test(base)
    && !base.split('/').some(part => part === '.' || part === '..')
}

export function validPageFile(file: string) {
  return typeof file === 'string' && /^[a-zA-Z0-9_-]{1,190}\.(?:jpe?g|png|webp|avif|gif)$/.test(file)
}

function validImageUrl(url: string) {
  if (isMangaDexCover(url)) return true
  const parts = /^(.{1,2048})\/data\/[a-f0-9]{32}\/([^/]+)$/.exec(url)
  return !!parts && validDeliveryBase(parts[1]) && validPageFile(parts[2])
}

async function bounded(response: Response, max: number, delivery?: Delivery) {
  const reader = response.body?.getReader()
  if (!reader) throw Error('MangaDex 回應為空。')
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    if (Number(response.headers.get('content-length')) > max) throw Error('MangaDex 回應超過大小上限。')
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (delivery) delivery.bytes = size
      if (size > max) throw Error('MangaDex 回應超過大小上限。')
      chunks.push(value)
    }
    return Buffer.concat(chunks, size)
  } finally {
    await reader.cancel().catch(() => {})
  }
}

export class MangaDexNetwork {
  private closed = new AbortController()
  private nextApi = 0
  private nextHome = 0
  private homeReset = 0
  private paused?: SourcePause
  private reports = new Set<Promise<void>>()
  private activeImages = 0
  private waiting: (() => void)[] = []

  constructor(private readonly send: MangaDexFetch = fetch) {}

  async close() {
    this.closed.abort()
    for (const resume of this.waiting.splice(0)) resume()
    await Promise.all(this.reports)
  }

  private available() {
    if (this.closed.signal.aborted) throw Error('MangaDex 已停止連線。')
    if (this.paused && Date.now() < this.paused.until) throw this.paused
  }

  private async response(url: string, accept: string, delivery?: Delivery) {
    this.available()
    const response = await this.send(url, {
      headers: { ...headers, accept }, redirect: 'manual', credentials: 'omit',
      signal: AbortSignal.any([this.closed.signal, AbortSignal.timeout(16_000)]),
    }).catch(() => { throw Object.assign(Error('MangaDex 暫時未能連線，請稍後再試。'), { status: 503 }) })
    if (delivery) delivery.cached = !!response.headers.get('x-cache')?.startsWith('HIT')
    const { status } = response
    const reset = Number(response.headers.get('x-ratelimit-retry-after')) * 1000
    if (url.startsWith(api + '/at-home/') && response.headers.get('x-ratelimit-remaining') === '0' && reset > Date.now()) {
      this.homeReset = Math.max(this.homeReset, reset)
    }
    const denied = response.headers.get('cf-mitigated') === 'challenge' || status === 401 || status === 403
    if (status === 200 && !denied) return response
    const after = response.headers.get('retry-after') || ''
    if (denied || status === 429 || (status === 503 && after)) {
      const retry = /^\d+$/.test(after) ? Date.now() + Number(after) * 1000 : Date.parse(after)
      const until = Math.max(Date.now() + (denied ? 300_000 : 60_000), Number.isFinite(reset) ? reset : 0,
        Number.isFinite(retry) ? retry : 0, this.paused?.until ?? 0)
      this.paused = new SourcePause(denied ? 'MangaDex 暫時拒絕存取，請到原站確認。' : 'MangaDex 請求次數已達上限，請稍後再試。', until)
    }
    if (delivery) await bounded(response, 64 * 1024, delivery).catch(() => {})
    else await response.body?.cancel().catch(() => {})
    this.available()
    if (status === 404) throw Error('MangaDex 找不到這項內容，可能已被移除。')
    throw Object.assign(Error(`MangaDex 暫時未能載入（HTTP ${status}）。`), { status })
  }

  // The documented ceilings are 5/s globally and 40/min for @Home lookups.
  // Reserve slots synchronously and recheck refusals after waiting.
  async json(path: string, params: URLSearchParams) {
    this.available()
    const home = path.startsWith('/at-home/')
    if (path !== '/manga' && path !== '/chapter' &&
      !(home && path.startsWith('/at-home/server/') && mangaDexUuid.test(path.slice('/at-home/server/'.length))) &&
      !(path.startsWith('/manga/') && mangaDexUuid.test(path.slice('/manga/'.length)))) throw Error('MangaDex 接口無效。')
    const now = Date.now()
    const due = Math.max(now, this.nextApi, home ? this.nextHome : 0)
    if (due - now > 10_000) throw new SourcePause('MangaDex 請求繁忙，請稍後再試。', due)
    this.nextApi = due + 260
    if (home) this.nextHome = due + 1550
    if (due > now) await delay(due - now, undefined, { signal: this.closed.signal })
    if (home && this.homeReset > Date.now()) throw new SourcePause('MangaDex 請求次數已達上限，請稍後再試。', this.homeReset)
    const response = await this.response(api + path + '?' + params, 'application/json')
    const body = await bounded(response, 5 * 1024 * 1024)
    if (response.headers.get('content-type')?.split(';')[0] === 'application/json') {
      try {
        const result = JSON.parse(body.toString('utf8'))
        if (result?.result === 'ok') return result
      } catch { /* Do not surface a third-party response body. */ }
    }
    throw Error('MangaDex 回應格式不正確。')
  }

  private async report(data: Delivery) {
    // Only volunteer nodes need reports. Failed reports must not trigger a
    // second download or send any account, browser or reader information.
    try {
      const result = await this.send(reportUrl, {
        method: 'POST', redirect: 'manual', credentials: 'omit',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(data), signal: AbortSignal.timeout(12_000),
      })
      await result.body?.cancel()
    } catch { /* best effort */ }
  }

  async image(url: string): Promise<SourceImage & { width: number; height: number }> {
    this.available()
    if (!validImageUrl(url)) throw Error('MangaDex 圖片來源無效。')
    if (this.waiting.length >= 48) throw Error('MangaDex 圖片載入繁忙，請稍後再試。')
    if (this.activeImages >= 5) await new Promise<void>(resume => this.waiting.push(resume))
    else this.activeImages++
    const started = Date.now()
    const info = { url, success: false, cached: false, bytes: 0, duration: 0 }
    let requested = false
    try {
      this.available()
      requested = true
      const response = await this.response(url, 'image/*', info)
      const body = await bounded(response, 24 * 1024 * 1024, info)
      info.duration = Date.now() - started
      const contentType = response.headers.get('content-type')?.split(';')[0] ?? ''
      const meta = await sharp(body, { limitInputPixels: 80_000_000 }).metadata().catch(() => undefined)
      if (!meta?.width || !meta.height || (meta.pages ?? 1) !== 1 ||
        !/^image\/(?:jpeg|png|webp|gif|avif)$/.test(contentType) || contentType !== 'image/' + (meta.format === 'heif' ? 'avif' : meta.format)) {
        throw Error('MangaDex 圖片格式不正確。')
      }
      info.success = true
      return { body, contentType, width: meta.autoOrient.width, height: meta.autoOrient.height }
    } finally {
      if (requested && new URL(url).hostname.endsWith('.mangadex.network')) {
        info.duration ||= Date.now() - started
        // Keep reporting off the reader's critical path, even when the stats
        // endpoint is slow. Bound outstanding reports and drain on shutdown.
        if (this.reports.size >= 32) await Promise.race(this.reports)
        const report = this.report(info).finally(() => this.reports.delete(report))
        this.reports.add(report)
      }
      const next = this.waiting.shift()
      if (next) next()
      else this.activeImages--
    }
  }
}
