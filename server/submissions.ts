import type { Request, RequestHandler, Response } from 'express'

export type Accepted=(status:200|202,body:object)=>void
type Submit=(request:Request,response:Response,accepted:Accepted)=>void|Promise<void>
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

// Only the account scope, request ID and original successful JSON are retained.
// An undefined value reserves a key while work runs or a reply exceeds the budget.
export class SubmissionReceipts {
  private readonly records=new Map<string,string|undefined>()
  private bytes=0

  constructor(private readonly countLimit=256,private readonly byteLimit=8*1024*1024){}

  private remember(key:string,json:string){
    const size=Buffer.byteLength(json)
    const stored=size+this.bytes<=this.byteLimit?size:0
    if(stored){this.records.set(key,json);this.bytes+=stored}
    setTimeout(()=>{
      this.records.delete(key)
      this.bytes-=stored
    },5*60_000).unref()
  }

  readonly lookup:RequestHandler=(request,response)=>{
    const id=String(request.params.id)
    const account=response.locals.accountId
    const json=account&&uuid.test(id)&&this.records.get(account+':'+id.toLowerCase())
    if(!json){response.status(404).json({error:'未找到這次提交的回執。'});return}
    response.type('json').send(json)
  }

  submit(action:Submit):RequestHandler {
    return async(request,response)=>{
      const id=request.get('X-Transcomic-Request')
      if(id===undefined){
        await action(request,response,(status,body)=>response.status(status).json(body))
        return
      }
      const account=response.locals.accountId
      if(!account){response.status(403).json({error:'請重新登入。'});return}
      if(!uuid.test(id)){response.status(400).json({error:'提交編號無效。'});return}
      const key=account+':'+id.toLowerCase()
      if(this.records.has(key)){response.status(409).json({error:'已收到這次提交，請查閱處理結果。'});return}
      if(this.records.size>=this.countLimit){response.status(429).json({error:'提交次數過多，請稍後再試。'});return}

      // A dropped socket must not release an in-flight paid operation.
      this.records.set(key,undefined)
      let accepted=false
      try{
        await action(request,response,(status,body)=>{
          const json=JSON.stringify(body)
          this.remember(key,json)
          accepted=true
          response.status(status).type('json').send(json)
        })
      }finally{
        if(!accepted)this.records.delete(key)
      }
    }
  }
}
