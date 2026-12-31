import type { CallerIdentity } from "../../common/caller.js";
import type { StateDb } from "../../storage/state-db.js";
import type { LabHandoff } from "./codex-handoff-lab.js";
import { DesktopQueue, type DesktopQueueTarget } from "./codex-desktop-queue.js";
import { digest, QueueJournal } from "./codex-queue-journal.js";

type DesktopEvidence = Required<Pick<DesktopQueueTarget,
  "cwd" | "bindingLive" | "desktopReady" | "confirmOwner" | "confirmTerminal">>;
export type PhoneResolver = (thread:string,adapter:LabHandoff)=>Promise<DesktopEvidence|undefined>;
type Binding={adapter:LabHandoff; current:()=>boolean; changed:()=>void};
const pin="windows-desktop-queue-v1";
const generation="windows-phone-queue-v1";
const threadPattern=/^codex:([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/;

// The existing desktop recovery reader protects one pending thread. Keep that
// invariant even across disconnects, re-pairing, simultaneous watches and crashes.
export class PhoneRoute {
  private active?:{queue:DesktopQueue; valid:()=>boolean; detach:()=>void};
  private opening:Promise<void>=Promise.resolve();
  private stopped=false;
  private draining=false;
  private pending?:string;
  constructor(private db:StateDb,private resolve:PhoneResolver,recovery?:string) {
    this.pending=recovery;
  }

  get queue(){return this.active?.queue;}
  get protectedId(){return this.queue?.id ?? (this.pending ? "codex:"+this.pending : undefined);}

  // A retry arriving after the mobile watch closed must not fall through
  // to a normal turn/start when the desktop has since released its lock.
  previouslyQueued(sessionId:string,clientId:string){
    const thread=threadPattern.exec(sessionId)?.[1];
    return !!thread && new QueueJournal(this.db,thread).hasReceipt(clientId);
  }

  beginDrain(){
    this.draining=true;
    return this.queue?.beginDrain() ?? !this.pending;
  }

  dispose(){
    this.stopped=true;
    this.active?.detach();
    this.queue?.clear();
    this.active=undefined;
  }

  retire(){
    const a=this.active;
    if(!a || a.valid() || a.queue.submitting)return;
    const thread=a.queue.id.slice(6);
    this.pending=new QueueJournal(this.db,thread).needsQuarantine() ? thread : undefined;
    a.detach();
    this.active=undefined;
  }

  private pairing(c:CallerIdentity) {
    const profile=this.db.getActiveProfileId(),peer=c.e2ePeerKey;
    if(!profile || !peer || c.role!=="owner" || c.shareId || c.clientPlatform!=="ios" ||
        c.surface!=="remote" || c.kind!=="remote_e2e_client" || c.clientId!=="e2e:"+peer ||
        !c.tunnelId || !c.tunnelSealed)return;
    const p=this.db.getProfile(profile),pair=this.db.getPairedClient(profile,peer);
    const user=p?.userId,device=p?.binding?.deviceId;
    if(!device || !user || c.userId!==user || p?.auth?.user.id!==user ||
        (p.auth.expiresAt && !(Date.parse(p.auth.expiresAt)>Date.now())) ||
        p.pendingLogin || p.binding?.mode!=="encrypted" || !p.binding.enrollOnline ||
        pair?.platform!=="ios" || pair.role!=="owner" || pair.shareId || !pair.pairedAt)return;
    return {profile,peer,user,device,pairedAt:pair.pairedAt};
  }

  watch(id:string,c:CallerIdentity|undefined,signal:AbortSignal|undefined,guard:()=>boolean){
    const thread=threadPattern.exec(id)?.[1];
    if(!thread || !c?.tunnelId || !signal || signal.aborted || !guard())return;
    const identity=this.pairing(c);
    if(!identity)return;
    const tunnel=c.tunnelId;
    const scope=digest(thread,identity.profile,identity.peer,identity.user,identity.device,identity.pairedAt);
    let ended=false,attempted=false;
    const valid=()=>{
      try{
        return !this.stopped && !ended && !signal.aborted && guard() &&
          JSON.stringify(this.pairing(c))===JSON.stringify(identity);
      }catch{return false;}
    };
    return {
      snapshot:async (b?:Binding)=>{
        if(attempted || !b || this.draining || !valid())return;
        attempted=true;
        const previous=this.opening;
        let done!:()=>void;
        this.opening=new Promise<void>(resolve=>{done=resolve;});
        try{
          await previous;
          this.retire();
          if(this.active || this.draining || (this.pending && this.pending!==thread))return;
          const current=()=>valid() && b.current();
          if(!current())return;
          const target=await this.resolve(thread,b.adapter);
          if(!target || !current() || this.draining || !target.bindingLive())return;
          const queue=new DesktopQueue(this.db,{...identity,thread,...target});
          this.db.transaction(()=>{
            const previous=this.db.getKv<string>(pin,"strict");
            if(previous && new QueueJournal(this.db,previous).needsQuarantine() &&
                (previous!==thread || this.db.getKv<string>(generation,"strict")!==scope))
              throw Error("Pending receipt belongs to a different pairing");
            this.db.setKv(pin,thread);
            this.db.setKv(generation,scope);
          });
          const detach=queue.bind({adapter:b.adapter,tunnel,valid:current,changed:b.changed});
          this.active={queue,valid:current,detach};
        }catch{ /* Unverified desktop, rollout, pairing or journal: keep the original read-only view. */ }
        finally{done();}
      },
      end:(_cancelled:boolean)=>{ended=true;this.retire();}
    };
  }
}
