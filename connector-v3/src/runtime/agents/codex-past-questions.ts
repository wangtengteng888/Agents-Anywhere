import type {Interaction,Session,Snapshot,TimelineSlice,Turn,WatchEvent} from "@anywhere-labs/aap";
import type {CallerIdentity} from "../../common/caller.js";
import {createHash} from "node:crypto";
import {ownerView} from "./codex-sidebar.js";

function eligible(i:Interaction) {
  return i.blocking===false && i.role==="question" && !!i.turn_id &&
    i.ext?.["codex/method"]==="request_user_input_async" && !!i.item_id &&
    /^call_[a-zA-Z0-9_-]{8,128}$/.test(i.item_id) &&
    i.id==="int_codex_async_input_"+createHash("sha256").update(i.item_id).digest("hex").slice(0,32);
}
function present(s:Session, ids?:Set<string>):Session {
  const list=s.ext?.["aa/pending_interactions"];
  if(!ids?.size || s.status!=="idle" || !Array.isArray(list)) return s;
  const shown=list.filter(i=>i?.blocking!==false || i?.role!=="question" || !ids.has(i.id));
  if(shown.length===list.length)return s;
  const ext={...s.ext};
  if(shown.length)ext["aa/pending_interactions"]=shown;
  else delete ext["aa/pending_interactions"];
  return {...s,ext};
}

// No shared summary cache. An epoch-less sidebar row cannot prove a dismissal.
export class PastQuestions {
  view(id:string,c?:CallerIdentity){
    if(process.platform!=="win32" || !id.startsWith("codex:") || !ownerView(c))return;
    return new QuestionView(id);
  }
}

type Row=Pick<Turn,"id"|"seq"|"status">&{user:boolean};
class QuestionView {
  private epoch="";
  private session?:Session;
  private interactions:Interaction[]=[];
  private rows=new Map<string,Row>();
  private hidden=new Set<string>();
  constructor(private id:string){}
  private add(t:Turn){
    this.rows.set(t.id,{id:t.id,seq:t.seq,status:t.status,user:t.items.some(i=>i.type==="user")});
    // Preserve the proof, even when older pages arrive after the newest page.
    if(this.rows.size>128){
      const keep=new Set(this.interactions.filter(eligible).map(i=>i.turn_id));
      let latest:Row|undefined;
      for(const r of this.rows.values()){
        if(r.user && r.status==="completed" && (!latest || r.seq>latest.seq))latest=r;
      }
      if(latest)keep.add(latest.id);
      let oldest:Row|undefined;
      for(const r of this.rows.values()){
        if(!keep.has(r.id)&&(!oldest||r.seq<oldest.seq))oldest=r;
      }
      if(oldest)this.rows.delete(oldest.id);
    }
  }
  private update(){
    const now=new Set<string>();
    if(this.session?.status==="idle" && this.session.id===this.id && this.epoch){
      const turns=[...this.rows.values()];
      const lastUser=Math.max(-1,...turns.filter(t=>t.status==="completed" && t.user).map(t=>t.seq));
      for(const q of this.interactions){
        if(!eligible(q))continue;
        const origin=this.rows.get(q.turn_id!);
        if(origin?.status==="completed" && lastUser>origin.seq)now.add(q.id);
      }
    }
    const changed=now.size!==this.hidden.size||[...now].some(id=>!this.hidden.has(id));
    this.hidden=now;

    return changed;
  }
  private shown(){
    return this.interactions.filter(i=>!this.hidden.has(i.id)||!eligible(i));
  }
  async withHistory(s:Snapshot,read:(before:number,signal:AbortSignal)=>Promise<TimelineSlice>,parent?:AbortSignal){
    this.epoch=s.epoch;
    this.session=s.session;
    this.interactions=s.interactions;
    this.rows.clear();
    for(const t of s.turns)this.add(t);
    const missing=()=>s.interactions.some(q=>eligible(q)&&!this.rows.has(q.turn_id!));
    if(s.session.id===this.id && s.session.status==="idle" && s.has_more && s.epoch && s.turns.length && missing()){
      const limit=new AbortController();
      const signal=parent?AbortSignal.any([parent,limit.signal]):limit.signal;
      const timer=setTimeout(()=>limit.abort(),750);
      const cancel=new Promise<undefined>(resolve=>signal.addEventListener("abort",()=>resolve(undefined),{once:true}));
      try{
        let before=s.turns[0]!.seq;
        for(let n=0;n<3 && missing() && !signal.aborted;n++){
          const page=await Promise.race([read(before,signal),cancel]);
          if(!page||signal.aborted||page.epoch!==s.epoch||!page.turns.length||page.turns.length>12)break;
          const ids=new Set<string>();
          for(const t of [...page.turns].reverse()){
            if(!Number.isSafeInteger(t.seq)||t.seq>=before||this.rows.has(t.id)||ids.has(t.id))throw Error();
            ids.add(t.id);before=t.seq;
          }
          for(const t of page.turns)this.add(t);
          if(!page.has_more)break;
        }
      }catch{/* Without proof the form stays visible. */}
      finally{clearTimeout(timer);limit.abort();}
    }
    this.update();
    return this.hidden.size?{...s,session:present(s.session,this.hidden),interactions:this.shown()}:s;
  }
  // Recompute when a later user turn finishes on an already open page.
  events(e:WatchEvent):WatchEvent[]{
    if(e.type==="session_deleted"){
      this.rows.clear();this.session=undefined;this.interactions=[];this.update();return [e];
    }
    if(e.type==="turn_upsert"||e.type==="item_upsert"){
      if(e.epoch!==this.epoch){this.epoch=e.epoch;this.rows.clear();}
      if(e.type==="turn_upsert")this.add(e.turn);
      else if(e.item.type==="user"){
        const row=this.rows.get(e.turn_id);
        if(row)row.user=true;
      }else return [e];
    }else if(e.type==="session_upsert")this.session=e.session;
    else if(e.type==="interactions_upsert")this.interactions=e.interactions;
    else return [e];
    const changed=this.update();
    const out:WatchEvent[]=[];
    if(e.type!=="interactions_upsert" && e.type!=="session_upsert")out.push(e);
    if(e.type==="session_upsert")out.push({...e,session:present(e.session,this.hidden)});
    if(changed||e.type==="interactions_upsert")out.push({type:"interactions_upsert",interactions:this.shown()});
    return out;
  }
}
