import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { inheritedEnv } from "../common/child-env.js";
import type { StateDb } from "../storage/state-db.js";
import { registeredPackage,resolveCodexStoreCommand } from "../runtime/agents/codex-store.js";
import type { PhoneResolver } from "../runtime/agents/codex-phone-route.js";
import { complete,terminalRecorded } from "./windows-desktop-queue.js";
import { desktopAccountTag,desktopIdle } from "./windows-owner-status.js";

const run=promisify(execFile);
const same=(a:string,b:string)=>path.relative(a,b)==="";
const canonical=(value:string)=>/^[a-z]:\\/i.test(value) && !value.slice(2).includes(":") &&
  same(value,realpathSync.native(value));
const plain=(value:string)=>value.replace(/^\\\\\?\\(?=[A-Za-z]:\\)/,"");

export function rolloutMatches(home:string,file:string,id:string) {
  const rel=path.relative(path.join(home,"sessions"),file).replaceAll("\\","/");
  return /^\d{4}\/\d\d\/\d\d\/rollout-[^/]+\.jsonl$/.test(rel) && rel.endsWith("-"+id+".jsonl");
}

export function storeWriter(stdout:string,store:string) {
  const lines=stdout.trimEnd().split(/\r?\n/);
  if (lines.length!==6 && lines.length!==12) return false;
  const ids=new Set<string>();
  const images:string[]=[];
  for(let i=0;i<lines.length;i+=3) {
    const pid=lines[i]!, started=lines[i+1]!, image=lines[i+2]!;
    if(!/^[1-9]\d*$/.test(pid) || Number(pid)===process.pid || ids.has(pid) ||
        !/^\d{15,20}$/.test(started) || !path.isAbsolute(image)) return false;
    ids.add(pid);
    images.push(image);
  }
  const app=path.join(store,"app");
  return same(images[0]!,path.join(app,"resources","codex.exe")) &&
    ["ChatGPT.exe","Codex.exe"].some(name=>same(images.at(-1)!,path.join(app,name))) &&
    (images.length===2 || (path.basename(images[1]!).toLowerCase()==="python.exe" &&
      path.basename(images[2]!).toLowerCase()==="codex-compat.exe"));
}

// A renamed project may retain the original cwd in both Codex views.
// Never replace the cwd. Accept a missing one only with a unique live project root.
export function validProject(home:string,thread:string,cwd:string,rollout:string) {
  if(!/^[a-z]:\\/i.test(cwd) || cwd.slice(2).includes(":"))return false;
  const st=lstatSync(cwd,{throwIfNoEntry:false});
  if(st)return st.isDirectory() && canonical(cwd);
  const file=path.join(home,"state_5.sqlite");
  if(!canonical(file) || !lstatSync(file).isFile())return false;
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=35");
    const rows=db.prepare("SELECT t.cwd,t.rollout_path,r.path FROM threads t JOIN projects p ON t.project_id=p.id "+
      "JOIN project_roots r ON r.project_id=p.id WHERE t.id=? AND t.archived=0 LIMIT 2").all(thread);
    const row=rows[0];
    return rows.length===1 && !!row && typeof row.cwd==="string" && same(plain(row.cwd),cwd) &&
      typeof row.rollout_path==="string" && same(plain(row.rollout_path),rollout) &&
      typeof row.path==="string" && canonical(plain(row.path)) && lstatSync(plain(row.path)).isDirectory();
  } finally {db.close();}
}

// The reporter only reads the lock holder. Never open a writer or start a desktop.
export async function identifyWriter(helper:string,lock:string,store:string) {
  if(!canonical(lock) || !lstatSync(lock).isFile()) return;
  const {stdout}=await run(helper,["--discover",lock],{
    windowsHide:true,timeout:2200,maxBuffer:8192,encoding:"utf8",cwd:path.dirname(helper),
    env:inheritedEnv({SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR})
  });
  if(storeWriter(stdout,store))return stdout;
}

export function windowsPhoneResolver(db:StateDb,dir:string): PhoneResolver | undefined {
  const root=process.env.USERPROFILE;
  if(process.platform!=="win32" || !root || !same(dir,path.join(root,".agents-anywhere","connector-v3")) ||
      !import.meta.url.endsWith("/cli-bundle.mjs"))return;
  const helper=fileURLToPath(new URL("../QueueOwner.exe",import.meta.url));
  const home=path.join(root,".codex");
  const launcher=path.join(root,".agents-anywhere","aa-codex-launcher","AA-Codex.exe");
  return async (thread,adapter)=>{
    const ctx=await adapter.phoneContext(thread);
    if(!ctx || (ctx.home && !same(ctx.home,home)) ||
        (ctx.args?.length && ctx.args.join(" ")!=="app-server"))return;
    const cwd=plain(ctx.cwd),rollout=plain(ctx.rollout);
    const lock=path.join(home,"thread-writer-locks",thread+".lock");
    const pathsLive=()=>canonical(home) && validProject(home,thread,cwd,rollout) &&
      rolloutMatches(home,rollout,thread) && canonical(rollout) && lstatSync(rollout).isFile();
    if(!pathsLive() || !lstatSync(lock,{throwIfNoEntry:false})?.isFile()) return;
    const registered=await registeredPackage();
    if(!registered)return;
    const store=realpathSync.native(registered);
    const writer=await identifyWriter(helper,lock,store);
    if(!writer)return;
    const cli=path.join(store,"app","resources","codex.exe");
    const command=db.getAgentConfig("codex")?.command;
    const actual=ctx.command;
    if(!actual || !path.isAbsolute(actual) ||
        (command && !same(realpathSync.native(await resolveCodexStoreCommand(command)),realpathSync.native(actual))))return;
    const launcherLive=()=>same(realpathSync.native(actual),cli) || (same(actual,launcher) && canonical(launcher) &&
      createHash("sha256").update(readFileSync(launcher)).digest("hex")===
        "bd1bb89cdff72227e0e8db1fa0077127f338cd587c4607a28e37383a2f4eca84");
    const bindingLive=()=>{
      const a=db.getAgentConfig("codex");
      return !!a?.enabled && !a.codexDesktopBridge && !Object.keys(a.env??{}).length &&
        (!a.args?.length || a.args.join(" ")==="app-server") && a.command===command && launcherLive();
    };
    if(!bindingLive())return;
    const account=await desktopAccountTag(thread);
    // Pin the account for the watch. Re-check just before offering or sending.
    const accountLive=async()=>await desktopAccountTag(thread)===account;
    return {
      cwd,bindingLive,
      confirmTerminal:async(turn,status)=>pathsLive() && await terminalRecorded(rollout,turn,status),
      confirmOwner:async turn=>!!turn && pathsLive() && bindingLive() &&
        await desktopIdle(thread,cwd,turn,account),
      desktopReady:async(turn,status)=>!!turn && !!status && ["notLoaded","idle"].includes(status.type) &&
        !status.activeFlags?.length && pathsLive() && bindingLive() &&
        await identifyWriter(helper,lock,store)===writer && await complete(rollout,turn) &&
        await accountLive()
    };
  };
}
