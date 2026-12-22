// Run with Android Build Tools on PATH. Output stays separate from the private site.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const [, , input, output, notes] = process.argv
if (!input || !output || !notes?.trim()) {
  throw new Error('Usage: node downloads/package.mjs signed.apk new-directory "更新說明"')
}
const apk = resolve(input)
const badging = execFileSync('aapt', ['dump', 'badging', apk], { encoding: 'utf8' })
const info = /^package: name='org\.aulama\.transcomic' versionCode='(\d+)' versionName='(\d{1,8}\.\d{1,8}\.\d{1,8})'/m.exec(badging)
if (!info || /^application-debuggable/m.test(badging)) throw new Error('Expected TransComic release APK')
const versionCode = Number(info[1])
const versionName = info[2]
const filename = 'aulama-transcomic-' + versionName + '.apk'
mkdirSync(output)
const artifact = join(output, filename)
copyFileSync(apk, artifact)
const signature = execFileSync('apksigner', ['verify', '--print-certs', artifact], { encoding: 'utf8' })
const signers = [...signature.matchAll(/^Signer #\d+ certificate SHA-256 digest: (\w+)$/gm)]
if (signers.length !== 1 || signers[0][1].toLowerCase() !== '7c9dd6b1579d516fda7fc4b9bbc41917e2b1e4f60a0d9c2877d08a32a1160cbb') {
  throw new Error('Not signed by the TransComic release key')
}
const data = readFileSync(artifact)
const manifest = JSON.stringify({
  versionName, versionCode, size: data.length, sha256: createHash('sha256').update(data).digest('hex'),
  notes: { 'zh-Hant': notes.trim() }, url: 'https://aulama.org/transcomic-downloads/' + filename,
}, null, 2) + '\n'
if (versionCode < 1 || versionCode > 2147483647 || data.length > 64 * 1024 * 1024
  || Buffer.byteLength(manifest) > 32 * 1024) throw new Error('Release exceeds Android updater limits')
for (const file of ['center.css', 'center.js', 'index.html', 'signin.js', 'signin.html']) {
  copyFileSync(new URL(file, import.meta.url), join(output, file))
}
for (const [src, dest] of [
  ['public/logo-1954c1ff.png', 'logo.png'], ['src/reading.webp', 'reading.webp'],
  ['public/fonts/rounded-hk-eb0a4111.woff2', 'rounded.woff2'],
  ['public/fonts/ResourceHanRounded-OFL.txt', 'ResourceHanRounded-OFL.txt'],
]) {
  copyFileSync(new URL('../' + src, import.meta.url), join(output, dest))
}
writeFileSync(join(output, 'aulama-transcomic.json'), manifest)
