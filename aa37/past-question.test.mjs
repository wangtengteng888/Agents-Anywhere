import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {LocalQuestionView} from './work/connector-v3/dist/src/runtime/agents/local-question-view.js'
const id='codex:'+randomUUID()
const q=(call)=>({type:'agentMessage',id:call,questions:[{title:'question'}]})
const user={type:'userMessage',content:[{type:'text',text:'continue'}]}
const form=(call,turn)=>({id:'int_codex_async_input_'+createHash('sha256').update(call).digest('hex').slice(0,32),
 item_id:call,turn_id:turn,role:'question',blocking:false,ext:{'codex/method':'request_user_input_async'}})
test('historical forms leave the composer after a later user message, approvals and new forms survive',()=>{
 const view=new LocalQuestionView('checks')
 const calls=Array.from({length:5},()=> 'call_'+randomUUID())
 const old=calls.slice(0,4).map((c,i)=>form(c,'T'+i))
 const latest=form(calls[4],'T3')
 const page=old.map((f,i)=>({id:f.turn_id,status:i<2?'completed':'interrupted',items:[user,q(f.item_id)]}))
 page[3].items.push(user,q(latest.item_id))
 const keep=[latest,{...old[0],blocking:true},{...old[1],role:'approval'},{...old[2],turn_id:'unknown'}]
 const raw={session:{id,status:'idle'},interactions:[...old,...keep]}
 view.observePage?.(id,page.reverse())
 assert.deepEqual(view.snapshot(id,raw).interactions,keep)
 assert.deepEqual(view.event(id,{type:'interactions_upsert',interactions:raw.interactions}).interactions,keep)
 assert.equal(view.snapshot('codex:other',raw).interactions.length,8)
 view.observePage(id,page.slice(0,1))
 assert.deepEqual(view.snapshot(id,raw).interactions,keep)
 assert.equal(raw.interactions.length,8)
})
test('unknown, active or partial turns do not remove an outstanding question',()=>{
 const view=new LocalQuestionView('checks')
 const f=form('call_'+randomUUID(),'now')
 const session={id,status:'idle'}
 for(const status of ['inProgress','unknown','failed']){
  view.observePage?.(id,[{id:'now',status,items:[q(f.item_id),user]}])
  assert.equal(view.snapshot(id,{session,interactions:[f]}).interactions.length,1)
 }
})
