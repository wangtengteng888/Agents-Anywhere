import type { StateDb } from "../../storage/state-db.js";
import type { Session } from "@anywhere-labs/aap";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";

// Opt-in presentation only: bind both AA project identities and all confirmed source sessions.
export function readDisplay(dir:string) {
  try {
    if(process.platform!=="win32")return;
    const file=path.join(dir,"aa35-view.json");
    const st=lstatSync(file);
    if(!st.isFile() || st.size>65536)return;
    const v=JSON.parse(readFileSync(file,"utf8"));
    if(v?.version===1)return v;
  } catch { /* No preference */ }
}

function safeDirectory(dir:string) {
  return /^[a-z]:\\[^\\]/i.test(dir) && path.normalize(dir)===dir && !dir.slice(2).includes(":");
}

export function renameFor(state:StateDb) {
  try {
    const m=readDisplay(path.dirname(state.dbPath))?.rename;
    if(!m || typeof m.from!=="string" || typeof m.to!=="string" || m.from===m.to ||
      !Array.isArray(m.sessions) || !m.sessions.length || m.sessions.length>512 ||
      !m.sessions.every((id:unknown)=>typeof id==="string" && /^codex:[a-f0-9-]{36}$/.test(id)))return;
    const old=state.getProject(m.from), dest=state.getProject(m.to);
    if(!old || !dest || old.manual || old.archived || old.pinned || dest.manual || dest.archived ||
      old.cwd!==m.oldPath || dest.cwd!==m.newPath || !safeDirectory(old.cwd) || !safeDirectory(dest.cwd) ||
      old.cwd[0]!.toLowerCase()!==dest.cwd[0]!.toLowerCase() ||
      lstatSync(old.cwd,{throwIfNoEntry:false})!==undefined || !lstatSync(dest.cwd).isDirectory())return;
    const ids=new Set<string>(m.sessions);
    const rows=state.listSessionsMeta({cwd:old.cwd});
    if(!rows.length || rows.some(r=>r.agent_id!=="codex" || !ids.has(r.id)))return;
    return {old,dest,ids};
  } catch { return; }
}

export function renamedRows(rows:Session[],state:StateDb) {
  const m=renameFor(state);
  if(!m)return rows;
  return rows.map(s=>s.agent.id==="codex" && s.id==="codex:"+s.native_session_id &&
    s.cwd===m.old.cwd && m.ids.has(s.id) ? {...s,cwd:m.dest.cwd} : s);
}
