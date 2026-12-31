import type { Interaction, Session, Snapshot, WatchEvent } from "@anywhere-labs/aap";
import { readDisplay } from "./project-rename.js";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Presentation only. Never respond to a question, change history or record a dismissal.
type Item = {type?:string; id?:string; questions?:unknown[]; content?:{type?:string;text?:string}[]};
type PageTurn = {id?:string; status?:string; items?:Item[]};
const digest = (...keys: string[]) => createHash("sha256").update(JSON.stringify(keys)).digest("hex");
export class LocalQuestionView {
  private readonly keys = new Map<string,string>();
  private readonly history = new Map<string,Map<string,string>>();
  // Native full pages arrive newest turn first, items in chronological order.
  // Remember only identities. A later human message supersedes an old nonblocking
  // form in the composer. A missing page, newer tool output or timeout proves nothing.
  observePage(id:string, data:unknown) {
    if(process.platform!=="win32" || !id.startsWith("codex:") || !Array.isArray(data))return;
    // A shorter refresh must not resurrect older questions already seen on this watch.
    const past=new Map(this.history.get(id));
    let later=false;
    for(const turn of data as PageTurn[]) {
      if(!turn?.id || !Array.isArray(turn.items))return;
      const finished=turn.status==="completed" || turn.status==="interrupted";
      for(let i=turn.items.length-1;i>=0;i--){
        const item=turn.items[i];
        if(item?.type==="userMessage" && Array.isArray(item.content) &&
          item.content.some(x=>x?.type==="text" && typeof x.text==="string" && x.text.trim() &&
            !x.text.trimStart().startsWith("<send_user_message_question_reply>")))later=true;
        if(item?.type!=="agentMessage" || !Array.isArray(item.questions) ||
            !item.questions.length || !item.id || !/^call_[a-zA-Z0-9_-]{8,128}$/.test(item.id))continue;
        const q="int_codex_async_input_"+createHash("sha256").update(item.id).digest("hex").slice(0,32);
        past.delete(digest(id,q));
        if(later && finished)past.set(digest(id,q),digest(id,turn.id,item.id,q));
      }
    }
    while(past.size>256)past.delete(past.keys().next().value!);
    this.history.delete(id);
    if(past.size)this.history.set(id,past);
    if(this.history.size>128)this.history.delete(this.history.keys().next().value!);
  }
  private detail(id:string,q:string) {
    const key=digest(id,q);
    return this.keys.get(key) ?? this.history.get(id)?.get(key);
  }
  constructor(dir: string) {
    if (process.platform !== "win32") return;
    const extra=readDisplay(dir)?.questions;
    if(Array.isArray(extra) && extra.length<=128){
      for(const q of extra){
        if([q?.key,q?.detail].every(x=>typeof x==="string" && /^[a-f0-9]{64}$/.test(x)))
          this.keys.set(q.key,q.detail);
      }
    }
    try {
      const file = join(dir, "aa33-fold.json");
      const st = lstatSync(file);
      if (!st.isFile() || st.size > 256) return;
      const { key, detail } = JSON.parse(readFileSync(file, "utf8"));
      if ([key, detail].every(x => typeof x === "string" && /^[a-f0-9]{64}$/.test(x))) {
        this.keys.set(key,detail);
      }
    } catch { /* No valid preference. */ }
  }
  private matches(id: string, q: Pick<Interaction, "id" | "role" | "blocking">) {
    return id.startsWith("codex:") && q?.role === "question" && q.blocking === false &&
      /^int_codex_async_input_[a-f0-9]{32}$/.test(q.id) && !!this.detail(id,q.id);
  }
  private keep(id: string, q: Interaction) {
    return !this.matches(id, q) || !q.item_id || !q.turn_id ||
      q.ext?.["codex/method"] !== "request_user_input_async" ||
      digest(id, q.turn_id, q.item_id, q.id) !== this.detail(id,q.id);
  }
  summary(s: Session): Session {
    const list = s.ext?.["aa/pending_interactions"];
    if (!Array.isArray(list)) return s;
    const shown = list.filter(q => !this.matches(s.id, q));
    if (shown.length === list.length) return s;
    const ext = { ...s.ext };
    if (shown.length) ext["aa/pending_interactions"] = shown;
    else delete ext["aa/pending_interactions"];
    return { ...s, ext };
  }
  snapshot(id: string, s: Snapshot): Snapshot {
    if (s.session.id !== id) return s;
    return { ...s, session: this.summary(s.session), interactions: s.interactions.filter(q => this.keep(id, q)) };
  }
  event(id: string, e: WatchEvent): WatchEvent {
    if (e.type === "snapshot") return { ...e, snapshot: this.snapshot(id, e.snapshot) };
    if (e.type === "session_upsert" && e.session.id === id) return { ...e, session: this.summary(e.session) };
    if (e.type === "interactions_upsert") return { ...e, interactions: e.interactions.filter(q => this.keep(id, q)) };
    return e;
  }
}
