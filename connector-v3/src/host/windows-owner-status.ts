import path from "node:path";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";

export type ProcessPin = {pid:number; image:string; started:string};
export type Origin = {kind:"offlineFixture"} |
  {kind:"desktop"; ancestors:[ProcessPin,ProcessPin]; accountTag:string};
type Target = {thread:string; cwd:string; home:string; pid:number; image:string;
  parent:number; parentImage:string; started:string; parentStarted:string; origin:Origin};

export function ancestry(p: Target) {
  const fixed = [{pid:p.pid,image:p.image,started:p.started},
    {pid:p.parent,image:p.parentImage,started:p.parentStarted}];
  if (p.origin?.kind === "offlineFixture") {
    if (Object.keys(p.origin).length !== 1 || !/^sandbox-[A-Za-z0-9]+$/.test(path.basename(p.home)) ||
        path.basename(p.parentImage).toLowerCase() !== "node.exe" ||
        path.relative(p.home,p.cwd) !== "") throw Error("Invalid offline fixture");
    return fixed;
  }
  const invalid = () => Error("Unverified desktop ancestry");
  if (p.origin?.kind !== "desktop" || Object.keys(p.origin).length !== 3 ||
      !Array.isArray(p.origin.ancestors) || p.origin.ancestors.length !== 2 ||
      typeof p.origin.accountTag !== "string" || !/^[0-9a-f]{64}$/.test(p.origin.accountTag)) throw invalid();
  const chain = [...fixed,...p.origin.ancestors];
  const names = ["codex.exe","python.exe","codex-compat.exe","chatgpt.exe"];
  if (new Set(chain.map(x=>x.pid)).size !== chain.length) throw invalid();
  for (const [i,proc] of chain.entries()) {
    if (Object.keys(proc).length !== 3 || !Number.isSafeInteger(proc.pid) || proc.pid<=0 ||
        proc.pid===process.pid || typeof proc.started!=="string" || !/^\d{15,20}$/.test(proc.started) ||
        typeof proc.image!=="string" || !/^[a-z]:[\\/]/i.test(proc.image) ||
        path.basename(proc.image).toLowerCase() !== names[i] ||
        path.relative(realpathSync.native(proc.image),proc.image)!=="") throw invalid();
  }
  const desktop = p.origin.ancestors[1].image;
  if (path.relative(path.join(path.dirname(desktop),"resources","codex.exe"),p.image)!=="") throw invalid();
  return chain;
}

type Snapshot = {thread?:{hostId?:string; id?:string; cwd?:string;
  status?:{type?:string; activeFlags?:unknown}}; turns?:{id?:string;status?:string}[]};

export function matchesIdle(view: Snapshot, thread: string, cwd: string, turn: string) {
  const t=view?.thread, latest=view?.turns?.[0], flags=t?.status?.activeFlags;
  return t?.id===thread && t.hostId==="local" && !!t.cwd && path.isAbsolute(t.cwd) &&
    path.relative(cwd,t.cwd)==="" && t.status?.type==="idle" &&
    (flags===undefined || (Array.isArray(flags) && flags.length===0)) &&
    !!turn && latest?.id===turn && latest.status==="completed";
}

// Use the already installed desktop bridge only for an explicit send. No background relay polling.
export async function ownerIdle(p: Target, turn:string) {
  if (p.origin.kind!=="desktop") return false;
  return desktopIdle(p.thread,p.cwd,turn,p.origin.accountTag);
}

export async function desktopAccountTag(thread:string) {
  const {readBridgeAccounts,requireBridgeAccounts}=await import("@minhspark/codex-mcp-bridge/src/bridge-account-context.mjs");
  const accounts=requireBridgeAccounts({codex:readBridgeAccounts({identity:{codex:"current"}}).codex},{providers:["codex"]});
  return createHash("sha256").update(JSON.stringify([thread,accounts.codex])).digest("hex");
}

export async function desktopIdle(thread:string,cwd:string,turn:string,accountTag:string) {
  try {
    const {NativeDesktopRelay,accountRelaySocketPath}=await import("@minhspark/codex-mcp-bridge/src/native-relay.mjs");
    const {readBridgeAccounts,requireBridgeAccounts,assertAccountIdentity}=await import("@minhspark/codex-mcp-bridge/src/bridge-account-context.mjs");
    const accountContext=requireBridgeAccounts({codex:readBridgeAccounts({identity:{codex:"current"}}).codex},{providers:["codex"]});
    const tag=createHash("sha256").update(JSON.stringify([thread,accountContext.codex])).digest("hex");
    if (tag!==accountTag) return false;
    const relay=new NativeDesktopRelay({accountSocketPath:accountRelaySocketPath()});
    const {result}=await relay.requestDesktop("read_thread",{
      threadId:thread,hostId:"local",turnLimit:1,includeOutputs:false,maxOutputCharsPerItem:1
    },{accountContext,timeoutMs:3000,beforeSend:()=>assertAccountIdentity(accountContext)});
    assertAccountIdentity(accountContext);
    if(typeof result?.thread?.cwd==="string")
      result.thread.cwd=result.thread.cwd.replace(/^\\\\\?\\(?=[a-z]:\\)/i,"");
    return matchesIdle(result,thread,cwd,turn);
  } catch { return false; }
}
