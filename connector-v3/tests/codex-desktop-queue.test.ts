import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aa23Text, terminalRecorded } from "../src/host/windows-desktop-queue.js";
import { matchesIdle } from "../src/host/windows-owner-status.js";
import { StateDb } from "../src/storage/state-db.js";
import { DesktopQueue } from "../src/runtime/agents/codex-desktop-queue.js";
import type { LabHandoff } from "../src/runtime/agents/codex-handoff-lab.js";
import type { CallerIdentity } from "../src/common/caller.js";

async function fixture(t: TestContext, windows=false, confirmOwner?:(turn?:string)=>Promise<boolean>,
  confirmTerminal?:(turn:string,status:string)=>Promise<boolean>, allowText?:(s:string)=>boolean) {
  const dir = mkdtempSync(join(tmpdir(), "queue-test-"));
  let db = new StateDb(dir);
  t.after(() => db.close());
  db.upsertProfileAuth("p", "http://127.0.0.1", "u", {
    accessToken: "fixture", accessLevel: "full", user: { id: "u" },
  });
  db.setActiveProfileId("p");
  const pair = {profileId: "p", clientPubKey: "key", clientLabel: "test", platform: "ios"};
  const {pairedAt} = db.upsertPairedClient(pair);
  const c: CallerIdentity = {surface:"remote", kind:"remote_e2e_client", clientId:"e2e:key",
    e2ePeerKey:"key", clientPlatform:"ios", tunnelId:"t", tunnelSealed:true, role:"owner", userId:"u"};
  const thread = randomUUID(), id = randomUUID();
  const p = {session_id: "codex:" + thread, client_msg_id:id, parts:[{type:"text" as const,text:"test"}]};
  const s = {writes:0, reads:0, valid:true, ready:true, fail:false, clientId:"", status:"completed",
    onRead:()=>{}, queue:0, refreshes:0, sync:true, turn:"T1", probe:async()=>true};
  const target = {allowText,confirmOwner, confirmTerminal, thread, cwd:dir, profile:"p", user:"u", peer:"key", pairedAt, desktopReady:()=>windows?s.probe():s.ready,
    ...(windows ? {bindingLive:()=>s.valid} : {})};
  const adapter = {
    handoffStatus: () => "read_only",
    inspectDesktop: async () => {
      s.reads++; s.onRead();
      return {queued:s.queue,turns:[{id:s.turn,status:s.status,items:[{type:"userMessage", clientId:s.clientId}]}]};
    },
    queueText: async () => { s.writes++; if (s.fail) throw Error("lost ack"); return "receipt"; },
    refreshDesktop: async () => { s.refreshes++; return s.sync; },
  } as unknown as LabHandoff;
  const open = async () => {
    const q = new DesktopQueue(db,target);
    q.bind({adapter, tunnel:"t", valid:()=>s.valid, changed:()=>{}});
    await q.refresh(true);
    return q;
  };
  let q=await open();
  return {p,c,s,id,adapter,decorate:q.decorate.bind(q),
    overlap:()=>q.bind({adapter, tunnel:"t", valid:()=>true, changed:()=>{}}),
    resetView:()=>q.clear(),drain:()=>q.beginDrain(),
    bind:()=>q.bind({adapter, tunnel:"t", valid:()=>true, changed:()=>{}}),
    detached:()=>q.reconcile({adapter,tunnel:"t",valid:()=>s.valid,changed:()=>{}}),
    send:(msg=p,caller=c)=>q.send(msg,caller),
    refresh:()=>q.refresh(),
    pairAgain:()=>{
      assert.ok(db.revokePairedClient("p","key"));
      assert.notEqual(db.upsertPairedClient({...pair, pairedAt:"another-generation"}).pairedAt, pairedAt);
    },
    logout:()=>db.setActiveProfileId(null),
    restart:async()=>{q.clear();db.close();db=new StateDb(dir);q=await open();},
  };
}

for (const text of ["禁止调用工具，只回复aa23-wifi","禁止调用工具，只回复 aa23-wifi","禁止调用工具，只回复AA23-WIFI",
    "禁止调用工具，只回复 AA23-WIFI","禁止调用工具，只回复 aa23-5g"]) {
  test("AA23 phone sends "+text,async t=>{
    const f=await fixture(t,true,undefined,undefined,aa23Text);
    await f.send({...f.p,parts:[{type:"text",text}]});
    assert.equal(f.s.writes,1);
  });
}
test("AA23 rejects extra instructions, other codes and other callers",async t=>{
  const f=await fixture(t,true,undefined,undefined,aa23Text);
  for(const text of ["禁止调用工具，只回复 AA23-WIFI 之后打开文件","禁止调用工具，只回复 AA23-OTHER"])
    await assert.rejects(f.send({...f.p,parts:[{type:"text",text}]}),/AA23-WIFI/);
  await assert.rejects(f.send({...f.p,parts:[{type:"text",text:"禁止调用工具，只回复 AA23-WIFI"}]},
    {...f.c,clientPlatform:"web"}));
  assert.equal(f.s.writes,0);
});

test("lost acknowledgement persists across DB reopen and queue disappearance",async t=>{
  const f=await fixture(t);
  f.s.fail=true;
  await assert.rejects(f.send(),/排队结果待核实/);
  await f.restart();
  await assert.rejects(f.send());
  const next={...f.p,client_msg_id:randomUUID()};
  await assert.rejects(f.send(next));
  f.s.clientId=f.id; f.s.status="inProgress";
  await f.refresh(); await assert.rejects(f.send(next));
  f.s.status="completed"; f.s.sync=false;
  await f.refresh(); await assert.rejects(f.send(next));
  assert.equal(f.s.writes,1);
  f.s.sync=true; f.s.fail=false;
  await f.refresh();
  await assert.rejects(f.send());
  await f.send(next);
  assert.equal(f.s.writes,2);
});

test("concurrent and post-restart duplicate returns one receipt; content change refused",async t=>{
  const f=await fixture(t);
  const [a,b]=await Promise.all([f.send(),f.send()]);
  assert.deepEqual(a.result,b.result);
  assert.equal(b.deduplicated,true);
  f.s.clientId=f.id;
  await f.refresh(); await f.restart();
  assert.deepEqual((await f.send()).result,a.result);
  await assert.rejects(f.send({...f.p,parts:[{type:"text",text:"mismatch"}]}));
  assert.equal(f.s.writes,1);
});

for(const why of ["pair","account","transport","desktop","occupied","interrupted","preexisting"]) {
  test("preflight refuses changed "+why,async t=>{
    const f=await fixture(t);
    f.s.onRead=()=>{
      if(why==="pair") f.pairAgain();
      if(why==="account") f.logout();
      if(why==="transport") f.s.valid=false;
      if(why==="desktop") f.s.ready=false;
      if(why==="occupied") f.s.queue=1;
      if(why==="interrupted") f.s.status="interrupted";
      if(why==="preexisting") f.s.clientId=f.id;
    };
    await assert.rejects(f.send());
    assert.equal(f.s.writes,0);
  });
}

test("only the current view survives overlap and old view cleanup",async t=>{
  const f=await fixture(t);
  f.resetView();
  const leave=f.bind();
  await f.refresh();
  const end=f.overlap();
  await assert.rejects(f.send());
  leave(); await new Promise(r=>setImmediate(r)); await f.refresh();
  leave();
  await assert.rejects(f.send(f.p,{...f.c,userId:undefined}));
  assert.equal((await f.send()).result.outcome,"queued");
  end();
  await assert.rejects(f.send());
});

test("send waits for idle refresh, deduplicates, and rejects an expired view",async t=>{
  const live=await fixture(t);
  const refresh=live.refresh();
  const pending=Promise.all([live.send(),live.send()]);
  await refresh;
  const results=await pending;
  assert.equal(live.s.writes,1);
  assert.equal(results.filter(r=>r.deduplicated).length,1);
  const f=await fixture(t);
  const reading=f.refresh();
  const waiting=f.send();
  f.resetView();
  await assert.rejects(waiting);
  await reading;
  f.bind();await f.refresh();
  f.s.onRead=()=>f.resetView();
  await assert.rejects(f.send());
  assert.equal(f.s.writes,0);
});

test("a maintenance drain during preflight prevents the first write",async t=>{
  const f=await fixture(t);
  const sending=f.send();
  assert.equal(f.drain(),false);
  await assert.rejects(sending);
  assert.equal(f.s.writes,0);
  assert.equal(f.drain(),true);
});

for(const status of ["failed","interrupted"]){
  test("detached "+status+" reconciles without resending or enabling writes",async t=>{
    const f=await fixture(t);
    await f.send(); f.resetView();
    f.s.clientId=f.id; f.s.status=status;
    await f.detached();
    await assert.rejects(f.send());
    f.bind();await f.refresh();
    await assert.rejects(f.send(),/失败或被中断/);
    const next={...f.p,client_msg_id:randomUUID()};
    await assert.rejects(f.send(next));
    f.s.status="completed";await f.refresh();
    await f.send(next);
    assert.equal(f.s.writes,2);
  });
}

for (const reason of ["disconnect","changed turn","occupied","revoked","stopped","probing"]) {
  test("Windows asynchronous queue preflight: "+reason, async t=>{
    const f=await fixture(t,true);
    let proceed!: () => void;
    const barrier=new Promise<void>(resolve=>{proceed=resolve;});
    let entered!: () => void;
    const start=new Promise<void>(resolve=>{entered=resolve;});
    f.s.probe=async()=>{entered(); await barrier; return reason!=="stopped";};
    const send=f.send();
    await start;
    if (reason==="disconnect") f.s.valid=false;
    if (reason==="changed turn") f.s.turn="T2";
    if (reason==="occupied") f.s.queue=1;
    if (reason==="revoked") f.pairAgain();
    if (reason==="probing") {
      await assert.rejects(f.send({...f.p,client_msg_id:randomUUID()}));
      f.resetView();
    }
    proceed();
    await assert.rejects(send);
    assert.equal(f.s.writes,0);
  });
}

test("live desktop requires local id, root, idle flags and the same completed turn",()=>{
  const cwd=process.cwd();
  const thread={id:"T",hostId:"local",cwd,status:{type:"idle"}};
  const turns=[{id:"last",status:"completed"}];
  const match=(status: {type:string;activeFlags?:unknown})=>
    matchesIdle({thread:{...thread,status},turns},"T",cwd,"last");
  assert.equal(match({type:"idle"}),true);
  for (const type of ["active","notLoaded","unknown","systemError"])
    assert.equal(match({type}),false);
  for (const flag of ["waitingOnApproval","waitingOnUserInput","other"]) {
    assert.equal(match({type:"active",activeFlags:[flag]}),false);
    assert.equal(match({type:"idle",activeFlags:[flag]}),false);
  }
  for (const patch of [{id:"U"},{cwd:cwd+"/sibling"},{hostId:"remote"}])
    assert.equal(matchesIdle({thread:{...thread,...patch},turns},"T",cwd,"last"),false);
  assert.equal(matchesIdle({thread,turns},"T",cwd,"stale"),false);
  assert.equal(matchesIdle({thread,turns:[{id:"last",status:"inProgress"}]},"T",cwd,"last"),false);
});

for (const mode of ["timeout","refused","revoked","offline","changed turn","new queue","lost owner","confirmed"]) {
  test("one desktop read per explicit submit, never on watch: "+mode,async t=>{
    let count=0;
    const f=await fixture(t,true,async turn=>{
      count++;
      assert.equal(turn,"T1");
      if (mode==="timeout") throw Error("relay timeout");
      if (mode==="revoked") f.pairAgain();
      if (mode==="offline") f.resetView();
      if (mode==="changed turn") f.s.turn="T2";
      if (mode==="new queue") f.s.queue=1;
      if (mode==="lost owner") f.s.probe=async()=>false;
      return mode!=="refused";
    });
    await f.refresh();
    assert.equal(count,0);
    if (mode==="confirmed") {
      assert.equal((await f.send()).result.outcome,"queued");
      assert.ok((await f.send()).deduplicated);
    } else await assert.rejects(f.send());
    assert.equal(count,1);
    assert.equal(f.s.writes,mode==="confirmed"?1:0);
  });
}

for (const detached of [false,true]) {
  test("no premature interruption in "+(detached?"reconnect":"watch"), async t=>{
    let done=false;
    // The initial desktop turn is complete. Only the new queued turn lacks a terminal event.
    const f=await fixture(t,true,undefined,async (turn,status)=>
      status==="completed" && (turn==="T1" || done&&turn==="T2"));
    await f.send();
    f.s.turn="T2";
    f.s.clientId=f.id;
    f.s.status="interrupted";
    if (detached) {
      f.resetView(); await f.detached(); await f.restart();
    } else await f.refresh();
    assert.deepEqual((await f.send()).result,{outcome:"queued",queue_id:"receipt"});
    const next={...f.p,client_msg_id:randomUUID()};
    f.s.status="completed";
    await f.refresh();
    await assert.rejects(f.send(next));
    done=true;
    if (detached) {
      f.resetView(); await f.detached(); await f.restart();
    } else await f.refresh();
    assert.equal((await f.send()).deduplicated,true);
    await f.send(next);
    assert.equal(f.s.writes,2);
  });
}
test("durable matching event for the correct turn, even after a later desktop message",async()=>{
  const file=join(mkdtempSync(join(tmpdir(),"aa21-test-")),"trace.jsonl");
  const row=(type:string,turn_id="T1")=>JSON.stringify({type:"event_msg",payload:{type,turn_id}})+"\n";
  writeFileSync(file,row("task_started")+row("task_complete","T2"));
  assert.equal(await terminalRecorded(file,"T1","interrupted"),false);
  assert.equal(await terminalRecorded(file,"T1","completed"),false);
  writeFileSync(file,row("turn_aborted"));
  assert.equal(await terminalRecorded(file,"T1","interrupted"),true);
  assert.equal(await terminalRecorded(file,"T1","completed"),false);
  writeFileSync(file,row("task_complete")+row("task_started","T2"));
  assert.equal(await terminalRecorded(file,"T1","completed"),true);
  assert.equal(await terminalRecorded(file,"T1","interrupted"),false);
  writeFileSync(file,row("task_complete").trim());
  assert.equal(await terminalRecorded(file,"T1","completed"),false);
});

test("PC turns advance the open watch once, without creating a queued message", async t=>{
  const f=await fixture(t,true,undefined,async (_,status)=>status==="completed");
  const initial=f.s.refreshes;
  await f.refresh();
  assert.equal(f.s.refreshes,initial);
  f.s.turn="T2";
  f.s.status="interrupted";
  await f.refresh();
  assert.equal(f.s.refreshes,initial);
  f.s.status="completed";
  await f.refresh(); await f.refresh();
  assert.equal(f.s.refreshes,initial+1);
  f.s.turn="T3";
  await f.refresh();
  assert.equal(f.s.refreshes,initial+2);
  assert.equal(f.s.writes,0);
});
test("a failed desktop timeline refresh is retried without re-enabling stale input",async t=>{
  const f=await fixture(t,true,undefined,async()=>true);
  const initial=f.s.refreshes;
  f.s.turn="T2";
  f.s.sync=false;
  await f.refresh();
  await assert.rejects(f.send());
  assert.equal(f.s.writes,0);
  f.s.sync=true;
  await f.refresh(); await f.refresh();
  assert.equal(f.s.refreshes,initial+2);
});
test("revocation during desktop evidence check blocks the timeline refresh",async t=>{
  let revoke=()=>{};
  const f=await fixture(t,true,undefined,async()=>{revoke();return true});
  const initial=f.s.refreshes;
  f.s.turn="T2";
  revoke=()=>f.pairAgain();
  await f.refresh();
  assert.equal(f.s.refreshes,initial);
  await assert.rejects(f.send());
});

test("cached updates cannot re-enable protected actions or expose a send route to another caller",async t=>{
  const f=await fixture(t,true,undefined,async()=>true);
  const open={supported:true,available:true};
  const session={id:f.p.session_id,title:"previous",capabilities:{
    send:open,rename:open,interrupt:open,unrecognized:open},commands:[{}],actions:[{}]} as unknown as
    Parameters<DesktopQueue["decorate"]>[0];
  const active=f.decorate(session,f.c);
  assert.equal(active.capabilities.send.available,true);
  assert.equal(active.capabilities.rename.available,false);
  assert.equal(active.capabilities.unrecognized?.available,false);
  assert.equal(active.actions?.length,0);
  const guest=f.decorate(session,{...f.c,tunnelId:"different"});
  assert.equal(guest.capabilities.send.available,false);
  assert.equal(guest.capabilities.interrupt.available,false);
  assert.equal(session.capabilities.rename.available,true);
  const other={...session,id:"codex:other"};
  assert.equal(f.decorate(other,f.c),other);
});

for (const reason of ["timeout","approval"]) {
  test("a refused owner check stays paused across polls and reconnect until a new completed turn: "+reason, async t=>{
    let reads=0;
    const f=await fixture(t,true,async()=>{
      if (++reads>1) return true;
      if(reason==="timeout")throw Error("unavailable");
      return false;
    });
    const session={id:f.p.session_id, title:"target",capabilities:{send:{supported:true,available:true}}} as unknown as Parameters<DesktopQueue["decorate"]>[0];
    await assert.rejects(f.send());
    await f.refresh();
    await f.refresh();
    const paused=f.decorate(session,f.c);
    assert.equal(paused.capabilities.send.available,false);
    assert.match(paused.title,/电脑续写/);
    await assert.rejects(f.send());
    assert.equal(reads,1);
    assert.equal(f.s.writes,0);
    f.resetView();
    f.bind();
    await f.refresh();
    assert.equal(f.decorate(session,f.c).capabilities.send.available,false);
    f.s.turn="T2";
    f.s.status="inProgress";
    await f.refresh();
    assert.equal(f.decorate(session,f.c).capabilities.send.available,false);
    f.s.status="completed";
    await f.refresh();
    assert.equal(f.decorate(session,f.c).capabilities.send.available,true);
    await f.send();
    assert.equal(reads,2);
    assert.equal(f.s.writes,1);
  });
}
