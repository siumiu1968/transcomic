import {copyFile, mkdir} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import path from 'node:path'

const root=fileURLToPath(new URL('../',import.meta.url))
const out=path.resolve(process.argv[2]??path.join(root,'../TransComic-Mac'))
await mkdir(out,{recursive:true,mode:0o700})
for(const name of ['manifest.json','reader.js','browse.js','worker.js','control.js']){
  await copyFile(path.join(root,'mac/extension',name),path.join(out,name))
}
await copyFile(path.join(root,'server/chrome/archive.js'),path.join(out,'archive.js'))
await copyFile(path.join(root,'public/icon-1954c1ff.png'),path.join(out,'icon.png'))
console.log(out)
