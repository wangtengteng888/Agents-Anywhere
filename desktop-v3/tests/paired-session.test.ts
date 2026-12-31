import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import { pairedRemaining, pairedLimitMs, watchPairedSession } from "../src/main/paired-session.js";

const digest=createHash("sha256").update("pin").digest("hex");
test("only fresh, unchanged binding files are accepted",()=>{
 const dir=mkdtempSync(join(tmpdir(),"aa29-"));
 assert.equal(pairedRemaining(dir,digest),0);
 const p=join(dir,"desktop-paired.json");
 writeFileSync(p,"pin");
 const t=statSync(p).mtimeMs;
 assert.equal(pairedRemaining(dir,digest,t),pairedLimitMs);
 assert.equal(pairedRemaining(dir,digest,t+pairedLimitMs),0);
 assert.equal(pairedRemaining(dir,digest,t-5000),0);
 writeFileSync(p,"changed");
 assert.equal(pairedRemaining(dir,digest),0);
});
test("explicit end requests a single graceful shutdown",async()=>{
 const dir=mkdtempSync(join(tmpdir(),"aa29-"));
 writeFileSync(join(dir,"desktop-paired.json"),"pin");
 const log:string[]=[];
 const stop=watchPairedSession(dir,digest,dir,async()=>{log.push("close");},e=>log.push(e));
 try {
   await wait(1150);
   assert.deepEqual(log,[]);
   writeFileSync(join(dir,"end-trial"),"end");
   await wait(2050);
   assert.deepEqual(log,["closing","close"]);
 } finally {stop();}
});
