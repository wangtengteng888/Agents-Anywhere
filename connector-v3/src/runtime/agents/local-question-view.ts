import type { Interaction, Session, Snapshot, WatchEvent } from "@anywhere-labs/aap";
import { readDisplay } from "./project-rename.js";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

// A local display preference, verified offline against a specific completed question.
// Missing preference always preserves all forms. Never submit, close or alter history.
const digest = (...keys: string[]) => createHash("sha256").update(JSON.stringify(keys)).digest("hex");
export class LocalQuestionView {
  private readonly keys = new Map<string,string>();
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
    return this.keys.size>0 && id.startsWith("codex:") && q?.role === "question" && q.blocking === false &&
      /^int_codex_async_input_[a-f0-9]{32}$/.test(q.id) && this.keys.has(digest(id,q.id));
  }
  private keep(id: string, q: Interaction) {
    return !this.matches(id, q) || !q.item_id || !q.turn_id ||
      q.ext?.["codex/method"] !== "request_user_input_async" ||
      digest(id, q.turn_id, q.item_id, q.id) !== this.keys.get(digest(id,q.id));
  }
  summary(s: Session): Session {
    const list = s.ext?.["aa/pending_interactions"];
    if (!this.keys.size || !Array.isArray(list)) return s;
    const shown = list.filter(q => !this.matches(s.id, q));
    if (shown.length === list.length) return s;
    const ext = { ...s.ext };
    if (shown.length) ext["aa/pending_interactions"] = shown;
    else delete ext["aa/pending_interactions"];
    return { ...s, ext };
  }
  snapshot(id: string, s: Snapshot): Snapshot {
    if (!this.keys.size || s.session.id !== id) return s;
    return { ...s, session: this.summary(s.session), interactions: s.interactions.filter(q => this.keep(id, q)) };
  }
  event(id: string, e: WatchEvent): WatchEvent {
    if (!this.keys.size) return e;
    if (e.type === "snapshot") return { ...e, snapshot: this.snapshot(id, e.snapshot) };
    if (e.type === "session_upsert" && e.session.id === id) return { ...e, session: this.summary(e.session) };
    if (e.type === "interactions_upsert") return { ...e, interactions: e.interactions.filter(q => this.keep(id, q)) };
    return e;
  }
}
