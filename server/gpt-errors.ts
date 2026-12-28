import { PremiumInputError } from './premium.js'

// Only a rejected request (429) is safe to reschedule. An interrupted POST may
// already have been billed, so leave its pages for the reader to decide.
export class PageProblem extends PremiumInputError {
  constructor(message:string,readonly unavailable=false){super(message)}
}
export class RetryLater extends PremiumInputError {
  constructor(message:string,readonly delay=0,readonly shared=false){super(message)}
}
export function rateLimit(response:Response){
  const header=response.headers.get('retry-after')??''
  const delay=/^\d+$/.test(header)?Number(header)*1000:Date.parse(header)-Date.now()
  return new RetryLater('翻譯服務暫時限流。',Math.max(30_000,Number.isFinite(delay)?delay:0),true)
}
export function sourcePause(error:unknown){
  const text=error instanceof Error?error.message:''
  if(/403|人機驗證|存取驗證|拒絕存取|已暫停/.test(text))return new RetryLater('來源暫停存取，請確認原站權限。',300_000,true)
  if(/請求次數已達上限|429/.test(text))return new RetryLater('來源暫時限流。',300_000,true)
  if(/無法連接這部 Mac|正在載入其他頁面/.test(text))return new RetryLater('Mac 來源暫時未能連線。',15_000)
  if(/連接器|離線|連線已關閉|ECONNREFUSED|ENETUNREACH|EAI_AGAIN/.test(text))return new RetryLater('來源連線暫時中斷。',0,true)
}
