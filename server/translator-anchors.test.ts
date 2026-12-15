import assert from 'node:assert/strict'
import test from 'node:test'
import { parseAnchoredTranslationOutput } from './translator.js'
import type { OcrHint } from './ocr.js'
const hints: OcrHint[] = [
  { text: 'OLD MAN', box: { x: 380, y: 40, width: 115, height: 25 }, confidence: 99 },
  { text: 'GUY...', box: { x: 400, y: 67, width: 80, height: 25 }, confidence: 98 },
  { text: 'WHO IS HE?!', box: { x: 70, y: 40, width: 120, height: 35 }, confidence: 98 },
]
const output = (line_ids: number[]) => JSON.stringify({ regions: [{ id: 1, line_ids, source: 'OLD MAN GUY...', translation: '老伯……', kind: 'speech' }], memory_delta: [], ignored_ocr: [], translation_corrections: [] })
test('OCR anchors retain every measured row and derive contained erasure geometry', () => {
  const result = parseAnchoredTranslationOutput(output([1, 2]), hints)
  assert.deepEqual(result.regions[0].lines, hints.slice(0, 2).map((hint) => hint.box))
  assert.deepEqual(result.regions[0].safe, { x: 378, y: 38, width: 119, height: 56 })
  assert.equal(result.regions[0].source, 'OLD MAN GUY...')
})
test('unknown and disconnected OCR rows cannot erase a page-spanning rectangle', () => {
  for (const ids of [[0], [4], [1, 3], [1, 1.5]]) assert.throws(() => parseAnchoredTranslationOutput(output(ids), hints))
})
test('a text row cannot be assigned to two different translations', () => {
  const raw = JSON.parse(output([1, 2]))
  raw.regions.push({ ...raw.regions[0], id: 2 })
  assert.throws(() => parseAnchoredTranslationOutput(JSON.stringify(raw), hints))
})
test('page-edge OCR retains its visible text without pushing the box outside the page', () => {
  const edge = [{ ...hints[0], box: { x: 0, y: 0, width: 80, height: 25 } }]
  const result = parseAnchoredTranslationOutput(output([1]), edge)
  assert.deepEqual(result.regions[0].lines, [edge[0].box])
  assert.equal(result.regions[0].safe.x, 0)
  assert.equal(result.regions[0].bubble.x, 0)
})

test('anchor shortlist removes artwork noise and redundant word boxes without discarding clear dialogue', async () => {
  const { reliableAnchorHints } = await import('./translator.js')
  const dialogue = { ...hints[0], engine: 'rapidocr' as const }
  const duplicate = { ...dialogue, engine: 'tesseract' as const, text: 'MAN', box: { x: 425, y: 45, width: 55, height: 15 } }
  const noise = { ...hints[2], text: 'VE', confidence: 79, engine: 'tesseract' as const }
  const sfx = { ...hints[2], text: 'WEEZ...', confidence: 99, engine: 'rapidocr' as const }
  assert.deepEqual(reliableAnchorHints([dialogue, duplicate, noise, sfx]), [dialogue])
})

test('adjacent columns remain separate OCR groups and each group retains individual erasure rows', async () => {
  const { groupAnchorHints } = await import('./translator.js')
  const groups = groupAnchorHints(hints)
  assert.equal(groups.length, 2)
  assert.equal(groups[0].text, 'OLD MAN GUY...')
  assert.deepEqual(groups[0].rows, hints.slice(0, 2).map((hint) => hint.box))
  const result = parseAnchoredTranslationOutput(output([1]), groups)
  assert.deepEqual(result.regions[0].lines, groups[0].rows)
  assert.equal(result.regions[0].safe.width, 119)
})

test('ensemble completeness ignores weak standalone Tesseract artwork but keeps detector and strong Tesseract dialogue', async () => {
  const { findUncoveredDialogueHints } = await import('./translator.js')
  const detector = { ...hints[0], engine: 'rapidocr' as const }
  const noise = { ...hints[2], text: 'Wily AN', confidence: 65, engine: 'tesseract' as const }
  const clear = { ...hints[2], text: 'WHO IS HE?!', confidence: 96, engine: 'tesseract' as const }
  assert.deepEqual(findUncoveredDialogueHints([detector, noise, clear], { regions: [] }), [detector, clear])
  assert.deepEqual(findUncoveredDialogueHints([noise], { regions: [] }), [noise], 'Tesseract-only installations retain the existing sensitivity')
})


test('repeated animal speech retains every OCR row rather than partial erasure anchors', async () => {
  const { groupAnchorHints, reliableAnchorHints } = await import('./translator.js')
  const rows = ['HOO!!', 'HOO-HOO,', 'HOO HOO!'].map((text, i) => ({ text, box: { x: 50, y: 370 + i * 30, width: 140, height: 35 }, confidence: 99, engine: 'rapidocr' as const }))
  const groups = groupAnchorHints(reliableAnchorHints(rows))
  assert.equal(groups.length, 1)
  assert.equal(groups[0].rows?.length, 3)
  assert.equal(groups[0].text, 'HOO!! HOO-HOO, HOO HOO!')
})


test('ignored anchor IDs map to the matching missing candidate rather than a different ID space', () => {
  const raw = JSON.stringify({ regions: [], memory_delta: [], translation_corrections: [], ignored_ocr: [3] })
  const parsed = parseAnchoredTranslationOutput(raw, hints, [hints[2], hints[0]])
  assert.deepEqual(parsed.ignored_ocr, [1])
  assert.equal(parseAnchoredTranslationOutput(raw, hints).ignored_ocr, undefined)
})


test('slightly staggered dialogue baselines retain manga reading order', async () => {
  const { groupAnchorHints } = await import('./translator.js')
  const rows = [
    { text: '...remain a secret.', box: { x: 100, y: 95, width: 160, height: 80 }, confidence: 99 },
    { text: 'Her destination must...', box: { x: 500, y: 100, width: 160, height: 80 }, confidence: 99 },
    { text: 'A different panel.', box: { x: 700, y: 350, width: 160, height: 60 }, confidence: 99 },
  ]
  assert.deepEqual(groupAnchorHints(rows).map(({text})=>text), ['Her destination must...', '...remain a secret.', 'A different panel.'])
})
