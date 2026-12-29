type Page = 'MangaDetailPage' | 'ChapterReaderPage'
type Selection = { [key: string]: Selection | null }
const limit = 6 * 1024 * 1024
const enqueue = 'window.__reactRouterContext.streamController.enqueue('
const invalid = (): never => { throw Error('MangaDot 頁面資料不完整。') }
const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

// React Router emits JSON string literals, possibly in several script tags.
// Read only the initial turbo-stream line, never deferred data or JavaScript.
function firstLine(html: string): unknown[] {
  if (typeof html !== 'string' || html.length > limit || Buffer.byteLength(html) > limit) invalid()
  const scripts = /<script(?=[\s>])/ig
  const chunks: string[] = []
  while (scripts.exec(html)) {
    const start = html.indexOf('>', scripts.lastIndex)
    if (start < 0) break
    const end = html.indexOf('</script>', start + 1)
    if (end < 0) break
    scripts.lastIndex = end + 9
    const body = html.slice(start + 1, end).trim()
    if (!body.startsWith(enqueue)) continue
    if (!body.endsWith(');') || chunks.length >= 256) invalid()
    const literal = body.slice(enqueue.length, -2).trim()
    if (literal[0] !== '"') invalid()
    const chunk: string = JSON.parse(literal)
    const newline = chunk.indexOf('\n')
    if (newline < 0) {
      chunks.push(chunk)
      continue
    }
    chunks.push(chunk.slice(0, newline))
    const table: unknown = JSON.parse(chunks.join(''))
    if (!Array.isArray(table) || table.length > 200_000) return invalid()
    return table
  }
  return invalid()
}

export function mangaDotDocument<T>(html: string, page: Page): T {
  try {
    const table = firstLine(html)
    const route = 'pages/' + page
    const fields: Selection = page === 'MangaDetailPage'
      ? { mangaData: { manga: null, latest_chapter_number: null } }
      : { chapter: { chapter: null, manga: null, images: null, source: null }, isVolume: null, source: null }
    const memo = new Map<number, unknown>()
    const pending = new Set<number>()
    let budget = 100_000

    function unpack(ref: unknown, selection: Selection | null, depth: number): unknown {
      if (--budget < 0 || depth > 48 || typeof ref !== 'number' || !Number.isSafeInteger(ref)) return invalid()
      if (ref === -5) return null
      if (ref === -7 || ref === -1) return undefined
      if (ref < 0 || ref >= table.length || pending.has(ref)) return invalid()
      if (memo.has(ref)) return memo.get(ref)
      const entry = table[ref]
      if (selection && !record(entry)) return invalid()
      if (typeof entry === 'string') return entry.length <= 256 * 1024 ? entry : invalid()
      if (entry === null || typeof entry === 'boolean' || Number.isFinite(entry)) return entry
      pending.add(ref)
      let result: unknown
      if (Array.isArray(entry)) {
        if (entry.length > 1000) return invalid()
        result = entry.map(value => unpack(value, null, depth + 1))
      } else if (record(entry)) {
        const object: Record<string, unknown> = {}
        const seen = new Set<string>()
        for (const encoded of Object.keys(entry)) {
          if (!/^_(?:0|[1-9]\d{0,5})$/.test(encoded)) return invalid()
          const key = table[Number(encoded.slice(1))]
          if (typeof key !== 'string' || !key || key.length > 128 || seen.has(key) ||
              key === '__proto__' || key === 'prototype' || key === 'constructor') return invalid()
          seen.add(key)
          if (selection && !Object.hasOwn(selection, key)) continue
          object[key] = unpack(entry[encoded], selection?.[key] ?? null, depth + 1)
        }
        result = object
      } else return invalid()
      pending.delete(ref)
      memo.set(ref, result)
      return result
    }

    const root = unpack(0, { loaderData: { [route]: fields } }, 0)
    if (!record(root) || !record(root.loaderData)) return invalid()
    const result = root.loaderData[route]
    if (!record(result) || !record(result[page === 'MangaDetailPage' ? 'mangaData' : 'chapter'])) return invalid()
    return result as T
  } catch {
    return invalid()
  }
}
