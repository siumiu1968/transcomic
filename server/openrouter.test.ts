import assert from 'node:assert/strict'
import test from 'node:test'
import { assertTranslationModelForBackend, config, defaultFreeModel, getTranslationStatus, isFreeOpenRouterModel } from './config.js'
import { FreeOpenRouterClient, FreeOpenRouterError } from './openrouter.js'
import { parseOpenRouterTranslationOutput, responseSchema, withAuditFallback, withCompletenessRepair } from './translator.js'

const output = { regions: [], memory_delta: [], ignored_ocr: [], translation_corrections: [] }
const input = {
  model: defaultFreeModel,
  images: [Buffer.from('synthetic-image')],
  prompt: 'Private fixture prompt; do not echo in errors.',
  effort: 'high' as const,
  schema: { type: 'object', required: Object.keys(output), properties: Object.fromEntries(Object.keys(output).map((key) => [key, { type: 'array' }])), additionalProperties: false },
}
const fixtureKey = 'fixture-key-not-a-credential'
const model = () => ({
  id: defaultFreeModel,
  pricing: { prompt: '0', completion: '0' },
  architecture: { input_modalities: ['text', 'image'] },
  supported_parameters: ['structured_outputs', 'reasoning'],
  reasoning: { supported_efforts: ['low', 'medium', 'xhigh'] },
})
const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const completion = (content = JSON.stringify(output), finishReason = 'stop') => reply({ choices: [{ finish_reason: finishReason, message: { content } }], usage: { cost: 0 } })

function mockHttp(responses: Response[]) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const fetcher: typeof fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    const response = responses.shift()
    assert.ok(response, 'unexpected extra HTTP call')
    return response
  }
  return { calls, fetcher }
}

test('free vision request pins one model, sends images and schema, and forbids all chargeable routing', async () => {
  const http = mockHttp([reply({ data: [model()] }), completion()])
  const client = new FreeOpenRouterClient({ apiKey: fixtureKey, fetch: http.fetcher })
  assert.deepEqual(JSON.parse(await client.complete(input)), output)
  assert.deepEqual(http.calls.map((call) => call.url), ['https://openrouter.ai/api/v1/models', 'https://openrouter.ai/api/v1/chat/completions'])
  assert.equal(http.calls[0]?.init.headers, undefined, 'public pricing lookup must not receive credentials')
  const request = http.calls[1]?.init
  assert.equal(request?.redirect, 'error')
  assert.equal(new Headers(request?.headers).get('Authorization'), `Bearer ${fixtureKey}`)
  const body = JSON.parse(String(request?.body))
  assert.equal(body.model, defaultFreeModel)
  assert.equal(body.models, undefined, 'no alternative model list')
  assert.deepEqual(body.provider, { require_parameters: true, allow_fallbacks: false, max_price: { prompt: 0, completion: 0, request: 0, image: 0 } })
  assert.deepEqual(body.response_format, { type: 'json_schema', json_schema: { name: 'manga_translation', strict: true, schema: input.schema } })
  assert.equal(body.messages[0].content[0].text, input.prompt)
  assert.equal(body.messages[0].content[1].image_url.url, `data:image/webp;base64,${input.images[0]?.toString('base64')}`)
  assert.deepEqual(body.reasoning, { effort: 'medium', exclude: true }, 'unsupported high effort uses an explicitly supported lower level')
})

test('missing key and paid model names are rejected before any network request', async () => {
  const http = mockHttp([])
  await assert.rejects(new FreeOpenRouterClient({ fetch: http.fetcher }).complete(input), /未設定 OpenRouter API key/u)
  await assert.rejects(new FreeOpenRouterClient({ apiKey: fixtureKey, fetch: http.fetcher }).complete({ ...input, model: 'qwen/qwen3.8-27b' }), /只允許/u)
  assert.equal(http.calls.length, 0)
})

test('zero token prices do not permit a nonzero image, request, cache or tier price', async () => {
  for (const price of [
    { prompt: '0.001' }, { completion: '0.001' }, { image: '0.01' }, { request: '1' },
    { input_cache_read: '0.001' }, { overrides: [{ min_prompt_tokens: 1000, prompt: '0.001' }] },
    { prompt: '' }, { completion: null },
  ]) {
    const info = model()
    const http = mockHttp([reply({ data: [{ ...info, pricing: { ...info.pricing, ...price } }] })])
    await assert.rejects(new FreeOpenRouterClient({ apiKey: fixtureKey, fetch: http.fetcher }).complete(input), /未能確認模型目前完全免費/u)
    assert.equal(http.calls.length, 1, 'unsafe pricing must prevent generation')
  }
})

test('unlisted models and models without vision cannot receive images', async () => {
  for (const data of [[], [{ ...model(), architecture: { input_modalities: ['text'] } }]]) {
    const http = mockHttp([reply({ data })])
    await assert.rejects(new FreeOpenRouterClient({ apiKey: fixtureKey, fetch: http.fetcher }).complete(input), /未能確認|未支援/u)
    assert.equal(http.calls.length, 1)
  }
})

test('rate limits return a clear error without retries, fallback, prompts or provider secrets', async () => {
  const http = mockHttp([reply({ data: [model()] }), reply({ error: { message: `${fixtureKey} ${input.prompt}`, code: 429 } }, 429)])
  await assert.rejects(new FreeOpenRouterClient({ apiKey: fixtureKey, fetch: http.fetcher }).complete(input), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /額度或請求頻率已達上限/u)
    assert.doesNotMatch(error.message, /fixture-key|Private fixture/u)
    return true
  })
  assert.equal(http.calls.length, 2)
})

test('429 cooldown honours Retry-After and makes subsequent chapter calls fail without HTTP requests', async () => {
  let now = 0
  const limited = new Response('{}', { status: 429, headers: { 'Retry-After': '120' } })
  const http = mockHttp([reply({ data: [model()] }), limited, completion()])
  const client = new FreeOpenRouterClient({ apiKey: fixtureKey, fetch: http.fetcher, now: () => now })
  await assert.rejects(client.complete(input), /額度或請求頻率/u)
  now = 119000
  await assert.rejects(client.complete(input), /額度或請求頻率/u)
  assert.equal(http.calls.length, 2)
  now = 120000
  await client.complete(input)
  assert.equal(http.calls.length, 3)
})

test('429 without Retry-After defaults to sixty seconds and HTTP-date Retry-After is respected', async () => {
  for (const retryAfter of [undefined, new Date(90000).toUTCString()]) {
    let now = 0
    const http = mockHttp([reply({ data: [model()] }), new Response('{}', { status: 429, headers: retryAfter ? { 'Retry-After': retryAfter } : undefined }), completion()])
    const client = new FreeOpenRouterClient({ apiKey: fixtureKey, fetch: http.fetcher, now: () => now })
    await assert.rejects(client.complete(input), /額度或請求頻率/u)
    now = retryAfter ? 89999 : 59999
    await assert.rejects(client.complete(input), /額度或請求頻率/u)
    assert.equal(http.calls.length, 2)
    now += 1
    await client.complete(input)
    assert.equal(http.calls.length, 3)
  }
})

test('401 and 403 disable further requests from the same client until it is recreated', async () => {
  for (const status of [401, 403]) {
    let now = 0
    const http = mockHttp([reply({ data: [model()] }), reply({ error: { message: fixtureKey } }, status)])
    const client = new FreeOpenRouterClient({ apiKey: fixtureKey, fetch: http.fetcher, now: () => now })
    await assert.rejects(client.complete(input), /API key 無效或未獲授權/u)
    now = 86400_000
    await assert.rejects(client.complete(input), /API key 無效或未獲授權/u)
    assert.equal(http.calls.length, 2)
  }
})

test('upstream errors carried by HTTP 200 stay sanitized and do not trigger fallback', async () => {
  const http = mockHttp([reply({ data: [model()] }), reply({ error: { code: 402, message: fixtureKey } })])
  await assert.rejects(new FreeOpenRouterClient({ apiKey: fixtureKey, fetch: http.fetcher }).complete(input), /拒絕免費請求/u)
  assert.equal(http.calls.length, 2)
})

test('body timeouts and broken connections are distinguished from malformed response JSON', async () => {
  const cases = [
    { error: new DOMException(fixtureKey, 'AbortError'), expected: /連線失敗或逾時/u },
    { error: new DOMException(fixtureKey, 'TimeoutError'), expected: /連線失敗或逾時/u },
    { error: new TypeError(`terminated ${fixtureKey}`), expected: /連線失敗或逾時/u },
    { error: null, expected: /回傳格式無效/u },
  ]
  for (const { error, expected } of cases) {
    const response = error ? completion() : new Response(`invalid JSON ${fixtureKey}`, { status: 200 })
    if (error) response.json = async () => { throw error }
    const http = mockHttp([reply({ data: [model()] }), response])
    await assert.rejects(new FreeOpenRouterClient({ apiKey: fixtureKey, fetch: http.fetcher }).complete(input), (failure: unknown) => {
      assert.ok(failure instanceof FreeOpenRouterError)
      assert.match(failure.message, expected)
      assert.doesNotMatch(failure.message, /fixture-key|terminated|invalid JSON/u)
      return true
    })
    assert.equal(http.calls.length, 2, 'body errors must not trigger a retry or fallback')
  }
})

test('truncated, invalid JSON, missing fields and nonzero cost never become empty successful translations', async () => {
  const cases = [
    { response: completion(JSON.stringify(output), 'length'), expected: /被截斷/u },
    { response: completion(`not JSON ${fixtureKey}`), expected: /有效 JSON/u },
    { response: completion('{"regions":[]}'), expected: /結構不完整/u },
    { response: completion('[]'), expected: /結構不完整/u },
    { response: reply({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(output) } }], usage: { cost: 0.01 } }), expected: /非零或無效費用/u },
  ]
  for (const item of cases) {
    const http = mockHttp([reply({ data: [model()] }), item.response])
    await assert.rejects(new FreeOpenRouterClient({ apiKey: fixtureKey, fetch: http.fetcher }).complete(input), item.expected)
    assert.equal(http.calls.length, 2)
  }
})

test('fenced JSON is normalized without admitting prose or model reasoning as translation', async () => {
  const http = mockHttp([reply({ data: [model()] }), completion(`\`\`\`json\n${JSON.stringify(output)}\n\`\`\``)])
  assert.deepEqual(JSON.parse(await new FreeOpenRouterClient({ apiKey: fixtureKey, fetch: http.fetcher }).complete(input)), output)
})

test('nested translation schema rejects malformed regions, boxes and memory before normalization can silently discard them', async () => {
  const box = { x: 100, y: 100, width: 200, height: 100 }
  const region = { id: 1, bubble: box, safe: { x: 110, y: 110, width: 180, height: 80 }, lines: [{ x: 120, y: 120, width: 150, height: 30 }], source: 'Please wait.', translation: '請等一下。', kind: 'speech' }
  const invalidOutputs = [
    { ...output, regions: [{ source: region.source, translation: region.translation }] },
    { ...output, regions: [null] },
    { ...output, regions: [{ ...region, bubble: { ...box, width: '200' } }] },
    { ...output, regions: [{ ...region, safe: { ...box, x: -1 } }] },
    { ...output, regions: [{ ...region, lines: [] }] },
    { ...output, regions: [{ ...region, lines: [{ ...box, height: 0 }] }] },
    { ...output, regions: [{ ...region, kind: 'unknown' }] },
    { ...output, regions: [{ ...region, translation: '' }] },
    { ...output, regions: [{ ...region, source: 'a'.repeat(501) }] },
    { ...output, regions: [{ ...region, id: 1.5 }] },
    { ...output, memory_delta: [{ category: 'character', source: 'name' }] },
    { ...output, ignored_ocr: [33] },
    { ...output, translation_corrections: [{ region_id: 1, source: 'Wait.' }] },
    { ...output, extra: 'unexpected model output' },
  ]
  for (const value of invalidOutputs) {
    const http = mockHttp([reply({ data: [model()] }), completion(JSON.stringify(value))])
    await assert.rejects(new FreeOpenRouterClient({ apiKey: fixtureKey, fetch: http.fetcher }).complete({ ...input, schema: responseSchema }), (error: unknown) => {
      assert.ok(error instanceof FreeOpenRouterError)
      assert.match(error.message, /結構不完整/u)
      assert.doesNotMatch(error.message, /Please wait|fixture-key|unexpected model output/u)
      return true
    })
    assert.equal(http.calls.length, 2, 'schema failure must not trigger retries or fallback')
  }
  for (const value of [output, { ...output, regions: [region] }]) {
    const http = mockHttp([reply({ data: [model()] }), completion(JSON.stringify(value))])
    assert.deepEqual(JSON.parse(await new FreeOpenRouterClient({ apiKey: fixtureKey, fetch: http.fetcher }).complete({ ...input, schema: responseSchema })), value)
  }
})

test('cached public metadata avoids repeated lookup and expired pricing must be checked again', async () => {
  let now = 0
  const http = mockHttp([
    reply({ data: [model()] }), completion(), completion(),
    reply({ data: [{ ...model(), pricing: { prompt: '0.01', completion: '0.01' } }] }),
  ])
  const client = new FreeOpenRouterClient({ apiKey: fixtureKey, fetch: http.fetcher, now: () => now })
  await client.complete(input)
  await client.complete(input)
  assert.equal(http.calls.length, 3)
  now = 300001
  await assert.rejects(client.complete(input), /未能確認模型目前完全免費/u)
  assert.equal(http.calls.length, 4)
})

test('schema-valid nonempty regions rejected by geometry normalization cannot become a successful blank page', async () => {
  const box = { x: 100, y: 100, width: 200, height: 100 }
  const invalidGeometry = { ...output, regions: [{
    id: 1, bubble: box, safe: box,
    lines: [{ x: 120, y: 120, width: 150, height: 40 }],
    source: 'Please wait.', translation: '請等一下。', kind: 'speech',
  }] }
  const http = mockHttp([reply({ data: [model()] }), completion(JSON.stringify(invalidGeometry))])
  const value = await new FreeOpenRouterClient({ apiKey: fixtureKey, fetch: http.fetcher }).complete({ ...input, schema: responseSchema })
  const parse = async () => parseOpenRouterTranslationOutput(value)
  await assert.rejects(parse(), (error: unknown) => error instanceof FreeOpenRouterError && /文字範圍無效/u.test(error.message))
  await assert.rejects(withAuditFallback({ regions: [] }, parse), /文字範圍無效/u)
  assert.deepEqual(parseOpenRouterTranslationOutput(JSON.stringify(output)), { regions: [], memory_delta: [] }, 'a genuinely empty source page remains valid')
  const validRegion = { ...invalidGeometry.regions[0], id: 2, safe: { x: 110, y: 110, width: 180, height: 80 } }
  assert.equal(parseOpenRouterTranslationOutput(JSON.stringify({ ...output, regions: [validRegion] })).regions.length, 1)
  assert.throws(() => parseOpenRouterTranslationOutput(JSON.stringify({ ...output, regions: [validRegion, ...invalidGeometry.regions] })), /文字範圍無效/u, 'a partially invalid page must not silently lose dialogue')
  assert.equal(http.calls.length, 2)
})

test('explicit free router remains price guarded and is never an automatic replacement', async () => {
  const http = mockHttp([reply({ data: [{ ...model(), id: 'openrouter/free' }] }), completion()])
  await new FreeOpenRouterClient({ apiKey: fixtureKey, fetch: http.fetcher }).complete({ ...input, model: 'openrouter/free' })
  assert.equal(JSON.parse(String(http.calls[1]?.init.body)).model, 'openrouter/free')
  assert.equal(isFreeOpenRouterModel('qwen/qwen3.8-27b:free:online'), false)
  assert.equal(isFreeOpenRouterModel('openrouter/auto'), false)
  assert.throws(() => assertTranslationModelForBackend('gpt-5.6-luna', 'openrouter'), /後端設定不符/u)
  assert.throws(() => assertTranslationModelForBackend(defaultFreeModel, 'codex-cli'), /後端設定不符/u)
  assert.equal(assertTranslationModelForBackend('gpt-5.6-luna', 'openai'), 'gpt-5.6-luna')
})

test('translation status reports configuration without exposing keys or contacting providers', () => {
  const settings = { ...config, translationBackend: 'openrouter' as const, modelFast: defaultFreeModel, modelBalanced: defaultFreeModel, modelQuality: defaultFreeModel }
  assert.deepEqual(getTranslationStatus(settings, {}), { provider: 'openrouter', model: defaultFreeModel, freeOnly: true, configured: false, message: '未設定 OpenRouter API key；請由管理員設定免費翻譯服務' })
  assert.equal(getTranslationStatus(settings,{TRANSCOMIC_VISION_SOCKET:'/private/vision.sock'}).configured,true)
  assert.equal(getTranslationStatus(settings,{TRANSCOMIC_VISION_SOCKET:'relative.sock'}).configured,false)
  const ready = getTranslationStatus(settings, { OPENROUTER_API_KEY: fixtureKey })
  assert.equal(ready.configured, true)
  assert.doesNotMatch(JSON.stringify(ready), /fixture-key|API_KEY/u)
  assert.equal(getTranslationStatus({ ...settings, modelQuality: 'gpt-5.6-luna' }, { OPENROUTER_API_KEY: fixtureKey }).configured, false)
})

test('free-provider failures during audit or repair remain visible instead of masquerading as success or missing text', async () => {
  const failure = new FreeOpenRouterError('免費翻譯額度或請求頻率已達上限，請稍後重試')
  await assert.rejects(withAuditFallback({ regions: [] }, async () => { throw failure }), (error) => error === failure)
  await assert.rejects(withCompletenessRepair({ regions: [] }, [{
    text: 'Please wait for me.', box: { x: 100, y: 100, width: 250, height: 40 }, confidence: 95,
  }], async () => { throw failure }), (error) => error === failure)
})


test('optional reasoning without effort selection is disabled to preserve translation output budget', async () => {
  const http = mockHttp([reply({ data: [{ ...model(), reasoning: { mandatory: false } }] }), completion()])
  await new FreeOpenRouterClient({ apiKey: fixtureKey, fetch: http.fetcher }).complete(input)
  assert.deepEqual(JSON.parse(String(http.calls[1]?.init.body)).reasoning, { enabled: false, exclude: true })
})

test('mandatory reasoning without selectable effort is never disabled', async () => {
  const http = mockHttp([reply({ data: [{ ...model(), reasoning: { mandatory: true } }] }), completion()])
  await new FreeOpenRouterClient({ apiKey: fixtureKey, fetch: http.fetcher }).complete(input)
  assert.equal(JSON.parse(String(http.calls[1]?.init.body)).reasoning, undefined)
})

 test('free models without native schema support still require the exact local schema', async () => {
  for (const parameters of [['response_format'], ['temperature']]) {
    const http = mockHttp([reply({ data: [{ ...model(), supported_parameters: parameters }] }), completion(), completion('{"regions":[]}')])
    const client = new FreeOpenRouterClient({ apiKey: fixtureKey, fetch: http.fetcher })
    assert.deepEqual(JSON.parse(await client.complete(input)), output)
    const body = JSON.parse(String(http.calls[1]?.init.body))
    assert.deepEqual(body.response_format, parameters.includes('response_format') ? { type: 'json_object' } : undefined)
    assert.match(body.messages[0].content[0].text, /Return ONLY a JSON object/)
    assert.equal(body.provider.max_price.image, 0)
    await assert.rejects(client.complete(input), /結構不完整/u)
  }
})
