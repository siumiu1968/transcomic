import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:https'
import { X509Certificate,createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import express from 'express'
import { chromium } from 'playwright-core'
import sharp from 'sharp'
import { MacRelay } from './mac-relay.js'
import { type ComicSource, verificationMessage } from './comix.js'
import type { Store } from './db.js'

const binary=process.env.BROWSER_EXECUTABLE_PATH||chromium.executablePath()
const home='https://aulama.org/transcomic/mac.html'
const base='/transcomic/api/mac'
const owner='a'.repeat(64)
const chapter={id:45,url:'/title/ab-test/45-chapter-1'}
const book='<h1>測試</h1><div class="mpage__chapters"><div class="mchap-item"><a class="mchap-row__primary" href="'+chapter.url+'">Ch.1</a></div></div>'
const src='https://test.invalid/hi/page01'
const doc='<div class="rpage-page" data-page="1" style="aspect-ratio: 60/100"><img src="'+src+'"></div>'+
  '<div class="rpage-page" data-page="2" style="aspect-ratio: 60/100"><canvas width="60" height="100"></canvas></div>'+
  '<div class="rpage-page" data-page="3" style="aspect-ratio: 60/100"></div>'+
  '<div class="rpage-page" data-page="4" style="aspect-ratio: 60/100"><img src="https://test.invalid/hi/page04"></div>'

test('Packaged Mac extension uses a dedicated Chrome tab, handles manual verification, pauses and reconnects locally',{
  timeout:65_000,skip:!existsSync(binary)&&'Set BROWSER_EXECUTABLE_PATH to run the isolated extension test',
},async t=>{
  const dir=mkdtempSync(path.join(tmpdir(),'tc-mac-'))
  const ext=path.join(dir,'extension')
  const relay=new MacRelay({} as ComicSource,{getChapter:()=>undefined} as unknown as Store,()=>undefined)
  const app=express()
  app.use(express.json())
  app.use((_req,res,next)=>{res.locals.accountId=owner;res.set('X-Transcomic-Scope',owner);relay.run(owner,next)})
  let interrupt=false,grouped=false
  let phase='connect'
  app.post(base+'/reply/:id',(req,_res,next)=>{
    if(req.body?.error&&req.body.error!=='verification')t.diagnostic(phase+' '+req.body.error)
    next()
  })
  app.post(base+'/poll',(_req,res,next)=>{
    if(interrupt){interrupt=false;res.status(503).end();return}
    const send=res.json.bind(res)
    res.json=value=>{
      if(value?.others?.length)grouped=true
      return send(value)
    }
    next()
  })
  app.use(base,relay.router(()=>true))
  const key=path.join(dir,'test.key'),cert=path.join(dir,'test.crt')
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
    '-keyout',key,'-out',cert],{stdio:'ignore'})
  const spki=new X509Certificate(readFileSync(cert)).publicKey.export({format:'der',type:'spki'})
  const pin=createHash('sha256').update(spki).digest('base64')
  const png=await sharp({create:{width:60,height:100,channels:3,background:'green'}}).png().toBuffer()
  const last=await sharp({create:{width:60,height:100,channels:3,background:'blue'}}).png().toBuffer()
  const requests:string[]=[]
  app.get(['/favicon.ico','/transcomic/favicon.svg'],(_req,res)=>res.status(204).end())
  app.get('/transcomic/mac.html',(_req,res)=>res.type('html').send(readFileSync('public/mac.html')))
  app.get(['/hi/page01','/transcomic/icon-1954c1ff.png'],(_req,res)=>res.type('png').send(png))
  app.get('/hi/page04',(_req,res)=>res.type('png').send(last))
  app.get(['/title/ab',chapter.url],(req,res)=>{
    requests.push(req.path)
    const html=req.path==='/title/ab'?'<h1>Security verification</h1>':doc
    res.type('html').send('<!doctype html><body>'+html+'</body>')
  })
  const server=createServer({key:readFileSync(key),cert:readFileSync(cert)},app).listen(0,'127.0.0.1')
  t.after(()=>{relay.stop();server.closeAllConnections();server.close()})
  await once(server,'listening')
  const address=server.address()
  assert.ok(address&&typeof address!=='string')
  const mapping=['comix.li','aulama.org','test.invalid'].map(host=>'MAP '+host+' 127.0.0.1:'+address.port).join(', ')
  execFileSync(process.execPath,['mac/package.mjs',ext])
  // This is an isolated test profile. Each allowed origin resolves only to the local fixture.
  const chrome=await chromium.launchPersistentContext(path.join(dir,'profile'),{
    executablePath:binary,headless:true,args:['--disable-extensions-except='+ext,'--load-extension='+ext,
      '--host-resolver-rules='+mapping+', MAP * ~NOTFOUND','--ignore-certificate-errors-spki-list='+pin,
      '--disable-background-networking','--no-first-run'],
    viewport:{width:420,height:760},
  })
  try{
    if(!chrome.serviceWorkers().length)await chrome.waitForEvent('serviceworker',{timeout:6000})
    const page=chrome.pages().find(p=>p.url()===home)??await chrome.waitForEvent('page',{predicate:p=>p.url()===home,timeout:8000})
    const ready=()=>page.getByText('已連線',{exact:true}).waitFor({timeout:7000})
    await ready()
    const run=<T>(f:()=>T)=>relay.run(owner,f)
    assert.equal(run(()=>relay.connected()),true)
    const duplicate=await chrome.newPage()
    await duplicate.goto(home)
    await duplicate.getByText('另一個分頁正在轉接。').waitFor({timeout:4000})
    await duplicate.close()
    await ready()
    await page.reload()
    await ready()
    await page.bringToFront()
    await page.keyboard.press('Tab')
    assert.equal(await page.evaluate(()=>document.activeElement?.tagName),'A')
    await page.keyboard.press('Tab')
    assert.equal(await page.evaluate(()=>document.activeElement?.id),'toggle')
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
    phase='request verification'
    await assert.rejects(run(()=>relay.book('ab')),{message:verificationMessage})
    await page.getByText('等待驗證',{exact:true}).waitFor({timeout:3000})
    phase='manual verification'
    assert.deepEqual(await run(()=>relay.verificationState(true)),{pending:true})
    const auth=chrome.pages().find(tab=>tab.url()==='https://comix.li/title/ab')
    assert.ok(auth)
    await auth.setContent(book)
    assert.deepEqual(await run(()=>relay.verificationState(false)),{pending:false,completed:true})
    phase='catalogue'
    assert.equal((await run(()=>relay.book('ab'))).chapters[0].id,45)
    phase='chapter'
    assert.equal((await run(()=>relay.getChapterPages(chapter))).length,4)
    const read=(pagePosition:number)=>relay.downloadSource('',{chapterUrl:chapter.url,pagePosition})
    phase='batch'
    const [a,b,d]=await run(()=>Promise.all([1,2,4].map(read)))
    assert.ok(a.body.equals(png))
    assert.equal(b.contentType,'image/png')
    assert.ok(d.body.equals(last))
    assert.ok(grouped)
    phase='delayed local snapshot'
    const worker=chrome.serviceWorkers()[0]
    await worker.evaluate(()=>{
      const capture=(globalThis as any).chrome.pageCapture
      const saved=capture.saveAsMHTML.bind(capture)
      capture.saveAsMHTML=(_opts:unknown,callback:(file:object)=>void)=>{
        capture.saveAsMHTML=saved
        callback({size:4096,async text(){throw new DOMException("Gone","NotFoundError")}})
      }
    })
    assert.ok((await run(()=>read(1))).body.equals(png))
    const reader=chrome.pages().find(tab=>tab.url()==='https://comix.li'+chapter.url)
    assert.ok(reader)
    // The leading row has no image. Its neighbours must arrive before that
    // row becomes ready, even when the original poll has already returned.
    phase='slow'
    let delivered=false
    const slow=run(()=>read(3)).then(image=>{delivered=true;return image})
    const early=await run(()=>Promise.all([4,1].map(read)))
    assert.equal(delivered,false)
    assert.ok(early[0].body.equals(last)&&early[1].body.equals(png))
    await reader.locator('[data-page="3"]').evaluate(el=>el.innerHTML='<canvas width="60" height="100"></canvas>')
    assert.equal((await slow).contentType,'image/png')
    assert.deepEqual(requests,['/title/ab',chapter.url])
    phase='reconnect'
    interrupt=true
    relay.stop()
    await page.getByText('正在重新連線',{exact:true}).waitFor({timeout:5000})
    await ready()
    assert.ok((await run(()=>read(4))).body.equals(last))
    assert.deepEqual(requests,['/title/ab',chapter.url])
    await page.getByRole('button',{name:'暫停轉接'}).click()
    await page.getByText('已暫停',{exact:true}).waitFor()
    await page.reload()
    await page.getByText('已暫停',{exact:true}).waitFor({timeout:3000})
    assert.equal(run(()=>relay.connected()),false)
    await page.getByRole('button',{name:'繼續轉接'}).click()
    await ready()
    assert.equal(run(()=>relay.connected()),true)
  }finally{
    relay.stop()
    await chrome.close()
  }
})
