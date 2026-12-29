import { PremiumInputError } from './premium.js'
import { SourcePause } from './comix.js'

// Only a rejected request (429) is safe to reschedule. An interrupted POST may
// already have been billed, so leave its pages for the reader to decide.
export class PageProblem extends PremiumInputError {
  constructor(message:string,readonly unavailable=false){super(message)}
}
// A provider billing rejection may also use HTTP 429. It needs a budget
// change, not a timer, and must not trigger another paid language pass.
export class ProviderQuota extends PremiumInputError {}
export function quotaRejected(status:number,code:unknown) {
  return status===402||code==='insufficient_quota'||code==='billing_hard_limit_reached'||code==='credit_balance_exhausted'
}
export class RetryLater extends PremiumInputError {
  constructor(message:string,readonly delay=0,readonly shared=false){super(message)}
}
// Waiting for an original is preflight work. It consumes neither a paid
// attempt nor the model's global rate limit. Scope it to the affected reader.
export class SourceWait extends RetryLater {
  constructor(message:string,delay:number,shared=true,readonly pageTimeout=false){super(message,delay,shared)}
}
export function rateLimit(response:Response){
  const header=response.headers.get('retry-after')??''
  const delay=/^\d+$/.test(header)?Number(header)*1000:Date.parse(header)-Date.now()
  return new RetryLater('翻譯服務暫時限流。',Math.max(30_000,Number.isFinite(delay)?delay:0),true)
}
export function sourcePause(error:unknown){
  if(error instanceof SourceWait)return error
  const text=error instanceof Error?error.message:''
  const delay=Math.max(300_000,error instanceof SourcePause?error.until-Date.now():0)
  if(/401|403|人機驗證|存取驗證|拒絕存取|已暫停|未獲授權/.test(text)||error instanceof SourcePause&&!error.until)
    return new SourceWait('來源暫停存取，請確認原站權限。',delay)
  if(error instanceof SourcePause||/請求次數已達上限|429/.test(text))return new SourceWait('來源暫時限流。',delay)
  if(/這部 Mac 載入頁面逾時/.test(text))return new SourceWait('Mac 載入頁面逾時。',15_000,false,true)
  if(/無法連接這部 Mac|正在載入其他頁面/.test(text))return new SourceWait('Mac 來源暫時未能連線。',15_000,false)
  if(/連接器|離線|連線已關閉|ECONNREFUSED|ENETUNREACH|EAI_AGAIN/.test(text))return new SourceWait('來源連線暫時中斷。',15_000)
}
