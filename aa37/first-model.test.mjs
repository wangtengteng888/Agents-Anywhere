import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync} from 'node:fs'
import {resolve} from 'node:path'
import {StateDb} from './work/connector-v3/dist/src/storage/state-db.js'
import {CacheDb} from './work/connector-v3/dist/src/storage/cache-db.js'
import {MultiAgentAapHub} from './work/connector-v3/dist/src/runtime/agents/multi-agent-aap-hub.js'
import {AGENT_CATALOG} from './work/connector-v3/dist/src/runtime/agents/agent-catalog.js'
for (const [last,want] of [['remembered','remembered'],['gone','default'],[undefined,'default']]){
 test('isolated iOS draft -> first send -> warm model options: '+(last??'none'),async t=>{
  const dir=mkdtempSync(resolve('checks/model-')),stateDb=new StateDb(dir),cacheDb=new CacheDb(dir)
  const starts=[], sent=[], changes=[]
  stateDb.upsertAgentConfig('dsh',{enabled:true})
  stateDb.setLastSessionConfig('dsh',{...(last?{model:last}:{}),mode:'old-mode'})
  const hub=new MultiAgentAapHub({stateDb,cacheDb,dataDir:dir,env:{AA36_STARTUP:'{}'},tickIntervalMs:0,
   catalog:AGENT_CATALOG.filter(a=>a.id==='dsh'),probeBinary:async()=>({path:'fixture'}),probeTool:async()=>false,
   resolveCaller:()=>({kind:'remote_e2e_client',role:'owner',clientPlatform:'ios',tunnelSealed:true,e2ePeerKey:'test',clientId:'e2e:test',tunnelId:'T',surface:'remote'}),
   handlerFactory:async({spec})=>{
    starts.push(spec.agentId)
    const choice=(id,value,opts)=>({id,role:id,label:id,kind:'single',value,options:opts.map(value=>({label:value,value}))})
    const selections=[choice('model','default',['default','remembered']),choice('mode','normal',['normal','old-mode'])]
    const session={id:'fixture',title:'fixture',agent:{id:'dsh'},cwd:dir,status:'idle',created_at:new Date().toISOString(),updated_at:new Date().toISOString(),capabilities:{},actions:[],commands:[],selections}
    const handler={getAgents:async()=>({agents:[]}),getSessions:async()=>({sessions:[]}),watchAgents:async function*(){},watchSessions:async function*(){},
     inspectContext:async()=>session,createSession:async()=>({session}),getSession:async()=>({session}),
     setSelections:async p=>{changes.push(...Object.keys(p.values));for(const item of selections)item.value=p.values[item.id]??item.value;return {selections}},
     send:async()=>{sent.push(selections.map(s=>s.value));return {outcome:'started',turn_id:'turn',item_id:'item'}}
    }
    return {handler,close:async()=>{},onExit:()=>()=>{},protocolVersion:null}
   }})
  t.after(async()=>{await hub.dispose();stateDb.close();cacheDb.close()})
  hub.start()
  const preview=await hub.inspectContext({agent:'dsh'},{})
  assert.deepEqual(preview.selections.map(s=>[s.role,s.id,s.value]),[['model','aa_load_model_list_v1','idle']])
  assert.deepEqual(starts,[])
  assert.deepEqual(starts,[])
  await hub.createSession({agent:'dsh',cwd:dir,initial_send:{client_msg_id:'fixture-msg',parts:[{type:'text',text:'fixture'}]}},{})
  assert.deepEqual(sent,[[want,'normal']])
  assert.deepEqual(changes,want==='remembered'?['model']:[])
  assert.deepEqual((await hub.inspectContext({agent:'dsh'},{})).selections[0].options.map(o=>o.value),['default','remembered'])
  assert.deepEqual(starts,['dsh'])
 })
}
