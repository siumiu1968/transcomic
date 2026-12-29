import { setTimeout as delay } from 'node:timers/promises'
import sharp from 'sharp'
import { SourcePause, type SourceImage } from './comix.js'

async function bounded(response: Response, max: number, source: string) {
  const reader = response.body?.getReader()
  if (!reader) throw Error(source + ' 回應為空。')
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    if (Number(response.headers.get('content-length')) > max) throw Error(source + ' 回應超過大小上限。')
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > max) throw Error(source + ' 回應超過大小上限。')
      chunks.push(value)
    }
    return Buffer.concat(chunks, size)
  } finally {
    await reader.cancel().catch(() => {})
  }
}

export abstract class CatalogueNetwork {
  private closed = new AbortController()
  private paused?: SourcePause
  private nextApi = 0
  private activeImages = 0
  private waiting: (() => void)[] = []

  protected constructor(private readonly send: typeof fetch, private readonly source: string,
    private readonly validImage: (url: string) => boolean) {}

  close() {
    this.closed.abort()
    for (const resume of this.waiting.splice(0)) resume()
  }

  private available() {
    if (this.closed.signal.aborted) throw Error(this.source + ' 已停止連線。')
    if (this.paused && this.paused.until > Date.now()) throw this.paused
  }

  pause(message: string, until: number): never {
    if (!this.paused || this.paused.until < until) this.paused = new SourcePause(message, until)
    throw this.paused
  }

  private async get(url: string, accept: string) {
    this.available()
    const response = await this.send(url, {
      method: 'GET', redirect: 'manual', credentials: 'omit',
      headers: { accept, 'user-agent': 'TransComic/1.1 (https://aulama.org/transcomic/)' },
      signal: AbortSignal.any([this.closed.signal, AbortSignal.timeout(16_000)]),
    }).catch(() => { throw Object.assign(Error(this.source + ' 暫時未能連線。'), { status: 503 }) })
    const { status, headers } = response
    const challenge = headers.get('cf-mitigated') === 'challenge'
    if (status === 200 && !challenge) return response
    await response.body?.cancel().catch(() => {})
    const retry = headers.get('retry-after') || ''
    if (challenge || [401, 403, 429].includes(status) || (status === 503 && retry)) {
      const until = /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry)
      const denied = challenge || status === 401 || status === 403
      this.pause(denied ? this.source + ' 暫時拒絕存取，請到原站確認。' : this.source + ' 請求繁忙，請稍後再試。',
        Math.max(Date.now() + (denied ? 300_000 : 60_000), Number.isFinite(until) ? until : 0))
    }
    if (status === 404 || status === 410) throw Object.assign(Error(this.source + ' 找不到這項內容，可能已被移除。'), { status })
    throw Object.assign(Error(this.source + ' 暫時未能載入（HTTP ' + status + '）。'), { status })
  }

  protected async document(url: string, accept: string, max: number) {
    this.available()
    // Reserve a slot synchronously. A refusal during the wait also stops queued requests.
    const now = Date.now()
    const due = Math.max(this.nextApi, now)
    if (due - now > 10_000) throw new SourcePause(this.source + ' 請求繁忙，請稍後再試。', due)
    this.nextApi = due + 520
    if (due > now) await delay(due - now, undefined, { signal: this.closed.signal })
    const response = await this.get(url, accept)
    if (response.headers.get('content-type')?.split(';')[0] === accept) {
      return (await bounded(response, max, this.source)).toString('utf8')
    }
    await response.body?.cancel().catch(() => {})
    throw Error(this.source + ' 回應格式不正確。')
  }

  async image(url: string): Promise<SourceImage> {
    this.available()
    if (!this.validImage(url)) throw Error(this.source + ' 圖片來源無效。')
    if (this.waiting.length >= 48) throw Error(this.source + ' 圖片載入繁忙，請稍後再試。')
    if (this.activeImages >= 4) await new Promise<void>(resolve => this.waiting.push(resolve))
    else this.activeImages++
    try {
      const response = await this.get(url, 'image/*')
      const contentType = response.headers.get('content-type')?.split(';')[0] ?? ''
      if (!/^image\/(?:jpeg|png|webp|avif)$/.test(contentType)) {
        await response.body?.cancel().catch(() => {})
        throw Error(this.source + ' 圖片格式不正確。')
      }
      const body = await bounded(response, 24 * 1024 * 1024, this.source)
      const meta = await sharp(body, { limitInputPixels: 80_000_000 }).metadata().catch(() => undefined)
      if (!meta?.width || !meta.height || (meta.pages ?? 1) !== 1 ||
        contentType !== 'image/' + (meta.format === 'heif' ? 'avif' : meta.format)) throw Error(this.source + ' 圖片格式不正確。')
      // LibraryMedia converts covers (including AVIF) to the reader's WebP cache.
      return { body, contentType }
    } finally {
      const next = this.waiting.shift()
      if (next) next()
      else this.activeImages--
    }
  }
}
