import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { execFileSync,spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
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
const nextChapter={id:46,url:'/title/ab-test/46-chapter-2'}
const denied={id:47,url:'/title/ab-test/47-chapter-3'}
const coverPath='/images/covers/00/01/000123456789abcd@280.png'
const cover='https://comix.li'+coverPath
const book='<h1>測試</h1><div class="mpage__chapters"><div class="mchap-item"><a class="mchap-row__primary" href="'+chapter.url+'">Ch.1</a></div></div>'
const src='https://test.invalid/hi/page01'
const doc='<div class="rpage-page" data-page="1" style="aspect-ratio: 60/100"><img src="'+src+'"></div>'+
  '<div class="rpage-page" data-page="2" style="aspect-ratio: 60/100"><canvas width="60" height="100"></canvas></div>'+
  '<div class="rpage-page" data-page="3" style="aspect-ratio: 60/100"></div>'+
  '<div class="rpage-page" data-page="4" style="aspect-ratio: 60/100"></div>'+
  '<script>const row=document.querySelector("[data-page=\\"4\\"]");'+
  'function lazy(){if(!document.hidden && !row.firstChild && row.getBoundingClientRect().top<innerHeight){'+
  'const img=new Image();img.src="https://test.invalid/hi/page04";row.append(img)}}'+
  'addEventListener("scroll",lazy);document.addEventListener("visibilitychange",lazy)</script>'

test('Mac reader lazy-loads in one unfocused window and respects verification, pauses and user navigation',{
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
  const statusPending=Promise.withResolvers<void>(),resumeStatus=Promise.withResolvers<void>()
  app.get(base+'/status',async(_req,_res,next)=>{
    if(phase==='verification during reconnect'){
      statusPending.resolve()
      await resumeStatus.promise
    }
    next()
  })
  app.post(base+'/reply/:id',(req,_res,next)=>{
    if(req.body?.error&&req.body.error!=='verification'&&!phase.startsWith('manual '))t.diagnostic(phase+' '+req.body.error)
    next()
  })
  app.post(base+'/poll',(_req,res,next)=>{
    if(interrupt){interrupt=false;res.status(503).end();return}
    const send=res.json.bind(res)
    res.json=value=>{
      if(value?.others?.length)grouped=true
      if(phase==='delayed navigation'&&value.task?.op==='page'&&value.task.chapter===nextChapter.url){
        // The first read expires before Chrome commits its new URL.
        value.ttl=220
        phase='waiting for navigation'
      }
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
  const covers:string[]=[]
  app.get([coverPath,coverPath.replace('@280','@560')],(req,res)=>{
    covers.push(req.path)
    if(phase==='cover verification'){
      res.status(403).type('html').send('<h1>403 Forbidden</h1><dialog open>Security verification</dialog>')
    }else res.type('png').send(png)
  })
  app.get(['/title/ab',chapter.url,nextChapter.url,denied.url],async(req,res)=>{
    requests.push(req.path)
    if(req.path===denied.url){res.status(403).type('html').send('<h1>403 Forbidden</h1>');return}
    if(req.path===nextChapter.url&&phase==='waiting for navigation')await delay(1200)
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
  // launchPersistentContext forces every tab to appear focused. Attach with
  // noDefaults to a disposable, locally routed browser for real visibility.
  const profile=path.join(dir,'profile')
  const child=spawn(binary,['--headless=new','--user-data-dir='+profile,'--remote-debugging-port=0',
    '--disable-extensions-except='+ext,'--load-extension='+ext,'--window-size=760,800',
    '--host-resolver-rules='+mapping+', MAP * ~NOTFOUND','--ignore-certificate-errors-spki-list='+pin,
    '--disable-background-networking','--no-first-run','--no-default-browser-check','about:blank'],{stdio:'ignore'})
  const closed=once(child,'exit')
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill();await closed})
  const portFile=path.join(profile,'DevToolsActivePort')
  for(let i=0;i<100&&!existsSync(portFile);i++)await delay(50)
  const [port,endpoint]=readFileSync(portFile,'utf8').split('\n')
  const browser=await chromium.connectOverCDP('ws://127.0.0.1:'+port+endpoint,{noDefaults:true,isLocal:true})
  const chrome=browser.contexts()[0]
  try{
    const relayWorker=()=>chrome.serviceWorkers().find(worker=>worker.url().endsWith('/worker.js'))
    if(!relayWorker())await chrome.waitForEvent('serviceworker',{predicate:w=>w.url().endsWith('/worker.js'),timeout:6000})
    for(let i=0;i<120&&!chrome.pages().some(p=>p.url()===home);i++)await delay(50)
    const page=chrome.pages().find(p=>p.url()===home)
    assert.ok(page)
    const ready=()=>page.getByText('已連線',{exact:true}).waitFor({timeout:7000})
    await ready()
    const run=<T>(f:()=>T)=>relay.run(owner,f)
    assert.equal(run(()=>relay.connected()),true)
    const duplicate=await chrome.newPage()
    await duplicate.goto(home)
    await duplicate.getByText('另一個分頁正在轉接。').waitFor({timeout:4000})
    await duplicate.close()
    await ready()
    const supportsCovers=()=>page.evaluate(async()=> (await (await fetch('/transcomic/api/mac/status')).json()).covers)
    assert.equal(await supportsCovers(),true)
    // One reconnect with the previous manifest. This also produces the
    // old ready message, with no advertised cover support.
    await relayWorker()!.evaluate(()=>{
      const runtime=(globalThis as any).chrome.runtime
      const getManifest=runtime.getManifest.bind(runtime)
      runtime.getManifest=()=>{
        runtime.getManifest=getManifest
        return {}
      }
    })
    await page.reload()
    await ready()
    assert.equal(await supportsCovers(),false)
    assert.match(await page.locator('#detail').innerText(),/封面.*擴充功能.*重新載入/)
    assert.deepEqual(await run(()=>relay.verificationState(false)),{pending:false,mac:true})
    await page.reload()
    await ready()
    assert.equal(await supportsCovers(),true)
    assert.doesNotMatch(await page.locator('#detail').innerText(),/重新載入/)
    await page.bringToFront()
    await page.keyboard.press('Tab')
    assert.equal(await page.evaluate(()=>document.activeElement?.tagName),'A')
    await page.keyboard.press('Tab')
    assert.equal(await page.evaluate(()=>document.activeElement?.id),'toggle')
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
    phase='request verification'
    await assert.rejects(run(()=>relay.book('ab')),{message:verificationMessage})
    await page.getByText('等待驗證',{exact:true}).waitFor({timeout:3000})
    const raised=()=>relayWorker()!.evaluate(async()=>{
      const api=(globalThis as any).chrome
      const win=await api.windows.getLastFocused()
      const [tab]=await api.tabs.query({active:true,windowId:win.id})
      return win.focused&&tab.url
    })
    assert.equal(await raised(),'https://comix.li/title/ab')
    phase='manual verification'
    assert.deepEqual(await run(()=>relay.verificationState(true)),{pending:true,mac:true})
    const auth=chrome.pages().find(tab=>tab.url()==='https://comix.li/title/ab')
    assert.ok(auth)
    // The original tab can finish while the control page is between HTTP polls.
    // Keep that update, but do not show a healthy connection before a new poll.
    await page.bringToFront()
    phase='verification during reconnect'
    interrupt=true
    relay.stop()
    await page.getByText('正在連線',{exact:true}).waitFor({timeout:5000})
    await statusPending.promise
    const focusButton=page.getByRole('button',{name:'顯示驗證分頁'})
    assert.equal(await focusButton.count(),1)
    await auth.setContent(book)
    await focusButton.click({timeout:3000})
    await auth.waitForFunction(()=>!document.hidden,undefined,{timeout:3000})
    await focusButton.waitFor({state:'hidden',timeout:3000})
    assert.equal(await page.getByText('正在連線',{exact:true}).count(),1)
    phase='manual verification'
    resumeStatus.resolve()
    await ready()
    assert.equal(await focusButton.count(),0)
    assert.deepEqual(requests,['/title/ab'])
    assert.deepEqual(await run(()=>relay.verificationState(false)),{pending:false,completed:true,mac:true})
    phase='catalogue'
    assert.equal((await run(()=>relay.book('ab'))).chapters[0].id,45)
    await page.bringToFront()
    const worker=relayWorker()
    assert.ok(worker)
    const focused=()=>worker.evaluate(async()=>{
      const api=(globalThis as any).chrome
      const window=await api.windows.getLastFocused()
      const [active]=await api.tabs.query({windowId:window.id,active:true})
      return {window:window.id,tab:active.id}
    })
    // A connected control tab can move without reconnecting its runtime port.
    // Chrome's sender.tab still points to the window it was originally in.
    const original=await focused()
    await worker.evaluate(async({tab,window})=>{
      const api=(globalThis as any).chrome
      await api.windows.create({tabId:tab,focused:true})
      await api.windows.remove(window)
    },original)
    await page.bringToFront()
    const main=await focused()
    assert.notEqual(main.window,original.window)
    assert.equal(main.tab,original.tab)
    await ready()
    phase='cover'
    const firstCover=await run(()=>relay.downloadSource(cover))
    const bounds=await sharp(firstCover.body).metadata()
    assert.deepEqual([bounds.width,bounds.height],[60,100])
    assert.deepEqual(covers,[coverPath])
    assert.deepEqual(await focused(),main)
    // Closing an idle background cover must not swallow the next request.
    const closedCover=chrome.pages().find(tab=>tab.url()===cover)
    assert.ok(closedCover)
    await closedCover.close()
    phase='cover verification'
    const bigCover=cover.replace('@280','@560')
    await assert.rejects(run(()=>relay.downloadSource(bigCover)),{message:verificationMessage})
    await page.getByText('等待驗證',{exact:true}).waitFor({timeout:3000})
    assert.equal(await raised(),bigCover)
    assert.deepEqual(await run(()=>relay.verificationState(false)),{pending:true,mac:true})
    assert.deepEqual(covers,[coverPath,coverPath.replace('@280','@560')])
    phase='cover completed'
    const verified=chrome.pages().find(tab=>tab.url()===bigCover)
    assert.ok(verified)
    await verified.reload()
    assert.deepEqual(await run(()=>relay.verificationState(false)),{pending:false,completed:true,mac:true})
    assert.ok((await run(()=>relay.downloadSource(bigCover))).body.length)
    assert.equal(covers.length,3)
    await page.bringToFront()
    const readerWindow=()=>worker.evaluate(async()=>{
      const windows=await (globalThis as any).chrome.windows.getAll({populate:true,windowTypes:['popup']})
      return windows.map((w:any)=>({id:w.id,focused:w.focused,active:w.tabs[0].active,url:w.tabs[0].url}))
    })
    phase='chapter'
    assert.equal((await run(()=>relay.getChapterPages(chapter))).length,4)
    const reader=chrome.pages().find(tab=>tab.url()==='https://comix.li'+chapter.url)
    assert.ok(reader)
    assert.equal(await reader.evaluate(()=>document.hidden),false,'a hidden tab cannot lazy-load page four')
    assert.equal(await reader.locator('[data-page="4"] img').count(),0)
    const [popup]=await readerWindow()
    assert.ok(popup)
    assert.notEqual(popup.id,main.window)
    assert.deepEqual(await readerWindow(),[{id:popup.id,focused:false,active:true,url:'https://comix.li'+chapter.url}])
    assert.deepEqual(await focused(),main)
    const read=(pagePosition:number)=>relay.downloadSource('',{chapterUrl:chapter.url,pagePosition})
    phase='batch'
    const [a,b,d]=await run(()=>Promise.all([1,2,4].map(read)))
    assert.ok(a.body.equals(png))
    assert.equal(b.contentType,'image/png')
    assert.ok(d.body.equals(last))
    assert.ok(grouped)
    phase='delayed local snapshot'
    await worker.evaluate(()=>{
      const capture=(globalThis as any).chrome.pageCapture
      const saved=capture.saveAsMHTML.bind(capture)
      capture.saveAsMHTML=(_opts:unknown,callback:(file:object)=>void)=>{
        capture.saveAsMHTML=saved
        callback({size:4096,async text(){throw new DOMException("Gone","NotFoundError")}})
      }
    })
    assert.ok((await run(()=>read(1))).body.equals(png))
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
    phase='delayed navigation'
    // The manifest is already cached. A page request can be the first thing
    // that switches chapters, even while the previous URL is still visible.
    const readLast=()=>relay.downloadSource('',{chapterUrl:nextChapter.url,pagePosition:4})
    assert.ok((await run(readLast)).body.equals(last))
    assert.equal((await run(()=>relay.getChapterPages(nextChapter))).length,4)
    assert.equal(reader.url(),'https://comix.li'+nextChapter.url)
    assert.ok((await run(readLast)).body.equals(last))
    assert.deepEqual(await readerWindow(),[{id:popup.id,focused:false,active:true,url:reader.url()}])
    assert.deepEqual(await focused(),main)
    phase='manual close'
    await reader.close()
    await assert.rejects(run(readLast))
    await assert.rejects(run(readLast))
    assert.deepEqual(await readerWindow(),[])
    assert.deepEqual(requests,['/title/ab',chapter.url,nextChapter.url])
    phase='manual navigation'
    assert.equal((await run(()=>relay.getChapterPages(chapter))).length,4)
    const moved=chrome.pages().find(tab=>tab.url()==='https://comix.li'+chapter.url)
    assert.ok(moved)
    await moved.goto('about:blank')
    await assert.rejects(run(()=>read(4)))
    assert.deepEqual(await focused(),main)
    assert.equal((await run(()=>relay.getChapterPages(nextChapter))).length,4)
    const closing=chrome.pages().find(tab=>tab.url()==='https://comix.li'+nextChapter.url)
    assert.ok(closing)
    const removed=closing.waitForEvent('close',{timeout:4000})
    await page.getByRole('button',{name:'暫停轉接'}).click()
    await removed
    assert.equal(moved.isClosed(),false)
    assert.equal(moved.url(),'about:blank')
    assert.deepEqual(await focused(),main)
    await page.getByText('已暫停',{exact:true}).waitFor()
    await page.reload()
    await page.getByText('已暫停',{exact:true}).waitFor({timeout:3000})
    assert.equal(run(()=>relay.connected()),false)
    await page.getByRole('button',{name:'繼續轉接'}).click()
    await ready()
    assert.equal(run(()=>relay.connected()),true)
    phase='403'
    await assert.rejects(run(()=>relay.getChapterPages(denied)),/403/)
    const count=requests.length
    await assert.rejects(run(()=>read(4)),/403/)
    assert.equal(requests.length,count)
    assert.equal(requests.at(-1),denied.url)
    assert.deepEqual(await focused(),main)
  }finally{
    relay.stop()
    await browser.close()
    child.kill()
    await closed
  }
})
