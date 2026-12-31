import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync} from 'node:fs'
import {resolve,join} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'
const src='./work'
const load=n=>import(src+'/connector-v3/dist/src/'+n+'.js')
const {StateDb}=await load('storage/state-db'),{CacheDb}=await load('storage/cache-db')
const {MultiAgentAapHub}=await load('runtime/agents/multi-agent-aap-hub')
const {AGENT_CATALOG}=await load('runtime/agents/agent-catalog')
const {AgentsService}=await load('services/agents-service')
const ids=['codex','antigravity','dsh']
function lab(t,policy={},platform='desktop',options={}){
 const dir=mkdtempSync(resolve('checks/start-')),stateDb=new StateDb(dir),cacheDb=new CacheDb(dir)
 const calls=[],catalog=AGENT_CATALOG.filter(a=>ids.includes(a.id))
 for(const id of ids){
  stateDb.upsertAgentConfig(id,{enabled:true})
  stateDb.upsertSessionMeta({agentId:id,id:id+':cached',nativeSessionId:'cached',title:id+' cached',cwd:dir})
 }
 const resolveCaller=()=>platform==='desktop'?{kind:'local_client',surface:'local',clientPlatform:'desktop'}:
 {kind:'remote_e2e_client',role:'owner',clientPlatform:'ios',tunnelSealed:true,e2ePeerKey:'test',clientId:'e2e:test',tunnelId:'T',surface:'remote'}
 const clock={now:Date.now()}
 const hub=new MultiAgentAapHub({stateDb,cacheDb,dataDir:dir,resolveCaller,catalog,tickIntervalMs:0,now:()=>clock.now,
  env:{AA36_STARTUP:JSON.stringify(policy),CODEX_HOME:dir},probeBinary:async()=>({path:'fixture'}),probeTool:async()=>false,
  handlerFactory:async({spec,dshAutoStart})=>{
   calls.push({id:spec.agentId,auto:dshAutoStart})
   const handler={getAgents:async()=>({agents:[]}),getSessions:async()=>({sessions:[]}),watchAgents:async function*(){},watchSessions:async function*(){}}
   const session=id=>({id,title:id,agent:{id:spec.agentId},cwd:dir,status:'idle',created_at:new Date().toISOString(),updated_at:new Date().toISOString(),capabilities:{},actions:[],commands:[],selections:[]})
   const snapshot=()=>({session:session('cached'),epoch:'e',turns:[],interactions:[],has_more:false})
   handler.getSnapshot=async()=>snapshot()
   handler.watchSession=async function*(){yield {type:'snapshot',snapshot:snapshot()}}
   handler.createSession=async()=>({session:session('created')})
   return {handler,close:async()=>{},onExit:()=>()=>{},protocolVersion:null}
  },...options})
 const svc=new AgentsService({stateDb,cacheDb,catalog,hub,resolveCaller})
 t.after(async()=>{await hub.dispose();stateDb.close();cacheDb.close()})
 return {hub,svc,calls,stateDb,clock,dir}
}
test('boot keeps all three enabled and serves cached sidebar without spawning helpers',async t=>{
 const {hub,calls}=lab(t)
 hub.start()
 await hub.scan()
 await pause(150)
 assert.deepEqual((await hub.getSessions({summary_only:true},{})).sessions.map(s=>s.id).sort(),ids.map(x=>x+':cached').sort())
 assert.deepEqual(calls,[])
})
for(const surface of ['desktop','ios'])test(surface+' passive refresh, summary and wake never start other agents',async t=>{
 const {hub,svc,calls,stateDb,clock}=lab(t,{},surface)
 hub.start()
 await svc.refresh_sessions(undefined,{})
 await svc.refresh_sessions('dsh',{})
 assert.deepEqual(calls,[])
 await hub.getSession({session_id:'dsh:cached'},{})
 await hub.getAgents({},{})
 const it=hub.watchSessions({summary_only:true},{})
 try{assert.equal((await it.next()).value.sessions.length,3)}finally{await it.return()}
 await pause(100)
 assert.deepEqual(calls,[])
 await Promise.all([hub.ensureStarted('codex'),hub.ensureStarted('codex')])
 assert.deepEqual(calls.map(x=>x.id),['codex'])
 stateDb.setKv('settings',{...stateDb.getSettings(),idleSleepSeconds:60})
 clock.now+=120000
 assert.ok(hub.idleTick())
 await pause(80)
 await hub.getSessions({summary_only:true},{})
 await pause(80)
 assert.deepEqual(calls.map(x=>x.id),['codex'])
 await hub.ensureStarted('antigravity')
 assert.deepEqual(calls.map(x=>x.id),['codex','antigravity'])
})
test('enabling DSH only saves availability until explicitly used',async t=>{
 const {hub,calls}=lab(t)
 await hub.disableAgent('dsh')
 await assert.rejects(hub.ensureStarted('dsh'))
 await hub.enableAgentSoon('dsh')
 await pause(100)
 assert.equal(hub.isEnabled('dsh'),true)
 assert.deepEqual(calls,[])
 await hub.ensureStarted('dsh')
 assert.deepEqual(calls,[{id:'dsh',auto:true}])
})
test('auto opt-in and DSH attach only survive restart and repeated user intent',async t=>{
 const {hub,calls}=lab(t,{codex:'auto',dsh:'attach'})
 hub.start()
 await hub.scan()
 await pause(150)
 assert.deepEqual(calls.map(x=>x.id),['codex'])
 assert.equal(hub.runtimeInfo('dsh').sleeping,true)
 await hub.ensureStarted('dsh')
 await hub.restartAgent('dsh')
 assert.deepEqual(calls.slice(1),[{id:'dsh',auto:false},{id:'dsh',auto:false}])
})
test('cold agent is available for new chats without pretending a process is starting',async t=>{
 const {hub,calls}=lab(t)
 const {agents}=await hub.getAgents({},{})
 assert.equal(agents.length,3)
 for(const row of agents){
  assert.equal(row.status,'ready')
  assert.equal(row.capabilities.create_session.available,true)
  assert.equal(hub.runtimeInfo(row.id).sleeping,true)
 }
 assert.deepEqual(calls,[])
})
for (const op of ['getSnapshot','watchSession','createSession'])test(op+' only starts requested agent',async t=>{
 const {hub,calls,dir}=lab(t,{},'ios')
 hub.start()
 const p={session_id:'dsh:cached'}
 if(op==='watchSession'){
  const controller=new AbortController()
  const it=hub.watchSession(p,{signal:controller.signal})
  try{assert.equal((await it.next()).value.snapshot.session.id,p.session_id)}
  finally{controller.abort();await it.return()}
 }else if(op==='getSnapshot') assert.equal((await hub.getSnapshot(p,{})).session.id,p.session_id)
 else assert.equal((await hub.createSession({agent:'dsh',cwd:dir},{})).session.id,'dsh:created')
 assert.deepEqual(calls,[{id:'dsh',auto:true}])
})
test('queue recovery preserves only the necessary Codex runtime',async t=>{
 const {hub,calls}=lab(t,{},'desktop',{codexWatchTrial:{mode:'release',quarantinedThread:'recovery',trace:()=>{}}})
 hub.start()
 await hub.scan()
 await pause(150)
 assert.deepEqual(calls.map(x=>x.id),['codex'])
})
import {mkdirSync,writeFileSync,existsSync} from 'node:fs'
for(const mode of ['attach','demand'])test('real DSH bridge launcher sentinel '+mode,async t=>{
 const {hub,dir,stateDb}=lab(t,{dsh:mode},'desktop',{handlerFactory:undefined})
 const home=join(dir,'synthetic-bridge'),bin=join(home,'bin'),marker=join(home,'started')
 mkdirSync(bin,{recursive:true})
 const sentinel=join(home,'record.mjs')
 writeFileSync(sentinel,"import {writeFileSync} from 'node:fs';writeFileSync("+JSON.stringify(marker)+",'started');process.exit(1)")
 writeFileSync(join(bin,'dsh-agent-bridge.json'),JSON.stringify({version:1,command:process.execPath,args:[sentinel],env:{}}))
 writeFileSync(join(home,'startup.json'),JSON.stringify({enabled:true,timeoutSeconds:2}))
 stateDb.upsertAgentConfig('dsh',{enabled:true,command:'dsh-agent-bridge',args:['--home',home]})
 hub.start()
 await hub.scan()
 assert.equal(existsSync(marker),false)
 await assert.rejects(hub.ensureStarted('dsh'),mode==='attach'?/No running DSH instance/:/DSH/i)
 assert.equal(existsSync(marker),mode==='demand')
})
test('empty composer preflight without explicit selections uses cache, including restored cwd',async t=>{
 const {hub,dir,calls}=lab(t)
 for(const params of [{agent:'codex'},{agent:'dsh',cwd:dir,draft_selections:{}}]){
  const preview=await hub.inspectContext(params,{})
  assert.equal(preview.agent.id,params.agent)
  assert.deepEqual(preview.selections.map(s=>[s.role,s.id,s.value]),[['model','aa_load_model_list_v1','idle']])
  assert.equal(preview.capabilities.send.available,true)
 }
 assert.deepEqual(calls,[])
})
for(const platform of ['desktop','ios'])test(platform+' sees an external Codex conversation on the next tick',async t=>{
 const {DatabaseSync}=await import('node:sqlite')
 const {hub,clock,dir,calls}=lab(t,{},platform)
 const sqlite=new DatabaseSync(join(dir,'state_5.sqlite'))
 t.after(()=>sqlite.close())
 sqlite.exec("create table threads(id text primary key,source text,created_at integer,archived integer)")
 hub.start()
 await hub.ensureStarted('codex')
 await pause(50)
 const handler=hub.runtimes.get('codex').process.handler
 const ctl=new AbortController()
 const it=hub.watchSessions({summary_only:true,cwd:dir},{signal:ctl.signal})
 const id='01234567-1234-4321-8765-0123456789ab'
 let reads=0
 try {
  await it.next()
  sqlite.prepare("insert into threads values(?,'vscode',1,0)").run(id)
  handler.getSessions=async()=>{reads++;return {sessions:[{id,cwd:dir,title:'PC1',agent:{id:'codex'},status:'idle',capabilities:{},created_at:new Date().toISOString(),updated_at:new Date().toISOString(),actions:[],commands:[],selections:[]}]}}
  clock.now+=10000;hub.refreshTick();await pause(60)
  assert.equal(reads,1)
  const timer=setTimeout(()=>ctl.abort(),2000)
  let pushed=false
  try {
   for(let i=0;i<10;i++){
    const {done,value}=await it.next()
    if(done)break
    if(value.type==='session_upsert' && value.session.id==='codex:'+id){
     pushed=true
     break
    }
   }
  } finally {clearTimeout(timer)}
  assert.ok(pushed,'existing project stream must deliver the new chat before a manual refresh')
  const result=await hub.getSessions({summary_only:true,cwd:dir},{})
  assert.ok(result.sessions.some(s=>s.id==='codex:'+id))
  clock.now+=10000;hub.refreshTick();await pause(60)
  assert.equal(reads,1)
  assert.deepEqual(calls.map(c=>c.id),['codex'])
 }finally{await it.return()}
})
