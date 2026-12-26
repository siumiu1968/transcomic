import { sourceImage, waitForRetry } from './api'

// Leave room on the shared source connection for searches and chapter requests.
const limit = 6
const waiting = new Set<() => void>()
let active = 0

export function queueCover(signal: AbortSignal, load: () => Promise<void>) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted()
    const cancel = () => { waiting.delete(start); reject(signal.reason) }
    const start = () => {
      waiting.delete(start)
      signal.removeEventListener('abort', cancel)
      active++
      void Promise.resolve().then(() => {
        signal.throwIfAborted()
        return load()
      }).then(resolve, reject).finally(() => {
        active--
        waiting.values().next().value?.()
      })
    }
    if (active < limit) start()
    else {
      waiting.add(start)
      signal.addEventListener('abort', cancel, { once: true })
    }
  })
}

export function coverSources(primary?: string, alternate?: string) {
  return [...new Set([sourceImage(primary), sourceImage(alternate)].filter(Boolean))]
}

// The first retry hits the same, usually cached, file. Only then try another
// size. Never guess a different work's cover or a URL outside the image API.
export async function loadCover(sources: string[], signal: AbortSignal, draw: (url: string) => Promise<void>) {
  if (!sources.length) throw new Error('未有封面')
  const delays = [0, 350, 950, 1900, 3800]
  for (const [index, delay] of delays.entries()) {
    signal.throwIfAborted()
    if (delay) await waitForRetry(delay + Math.random() * 120, signal)
    const url = sources[index > 0 ? (index - 1) % sources.length : 0]
    try {
      await queueCover(signal, () => draw(url))
      return
    } catch (error) {
      if (signal.aborted || index === delays.length - 1) throw error
    }
  }
}

export function loadImage(img: HTMLImageElement, src: string, signal: AbortSignal, timeoutMs=15_000) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted()
    const finish = (ok: boolean) => {
      clearTimeout(timeout)
      signal.removeEventListener('abort', fail)
      img.onload = img.onerror = null
      if (ok) resolve()
      else {
        img.removeAttribute('src')
        reject(new Error('圖片暫時無法載入'))
      }
    }
    const fail = () => finish(false)
    const timeout = setTimeout(fail, timeoutMs)
    signal.addEventListener('abort', fail, { once: true })
    img.onload = () => finish(img.naturalWidth > 0)
    img.onerror = fail
    img.src = src
  })
}
