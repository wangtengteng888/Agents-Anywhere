import type { MenuItemConstructorOptions } from "electron";
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const agents = {codex: "Codex", antigravity: "Antigravity", dsh: "DSH NEXT"} as const;
type Agent = keyof typeof agents;
type Mode = "auto" | "demand" | "attach";
type Policy = Record<Agent, Mode>;
const fileName = "aa36-startup.json";
const ids = Object.keys(agents) as Agent[];

export function readPolicy(dir: string, strict = false): Policy {
  const policy: Policy = {codex:"demand", antigravity:"demand", dsh:"demand"};
  try {
    const file = join(dir, fileName);
    const st = lstatSync(file, {throwIfNoEntry:false});
    if (!st) return policy;
    if (!st.isFile() || st.size > 2048) throw Error();
    const saved = JSON.parse(readFileSync(file,"utf8"));
    if (saved?.version !== 1) throw Error();
    for (const id of ids) {
      const value = saved.modes?.[id];
      if (value !== "auto" && value !== "demand" && !(id === "dsh" && value === "attach")) throw Error();
      policy[id] = value;
    }
    return policy;
  } catch (error) {
    if (strict) throw error;
    // Never relax a previously saved DSH attach-only choice on a read failure.
    return {codex:"demand", antigravity:"demand", dsh:"attach"};
  }
}

function save(dir: string, id: Agent, mode: Mode): void {
  const modes = {...readPolicy(dir, true), [id]:mode};
  const file = join(dir, fileName);
  const temp = file + "." + randomUUID();
  try {
    writeFileSync(temp, JSON.stringify({version:1,modes}), {flag:"wx",mode:0o600});
    renameSync(temp,file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      try { unlinkSync(temp); } catch { /* File never created or already gone */ }
    }
    throw error;
  }
}

export function startupMenu(dir: string, tr: (zh:string,en:string)=>string, refresh:()=>void, failed:()=>void): MenuItemConstructorOptions {
  const settings = readPolicy(dir);
  const labels = {demand:tr("按需启动","On demand"),auto:tr("自动启动","Automatic"),attach:tr("仅连接","Connect only")};
  const submenu: MenuItemConstructorOptions[] = ids.map(id => ({
    label: id === "antigravity" ? tr("反重力",agents[id]) : agents[id],
    submenu: (Object.keys(labels) as Mode[]).filter(m=>m!=="attach" || id==="dsh").map(mode => ({
      label: labels[mode], type:"radio" as const, checked:settings[id]===mode,
      click:()=>{
        try { save(dir,id,mode); } catch { failed(); }
        refresh();
      },
    })),
  }));
  submenu.push({type:"separator"},{enabled:false,label:tr("下次启动 AA 时生效","Applies on next AA launch")},
    {enabled:false,label:tr("禁用请使用 AA 的助手设置","Disable in AA agent settings")});
  return {label:tr("助手启动方式","Agent startup"),submenu};
}
