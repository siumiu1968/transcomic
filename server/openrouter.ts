import { isFreeOpenRouterModel, type ReasoningEffort } from './config.js'

const apiRoot = 'https://openrouter.ai/api/v1'
const catalogTtlMs = 5 * 60_000

export class FreeOpenRouterError extends Error {
  readonly code = 'FREE_TRANSLATION_SERVICE' as const
}
interface ModelInfo {
  id: string
  architecture?: { input_modalities?: string[] }
  pricing?: Record<string, unknown>
  supported_parameters?: string[]
  reasoning?: { supported_efforts?: string[]; mandatory?: boolean }
}

interface CompletionInput {
  model: string
  images: Buffer[]
  prompt: string
  effort: ReasoningEffort
  schema: object
}

interface ClientOptions {
  apiKey?: string
  timeoutMs?: number
  fetch?: typeof fetch
  now?: () => number
}

interface ResponseSchema {
  type?: string
  required?: readonly string[]
  properties?: Record<string, ResponseSchema>
  additionalProperties?: boolean
  items?: ResponseSchema
  enum?: readonly unknown[]
  minimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
  minItems?: number
  maxItems?: number
}

// Check the schema features used by the translator locally as well as asking
// the provider for strict output. Malformed regions must not become empty pages.
function matchesResponseSchema(value: unknown, schema: ResponseSchema): boolean {
  if (schema.enum && !schema.enum.includes(value)) return false
  switch (schema.type) {
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false
      const object = value as Record<string, unknown>
      const properties = schema.properties ?? {}
      if (schema.required?.some((key) => !Object.hasOwn(object, key))) return false
      if (schema.additionalProperties === false && Object.keys(object).some((key) => !Object.hasOwn(properties, key))) return false
      return Object.entries(properties).every(([key, property]) => !Object.hasOwn(object, key) || matchesResponseSchema(object[key], property))
    }
    case 'array':
      return Array.isArray(value) && value.length >= (schema.minItems ?? 0) && value.length <= (schema.maxItems ?? Infinity)
        && (!schema.items || value.every((item) => matchesResponseSchema(item, schema.items!)))
    case 'string': {
      if (typeof value !== 'string') return false
      const length = [...value].length
      return length >= (schema.minLength ?? 0) && length <= (schema.maxLength ?? Infinity)
    }
    case 'integer':
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) && (schema.type !== 'integer' || Number.isInteger(value))
        && value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity)
    default:
      return false
  }
}

function zeroPrice(value: unknown): boolean {
  return (typeof value === 'string' && value.trim() !== '' || typeof value === 'number') && Number.isFinite(Number(value)) && Number(value) === 0
}

function freePricing(pricing: ModelInfo['pricing']): boolean {
  if (!pricing || !zeroPrice(pricing.prompt) || !zeroPrice(pricing.completion)) return false
  return Object.entries(pricing).every(([key, value]) => {
    if (key === 'overrides') return Array.isArray(value) && value.every((override) => override && typeof override === 'object'
      && Object.entries(override).every(([field, cost]) => field === 'min_prompt_tokens' || zeroPrice(cost)))
    return zeroPrice(value)
  })
}

function providerError(status: number): FreeOpenRouterError {
  if (status === 429) return new FreeOpenRouterError('免費翻譯額度或請求頻率已達上限，請稍後重試；不會切換收費模型')
  if (status === 401 || status === 403) return new FreeOpenRouterError('OpenRouter API key 無效或未獲授權，請由管理員檢查設定')
  if (status === 402) return new FreeOpenRouterError('OpenRouter 拒絕免費請求，請檢查帳戶；不會切換收費模型')
  if (status === 404 || status === 503) return new FreeOpenRouterError('免費圖像翻譯模型暫時不可用，請稍後重試')
  return new FreeOpenRouterError('免費翻譯服務請求失敗，請稍後重試')
}

/** Uses only the fixed OpenRouter endpoint; never forwards provider errors or retries paid models. */
export class FreeOpenRouterClient {
  private readonly fetcher: typeof fetch
  private readonly now: () => number
  private catalog?: { expiresAt: number; promise: Promise<ModelInfo[]> }
  private blocked?: { until: number; error: FreeOpenRouterError }

  constructor(private readonly options: ClientOptions = {}) {
    this.fetcher = options.fetch ?? fetch
    this.now = options.now ?? Date.now
  }

  private rememberFailure(status: number, retryAfter: string | null): FreeOpenRouterError {
    const error = providerError(status)
    if (status === 401 || status === 403) this.blocked = { until: Infinity, error }
    if (status === 429) {
      const seconds = retryAfter?.trim() ? Number(retryAfter) : NaN
      const retryAt = Number.isFinite(seconds) ? this.now() + seconds * 1000 : Date.parse(retryAfter ?? '')
      this.blocked = { until: Number.isFinite(retryAt) && retryAt > this.now() ? retryAt : this.now() + 60_000, error }
    }
    return error
  }

  private async request(route: string, init: RequestInit, timeoutMs: number): Promise<Record<string, unknown>> {
    let response: Response
    try {
      response = await this.fetcher(`${apiRoot}${route}`, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) })
    } catch {
      throw new FreeOpenRouterError('免費翻譯服務連線失敗或逾時，請稍後重試')
    }
    if (!response.ok) throw this.rememberFailure(response.status, response.headers.get('retry-after'))
    let value: unknown
    try {
      value = await response.json()
    } catch (error) {
      if (error instanceof SyntaxError) throw new FreeOpenRouterError('免費翻譯服務回傳格式無效，請重試')
      throw new FreeOpenRouterError('免費翻譯服務連線失敗或逾時，請稍後重試')
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new FreeOpenRouterError('免費翻譯服務回傳格式無效，請重試')
    const payload = value as Record<string, unknown>
    if (payload.error) {
      const code = typeof payload.error === 'object' ? Number((payload.error as { code?: unknown }).code) : 0
      throw this.rememberFailure(code, response.headers.get('retry-after'))
    }
    return payload
  }

  private async modelInfo(model: string, needsImage: boolean): Promise<ModelInfo> {
    if (!this.catalog || this.catalog.expiresAt <= this.now()) {
      const promise = this.request('/models', {}, 15_000).then((payload) => {
        if (!Array.isArray(payload.data)) throw new FreeOpenRouterError('未能核實免費模型價格，已停止翻譯')
        return payload.data as ModelInfo[]
      })
      const cached = { expiresAt: this.now() + catalogTtlMs, promise }
      this.catalog = cached
      promise.catch(() => { if (this.catalog === cached) this.catalog = undefined })
    }
    const info = (await this.catalog.promise).find((item) => item?.id === model)
    if (!info || !freePricing(info.pricing)) throw new FreeOpenRouterError('未能確認模型目前完全免費，已停止翻譯；不會切換收費模型')
    if (needsImage && !info.architecture?.input_modalities?.includes('image')) {
      throw new FreeOpenRouterError('免費模型未支援圖像，請選擇其他免費模型')
    }
    return info
  }

  async complete(input: CompletionInput): Promise<string> {
    if (!isFreeOpenRouterModel(input.model)) throw new FreeOpenRouterError('只允許 :free 或 openrouter/free 免費模型')
    const apiKey = this.options.apiKey?.trim()
    if (!apiKey) throw new FreeOpenRouterError('未設定 OpenRouter API key；請由管理員設定免費翻譯服務')
    if (this.blocked && this.blocked.until > this.now()) throw this.blocked.error
    this.blocked = undefined
    const info = await this.modelInfo(input.model, input.images.length > 0)
    const strictSchema = info.supported_parameters?.includes('structured_outputs')
    const jsonMode = info.supported_parameters?.includes('response_format')
    const prompt = strictSchema ? input.prompt : `${input.prompt}\n\nReturn ONLY a JSON object matching this schema, no markdown or explanation:\n${JSON.stringify(input.schema)}`
    const efforts = ['low', 'medium', 'high', 'xhigh', 'max']
    const supportedEffort = efforts.slice(0, efforts.indexOf(input.effort) + 1).reverse()
      .find((effort) => info.reasoning?.supported_efforts?.includes(effort))
    const response = await this.request('/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'X-OpenRouter-Title': 'TransComic' },
      body: JSON.stringify({
        model: input.model,
        messages: [{ role: 'user', content: [
          { type: 'text', text: prompt },
          ...input.images.map((image) => ({ type: 'image_url', image_url: { url: `data:image/webp;base64,${image.toString('base64')}` } })),
        ] }],
        ...(strictSchema ? { response_format: { type: 'json_schema', json_schema: { name: 'manga_translation', strict: true, schema: input.schema } } } : jsonMode ? { response_format: { type: 'json_object' } } : {}),
        provider: { require_parameters: true, allow_fallbacks: false, max_price: { prompt: 0, completion: 0, request: 0, image: 0 } },
        ...(info.supported_parameters?.includes('reasoning') ? supportedEffort
          ? { reasoning: { effort: supportedEffort, exclude: true } }
          : info.reasoning?.mandatory === false ? { reasoning: { enabled: false, exclude: true } } : {} : {}),
        max_tokens: 16384,
        stream: false,
      }),
    }, this.options.timeoutMs ?? 180_000)
    const cost = (response.usage as { cost?: unknown } | undefined)?.cost
    if (cost !== undefined && cost !== null && !zeroPrice(cost)) throw new FreeOpenRouterError('免費服務回報非零或無效費用，已停止處理；請管理員檢查帳戶')
    const choice = (response.choices as Array<{ finish_reason?: unknown; message?: { content?: unknown; refusal?: unknown } }> | undefined)?.[0]
    if (choice?.finish_reason === 'length') throw new FreeOpenRouterError('免費模型輸出被截斷，未保存不完整翻譯，請稍後重試')
    if (choice?.message?.refusal || choice?.finish_reason === 'content_filter') throw new FreeOpenRouterError('免費模型未能處理呢一頁，請檢查內容或稍後重試')
    if (choice?.finish_reason !== 'stop' || typeof choice.message?.content !== 'string') throw new FreeOpenRouterError('免費翻譯服務未有回傳完整翻譯，請重試')
    const content = choice.message.content.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu, '$1')
    let parsed: unknown
    try { parsed = JSON.parse(content) } catch { throw new FreeOpenRouterError('免費模型未有回傳有效 JSON 翻譯，請重試') }
    if (!matchesResponseSchema(parsed, input.schema)) {
      throw new FreeOpenRouterError('免費模型回傳嘅翻譯結構不完整，請重試')
    }
    return content
  }
}
