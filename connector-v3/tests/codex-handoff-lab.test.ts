import test from "node:test";
import assert from "node:assert/strict";
import type { CodexAdapterOptions } from "@anywhere-labs/aap-adapter-codex";
import { LabHandoff } from "../src/runtime/agents/codex-handoff-lab.js";

async function setup(persistentOnly = false, queueOnlyThread?: string, phoneGuard?:(id:string)=>boolean) {
  const calls: string[] = [];
  const overrides = new Map<string, unknown>();
  const rpc: NonNullable<CodexAdapterOptions["rpc"]> = {
    isClosed: false, close() {}, onClose() {}, notify() {}, setServerRequestHandler() {},
    onNotification() { return () => {}; },
    async request<T>(m: string): Promise<T> {
      calls.push(m);
      if (overrides.get(m) instanceof Error) throw overrides.get(m);
      if (overrides.has(m)) return overrides.get(m) as T;
      if (m === "initialize") return {} as T;
      if (m === "thread/read") return { thread: { id: "a", status: { type: "idle" } } } as T;
      if (m.endsWith("/list")) return { data: [], nextCursor: null } as T;
      if (m === "thread/unsubscribe") return { status: "unsubscribed" } as T;
      throw new Error("unsupported");
    },
  };
  let now = 0;
  const adapter = await LabHandoff.open({}, { rpc, persistentOnly, queueOnlyThread, phoneGuard, safe: () => true, now: () => now });
  const state = { exists: true, resumed: true, id: "a", threadId: "a", compacting: false, startingTurn: undefined };
  // Only replace the synthetic state and engine; exercise the real gate and preflight.
  const data = Object.assign(adapter, {
    async syncThreadState(_st: unknown, opts: { forceEmit: boolean }) {
      assert.equal(opts.forceEmit, true);
      calls.push("sync");
      if (overrides.has("sync")) throw overrides.get("sync");
      return { unlocked: false, changed: true };
    },
    syncHeader() {}, applyResumeMeta() {}, states: new Map([["a", state]]),
    engine: { hasSession: () => true, getSession: () => ({ status: "idle" }),
      getSlots: () => [], getTurns: () => [{}], getQueued: () => [], getInteractions: () => [] },
  });
  const fixture = data as unknown as { owners: Set<string>; pending: Map<string,unknown>; rpc: typeof rpc };
  fixture.owners.add("a");
  calls.length = 0;
  return { adapter, fixture, overrides, calls, state, tick: () => { now += 120_000; } };
}

test("AA23 cross-process completion updates the phone queue without deleting pending work",async () => {
  const {adapter,fixture,state,overrides,calls}=await setup(true,"a");
  const native=new URL("./native-features.js",import.meta.resolve("@anywhere-labs/aap-adapter-codex"));
  const {Features}=await import(native.href);
  let queued:{id:string}[]=[];
  const engine={getQueued:()=>queued,setQueued:(_id:string,v:typeof queued)=>{queued=v}};
  const features=new Features(fixture.rpc,engine,"a");
  Object.assign(state,{resumed:false,features});
  const input=[{type:"text",text:"禁止调用工具，只回复aa23-5g",text_elements:[]}];
  const pending={id:"q",clientUserMessageId:"c",input};
  overrides.set("thread/queue/add",{queuedSubmission:pending});
  overrides.set("thread/queue/list",{data:[pending],nextCursor:null});
  await adapter.queueText("a",input[0]!.text,"c");
  assert.deepEqual(queued.map(x=>x.id),["q"]);
  // Another process consumed q. No local notification. Unrelated work must survive.
  const next={...pending,id:"other",clientUserMessageId:"otherClient"};
  overrides.set("thread/queue/list",{data:[next],nextCursor:null});
  assert.equal(await adapter.refreshDesktop("a"),true);
  assert.deepEqual(queued.map(x=>x.id),["other"]);
  overrides.set("thread/queue/list",new Error("offline"));
  await assert.rejects(adapter.refreshDesktop("a"),/offline/);
  assert.deepEqual(queued.map(x=>x.id),["other"]);
  overrides.set("thread/queue/list",{data:[],nextCursor:null});
  assert.equal(await adapter.refreshDesktop("a"),true);
  assert.deepEqual(queued,[]);
  assert.equal(calls.filter(x=>x==="thread/queue/add").length,1);
  assert.ok(!calls.some(x=>["thread/queue/delete","thread/resume","turn/start"].includes(x)));
  await adapter.close();
});

test("dynamic queue permit never resumes a protected thread and leaves other sessions untouched",async()=>{
  let guarded="a";
  const {adapter,fixture,state,overrides,calls}=await setup(true,undefined,id=>id===guarded);
  const native=new URL("./native-features.js",import.meta.resolve("@anywhere-labs/aap-adapter-codex"));
  const {Features}=await import(native.href);
  const features=new Features(fixture.rpc,{getQueued:()=>[],setQueued:()=>{}},"a");
  Object.assign(state,{resumed:false,features,cwd:process.cwd()});
  overrides.set("thread/read",{thread:{id:"a",source:"vscode",cwd:process.cwd(),ephemeral:false,
    parentThreadId:null,forkedFromId:null,path:"local"}});
  assert.equal((await adapter.phoneContext("a"))?.rollout,"local");
  for(const method of ["thread/resume","turn/start","thread/queue/add","thread/queue/start"])
    await assert.rejects(fixture.rpc.request(method,{threadId:"a"}),/Desktop queue only/);
  const input=[{type:"text",text:"test",text_elements:[]}];
  overrides.set("thread/queue/add",{queuedSubmission:{id:"q",clientUserMessageId:"c",input}});
  await adapter.queueText("a","test","c");
  guarded="b";
  await assert.rejects(adapter.queueText("a","test","d"));
  overrides.set("thread/resume",{});
  await fixture.rpc.request("thread/resume",{threadId:"a"});
  assert.deepEqual(calls,["thread/read","thread/queue/add","thread/queue/list","thread/resume"]);
  await adapter.close();
});

test("unsolicited parent and child resumes cannot reach the server", async () => {
  const { fixture, calls } = await setup();
  const { children } = fixture as unknown as { children: { rpc: typeof fixture.rpc } };
  assert.equal(children.rpc, fixture.rpc);
  for (const threadId of ["a", "child"])
    await assert.rejects(fixture.rpc.request("thread/resume", { threadId }), /Explicit takeover/);
  assert.deepEqual(calls, []);
});

test("compaction, approvals, queued work, terminals and incomplete pages prevent unsubscribe", async () => {
  const { adapter, fixture, overrides, calls, state } = await setup();
  state.compacting = true;
  assert.equal(await adapter.giveBack("a"), "busy");
  state.compacting = false;
  fixture.pending.set("approval", {});
  assert.equal(await adapter.giveBack("a"), "busy");
  fixture.pending.clear();
  for (const name of ["thread/queue/list", "thread/backgroundTerminals/list"]) {
    for (const page of [{ data: [1], nextCursor: null }, { data: [], nextCursor: "more" }, {}]) {
      overrides.set(name, page);
      assert.equal(await adapter.giveBack("a"), "busy");
    }
    overrides.clear();
  }
  assert.ok(!calls.includes("thread/unsubscribe"));
});

test("notSubscribed and partial loaded lists cannot confirm release or allow duplicate delivery", async () => {
  const { adapter, overrides, calls } = await setup();
  overrides.set("thread/unsubscribe", { status: "notSubscribed" });
  assert.equal(await adapter.giveBack("a"), "unknown");
  overrides.set("thread/loaded/list", { data: [], nextCursor: "more" });
  assert.equal(await adapter.confirm("a"), "pending");
  assert.equal(await adapter.giveBack("a"), "pending");
  assert.equal(await adapter.take("a"), "pending");
  assert.equal(calls.filter(m => m === "thread/unsubscribe").length, 1);
});


test("lost unsubscribe response cannot strand the user or silently restore ownership", async () => {
  const { adapter, overrides, calls, tick } = await setup();
  overrides.set("thread/unsubscribe", new Error("timeout"));
  overrides.set("thread/loaded/list", { data: ["a"], nextCursor: null });
  assert.equal(await adapter.giveBack("a"), "unknown");
  assert.equal(await adapter.confirm("a"), "pending");
  assert.equal(await adapter.take("a"), "pending");
  tick();
  assert.equal(await adapter.confirm("a"), "uncertain");
  assert.equal(calls.filter(x => x === "thread/resume").length, 0);
  overrides.set("thread/resume", {thread: {id: "a"}});
  assert.equal(await adapter.take("a"), "owned");
  assert.equal(calls.filter(x => x === "thread/unsubscribe").length, 1);
  assert.equal(calls.filter(x => x === "thread/resume").length, 1);
});


test("incomplete checks cannot authorize takeover or send a second unsubscribe", async () => {
  const { adapter, calls, overrides, tick } = await setup();
  assert.equal(await adapter.giveBack("a"), "pending");
  tick();
  overrides.set("thread/loaded/list", { data: [], nextCursor: "next" });
  assert.equal(await adapter.take("a"), "uncertain");
  assert.equal(await adapter.giveBack("a"), "uncertain");
  overrides.set("thread/loaded/list", new Error("offline"));
  assert.equal(await adapter.confirm("a"), "uncertain");
  assert.equal(await adapter.take("a"), "uncertain");
  assert.equal(calls.filter(x => x === "thread/unsubscribe").length, 1);
  assert.ok(!calls.includes("thread/resume"));
});

test("recovery after refusal remains read-only, new handoff requires verified ownership", async () => {
  const { adapter, calls, overrides, tick } = await setup();
  assert.equal(await adapter.giveBack("a"), "pending");
  tick();
  overrides.set("thread/resume", new Error("already has an active writer"));
  assert.equal(await adapter.take("a"), "locked");
  assert.equal(await adapter.giveBack("a"), "busy");
  await assert.rejects(adapter.renameSession({ session_id: "a", title: "test" }, {}), /Take over/);
  overrides.set("thread/resume", { thread: { id: "a" } });
  assert.equal(await adapter.take("a"), "owned");
  assert.equal(await adapter.giveBack("a"), "pending");
  assert.equal(calls.filter(x => x === "thread/unsubscribe").length, 2);
});

test("automatic release is opt-in and write controls are blocked while transferring", async () => {
  const { adapter, calls, tick } = await setup();
  adapter.presence("a", 1, 1);
  adapter.presence("a", 2, 0);
  tick();
  assert.equal(await adapter.checkAbsence("a"), "disabled");
  assert.ok(!calls.includes("thread/unsubscribe"));
  assert.equal(await adapter.giveBack("a"), "pending");
  await assert.rejects(adapter.interrupt({ session_id: "a" }, {}), /Take over/);
  await assert.rejects(adapter.cancelQueued({ session_id: "a", queue_id: "q" }, {}), /Take over/);
  await assert.rejects(adapter.deleteSession({ session_id: "a" }, {}), /Take over/);
});

test("failed timeline refresh leaves the session read-only, retry never resumes twice", async () => {
  const { adapter, calls, overrides } = await setup();
  assert.equal(await adapter.giveBack("a"), "pending");
  assert.equal(await adapter.confirm("a"), "released");
  overrides.set("thread/resume", { thread: { id: "a" } });
  overrides.set("sync", new Error("offline"));
  overrides.set("thread/queue/list", { data: ["queued"], nextCursor: null });
  assert.equal(await adapter.take("a"), "unknown");
  assert.equal(adapter.handoffStatus("a"), "read_only");
  await assert.rejects(adapter.renameSession({ session_id: "a", title: "blocked" }, {}), /Take over/);
  assert.equal(calls.filter(c => c === "thread/unsubscribe").length, 1);
  overrides.delete("sync");
  overrides.delete("thread/queue/list");
  assert.equal(await adapter.take("a"), "owned");
  assert.deepEqual(calls.filter(c => c === "sync" || c === "thread/resume"), ["thread/resume", "sync", "sync"]);
});

test("await a previous poll but perform a fresh post-resume sync", async () => {
  const { adapter, calls, overrides, state } = await setup();
  assert.equal(await adapter.giveBack("a"), "pending");
  assert.equal(await adapter.confirm("a"), "released");
  overrides.set("thread/resume", { thread: { id: "a" } });
  let finish!: () => void;
  Object.assign(state, { syncing: new Promise<void>(r => { finish = r; }) });
  const take = adapter.take("a");
  await new Promise<void>(r => setImmediate(r));
  assert.ok(!calls.includes("sync"));
  assert.equal(adapter.handoffStatus("a"), "read_only");
  finish();
  assert.equal(await take, "owned");
  assert.equal(calls.filter(c => c === "sync").length, 1);
});

test("idle failed takeover rolls back once and waits for release confirmation", async () => {
  const { adapter, calls, overrides } = await setup();
  assert.equal(await adapter.giveBack("a"), "pending");
  assert.equal(await adapter.confirm("a"), "released");
  calls.length = 0;
  overrides.set("thread/resume", { thread: { id: "a" } });
  overrides.set("sync", new Error("history offline"));
  assert.equal(await adapter.take("a"), "pending");
  assert.equal(adapter.handoffStatus("a"), "pending");
  assert.equal(await adapter.take("a"), "pending");
  assert.equal(await adapter.confirm("a"), "released");
  assert.equal(adapter.handoffStatus("a"), "read_only");
  assert.equal(calls.filter(c => c === "thread/resume").length, 1);
  assert.equal(calls.filter(c => c === "thread/unsubscribe").length, 1);
});

test("first PC takeover: no resume for incomplete, foreign, temporary or uncertain history", async () => {
  for (const issue of ["wrong-id", "ephemeral", "empty", "failed", "running", "error", "loaded", "partial"]) {
    const { fixture, state, overrides, calls, adapter } = await setup(true);
    fixture.owners.clear();
    state.resumed = false;
    overrides.set("thread/read", issue === "error" ? new Error("offline") : {
      thread: { id: issue === "wrong-id" ? "b" : "a", ephemeral: issue === "ephemeral",
        turns: issue === "empty" ? [] : [{ status: issue === "running" ? "inProgress" :
          issue === "failed" ? "failed" : "completed" }] },
    });
    overrides.set("thread/loaded/list", { data: issue === "loaded" ? ["a"] : [],
      nextCursor: issue === "partial" ? "more" : null });
    assert.equal(await adapter.take("a", true), "busy", issue);
    assert.ok(!calls.includes("thread/resume") && !calls.includes("thread/unsubscribe"), issue);
    assert.equal(adapter.handoffStatus("a"), "read_only", issue);
  }
});

test("desktop queue reconciles older pages, with normalized cwd and pinned source", async () => {
  const {adapter,fixture,state,overrides}=await setup(true);
  fixture.owners.clear();
  state.resumed=false;
  const cwd=process.cwd();
  Object.assign(state,{features:{queuedInput:new Map([["stale",[]]])}});
  const thread={id:"a",source:"vscode",ephemeral:false,cwd,parentThreadId:null,forkedFromId:null};
  overrides.set("thread/read",{thread});
  const request=fixture.rpc.request.bind(fixture.rpc);
  fixture.rpc.request=async <T>(method:string,params?:unknown):Promise<T>=>{
    if(method!=="thread/turns/list") return request<T>(method,params);
    const old=(params as {cursor?:string}).cursor==="next";
    return {data:old?[{status:"completed",items:[{type:"userMessage",clientId:"prior"}]}]:
      Array.from({length:16},()=>({status:"completed",items:[]})),nextCursor:old?null:"next"} as T;
  };
  const alt=process.platform==="win32"?cwd.toUpperCase().replaceAll("\\","/"):cwd+"/.";
  const read=await adapter.inspectDesktop("a",alt,"prior");
  assert.equal(read?.turns.length,17);
  assert.equal(read?.queueStale,true);
  assert.equal(await adapter.inspectDesktop("a",cwd+"/another","prior"),undefined);
  thread.source="unknown";
  assert.equal(await adapter.inspectDesktop("a",cwd,"prior"),undefined);
});
