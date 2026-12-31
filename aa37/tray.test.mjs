import {readPolicy,startupMenu} from './work/desktop-v3/dist/src/main/agent-startup.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readdirSync,writeFileSync} from 'node:fs'
import {resolve,join} from 'node:path'
test('tray defaults and isolated choices persist, no startup on invalid data',()=>{
 const home=mkdtempSync(resolve('checks/desk-'))
 const open=()=>startupMenu(home,(zh)=>zh,()=>{},()=>assert.fail('save')).submenu
 const agents=open()
 assert.deepEqual(agents.slice(0,3).map(a=>a.submenu.find(x=>x.checked)?.label),['按需启动','按需启动','按需启动'])
 assert.equal(agents[0].submenu.some(x=>x.label==='仅连接'),false)
 agents[0].submenu.find(x=>x.label==='自动启动').click()
 open()[2].submenu.find(x=>x.label==='仅连接').click()
 assert.deepEqual(readPolicy(home),{codex:'auto',antigravity:'demand',dsh:'attach'})
 assert.equal(readdirSync(home).length,1)
 writeFileSync(join(home,'aa36-startup.json'),'broken')
 assert.deepEqual(readPolicy(home),{codex:'demand',antigravity:'demand',dsh:'attach'})
})
test('invalid policy cannot be overwritten by a single menu change',()=>{
 const dir=mkdtempSync(resolve('checks/damaged-')),file=join(dir,'aa36-startup.json')
 writeFileSync(file,'not json')
 let failed=0
 const items=startupMenu(dir,zh=>zh,()=>{},()=>failed++).submenu
 items[0].submenu[1].click()
 assert.equal(failed,1)
 assert.equal(readFileSync(file,'utf8'),'not json')
})
import {readFileSync} from 'node:fs'
test('EXDEV during replace preserves old settings and cleans staging file',t=>{
 const dir=mkdtempSync(resolve('checks/move-'))
 let failed=0
 const open=()=>startupMenu(dir,zh=>zh,()=>{},()=>failed++).submenu
 open()[2].submenu[2].click()
 const original=readPolicy(dir)
 t.mock.method(fs,'renameSync',()=>{throw Object.assign(Error(),{code:'EXDEV'})})
 syncBuiltinESMExports()
 try{
  open()[0].submenu[1].click()
  assert.equal(failed,1)
  assert.deepEqual(readPolicy(dir),original)
  assert.equal(readdirSync(dir).length,1)
 }finally{t.mock.restoreAll();syncBuiltinESMExports()}
})
import fs from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
