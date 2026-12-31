import type { Interaction, Session, Snapshot, TimelineSlice, WatchEvent } from "@anywhere-labs/aap";
import type { CallerIdentity } from "../../common/caller.js";
import { readFileSync, lstatSync } from "node:fs";
import path from "node:path";

// Optional, machine-local presentation preference. No changes to the question,
// receipts, approvals, history, global notification stream or other viewers.
export type Fold = Readonly<{sessionId:string; turnId:string; callId:string}>;
export function loadFold(dir?:string): Fold | undefined {
  if (!dir) return;
  try {
    const file=path.join(dir,"desktop-question-fold.json");
    const stat=lstatSync(file);
    if (!stat.isFile() || stat.size>1024) return;
    const v=JSON.parse(readFileSync(file,"utf8"));
    if (v && typeof v.sessionId==="string" && /^codex:[a-f0-9-]{36}$/.test(v.sessionId) &&
        typeof v.turnId==="string" && /^[a-f0-9-]{36}$/.test(v.turnId) &&
        typeof v.callId==="string" && /^call_[a-zA-Z0-9_-]{8,128}$/.test(v.callId))
      return Object.freeze({sessionId:v.sessionId,turnId:v.turnId,callId:v.callId});
  } catch { /* Missing or unreadable preference leaves all forms visible. */ }
}

export function desktopQuestions(id:string,c?:CallerIdentity,pin?:Fold) {
  if (!pin || !id.startsWith("codex:") || id!==pin.sessionId || c?.surface!=="local" ||
      c.kind!=="local_client" || c.clientPlatform!=="desktop" || c.shareId || c.role==="collaborator") return;
  return new DesktopQuestions(pin);
}

// Remember a verified form only in this hub and epoch. A shortened page is
// not evidence that the user answered. Never use cached proof to hide an approval.
const seen=new WeakMap<Fold,{id:string;epoch:string}>();
export function desktopSummary(s:Session,c?:CallerIdentity,pin?:Fold):Session {
  if(!pin || s.status!=="idle")return s;
  const known=seen.get(pin), list=s.ext?.["aa/pending_interactions"];
  if(!known || !Array.isArray(list) ||
    !list.some(x=>x?.id===known.id && x?.role==="question" && x?.blocking===false))return s;
  return desktopQuestions(s.id,c,pin)?.summary(s,known.id) ?? s;
}
class DesktopQuestions {
  private hidden?: string;
  constructor(private readonly pin:Fold){}
  private matches(i:Interaction) {
    return i.role==="question" && i.blocking===false && i.ext?.["codex/method"]==="request_user_input_async"
      && i.id.startsWith("int_codex_async_input_") && i.turn_id===this.pin.turnId && i.item_id===this.pin.callId;
  }
  summary(s:Session,id:string) {
    this.hidden=id;
    return this.session(s);
  }
  private session(s:Session):Session {
    if (!this.hidden || s.id!==this.pin.sessionId || s.status!=="idle") return s;
    const ext={...s.ext};
    const list=ext["aa/pending_interactions"];
    if (Array.isArray(list)) {
      // A session update may race ahead of the interactions update. Never
      // subtract a new approval from the badge for an earlier hidden question.
      const index=list.findIndex(x=>x?.id===this.hidden && x.role==="question" && x.blocking===false);
      if(index<0)return s;
      const shown=list.filter((_,i)=>i!==index);
      if(shown.length) ext["aa/pending_interactions"]=shown;
      else delete ext["aa/pending_interactions"];
    } else return s;
    // AAP counts blocking interactions only. A folded nonblocking form never changes it.
    return {...s,ext};
  }
  async withHistory(s:Snapshot, read:(before:number,signal:AbortSignal)=>Promise<TimelineSlice>,
                    parent?:AbortSignal):Promise<Snapshot> {
    const direct=this.snapshot(s);
    if (direct!==s || parent?.aborted || !s.has_more || !s.epoch || !s.turns.length ||
        s.session.id!==this.pin.sessionId || s.session.status!=="idle" ||
        !s.interactions.some(i=>this.matches(i)) || s.turns.some(t=>t.id===this.pin.turnId)) return direct;
    // Never extend the response window or turn a failed history read into a hidden form.
    const limit=new AbortController();
    const timer=setTimeout(()=>limit.abort(),750);
    const signal=parent ? AbortSignal.any([parent,limit.signal]) : limit.signal;
    const cancelled=new Promise<undefined>(resolve=>
      signal.addEventListener("abort",()=>resolve(undefined),{once:true}));
    let turns=s.turns;
    const ids=new Set(turns.map(t=>t.id));
    try {
      for(let i=0;i<3 && !signal.aborted;i++) {
        let before=turns[0]!.seq;
        const page=await Promise.race([read(before,signal),cancelled]);
        if (!page || signal.aborted || page.epoch!==s.epoch || !page.turns.length || page.turns.length>12) return s;
        for(let j=page.turns.length-1;j>=0;j--){
          const turn=page.turns[j]!;
          if (!Number.isSafeInteger(turn.seq) || !(turn.seq<before) || ids.has(turn.id)) return s;
          ids.add(turn.id);
          before=turn.seq;
        }
        turns=[...page.turns,...turns];
        if (page.turns.some(t=>t.id===this.pin.turnId)) {
          const shown=this.snapshot({...s,turns});
          return {...shown,turns:s.turns};
        }
        if(!page.has_more)break;
      }
    } catch { /* Unverified. Keep the question. */ }
    finally { clearTimeout(timer); limit.abort(); }
    return s;
  }
  snapshot(s:Snapshot):Snapshot {
    this.hidden=undefined;
    if(s.session.id!==this.pin.sessionId || s.session.status!=="idle")return s;
    const question=s.interactions.find(i=>this.matches(i));
    const source=s.turns.find(t=>t.id===this.pin.turnId && t.status==="completed");
    const prior=seen.get(this.pin);
    const cropped=prior?.epoch===s.epoch && prior?.id===question?.id && s.has_more &&
      !s.turns.some(t=>t.id===this.pin.turnId);
    if (!question || !(cropped || source && s.turns.some(t=>t.seq>source.seq && t.status==="completed" &&
        t.items.some(i=>i.type==="user")))) {
      seen.delete(this.pin);
      return s;
    }
    seen.set(this.pin,{id:question.id,epoch:s.epoch});
    this.hidden=question.id;
    return {...s,session:this.session(s.session),interactions:s.interactions.filter(i=>!this.matches(i))};
  }
  event(e:WatchEvent):WatchEvent {
    if(e.type==="snapshot")return {...e,snapshot:this.snapshot(e.snapshot)};
    if(!this.hidden)return e;
    if(e.type==="session_upsert")return {...e,session:this.session(e.session)};
    if(e.type==="interactions_upsert"){
      if(!e.interactions.some(i=>i.id===this.hidden && this.matches(i))){
        seen.delete(this.pin);this.hidden=undefined;
      }
      else return {...e,interactions:e.interactions.filter(i=>!this.matches(i))};
    }
    return e;
  }
}
