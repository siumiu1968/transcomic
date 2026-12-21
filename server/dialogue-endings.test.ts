import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import { buildOcrHints, type OcrWord } from './ocr.js'
import { matchOcrLinesWithCoverage, renderTranslationDetailed } from './renderer.js'
import { distinctRows } from './story.js'
import { groupAnchorHints, parseAnchoredTranslationOutput } from './translator.js'

const call: OcrWord = {
  text: 'WAIT', confidence: 99, engine: 'rapidocr', line: 'row1', x: 330, y: 100, width: 120, height: 40,
}
const end: OcrWord = {
  text: '?!', confidence: 97, engine: 'rapidocr', line: 'row2', x: 364, y: 137, width: 52, height: 38,
}
function anchors(words: OcrWord[]) {
  return groupAnchorHints(distinctRows(buildOcrHints(words, 1000, 1000)))
}

test('a centred ending stays on its own measured row inside one dialogue request', () => {
  const blocks = anchors([end, call])
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].text, 'WAIT?!')
  assert.deepEqual(blocks[0].rows, [
    { x: 330, y: 100, width: 120, height: 40 },
    { x: 364, y: 137, width: 52, height: 38 },
  ])
  assert.equal(blocks[0].box.height, 75)
  assert.equal(anchors([call, { ...end, text: '！！！' }])[0].text, 'WAIT！！！')
})

test('a standalone reaction never generates a request or joins adjacent and uncertain text', () => {
  assert.deepEqual(anchors([end]), [])
  for (const change of [{ x: 470 }, { y: 158 }, { confidence: 71 }, { height: 84 }, { text: '…' },
    { text: '!' }, { engine: 'tesseract' as const }]) {
    assert.equal(anchors([call, { ...end, ...change }])[0].text, 'WAIT')
  }
  assert.equal(anchors([call, { ...end, x: 366, line: 'other' }, end])[0].text, 'WAIT')
  assert.equal(anchors([{ ...call, text: 'WAIT!' }, end])[0].text, 'WAIT!')
  const adjacent = { ...call, line: 'column2', x: 468, text: 'OVER HERE' }
  assert.deepEqual(anchors([call, end, adjacent]).map(a => a.text), ['OVER HERE', 'WAIT?!'])
  assert.ok(anchors([call, { ...call, x: 336, line: 'overlap' }, end]).every(a => !a.text.includes('?!')))
})

test('a punctuation mask requires matching letters, matching punctuation and a measured row', () => {
  const region = { x: 300, y: 70, width: 200, height: 150, source: 'WAIT?!', lines: [call, end] }
  const match = (r: typeof region) => matchOcrLinesWithCoverage([call, end], r)
  assert.equal(match(region).lines.length, 2)
  assert.equal(match({ ...region, source: 'WAIT!!' }).lines.length, 1)
  assert.equal(match({ ...region, source: 'WAIT??!' }).lines.length, 1)
  assert.equal(match({ ...region, source: 'WAIT' }).lines.length, 1)
  assert.equal(match({ ...region, lines: [call] }).lines.length, 1)
  assert.equal(match({ ...region, source: 'UNRELATED?!' }).lines.length, 0)
  assert.equal(match({ ...region, source: 'WAIT NOW?!' }).complete, false)
  assert.equal(match({ ...region, source: 'WAIT NOW?!' }).lines.length, 1)
})

test('the translated bubble clears both rows while leaving nearby reaction marks intact', async () => {
  const words = [call, end, { ...end, x: 500, line: 'reaction' }]
  const blocks = anchors(words)
  const output = JSON.stringify({ regions: [
    { id: 1, line_ids: [1], source: blocks[0].text, translation: '等等？！', kind: 'speech' },
  ], memory_delta: [], ignored_ocr: [], translation_corrections: [] })
  const result = parseAnchoredTranslationOutput(output, blocks)
  const original = Buffer.from('<svg width="1000" height="1000" xmlns="http://www.w3.org/2000/svg"><rect width="1000" height="1000" fill="white"/><path d="M335 107h110v23H335z M366 146h7v25h-7z M407 146h7v25h-7z M502 146h7v25h-7z"/></svg>')
  const rendered = await renderTranslationDetailed(original, result, words)
  assert.equal(rendered.renderedRegions, 1)
  const pixels = await sharp(rendered.image).grayscale().raw().toBuffer()
  assert.ok(pixels[169 * 1000 + 369] > 225)
  assert.ok(pixels[169 * 1000 + 505] < 35)
})
