import test,{type TestContext} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdtempSync} from "node:fs";
import path from "node:path";
import {tmpdir} from "node:os";
import {StateDb} from "../src/storage/state-db.js";
import {CodexWatchMonitor} from "../src/runtime/agents/codex-watch-monitor.js";
import type {CallerIdentity} from "../src/common/caller.js";
import type {LabHandoff} from "../src/runtime/agents/codex-handoff-lab.js";
import {rolloutMatches,storeWriter} from "../src/host/windows-phone-queue.js";

function setup(t:TestContext){
  const dir=mkdtempSync(path.join(tmpdir(),"aa-phone-"));
  const db=new StateDb(dir);
  t.after(()=>db.close());
  db.upsertProfileAuth("p","http://127.0.0.1","u",{accessToken:"fixture",accessLevel:"full",user:{id:"u"}});
  db.setActiveProfileId("p");
  db.upsertProfileBinding("p","http://127.0.0.1","u",{mode:"encrypted",deviceId:"device",enrollOnline:true,
    deviceName:"fixture",allowMcp:false,e2ePublicKey:"public",e2ePrivateKey:"test"});
  const pair={profileId:"p",clientPubKey:"peer",platform:"ios",clientLabel:"test"};
  db.upsertPairedClient(pair);
  const c:CallerIdentity={role:"owner",surface:"remote",kind:"remote_e2e_client",userId:"u",clientPlatform:"ios",
    clientId:"e2e:peer",e2ePeerKey:"peer",tunnelId:"t",tunnelSealed:true};
  const s={client:"",turn:"a",resolve:0,writes:0,busy:false,fail:false,ready:true,refresh:0,
    tunnel:new AbortController(),onCheck:()=>{},beforeSend:()=>{}};
  const adapter={handoffStatus:()=>"read_only",
    inspectDesktop:async()=>({queued:0,turns:[{id:s.turn,status:"completed",
      items:[{type:"userMessage",clientId:s.client}]}]}),
    queueText:async (_:string,_text:string,id:string)=>{
      s.writes++;s.beforeSend();s.client=id;
      if(s.fail)throw Error("lost acknowledgement");
      return "receipt";
    },refreshDesktop:async()=>{s.refresh++;return true;}
  } as unknown as LabHandoff;
  const create=(quarantinedThread?:string)=>new CodexWatchMonitor({mode:"release",trace:()=>{},quarantinedThread,
    phoneResolver:async()=>{
      s.resolve++;
      return {cwd:dir,bindingLive:()=>true,confirmTerminal:async()=>true,
        desktopReady:()=>s.ready,confirmOwner:async()=>{s.onCheck();return !s.busy;}};
    }},db,()=>s.tunnel.signal,()=>0,true);
  const mon=create();
  const thread=randomUUID();
  const p={session_id:"codex:"+thread,client_msg_id:randomUUID(),parts:[{type:"text" as const,text:"hello"}]};
  async function watch(id=p.session_id,caller=c,m=mon){
    const signal=new AbortController();
    const w=m.watch(id,caller,signal.signal);
    await w?.snapshot({adapter,current:()=>true,changed:()=>{},idle:()=>true});
    await m.queue?.refresh(true);
    return ()=>{signal.abort();w?.end(true);};
  }
  return {db,mon,s,c,thread,p,watch,create,pair};
}
test("two unrelated desktop conversations can alternate without preset ids",async t=>{
  const {mon,s,c,p,watch}=setup(t);
  const close=await watch();
  const next={...p,session_id:"codex:"+randomUUID(),client_msg_id:randomUUID()};
  assert.equal((await mon.queue!.send(p,c)).result.outcome,"queued");
  await assert.rejects(mon.queue!.send(next,c));
  s.turn="b";
  await mon.sweep();
  assert.equal((await mon.queue!.send(p,c)).deduplicated,true);
  s.turn="c";s.client="";
  await mon.sweep();
  assert.ok(s.refresh>=2);
  close();
  assert.equal(mon.protectedId,undefined);
  assert.ok(mon.phone!.previouslyQueued(p.session_id,p.client_msg_id));
  assert.ok(!mon.phone!.previouslyQueued(next.session_id,p.client_msg_id));
  await watch(next.session_id);
  assert.equal((await mon.queue!.send(next,c)).result.outcome,"queued");
  assert.equal(s.writes,2);
});
test("no resolver for wrong tunnel, share, nonowner, plain, web, foreign id or revoked pair",async t=>{
  const {mon,s,c,p,watch,db}=setup(t);
  for(const patch of [{userId:"other"},{clientPlatform:"web" as const},{role:"collaborator" as const},
    {shareId:"shared"},{tunnelSealed:false},{clientId:"other"},{tunnelId:""},{kind:"remote_plain_client" as const}])
    await watch(p.session_id,{...c,...patch});
  await watch("codex:../other");await watch("dsh:"+randomUUID());
  db.revokePairedClient("p","peer");await watch();
  assert.equal(mon.queue,undefined);assert.equal(s.resolve,0);
});
for(const mode of ["busy","revoked","reconnected","closed","owner changed"]){
  test("revalidate after desktop check: "+mode,async t=>{
    const {mon,s,c,p,watch,db}=setup(t);
    const close=await watch();
    s.onCheck=()=>{
      if(mode==="busy")s.busy=true;
      if(mode==="revoked")db.revokePairedClient("p","peer");
      if(mode==="reconnected")s.tunnel=new AbortController();
      if(mode==="closed")close();
      if(mode==="owner changed")s.ready=false;
    };
    await assert.rejects(mon.queue!.send(p,c));
    assert.equal(s.writes,0);
  });
}
test("lost ack blocks retarget, restart reconciles original, never repeats",async t=>{
  const {mon,s,c,p,thread,watch,create}=setup(t);
  const close=await watch();
  s.fail=true;
  await assert.rejects(mon.queue!.send(p,c));
  close();
  await watch("codex:"+randomUUID());
  assert.equal(mon.protectedId,p.session_id);
  assert.equal(mon.queue,undefined);
  mon.dispose();
  const after=create(thread);
  s.turn="b";
  const leave=await watch(p.session_id,c,after);
  assert.ok(after.queue);
  await assert.rejects(after.queue!.send(p,c));
  leave();
  assert.equal(after.protectedId,undefined);
  assert.equal(s.writes,1);
});
test("simultaneous watches cannot retarget a live route or alter its recovery marker",async t=>{
  const {mon,db,watch,p}=setup(t);
  const other="codex:"+randomUUID();
  const [close,leave]=await Promise.all([watch(),watch(other)]);
  assert.equal(mon.protectedId,p.session_id);
  assert.equal(db.getKv("windows-desktop-queue-v1"),p.session_id.slice(6));
  leave();close();
  await watch(other);
  assert.equal(mon.protectedId,other);
});
test("shutdown closes the route for new submissions",async t=>{
  const {mon,s,c,p,watch}=setup(t);
  await watch();
  assert.ok(mon.phone!.beginDrain());
  await assert.rejects(mon.queue!.send(p,c));
  assert.equal(s.writes,0);
});
test("a new pairing cannot claim a previous receipt",async t=>{
  const {mon,c,p,pair,watch,db}=setup(t);
  const close=await watch();
  await mon.queue!.send(p,c);close();
  db.revokePairedClient("p","peer");
  db.upsertPairedClient({...pair,pairedAt:"replacement"});
  await watch();
  assert.equal(mon.queue,undefined);
  assert.equal(mon.protectedId,p.session_id);
});
test("Store parent and rollover path must belong to the same desktop and thread",()=>{
  const base=path.resolve("store"),app=path.join(base,"app"),id=randomUUID();
  const report=["900001","134431739408867565",path.join(app,"resources","codex.exe"),
    "900002","134431739395189220",path.join(app,"ChatGPT.exe")].join("\n");
  assert.ok(storeWriter(report,base));
  assert.ok(!storeWriter(report,path.resolve("other")));
  assert.ok(!storeWriter(report.replace("ChatGPT.exe","shell.exe"),base));
  const file=path.join(base,"sessions","2026","01","01","rollout-demo-"+id+".jsonl");
  assert.ok(rolloutMatches(base,file,id));
  assert.ok(!rolloutMatches(base,file,randomUUID()));
});
