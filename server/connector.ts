import fs from 'node:fs'
import path from 'node:path'
import { ComixClient } from './comix.js'
import { connectorServer } from './bridge.js'

const socketPath = process.env.COMIX_LOCAL_SOCKET
if (!socketPath || !path.isAbsolute(socketPath) || !socketPath.endsWith('.sock')) throw new Error('請提供私人連接器的本機 socket 路徑')
process.umask(0o077)
fs.mkdirSync(path.dirname(socketPath), { mode: 0o700, recursive: true })
const folder = fs.statSync(path.dirname(socketPath))
if ((folder.mode & 0o077) !== 0 || folder.uid !== process.getuid?.()) throw new Error('連接器需要私人目錄')
if (fs.lstatSync(socketPath,{throwIfNoEntry:false})?.isSocket()) fs.unlinkSync(socketPath)
const source = new ComixClient()
const server = connectorServer(source)
server.listen(socketPath,()=>console.log('TransComic 私人連接器已啟動'))
const stop=()=>{server.close();void source.close()}
process.once('SIGTERM',stop)
process.once('SIGINT',stop)
