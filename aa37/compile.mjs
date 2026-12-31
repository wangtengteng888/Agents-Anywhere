import {build} from 'esbuild'
import * as asar from '@electron/asar'
import {cpSync,readFileSync,writeFileSync,mkdirSync,existsSync,readdirSync,statSync} from 'node:fs'
import {resolve,join,normalize} from 'node:path'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import assert from 'node:assert/strict'
import {fileURLToPath} from 'node:url'

process.chdir(fileURLToPath(new URL('.',import.meta.url)))
const read=p=>readFileSync(p,'utf8')
const hash=p=>createHash('sha256').update(readFileSync(p)).digest('hex')
const run=(exe,args)=>execFileSync(exe,args,{stdio:'inherit',windowsHide:true})
const copy=(a,b)=>cpSync(a,b,{recursive:true})
assert.equal(process.platform,'win32')
assert.equal(process.arch,'x64')
const work='work',app=work+'/app', stage=work+'/stage'
const conn=work+'/connector-v3', desk=work+'/desktop-v3'
const out=app+'/resources/connector'
const bridge='node_modules/@minhspark/codex-mcp-bridge'
const tsc=p=>run(process.execPath,['node_modules/typescript/bin/tsc','-p',p])
assert(existsSync(stage+'/build/web/index.html') && existsSync(app+'/Agents Anywhere.exe'))
for(const p of ['connector-v3','desktop-v3']){
 for(const n of ['src','generated','tests','tsconfig.json','package.json'])copy('../'+p+'/'+n,work+'/'+p+'/'+n)
}
copy('../contracts/aa-v3',work+'/contracts/aa-v3')
mkdirSync('checks',{recursive:true})
tsc(conn)
mkdirSync(out+'/dist/src',{recursive:true})
const helper=out+'/dist/QueueOwner.exe'
run(join(process.env.SystemRoot,'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
 ['-nologo','-platform:x64','-target:exe','-out:'+normalize(helper),normalize('../connector-v3/scripts/QueueOwner.cs')])
const bundle=out+'/dist/src/cli-bundle.mjs'
const result=await build({
 plugins:[{name:'shared-codex-rpc',setup(ctx){
  ctx.onLoad({filter:/[\\/]codex-handoff-lab\.js$/},({path})=>{
   const js=read(path)
   const dynamic=/const url = new URL\("\.\/rpc\.js", import\.meta\.resolve\("@anywhere-labs\/aap-adapter-codex"\)\);\s*const \{ CodexRpc \} = await import\(url\.href\);/g
   assert.equal([...js.matchAll(dynamic)].length,1)
   return {contents:js.replace(dynamic,'const { CodexRpc } = await import("../../../../../../node_modules/@anywhere-labs/aap-adapter-codex/dist/src/rpc.js");'),loader:'js'}
  })
 }}],
 metafile:true,minifyWhitespace:true,
 stdin:{contents:"export * from './cli.js';export {ConnectorHost} from './host/connector-host.js';export {ownerIdle} from './host/windows-owner-status.js';export {windowsPhoneResolver} from './host/windows-phone-queue.js';",resolveDir:resolve(conn,'dist/src'),loader:'js'},outfile:bundle,bundle:true,platform:'node',format:'esm',
 target:'node22',legalComments:'none',
 banner:{js:'import { createRequire as __aaBundleCreateRequire } from "node:module";\nconst require = __aaBundleCreateRequire(import.meta.url);'},
 external:['@lydell/node-pty','@lydell/node-pty-*','@anthropic-ai/claude-agent-sdk','@anthropic-ai/claude-agent-sdk-*','meshcall-router-*']
})
for(const n of ['native-relay','bridge-account-context']){
 assert(Object.keys(result.metafile.inputs).some(x=>x.endsWith('@minhspark/codex-mcp-bridge/src/'+n+'.mjs')))
}
for(const [a,b] of [['package.json','dist/package.json'],['LICENSE','LICENSE.codex-mcp-bridge'],['src/native/win32-x64/bridge-native.exe','dist/src/native/win32-x64/bridge-native.exe']])copy(bridge+'/'+a,out+'/'+b)
copy('../connector-v3/desktop-entry.mjs',out+'/desktop-entry.mjs')
copy('cli-entry.mjs',out+'/cli-entry.mjs')
writeFileSync(out+'/package.json',JSON.stringify({private:true,type:'module',version:'3.0.1'}))
const pin=desk+'/src/main/queue-recovery.ts'
let code=read(pin)
assert(code.includes(hash(out+'/desktop-entry.mjs')) && code.includes(hash(out+'/dist/src/native/win32-x64/bridge-native.exe')))
for(const [prefix,file] of [['const BUNDLE = "',bundle],['const OWNER_HASH = "',helper]]){
 const i=code.indexOf(prefix)+prefix.length
 assert(i>=prefix.length && /^[0-9a-f]{64}$/.test(code.slice(i,i+64)))
 code=code.slice(0,i)+hash(file)+code.slice(i+64)
}
writeFileSync(pin,code)
tsc(desk)
for(const n of ['src','generated'])cpSync(desk+'/dist/'+n,stage+'/dist/'+n,{recursive:true,filter:p=>!p.endsWith('.map')})
for(const d of [stage,app+'/resources'])copy('../desktop-v3/resources',d+'/resources')
copy('../desktop-v3/config.json',stage+'/config.json')
const meta=JSON.parse(read('desktop-package.json'))
writeFileSync(stage+'/package.json',JSON.stringify(meta))
const archive=app+'/resources/app.asar'
await asar.createPackage(stage,archive)
const compiled=asar.extractFile(archive,normalize('dist/src/main/queue-recovery.js'))
assert(compiled.includes(hash(bundle)) && compiled.includes(hash(helper)))
const manifest={}
for(const file of readdirSync(app,{recursive:true})){
 const path=join(app,file)
 if(!statSync(path).isFile())continue
 assert(!/frpc\.exe|state\.db|desktop-paired|auth\.json|secure-store|\.env$|\.npmrc/i.test(file))
 manifest[file]=hash(path)
}
assert.equal(Object.keys(manifest).length,151)
writeFileSync(work+'/manifest.json',JSON.stringify(manifest,null,2))
console.log('AA43 Windows x64',hash(bundle),hash(archive),Object.keys(manifest).length)
