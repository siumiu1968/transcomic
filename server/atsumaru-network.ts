import { CatalogueNetwork } from './catalogue-network.js'
import { isAtsumaruCover, isAtsumaruPage } from './atsumaru-links.js'

type Endpoint = '/collections/manga/documents/search' | '/api/home2/recentlyUpdated' |
  '/api/manga/page' | '/api/manga/allChapters' | '/api/read/chapter'

export class AtsumaruNetwork extends CatalogueNetwork {
  constructor(send: typeof fetch) {
    super(send, 'Atsumaru', url => isAtsumaruCover(url) || isAtsumaruPage(url))
  }

  async json<T>(path: Endpoint, params: Record<string, string>): Promise<T> {
    const url = 'https://atsu.moe' + path + '?' + new URLSearchParams(params)
    const text = await this.document(url, 'application/json', 5 * 1024 * 1024)
    try {
      const value = JSON.parse(text)
      if (value && typeof value === 'object' && !Array.isArray(value)) return value
    } catch { /* Never forward response text to the client. */ }
    throw Error('Atsumaru 回應格式不正確。')
  }
}
