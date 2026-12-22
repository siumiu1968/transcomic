import path from 'node:path'
import { loadEnvFile } from 'node:process'

try {
  loadEnvFile()
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
}

function integer(name: string, fallback: number): number {
  const value = Number.parseInt(process.env[name] ?? '', 10)
  return Number.isFinite(value) ? value : fallback
}

function boundedInteger(name: string, fallback: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, integer(name, fallback)))
}

const reasoningEfforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type ReasoningEffort = typeof reasoningEfforts[number]

function reasoningEffort(name: string, fallback: ReasoningEffort): ReasoningEffort {
  const value = process.env[name]
  return reasoningEfforts.includes(value as ReasoningEffort) ? value as ReasoningEffort : fallback
}

export type TranslationBackend = 'openrouter' | 'codex-cli' | 'openai'
export const defaultFreeModel = 'openrouter/free'

export function isFreeOpenRouterModel(value: string): boolean {
  return value === 'openrouter/free' || /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*:free$/.test(value)
}

export function assertTranslationModel(value: string, name = '翻譯模型'): string {
  if (value !== 'gpt-5.6-luna' && !isFreeOpenRouterModel(value)) throw new Error(`${name} 只允許免費 OpenRouter 模型或明確設定嘅 gpt-5.6-luna`)
  return value
}

const translationBackend = (process.env.TRANSLATION_BACKEND?.trim() || 'openrouter') as TranslationBackend
if (!['openrouter', 'codex-cli', 'openai'].includes(translationBackend)) throw new Error('TRANSLATION_BACKEND 必須係 openrouter、codex-cli 或 openai')

export function assertTranslationModelForBackend(value: string, backend: TranslationBackend = translationBackend): string {
  assertTranslationModel(value)
  if (backend === 'openrouter' ? !isFreeOpenRouterModel(value) : value !== 'gpt-5.6-luna') {
    throw new Error('翻譯模型同後端設定不符；請重新選擇模型後建立工作')
  }
  return value
}

function translationModel(name: string): string {
  const fallback = translationBackend === 'openrouter' ? process.env.OPENROUTER_MODEL?.trim() || defaultFreeModel : 'gpt-5.6-luna'
  return assertTranslationModel(process.env[name]?.trim() || fallback, name)
}

const supportedOcrEngines = ['rapidocr', 'paddleocr', 'tesseract'] as const
export type OcrEngineName = typeof supportedOcrEngines[number]

export function ocrEngines(value = process.env.OCR_ENGINES): OcrEngineName[] {
  const requested = (value ?? 'rapidocr,tesseract')
    .split(',')
    .map((engine) => engine.trim().toLowerCase())
    .filter((engine): engine is OcrEngineName => supportedOcrEngines.includes(engine as OcrEngineName))
  return [...new Set([...requested, 'tesseract' as const])]
}

export const config = {
  host: process.env.HOST ?? '127.0.0.1',
  port: integer('PORT', 4178),
  dataDir: path.resolve(process.env.DATA_DIR ?? './data'),
  authMode: process.env.AUTH_MODE ?? (process.env.NODE_ENV === 'production' ? 'proxy' : 'off'),
  trustedHeader: (process.env.TRUSTED_PROXY_HEADER ?? 'x-transcomic-admin').toLowerCase(),
  trustedValue: process.env.TRUSTED_PROXY_VALUE ?? '',
  comixProxyUrl: process.env.COMIX_PROXY_URL,
  browserExecutablePath: process.env.BROWSER_EXECUTABLE_PATH || process.env.PATCHRIGHT_EXECUTABLE_PATH || undefined,
  browserHeadless: process.env.BROWSER_HEADLESS !== '0',
  modelFast: translationModel('TRANSLATION_MODEL_FAST'),
  modelBalanced: translationModel('TRANSLATION_MODEL_BALANCED'),
  modelQuality: translationModel('TRANSLATION_MODEL_QUALITY'),
  effortFast: reasoningEffort('TRANSLATION_EFFORT_FAST', 'low'),
  effortBalanced: reasoningEffort('TRANSLATION_EFFORT_BALANCED', translationBackend === 'openrouter' ? 'medium' : 'high'),
  effortQuality: reasoningEffort('TRANSLATION_EFFORT_QUALITY', translationBackend === 'openrouter' ? 'xhigh' : 'max'),
  effortAudit: reasoningEffort('TRANSLATION_EFFORT_AUDIT', 'low'),
  translationChapterConcurrency: boundedInteger('TRANSLATION_CHAPTER_CONCURRENCY', translationBackend === 'openrouter' ? 1 : 2, 1, 4),
  maxImageEdge: integer('MAX_IMAGE_EDGE', 2048),
  ocrEngines: ocrEngines(),
  tesseractPath: process.env.TESSERACT_PATH ?? 'tesseract',
  ocrPythonPath: process.env.OCR_PYTHON_PATH ?? 'python3',
  ocrWorkerPath: path.resolve(process.env.OCR_WORKER_PATH ?? './server/ocr_worker.py'),
  ocrWorkerTimeoutMs: boundedInteger('OCR_WORKER_TIMEOUT_SECONDS', 45, 5, 180) * 1000,
  translationBackend,
  localDialogue: process.env.TRANSCOMIC_LOCAL_DIALOGUE === '1',
  openrouterTimeoutMs: boundedInteger('OPENROUTER_TIMEOUT_SECONDS', 180, 15, 600) * 1000,
  codexCliPath: process.env.CODEX_CLI_PATH ?? 'codex',
  codexTimeoutMs: integer('CODEX_TIMEOUT_SECONDS', 300) * 1000,
}

export interface TranslationStatus {
  provider: TranslationBackend
  model: string
  freeOnly: boolean
  configured: boolean
  message?: string
}

export function getTranslationStatus(settings = config, environment: NodeJS.ProcessEnv = process.env): TranslationStatus {
  const status: TranslationStatus = { provider: settings.translationBackend, model: settings.modelBalanced, freeOnly: settings.translationBackend === 'openrouter', configured: false }
  try {
    for (const model of [settings.modelFast, settings.modelBalanced, settings.modelQuality]) assertTranslationModelForBackend(model, settings.translationBackend)
  } catch {
    return { ...status, message: '翻譯模型同後端設定不符，請更新模型設定' }
  }
  if (settings.translationBackend === 'openrouter' && !environment.OPENROUTER_API_KEY?.trim() &&
      !path.isAbsolute(environment.TRANSCOMIC_VISION_SOCKET??'')) return { ...status, message: '未設定 OpenRouter API key；請由管理員設定免費翻譯服務' }
  if (settings.translationBackend === 'openai' && !environment.OPENAI_API_KEY?.trim()) return { ...status, message: '未設定 OpenAI API key' }
  return { ...status, configured: true }
}

export function assertTranslationReady(model = config.modelBalanced): void {
  const status = getTranslationStatus()
  if (!status.configured) throw new Error(status.message)
  assertTranslationModelForBackend(model, config.translationBackend)
}
