import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import { config } from './config.js'
import { FreeOpenRouterClient } from './openrouter.js'
import type { OcrHint } from './ocr.js'
import type { TranslationRegion } from './types.js'
import {
  hasUntranslatedEnglish,
  withLanguageRepair,
  buildAuditPrompt,
  buildCompletenessPrompt,
  buildTranslationPrompt,
  findUncoveredDialogueHints,
  mergeTranslationResults,
  MangaTranslator,
  parseTranslationOutput,
  withAuditFallback,
  withCompletenessRepair,
} from './translator.js'

const region: TranslationRegion = {
  id: 1,
  bubble: { x: 100, y: 100, width: 300, height: 300 },
  safe: { x: 130, y: 130, width: 200, height: 80 },
  lines: [{ x: 140, y: 145, width: 180, height: 26 }],
  source: 'I never said he stole it.',
  translation: '我說他偷了。',
  kind: 'speech',
}

test('existing visual audit can correct a semantic error without changing source or erasure geometry', async () => {
  const primary = { regions: [region], memory_delta: [] }
  const audit = parseTranslationOutput(JSON.stringify({
    regions: [],
    translation_corrections: [{ region_id: 1, source: region.source, previous_translation: region.translation, translation: '我從沒說過是他偷的。' }],
  }))

  const result = await withAuditFallback(primary, async () => audit)
  assert.deepEqual(result.regions, [{ ...region, translation: '我從沒說過是他偷的。' }])
  assert.equal(primary.regions[0]?.translation, '我說他偷了。', 'audit must not mutate its input')
})

test('semantic corrections require matching region identity, exact source and previous wording', () => {
  const primary = { regions: [region], memory_delta: [] }
  for (const mismatch of [
    { region_id: 2 },
    { source: 'I said he stole it.' },
    { previous_translation: '另一句對白' },
    { translation: '' },
  ]) {
    const audit = parseTranslationOutput(JSON.stringify({
      regions: [],
      translation_corrections: [{ region_id: 1, source: region.source, previous_translation: region.translation, translation: '我從沒說過是他偷的。', ...mismatch }],
    }))
    assert.deepEqual(mergeTranslationResults(primary, audit), primary)
  }
})

test('unmarked wording changes in a geometry audit do not overwrite the translation', () => {
  const result = mergeTranslationResults({ regions: [region] }, { regions: [{ ...region, translation: '任意重寫' }] })
  assert.equal(result.regions[0]?.translation, region.translation)
})

test('connected bubbles retain distinct text even when they share one outer box', () => {
  const second: TranslationRegion = {
    ...region,
    id: 2,
    safe: { x: 130, y: 250, width: 200, height: 80 },
    lines: [{ x: 140, y: 265, width: 180, height: 26 }],
    source: 'But I know who did.',
    translation: '但我知道是誰做的。',
  }
  const parsed = parseTranslationOutput(JSON.stringify({ regions: [region, second] }))
  assert.deepEqual(parsed.regions.map((item) => item.source), [region.source, second.source])
  assert.equal(mergeTranslationResults({ regions: [region] }, { regions: [second] }).regions.length, 2)
})

test('a broad safe box cannot hide a missing sentence absent from the translated source', async () => {
  const broad = { ...region, safe: { x: 120, y: 120, width: 250, height: 250 } }
  const hint = { text: 'But I know who did.', box: { x: 140, y: 265, width: 180, height: 26 }, confidence: 96 }
  const missing = { ...region, id: 2, source: hint.text, translation: '但我知道是誰做的。', safe: { x: 130, y: 250, width: 200, height: 80 }, lines: [hint.box] }
  assert.deepEqual(findUncoveredDialogueHints([hint], { regions: [broad] }), [hint])
  let repairs = 0
  const repaired = await withCompletenessRepair({ regions: [broad] }, [hint], async (candidates) => {
    repairs += 1
    assert.deepEqual(candidates, [hint])
    return { regions: [missing] }
  })
  assert.equal(repairs, 1)
  assert.deepEqual(repaired.regions.map((item) => item.source), [region.source, hint.text])
})

test('ordinary story dialogue is not excluded merely for mentioning a page, scan or translator', () => {
  const texts = ['We need a translator.', 'Scan the area now!', 'Turn the page.', 'The next chapter of our lives.', 'Join us on Discord.']
  const hints = texts.map((text, index) => ({ text, box: { x: 100, y: 100 + index * 100, width: 280, height: 25 }, confidence: 95 }))
  assert.deepEqual(findUncoveredDialogueHints(hints, { regions: [] }), hints)
  const credits = ['CHAPTER 17', 'TRANSLATOR: Example Team', 'EXAMPLE.ORG']
    .map((text, index) => ({ text, box: { x: 600, y: 100 + index * 100, width: 200, height: 25 }, confidence: 95 }))
  assert.deepEqual(findUncoveredDialogueHints(credits, { regions: [] }), [])
})

test('Japanese and Korean OCR dialogue reaches the completeness gate and requires source coverage', () => {
  const hints = [
    { text: 'ここで待っていて', box: { x: 150, y: 150, width: 160, height: 25 }, confidence: 95 },
    { text: '여기서 기다려', box: { x: 150, y: 600, width: 160, height: 25 }, confidence: 95 },
  ]
  assert.deepEqual(findUncoveredDialogueHints(hints, { regions: [] }), hints)
  const translated = { ...region, source: 'ここで待っていて。', translation: '在這裏等我。' }
  assert.deepEqual(findUncoveredDialogueHints(hints, { regions: [translated] }), [hints[1]])
  assert.deepEqual(findUncoveredDialogueHints(hints, { regions: [region] }), hints)
})

test('all translation passes share faithful written Chinese and confirmed terminology guidance', () => {
  const prompts = [buildTranslationPrompt(), buildAuditPrompt({ regions: [region] }), buildCompletenessPrompt({ regions: [region] }, [])]
  for (const prompt of prompts) {
    assert.match(prompt, /STANDARD WRITTEN TRADITIONAL CHINESE/u)
    assert.match(prompt, /Preserve every meaning/u)
    assert.match(prompt, /confirmed names from seriesMemory/u)
    assert.match(prompt, /Do not imitate the language/u)
  }
  for (const prompt of prompts.slice(0, 2)) assert.match(prompt, /旁白可以冇可見旁白框/u)
  assert.match(prompts[1] ?? '', /previous_translation/u)
})

test('all prompt passes retain OCR evidence without repeating engine metadata', () => {
  const hint: OcrHint = { text: 'Never leave.', box: { x: 10, y: 20, width: 30, height: 40 }, confidence: 97, engine: 'rapidocr', engines: ['rapidocr', 'tesseract'] }
  const original = structuredClone(hint)
  const evidence = JSON.stringify({ text: hint.text, box: hint.box, confidence: hint.confidence })
  const prompts = [buildTranslationPrompt(undefined, [hint]), buildAuditPrompt({ regions: [] }, undefined, [hint]), buildCompletenessPrompt({ regions: [] }, [hint])]
  for (const prompt of prompts) {
    assert.ok(prompt.includes(evidence.slice(1, -1)), 'text, coordinates and confidence must all reach the model')
    assert.doesNotMatch(prompt, /"engines?":/u)
  }
  assert.match(prompts[2]!, /"candidateId":1/u)
  assert.deepEqual(hint, original, 'local completeness checks retain the original OCR provenance')
})

test('translation and audit preserve small image pixels while limiting oversized pages', async (t) => {
  const previous = { translationBackend: config.translationBackend, ocrEngines: config.ocrEngines, maxImageEdge: config.maxImageEdge }
  const apiKey = process.env.OPENROUTER_API_KEY
  config.translationBackend = 'openrouter'
  config.ocrEngines = []
  config.maxImageEdge = 100
  process.env.OPENROUTER_API_KEY = 'offline-fixture'
  t.after(() => {
    Object.assign(config, previous)
    if (apiKey === undefined) delete process.env.OPENROUTER_API_KEY
    else process.env.OPENROUTER_API_KEY = apiKey
  })
  let expected = { width: 40, height: 80 }
  let requests = 0
  t.mock.method(FreeOpenRouterClient.prototype, 'complete', async ({ images }: { images: Buffer[] }) => {
    requests += 1
    for (const image of images) {
      const { width, height } = await sharp(image).metadata()
      assert.deepEqual({ width, height }, expected)
    }
    return JSON.stringify({ regions: [], memory_delta: [], ignored_ocr: [], translation_corrections: [] })
  })
  const translator = new MangaTranslator()
  for (const dimensions of [{ width: 40, height: 80 }, { width: 400, height: 800 }]) {
    expected = dimensions.width === 40 ? dimensions : { width: 50, height: 100 }
    const image = await sharp({ create: { ...dimensions, channels: 3, background: '#fff' } }).webp().toBuffer()
    await translator.translate(image, 'qwen/qwen3.8-27b:free', 'medium')
    await translator.auditTranslation(image, 'qwen/qwen3.8-27b:free', { regions: [] })
  }
  assert.equal(requests, 6, 'both sizes pass through primary, normal audit and standalone audit')
})


test('mixed simplified characters are normalized without altering the original source', () => {
  const result = parseTranslationOutput(JSON.stringify({ regions: [{ ...region, source: '请等我。', translation: '我以为你会請他留下。' }] }))
  assert.equal(result.regions[0]?.source, '请等我。')
  assert.equal(result.regions[0]?.translation, '我以為你會請他留下。')
})


test('mixed-language output gate distinguishes untranslated grammar from retained proper names', () => {
  assert.equal(hasUntranslatedEnglish("我couldn't就這樣放過你。"), true)
  assert.equal(hasUntranslatedEnglish("我can’t答應。"), true)
  assert.equal(hasUntranslatedEnglish('這是Honebami。'), false)
  assert.equal(hasUntranslatedEnglish('我不能就這樣放過你。'), false)
})


test('one language repair changes only failed wording and cannot silently drop or relocate dialogue', async () => {
  const bad = { ...region, translation: "我couldn't放過你。" }
  const good = { ...region, id: 2, translation: '請留下。' }
  const current = { regions: [bad, good] }
  let attempts = 0
  const fixed = await withLanguageRepair(current, async (invalid) => {
    attempts += 1
    assert.deepEqual(invalid, [bad])
    return [{ id: bad.id, translation: '我不能放過你。' }]
  })
  assert.equal(attempts, 1)
  assert.deepEqual(fixed.regions, [{ ...bad, translation: '我不能放過你。' }, good])
  assert.equal(current.regions[0].translation, "我couldn't放過你。")
  for (const invalid of [[], [{id:99,translation:'我不能放過你。'}], [{id:bad.id,translation:bad.translation}]]) {
    await assert.rejects(withLanguageRepair(current, async () => invalid), /未翻譯英文/u)
  }
})
