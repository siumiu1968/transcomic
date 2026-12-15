import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import { balanceTranslationLines, matchOcrLinesWithCoverage, normalizeDisplayText, renderTranslationDetailed } from './renderer.js'
import type { OcrWord } from './ocr.js'
import type { TranslationRegion } from './types.js'

const sourceWord = (text: string, x: number, y: number, width = 40, height = 20): OcrWord => ({
  text, x, y, width, height, confidence: 98, line: `synthetic:${x}:${y}`,
})

async function pixel(image: Buffer, left: number, top: number): Promise<number[]> {
  return [...await sharp(image).extract({ left, top, width: 1, height: 1 }).removeAlpha().raw().toBuffer()]
}

const spacedRegion: TranslationRegion = {
  id: 1,
  bubble: { x: 200, y: 150, width: 400, height: 600 },
  safe: { x: 275, y: 225, width: 150, height: 400 },
  lines: [
    { x: 300, y: 250, width: 100, height: 50 },
    { x: 300, y: 500, width: 100, height: 50 },
  ],
  source: 'HELLO WORLD', translation: '你好世界', kind: 'speech',
}

const spacedWords = [sourceWord('HELLO', 120, 100), sourceWord('WORLD', 120, 200)]
const spacedSource = Buffer.from('<svg width="400" height="400" xmlns="http://www.w3.org/2000/svg"><rect width="400" height="400" fill="#fff"/><rect x="120" y="100" width="40" height="20" fill="#111"/><rect x="120" y="200" width="40" height="20" fill="#111"/></svg>')

test('Chinese display text preserves Latin word spacing and explicit dialogue breaks', () => {
  assert.equal(normalizeDisplayText('去 New York 揾 John Smith 。\n 唔好遲到 ！'), '去New York揾John Smith。\n唔好遲到！')
  assert.equal(normalizeDisplayText('Hello brave world'), 'Hello brave world')
  assert.equal(normalizeDisplayText('事情會變得 ... 很糟糕。 呼、呼 !!'), '事情會變得……很糟糕。呼、呼！！')
})

test('single CJK glyph OCR can verify a vertical dialogue column', () => {
  const match = matchOcrLinesWithCoverage([
    sourceWord('猫', 120, 100, 20), sourceWord('犬', 120, 130, 20), sourceWord('鳥', 120, 160, 20),
  ], { x: 100, y: 80, width: 60, height: 130, source: '猫犬鳥' })
  assert.equal(match.coverage, 1)
  assert.equal(match.complete, true)
  assert.equal(match.cleanupComplete, true)
  assert.equal(match.lines.length, 3)
})

test('all model-backed source rows are cleaned even when their vertical gap is large', async () => {
  const rendered = await renderTranslationDetailed(spacedSource, { regions: [spacedRegion] }, spacedWords)
  assert.equal(rendered.renderedRegions, 1)
  assert.deepEqual(rendered.skippedRegionIds, [])
  assert.ok((await pixel(rendered.image, 124, 104))[0] > 235)
  assert.ok((await pixel(rendered.image, 124, 204))[0] > 235, 'The second source row must not survive a successful render')
})

test('disjoint source rows without model support are not marked as complete cleanup', () => {
  const match = matchOcrLinesWithCoverage(spacedWords, {
    x: 80, y: 60, width: 160, height: 240,
    source: 'HELLO WORLD',
  })
  assert.equal(match.coverage, 1)
  assert.equal(match.complete, true)
  assert.equal(match.cleanupComplete, false)
  assert.equal(match.lines.length, 1)
  assert.equal(match.allLines?.length, 2)
})

test('normal cleanup does not erase artwork immediately outside the bubble boundary', async () => {
  const source = Buffer.from('<svg width="400" height="400" xmlns="http://www.w3.org/2000/svg"><rect width="400" height="400" fill="#fff"/><rect x="102" y="110" width="40" height="20" fill="#111"/><rect x="98" y="118" width="2" height="3" fill="#111"/></svg>')
  const rendered = await renderTranslationDetailed(source, { regions: [{
    id: 2,
    bubble: { x: 250, y: 200, width: 350, height: 250 },
    safe: { x: 250, y: 250, width: 175, height: 125 },
    lines: [{ x: 255, y: 275, width: 100, height: 50 }],
    source: 'HELLO', translation: '好', kind: 'speech',
  }] }, [sourceWord('HELLO', 102, 110)])
  assert.equal(rendered.renderedRegions, 1)
  assert.ok((await pixel(rendered.image, 98, 119))[0] < 100, 'Cleanup padding must stay inside the bubble')
  assert.ok((await pixel(rendered.image, 106, 113))[0] > 220)
})

test('cleanup preserves a light gray bubble instead of leaving a white rectangle', async () => {
  const source = Buffer.from('<svg width="400" height="400" xmlns="http://www.w3.org/2000/svg"><rect width="400" height="400" fill="#dcdcdc"/><rect x="120" y="110" width="40" height="20" fill="#111"/></svg>')
  const rendered = await renderTranslationDetailed(source, { regions: [{
    id: 3,
    bubble: { x: 200, y: 150, width: 400, height: 300 },
    safe: { x: 275, y: 225, width: 225, height: 175 },
    lines: [{ x: 300, y: 275, width: 100, height: 50 }],
    source: 'HELLO', translation: '好', kind: 'speech',
  }] }, [sourceWord('HELLO', 120, 110)])
  assert.equal(rendered.renderedRegions, 1)
  const cleaned = await pixel(rendered.image, 123, 113)
  assert.ok(cleaned.every((channel) => channel >= 212 && channel <= 228), `Expected the original gray paper tone, got ${cleaned}`)
})

test('invalid region geometry is skipped without crashing the whole page', async () => {
  const rendered = await renderTranslationDetailed(spacedSource, { regions: [{
    ...spacedRegion,
    bubble: { ...spacedRegion.bubble, x: Number.NaN },
  }] }, spacedWords)
  assert.equal(rendered.expectedRegions, 1)
  assert.equal(rendered.renderedRegions, 0)
  assert.deepEqual(rendered.skippedRegionIds, [1])
})

test('text that cannot fit is skipped without erasing its source first', async () => {
  const rendered = await renderTranslationDetailed(spacedSource, { regions: [{
    ...spacedRegion,
    source: 'HELLO',
    lines: [spacedRegion.lines![0]],
    translation: '呢一段內容太長，唔可以為咗塞入對話泡而截斷或者覆蓋畫面。'.repeat(25),
  }] }, [spacedWords[0]])
  assert.equal(rendered.renderedRegions, 0)
  assert.deepEqual(rendered.skippedRegionIds, [1])
  assert.ok((await pixel(rendered.image, 124, 104))[0] < 50)
})

test('oversized OCR around an oval bubble preserves its contour and surrounding artwork', async () => {
  // The dimensions mirror an observed line box that included both sides of a
  // curved bubble. The page and glyph shapes themselves are synthetic.
  const source = Buffer.from('<svg width="784" height="1145" xmlns="http://www.w3.org/2000/svg"><rect width="784" height="1145" fill="#888"/><ellipse cx="405" cy="805" rx="80" ry="74" fill="#fff" stroke="#111" stroke-width="4"/><circle cx="348" cy="809" r="3" fill="#111"/><circle cx="362" cy="809" r="3" fill="#111"/><circle cx="376" cy="809" r="3" fill="#111"/><rect x="390" y="785" width="15" height="27" fill="#111"/><rect x="414" y="785" width="15" height="27" fill="#111"/><rect x="438" y="785" width="15" height="27" fill="#111"/></svg>')
  const rendered = await renderTranslationDetailed(source, { regions: [{
    id: 8,
    bubble: { x: 399, y: 611, width: 249, height: 153 },
    safe: { x: 417, y: 672, width: 188, height: 51 },
    lines: [{ x: 417, y: 672, width: 188, height: 51 }],
    source: '...GOD.', translation: '……神。', kind: 'speech',
  }] }, [sourceWord('...GOD.', 327, 770, 147, 58)])
  assert.equal(rendered.renderedRegions, 1)
  assert.ok((await pixel(rendered.image, 325, 805))[0] < 80, 'The left bubble contour must survive')
  assert.ok((await pixel(rendered.image, 485, 805))[0] < 80, 'The right bubble contour must survive')
  assert.ok((await pixel(rendered.image, 315, 790))[0] < 160, 'No white plate may protrude into the surrounding artwork')
})

test('dropping an oversized OCR row cannot turn partial source cleanup into success', async () => {
  const source = Buffer.from('<svg width="400" height="400" xmlns="http://www.w3.org/2000/svg"><rect width="400" height="400" fill="#fff"/><rect x="120" y="100" width="40" height="50" fill="#111"/><rect x="120" y="160" width="40" height="20" fill="#111"/></svg>')
  const rendered = await renderTranslationDetailed(source, { regions: [{
    id: 10,
    bubble: { x: 200, y: 150, width: 400, height: 400 },
    safe: { x: 275, y: 250, width: 225, height: 175 },
    lines: [{ x: 300, y: 250, width: 100, height: 50 }, { x: 300, y: 400, width: 100, height: 25 }],
    source: 'HELLO WORLD', translation: '你好世界', kind: 'speech',
  }] }, [sourceWord('HELLO', 120, 100, 40, 50), sourceWord('WORLD', 120, 160)])
  assert.equal(rendered.renderedRegions, 0)
  assert.deepEqual(rendered.skippedRegionIds, [10])
  assert.ok((await pixel(rendered.image, 124, 104))[0] < 50)
  assert.ok((await pixel(rendered.image, 124, 164))[0] < 50)
})

test('tight OCR-anchored text can use a verified white plate without erasing nearby artwork', async () => {
  const source = Buffer.from('<svg width="1000" height="1000" xmlns="http://www.w3.org/2000/svg"><rect width="1000" height="1000" fill="#fff"/><rect x="205" y="205" width="75" height="12" fill="#111"/><rect x="205" y="235" width="75" height="12" fill="#111"/><path d="M188 175 L188 275" stroke="#111" stroke-width="4"/></svg>')
  const words = [sourceWord('HELLO', 200, 200, 90, 20), sourceWord('WORLD', 200, 230, 90, 20)]
  const region: TranslationRegion = {
    id: 20, bubble: { x: 190, y: 190, width: 110, height: 70 },
    safe: { x: 198, y: 198, width: 94, height: 54 },
    lines: [{ x: 200, y: 200, width: 90, height: 20 }, { x: 200, y: 230, width: 90, height: 20 }],
    source: 'HELLO WORLD', translation: '你好', kind: 'speech',
  }
  const result = await renderTranslationDetailed(source, { regions: [region] }, words)
  assert.equal(result.renderedRegions, 1)
  assert.deepEqual(result.skippedRegionIds, [])
  assert.ok((await pixel(result.image, 210, 208))[0] > 230, 'Original ink was removed')
  assert.ok((await pixel(result.image, 188, 208))[0] < 80, 'Nearby contour is unchanged')
})


test('paired ellipses and closing punctuation stay together with the preceding text', () => {
  for (const width of [48, 72, 108, 140]) {
    const lines = balanceTranslationLines('他究竟是誰……？！真的嗎？！', width, 24)
    assert.equal(lines.join(''), '他究竟是誰……？！真的嗎？！')
    assert.ok(lines.every((line) => !/^[，。！？、：；）》」』】…]/u.test(line)), JSON.stringify(lines))
  }
})


test('duplicate ensemble detections cannot consume the erasure coverage of a repeated later row', () => {
  const rows = [0, 1, 2].map((i) => ({ ...sourceWord('HOO', 100, 100 + i * 30, 60, 20), engine: 'rapidocr' as const }))
  const duplicate = { ...rows[0], line: 'tesseract:1', engine: 'tesseract' as const, y: 101 }
  const region = { x: 80, y: 80, width: 100, height: 130, source: 'HOO HOO HOO', lines: rows.map(({x,y,width,height})=>({x,y,width,height})) }
  const match = matchOcrLinesWithCoverage([rows[0], duplicate, rows[1], rows[2]], region)
  assert.equal(match.complete, true)
  assert.equal(match.lines.length, 3)
  assert.equal(match.lines.at(-1)?.y, 160)
})
