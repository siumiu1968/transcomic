import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Store } from './db.js'
import type { SeriesRow } from './types.js'

export function accountId(headers:Record<string,unknown>, auth:{authMode:string;trustedHeader:string;trustedValue:string}, production:boolean) {
  if (auth.authMode==='off' && !production) return 'development'
  if (auth.authMode!=='proxy'||!auth.trustedValue||headers[auth.trustedHeader]!==auth.trustedValue) return
  const subject=headers['x-aulama-subject']
  if (headers['x-aulama-role']!=='super_admin'||typeof subject!=='string'||
      !/^(?:uid|email|sha256):[A-Za-z0-9._:@-]{1,128}$/u.test(subject)) return
  return createHash('sha256').update('transcomic/account/'+subject).digest('hex')
}

type Reading = {hid:string;id:number;page:number;time:number}
export class Shelf {
  readonly db:DatabaseSync
  constructor(root:string,id:string) {
    if(!/^(?:[a-f0-9]{64}|development)$/u.test(id))throw new Error('無效帳戶')
    const folder=path.resolve(root,'accounts',id)
    fs.mkdirSync(folder,{recursive:true,mode:0o700})
    const file=path.join(folder,'library.sqlite')
    this.db=new DatabaseSync(file)
    fs.chmodSync(file,0o600)
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=4000;
      CREATE TABLE IF NOT EXISTS favorites(hid TEXT PRIMARY KEY,saved_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS reading(hid TEXT PRIMARY KEY,id INTEGER NOT NULL,page INTEGER NOT NULL,time INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS history(id TEXT PRIMARY KEY,owner INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS reused_chapters(chapter_id INTEGER PRIMARY KEY,used_at TEXT NOT NULL);
    `)
  }

  saved(hid:string) { return !!this.db.prepare('SELECT 1 FROM favorites WHERE hid=?').get(hid) }
  save(hid:string,value:boolean) {
    if (value) this.db.prepare('INSERT OR IGNORE INTO favorites VALUES (?,?)').run(hid,Date.now())
    else this.db.prepare('DELETE FROM favorites WHERE hid=?').run(hid)
  }
  items(store:Store):SeriesRow[]{
    const rows=this.db.prepare('SELECT hid FROM favorites ORDER BY saved_at DESC,rowid DESC').all() as {hid:string}[]
    return rows.flatMap(({hid})=>store.getSeries(hid)??[])
  }
  progress(store:Store,id:number,page:number) {
    const chapter=store.getChapter(id)
    if(!chapter||!Number.isSafeInteger(page)||page<1||page>chapter.page_count)return false
    this.db.prepare(`INSERT INTO reading(hid,id,page,time) VALUES(?,?,?,?)
      ON CONFLICT(hid) DO UPDATE SET id=excluded.id,page=excluded.page,time=excluded.time`)
      .run(chapter.series_hid,id,page,Date.now())
    return true
  }
  marks(store:Store) {
    const rows=this.db.prepare('SELECT * FROM reading ORDER BY time DESC LIMIT 80').all() as Reading[]
    return rows.flatMap(r=>{
      const c=store.getChapter(r.id),s=store.getSeries(r.hid)
      if(!s||!c||c.series_hid!==r.hid)return []
      return [{...r,page:Math.min(r.page,Math.max(c.page_count,1)),number:c.number,total:c.page_count,title:s.title,cover:s.poster_url}]
    })
  }
  follow(id:string,owner:boolean){
    this.db.prepare('INSERT OR IGNORE INTO history VALUES(?,?)').run(id,Number(owner))
  }
  recordBatch(submitted:number[],reused:number[]){
    if(!submitted.length&&!reused.length)return
    this.db.exec('BEGIN IMMEDIATE')
    try{
      const remove=this.db.prepare('DELETE FROM reused_chapters WHERE chapter_id=?')
      const use=this.db.prepare('INSERT OR REPLACE INTO reused_chapters VALUES (?,?)')
      const time=new Date().toISOString()
      for(const id of submitted)remove.run(id)
      for(const id of reused)use.run(id,time)
      this.db.exec('COMMIT')
    }catch(error){this.db.exec('ROLLBACK');throw error}
  }
  reused(){
    return this.db.prepare('SELECT * FROM reused_chapters ORDER BY used_at DESC').all() as {chapter_id:number;used_at:string}[]
  }
  history(){
    return new Map((this.db.prepare('SELECT id,owner FROM history ORDER BY rowid DESC').all() as {id:string;owner:number}[])
      .map(r=>[r.id,Boolean(r.owner)]))
  }
}

export class Accounts {
  private readonly shelves=new Map<string,Shelf>()
  constructor(private root:string){}
  for(id:string) {
    let shelf=this.shelves.get(id)
    if(!shelf){shelf=new Shelf(this.root,id);this.shelves.set(id,shelf)}
    return shelf
  }
  close(){for(const s of this.shelves.values())s.db.close();this.shelves.clear()}
}
