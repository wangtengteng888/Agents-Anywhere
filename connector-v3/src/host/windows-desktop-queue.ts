import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { StateDb } from "../storage/state-db.js";
import type { WatchTrial } from "../runtime/agents/codex-watch-monitor.js";
import { QueueJournal } from "../runtime/agents/codex-queue-journal.js";

import { requirePairedTarget } from "./paired-queue.js";
import { ancestry, ownerIdle, type Origin } from "./windows-owner-status.js";

const run = promisify(execFile);
const pinKey = "windows-desktop-queue-v1";
const exe = fileURLToPath(new URL(import.meta.url.endsWith("/cli-bundle.mjs")
  ? "../QueueOwner.exe" : "../../QueueOwner.exe", import.meta.url));
const same = (a: string, b: string) => path.relative(a,b) === "";
const invalid = () => Error("Windows desktop queue binding unavailable");
const local = (s: string) => /^[A-Za-z]:[\\/]/.test(s) && same(s,realpathSync.native(s));

type Pin = { textMode?: "plain"; origin: Origin; thread: string; home: string; cwd: string; profile: string; user: string;
  peer: string; pairedAt: string; device: string; rollout: string; image: string; started: string;
  parentImage: string; parentStarted: string; pid: number; parent: number };

function load(file: string | Buffer, sha: string): Pin {
  if (typeof file==="string") {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 16384) throw invalid();
  }
  const bytes = typeof file==="string" ? readFileSync(file) : file;
  if (bytes.length > 16384) throw invalid();
  if (createHash("sha256").update(bytes).digest("hex") !== sha) throw invalid();
  const v = JSON.parse(bytes.toString("utf8"));
  const fields = "thread home cwd profile user peer pairedAt device rollout image started parentImage parentStarted".split(" ");
  const plain = v?.version === 3 && v.textMode === "plain";
  if ((!plain && v?.version !== 2) || v.enabled !== true || Object.keys(v).length !== fields.length + (plain ? 6 : 5) ||
      !fields.every(k => typeof v[k] === "string" && v[k].trim() && !/[\x00-\x1f]/.test(v[k])) ||
      ![v.pid,v.parent].every(n => Number.isSafeInteger(n) && n > 0 && n !== process.pid) ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v.thread) ||
      ![v.home,v.cwd,v.rollout].every(local) ||
      ![v.image,v.parentImage].every(s => /^[A-Za-z]:[\\/]/.test(s) && /^[A-Za-z]:[\\/]/.test(realpathSync.native(s))) ||
      !/^codex\.exe$/i.test(path.basename(v.image))) throw invalid();
  const relative = path.relative(path.join(v.home,"sessions"),v.rollout).split(path.sep).join("/");
  if (!/^\d{4}\/\d\d\/\d\d\/rollout-[^/]+\.jsonl$/.test(relative) ||
      !relative.endsWith("-" + v.thread + ".jsonl")) throw invalid();
  return v;
}

// Read a bounded tail of the pinned rollout. A partial last record or unknown event is a veto.
export async function complete(file: string, turn: string) {
  const f = await open(file, "r");
  try {
    const {size} = await f.stat();
    const len = Math.min(size, 65536);
    const buf = Buffer.alloc(len);
    const {bytesRead} = await f.read(buf,0,len,size-len);
    if (bytesRead !== len || buf[len-1] !== 10 || (await f.stat()).size !== size) return false;
    const last = JSON.parse(buf.subarray(buf.lastIndexOf(10,len-2)+1).toString("utf8"));
    return last.type === "event_msg" && last.payload?.type === "task_complete" &&
      last.payload.turn_id === turn;
  } finally { await f.close(); }
}

// Only consulted for a known clientId and turn ID, never for arbitrary history.
// The owner can have advanced to another turn before the next refresh.
export async function terminalRecorded(file:string, turn:string, status:string) {
  if (!turn || !["completed","interrupted","failed"].includes(status)) return false;
  const f=await open(file,"r");
  try {
    const {size}=await f.stat();
    const len=Math.min(size,2*1024*1024);
    const buf=Buffer.alloc(len);
    const {bytesRead}=await f.read(buf,0,len,size-len);
    if (!len || bytesRead!==len || buf[len-1]!==10 || (await f.stat()).size!==size) return false;
    let end=len-1;
    while (end>0) {
      const start=buf.lastIndexOf(10,end-1)+1;
      if (start===0 && size>len) break;
      const line=buf.subarray(start,end);
      end=start-1;
      if (!line.includes(turn)) continue;
      const event=JSON.parse(line.toString("utf8"));
      const data=event?.payload;
      if (event?.type!=="event_msg" || data?.turn_id!==turn) continue;
      if (data.type==="task_complete") return status==="completed" || status==="failed";
      if (data.type==="turn_aborted") return status==="interrupted";
      if (data.type==="task_started") return false;
    }
    return false;
  } finally { await f.close(); }
}

export const aa23Text = (s:string)=>/^禁止调用工具[，,] *只回复 *AA23-(WIFI|5G)$/i.test(s.trim());

// Isolated launcher only. Never signal an automatic restart of an unaware binary.
export function afterQueueExit(db:StateDb, thread:string, code:number|null):"stop"|"manual"|"quarantine" {
  try {
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(thread) ||
        db.getKv<string>(pinKey)!==thread) return "stop";
    if(new QueueJournal(db,thread).needsQuarantine()) return "quarantine";
    return code===0 ? "manual" : "stop";
  } catch { return "stop"; }
}

export function windowsTrial(db: StateDb, dir: string, sha?: string, maintenancePin?: Buffer, paired = false): WatchTrial | undefined {
  if (paired && (!sha || maintenancePin)) throw invalid();
  const prior = db.getKv<string>(pinKey,"strict");
  if (prior !== null && (typeof prior!=="string" || !prior)) throw invalid();
  if (prior && sha === undefined && new QueueJournal(db,prior).needsQuarantine()) {
    // Keep only this writer disabled. No credentials, polling, resend or inferred success.
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(prior)) throw invalid();
    return {mode:"release", quarantinedThread:prior, trace:()=>{}};
  }
  if (sha === undefined) return;
  if (process.platform !== "win32" || !/^[a-f0-9]{64}$/.test(sha) || !local(dir)) throw invalid();
  const file = maintenancePin ?? path.join(dir,paired ? "desktop-paired.json" : "desktop-queue.json");
  if (paired && (typeof file!=="string" || !local(file))) throw invalid();
  const p = load(file,sha);
  if (paired) requirePairedTarget(p,prior,new QueueJournal(db,p.thread).needsQuarantine());
  const original = !!maintenancePin || paired;
  if (maintenancePin && p.textMode) throw invalid();
  if (prior && new QueueJournal(db,prior).active() && prior !== p.thread) throw invalid();
  const chain = ancestry(p);
  const command = db.getAgentConfig("codex")?.command;
  if (!command || !/^[A-Za-z]:[\\/]/.test(command) ||
      !original && !same(realpathSync.native(command),realpathSync.native(p.image))) throw invalid();
  const confirmedLauncher = () => {
    if (!original) return same(realpathSync.native(command),realpathSync.native(p.image));
    // No private launcher or desktop session is trusted in this build.
    return false;
  };
  const bindingLive = () => {
    const profile = db.getProfile(p.profile), pair = db.getPairedClient(p.profile,p.peer);
    const agent = db.getAgentConfig("codex");
    if (paired) {
      try { if (typeof file!=="string" || !local(file) || !load(file,sha)) return false; }
      catch { return false; }
    }
    return db.getActiveProfileId() === p.profile && profile?.userId === p.user &&
      profile.auth?.user.id === p.user && profile.binding?.mode === "encrypted" &&
      (p.origin.kind === "desktop" || (profile.binding.enrollOnline === false &&
        p.peer === "fixture" && p.profile === "lab" && p.user === "local" &&
        path.relative(dir,path.join(p.home,"lab"))==="")) &&
      profile.binding.deviceId === p.device && pair?.platform === "ios" && pair.role === "owner" &&
      !pair.shareId && pair.pairedAt === p.pairedAt && !!agent?.enabled &&
      !agent.codexDesktopBridge && agent.command === command && confirmedLauncher() &&
      (original ? (!Object.keys(agent.env ?? {}).length && !agent.args?.length &&
        profile.binding.enrollOnline===true && !profile.pendingLogin) : agent.env?.CODEX_HOME === p.home);
  };
  if (!bindingLive()) throw invalid();
  const childPath = realpathSync.native(p.image), parentPath = realpathSync.native(p.parentImage);
  const lock = path.join(p.home,"thread-writer-locks",p.thread+".lock");
  db.setKv(pinKey,p.thread);
  return { mode:"release", trace:()=>{}, desktopQueue:{
    thread:p.thread, cwd:p.cwd, profile:p.profile, user:p.user, peer:p.peer, pairedAt:p.pairedAt,
    home:p.home, executable:command, bindingLive,
    ...(p.textMode === "plain" ? {} : { allowText:aa23Text }),
    async confirmTerminal(turn,status) {
      return bindingLive() && !!load(file,sha) && await terminalRecorded(p.rollout,turn,status)
        && bindingLive() && !!load(file,sha);
    },
    ...(p.origin.kind==="desktop" ? { confirmOwner: async (turn?:string) =>
      !!turn && await ownerIdle(p,turn) && !!load(file,sha) && bindingLive() } : {}),
    async desktopReady(turn,status) {
      try {
        // This independent reader normally sees notLoaded. Require positive evidence from the owner too.
        if (!turn || !status || !["notLoaded","idle"].includes(status.type) ||
            status.activeFlags?.length || !bindingLive() || !local(lock)) return false;
        const {stdout} = await run(exe,[lock,...chain.map(proc=>String(proc.pid))],{
          windowsHide:true,timeout:1800,maxBuffer:8192,encoding:"utf8",cwd:path.dirname(exe),
          env:{SystemRoot:process.env.SystemRoot, WINDIR:process.env.WINDIR}
        });
        const [started,image,parentStarted,parentImage,...rest] = stdout.trimEnd().split(/\r?\n/);
        return rest.length===2*(chain.length-2) && chain.slice(2).every((proc,i)=>
          rest[i*2]===proc.started && rest[i*2+1]===proc.image) &&
          started === p.started && !!image && same(p.image,image) && same(childPath,realpathSync.native(image)) &&
          confirmedLauncher() &&
          parentStarted === p.parentStarted && !!parentImage && same(p.parentImage,parentImage) && same(parentPath,realpathSync.native(parentImage)) &&
          await complete(p.rollout,turn) && !!load(file,sha) && bindingLive();
      } catch { return false; }
    },
  }};
}
