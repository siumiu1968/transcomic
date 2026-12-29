import { CatalogueNetwork } from './catalogue-network.js'
import { isMangaDotCover, isMangaDotHtml, isMangaDotJson, isMangaDotPage } from './mangadot-links.js'

export class MangaDotNetwork extends CatalogueNetwork {
  constructor(request: typeof fetch) {
    super(request, 'MangaDot', url => isMangaDotCover(url) || isMangaDotPage(url))
  }

  async json<T>(url: string): Promise<T> {
    if (!isMangaDotJson(url)) throw Error('MangaDot 目錄網址無效。')
    const text = await this.document(url, 'application/json', 12 * 1024 * 1024)
    try {
      const value = JSON.parse(text)
      if (value && typeof value === 'object') return value
    } catch { /* Never expose response text or malformed JSON. */ }
    throw Error('MangaDot 回應格式不正確。')
  }

  async html(url: string): Promise<string> {
    if (!isMangaDotHtml(url)) throw Error('MangaDot 頁面網址無效。')
    const html = await this.document(url, 'text/html', 6 * 1024 * 1024)
    if (/<title\b[^<>]*>\s*(?:just a moment|attention required!|security verification)|\bwindow\._cf_chl_opt\s*=|\/cdn-cgi\/challenge-platform\/[^"'\s]{0,200}\/orchestrate\//i.test(html))
      this.pause('MangaDot 暫時拒絕存取，請到原站確認。', Date.now() + 300_000)
    if (!html.trim()) throw Error('MangaDot 回應為空。')
    return html
  }
}
