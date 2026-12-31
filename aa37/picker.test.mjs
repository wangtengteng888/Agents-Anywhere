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
 const failTwice=options.failTwice
 const calls=[],requests=[],catalog=AGENT_CATALOG.filter(a=>ids.includes(a.id))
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
   handler.inspectContext=async p=>{
    requests.push(p)
    if(failTwice&&requests.length===1)throw Error('inspect fixture failed')
    if(failTwice&&requests.length===2)return {...session('inspect'),selections:[]}
    const option=(id,...values)=>({id,role:id,label:id,kind:'single',value:values[0],options:values.map(value=>({value,label:value}))})
    return {...session('inspect'),selections:[option('model','M1','M2'),option('effort','low','high'),option('permission','ask','full')]}
   }
   handler.createSession=async p=>{requests.push(p);return {session:session('created')}}
   return {handler,close:async()=>{},onExit:()=>()=>{},protocolVersion:null}
  },...options})
 const svc=new AgentsService({stateDb,cacheDb,catalog,hub,resolveCaller})
 t.after(async()=>{await hub.dispose();stateDb.close();cacheDb.close()})
 return {hub,svc,calls,requests,stateDb,clock,dir}
}
for(const platform of ['ios','desktop'])for(const agent of ids)test(platform+' load real model choices before first send: '+agent,async t=>{
 const {hub,calls,requests,dir}=lab(t,{},platform)
 hub.start()
 const p={agent,cwd:dir}
 const preview=await hub.inspectContext(p,{})
 assert.deepEqual(calls,[])
 const button=preview.selections.find(o=>o.role==='model')
 assert.ok(button,'missing model load option')
 const load=button.options.find(o=>o.label==='启动并加载模型')
 assert.ok(load&&load.value!==button.value)
 const draft_selections={[button.id]:load.value}
 const live=await hub.inspectContext({...p,draft_selections},{})
 assert.deepEqual(calls.map(c=>c.id),[agent])
 assert.deepEqual(live.selections.map(s=>s.id),['model','effort'])
 assert.deepEqual(live.selections[0].options.map(o=>o.value),['M1','M2'])
 assert.equal(requests.length,1)
 assert.equal(requests[0].draft_selections,undefined)
 const changed=await hub.inspectContext({...p,draft_selections:{...draft_selections,model:'M2'}},{})
 assert.equal(changed.selections[0].value,'M2')
 assert.deepEqual(requests[1].draft_selections,{model:'M2'})
 assert.deepEqual(calls.map(c=>c.id),[agent])
})
test('no activation on passive query or reconnect; owner-only load; no marker forwarded to create',async t=>{
 const caller={kind:'remote_e2e_client',role:'owner',clientPlatform:'ios',tunnelSealed:true,e2ePeerKey:'test',clientId:'e2e:test',tunnelId:'T',surface:'remote'}
 const {hub,calls,requests,dir}=lab(t,{},'ios',{resolveCaller:()=>caller})
 const p={agent:'dsh',cwd:dir}
 const [choice]=(await hub.inspectContext(p,{})).selections
 const draft_selections={[choice.id]:choice.options[1].value}
 for(const patch of [{role:'collaborator'},{tunnelSealed:false},{shareId:'foo'},{clientPlatform:'cli'}]){
  const restore=Object.keys(patch).map(k=>[k,caller[k]])
  Object.assign(caller,patch)
  assert.deepEqual((await hub.inspectContext(p,{})).selections,[])
  await assert.rejects(hub.inspectContext({...p,draft_selections},{}),/重新选择/)
  Object.assign(caller,Object.fromEntries(restore))
 }
 for(const agent of ids)await hub.inspectContext({agent},{})
 await assert.rejects(hub.inspectContext({agent:'codex',draft_selections},{}),/重新选择/)
 await assert.rejects(hub.inspectContext({...p,draft_selections},{signal:AbortSignal.abort()}),/cancelled/)
 await assert.rejects(hub.createSession({...p,selections:draft_selections},{}),/等待/)
 assert.deepEqual(calls,[])
 const pending=()=>hub.inspectContext({...p,draft_selections},{})
 await Promise.all([pending(),pending()])
 assert.equal(calls.length,1)
 assert.equal(requests.length,2)
 const result=await hub.createSession({...p,selections:{model:'M2',effort:'high'}},{})
 assert.equal(result.session.id,'dsh:created')
 assert.deepEqual(requests.at(-1).selections,{model:'M2',effort:'high'})
 assert(!JSON.stringify(requests).includes(choice.id))
})
test('attach-only uses existing DSH only, never starts NEXT',async t=>{
 const {hub,calls}=lab(t,{dsh:'attach'},'ios')
 const [choice]=(await hub.inspectContext({agent:'dsh'},{})).selections
 assert.equal(choice.options[1].label,'连接并加载模型')
 await hub.inspectContext({agent:'dsh',draft_selections:{[choice.id]:choice.options[1].value}},{})
 assert.deepEqual(calls,[{id:'dsh',auto:false}])
})
test('disabled agent, pending queue recovery and LAN',async t=>{
 const {hub,calls}=lab(t,{},'ios',{codexWatchTrial:{mode:'release',quarantinedThread:'recovery',trace:()=>{}},
  resolveCaller:()=>({kind:'lan_e2e_client',surface:'lan',clientPlatform:'ios',role:'owner',e2ePeerKey:'T',clientId:'e2e:T'})})
 const [choice]=(await hub.inspectContext({agent:'dsh'},{})).selections
 await hub.disableAgent('dsh')
 await assert.rejects(hub.inspectContext({agent:'dsh',draft_selections:{[choice.id]:choice.options[1].value}},{}),/not enabled/)
 assert.deepEqual(calls,[])
 hub.start()
 await hub.scan()
 await pause(100)
 assert.deepEqual(calls.map(x=>x.id),['codex'])
})
test('iOS prunes marker, changes model then effort, implicit create never sends permissions',async t=>{
 const {hub,calls,requests}=lab(t,{},'ios')
 const agent='dsh',inspect=draft_selections=>hub.inspectContext({agent,draft_selections},{})
 const [choice]=(await inspect()).selections
 const first=await inspect({[choice.id]:choice.options[1].value})
 assert(!first.selections.some(s=>s.id===choice.id))
 const second=await inspect({model:'M2'})
 assert.deepEqual(second.selections.map(s=>s.id),['model','effort'])
 const third=await inspect({model:'M2',effort:'high'})
 const selections=Object.fromEntries(third.selections.map(s=>[s.id,s.value]))
 await hub.createSession({agent,selections},{})
 assert.deepEqual(requests.at(-1).selections,{model:'M2',effort:'high'})
 assert.equal(calls.length,1)
 assert.equal((await inspect()).selections.at(-1).id,'permission')
 assert.equal((await inspect({model:'M1',permission:'full'})).selections.at(-1).value,'full')
})
test('retry missing models and failed inspect without creating or leaking fields',async t=>{
 const {hub,requests,calls}=lab(t,{},'ios',{failTwice:true})
 const inspect=draft_selections=>hub.inspectContext({agent:'dsh',draft_selections},{})
 let [choice]=(await inspect()).selections
 for(let i=0;i<2;i++){
  const action=choice.options[1].value
  ;[choice]=(await inspect({[choice.id]:action})).selections
  assert.match(choice.options[1].label,/重试/)
  assert(!choice.options.some(o=>o.value===action))
 }
 const ready=await inspect({[choice.id]:choice.options[1].value})
 assert.equal(ready.selections[0].id,'model')
 assert.equal(calls.length,1)
 assert.equal(requests.length,3)
 assert(!JSON.stringify(requests).includes('aa_load_model_list'))
})
test('selecting the idle row still allows direct send, no startup for stale drafts',async t=>{
 const {hub,calls,requests}=lab(t,{},'ios')
 const agent='dsh'
 const [choice]=(await hub.inspectContext({agent},{})).selections
 const selections={[choice.id]:choice.value}
 for(const draft_selections of [selections,{model:'stale'},{...selections,effort:'low'}]){
  assert.equal((await hub.inspectContext({agent,draft_selections},{})).selections[0].id,choice.id)
 }
 await assert.rejects(hub.setSelections({session_id:'dsh:cached',values:selections},{}),/等待/)
 assert.deepEqual(calls,[])
 await hub.createSession({agent,selections},{})
 assert.deepEqual(requests.at(-1).selections,{})
 assert.equal(calls.length,1)
})
