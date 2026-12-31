import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { prepareQueueRecovery, QueueRecoveryBlocked, recoveryThread } from "../src/main/queue-recovery.js";

const pin = "windows-desktop-queue-v1";
const active = (id:string) => "codex-queue-v1:" + createHash("sha256").update(JSON.stringify([id])).digest("hex");

function store(t:import("node:test").TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(),"aa26-db-"));
  const db = new DatabaseSync(path.join(dir,"state.db"));
  t.after(()=>db.close());
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE kv (key TEXT PRIMARY KEY, value_json TEXT NOT NULL)");
  const put=(k:string,v:string)=>db.prepare("INSERT OR REPLACE INTO kv VALUES (?,?)").run(k,v);
  return {dir,put,id:randomUUID()};
}
const platform = {skip:process.platform!=="win32"};
test("Windows recovery ignores completed rows and per-client receipts",platform,t=>{
  const {dir,put,id}=store(t);
  assert.equal(recoveryThread(dir),undefined);
  put(pin,JSON.stringify(id));
  put(active(id)+":last",'"completed"');
  put(active(id)+":"+active(id).slice(-64),"{}");
  put(active(id),"null");
  assert.equal(recoveryThread(dir),undefined);
});
test("WAL receipt and corrupt content still select the original thread",platform,t=>{
  const {dir,put,id}=store(t);
  put(pin,JSON.stringify(id));
  for(const v of ['{"clientId":"x"}',"invalid","false","0"]) {
    put(active(id),v);
    assert.equal(recoveryThread(dir),id);
  }
});
test("Orphan, mismatched and multiple active rows block recovery",platform,t=>{
  const {dir,put,id}=store(t);
  put(active(id),"{}");
  assert.throws(()=>recoveryThread(dir),QueueRecoveryBlocked);
  put(pin,JSON.stringify(randomUUID()));
  assert.throws(()=>recoveryThread(dir),QueueRecoveryBlocked);
  put(pin,JSON.stringify(id));
  put(active(randomUUID()),"{}");
  assert.throws(()=>recoveryThread(dir),QueueRecoveryBlocked);
});
test("Unreadable database fails closed, a clean first start is unaffected",platform,()=>{
  const dir=mkdtempSync(path.join(tmpdir(),"aa26-empty-"));
  const env={AA_WINDOWS_RECOVERY_THREAD:randomUUID()};
  prepareQueueRecovery(dir,"unused",process.execPath,env);
  assert.equal(env.AA_WINDOWS_RECOVERY_THREAD,undefined);
  writeFileSync(path.join(dir,"state.db"),"broken");
  assert.throws(()=>recoveryThread(dir),QueueRecoveryBlocked);
});
