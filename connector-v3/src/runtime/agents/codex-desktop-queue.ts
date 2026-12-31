import { AapError, type ContentPart, type Session, type SendResult } from "@anywhere-labs/aap";
import type { CallerIdentity } from "../../common/caller.js";
import type { StateDb } from "../../storage/state-db.js";
import type { LabHandoff } from "./codex-handoff-lab.js";
import { QueueJournal, digest } from "./codex-queue-journal.js";

// Trusted lab host only. Never infer readiness from an open file, a window or a caller flag.
export interface DesktopQueueTarget {
  thread: string; cwd: string; profile: string; user: string; peer: string; pairedAt: string;
  desktopReady: (turnId?: string, status?: {type: string; activeFlags?: string[]}) => boolean | Promise<boolean>;
  bindingLive?: () => boolean;
  confirmTerminal?: (turnId:string, status:string) => Promise<boolean>;
  confirmOwner?: (turn?:string) => Promise<boolean>;
  home?: string;
  executable?: string;
  allowText?: (text:string)=>boolean;
}
type View = { adapter: LabHandoff; tunnel: string; valid: () => boolean; changed: () => void };
type Input = { session_id: string; client_msg_id: string; parts: ContentPart[];
  command?: unknown; delivery?: string; slot_id?: string };
const blocked = () => new AapError("busy", "桌面排队不可用，请检查电脑端状态");
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
type Result = { result: SendResult; deduplicated: boolean };
const ack = (queue_id: string, deduplicated: boolean): Result =>
  ({ result: { outcome: "queued", queue_id }, deduplicated });

// Validate a normalized copy. The original text is fingerprinted and sent unchanged.
function ordinaryText(text:string) {
  if (text.length>8000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Cs}\p{Bidi_Control}]|\r(?!\n)/u.test(text)) return false;
  const view=text.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu,"");
  return !!view.trim() && !/^\s*[\/!]/m.test(view) &&
    !/<\/?(?:send_user_message_question_reply|request_user_input_async)/i.test(view.replace(/\s/g,""));
}

export class DesktopQueue {
  readonly id: string;
  private readonly journal: QueueJournal;
  private readonly views = new Set<View>();
  private get view() {
    const live = [...this.views].filter(v => v.valid());
    return live.length === 1 ? live[0] : undefined;
  }
  private refreshing = false;
  private pendingRefresh?: Promise<void>;
  private draining=false;
  private readonly dirty=new WeakSet<LabHandoff>();
  get submitting() { return !!this.inflight; }
  beginDrain() {
    const changed=!this.draining;
    this.draining=true;
    if(changed)this.view?.changed();
    return !this.inflight && !this.journal.active();
  }
  // Only cache an observed terminal turn after a successful read-only timeline sync.
  private readonly synced = new WeakMap<LabHandoff,string>();
  private available = false;
  // A failed explicit send cannot be re-authorized by a passive poll of the same turn.
  private offeredTurn?: string;
  private refusedTurn?: string;
  private inflight?: { key: string; promise: Promise<Result> };

  constructor(private readonly db: StateDb, private readonly target: DesktopQueueTarget) {
    if (!uuid.test(target.thread) || !target.cwd || !target.peer || !target.profile || !target.user || !target.pairedAt)
      throw Error("Invalid queue target");
    this.target = Object.freeze({ ...target });
    this.id = "codex:" + target.thread;
    this.journal = new QueueJournal(db, target.thread);
  }

  private live(v: View, detached = false) {
    const t = this.target;
    try {
      const profile = this.db.getProfile(t.profile), pair = this.db.getPairedClient(t.profile, t.peer);
      return (detached ? this.views.size === 0 : this.view === v) && v.valid() &&
        (t.bindingLive?.() ?? true) && this.db.getActiveProfileId() === t.profile &&
        profile?.userId === t.user && profile.auth?.user.id === t.user &&
        (!profile.auth.expiresAt || Date.parse(profile.auth.expiresAt) > Date.now()) &&
        pair?.role === "owner" && pair.platform === "ios" && !pair.shareId &&
        pair.pairedAt === t.pairedAt && v.adapter.handoffStatus(t.thread) === "read_only";
    } catch { return false; }
  }

  authorized(c?: CallerIdentity) {
    return c?.clientPlatform === "ios" && c.surface === "remote" && c.kind === "remote_e2e_client" &&
      c.tunnelSealed && !!c.tunnelId && c.e2ePeerKey === this.target.peer &&
      c.clientId === "e2e:" + this.target.peer && c.role === "owner" && !c.shareId &&
      c.userId === this.target.user;
  }

  private viewer(c?: CallerIdentity) {
    const v = this.view;
    if (v && this.authorized(c) && c?.tunnelId === v.tunnel && this.live(v)) return v;
  }

  bind(v: View) {
    this.available = false;
    this.views.add(v);
    return () => {
      if (!this.views.delete(v)) return;
      if (!this.view) this.available = false;
      else void this.refresh().catch(() => {});
    };
  }
  clear() { this.views.clear(); this.available = false; }

  decorate(session: Session, caller?: CallerIdentity): Session {
    if (session.id !== this.id) return session;
    // Meta updates can carry cached capabilities from before the queue guard.
    const capabilities = { ...session.capabilities, interact: { supported:true, available:false } };
    for (const k of Object.keys(session.capabilities)) {
      const item=session.capabilities[k];
      if (item) (capabilities as Session["capabilities"])[k] =
        { ...item, available:false, reason:"locked_by_other_writer" };
    }
    const view={ ...session, capabilities, commands:[], selections:[], actions:[] };
    if (!this.viewer(caller)) return view;
    const active = this.journal.active();
    const can = !this.draining && this.available && !active && !this.inflight;
    const last = this.journal.last();
    const status = active ? active.queueId ? "已排队，待核实回复" : "结果待核实，勿重发" :
      can ? "桌面排队 · 审批回电脑" : this.refusedTurn ? "桌面排队暂停，请先在电脑续写" : last === "failed" || last === "interrupted" ?
        "上条失败或中断，请查看电脑" : "桌面排队暂停";
    if (can) capabilities.send={ supported:true, available:true };
    return { ...view, title: "[" + status + "] " + session.title };
  }

  // A reader that never loaded the writer's thread can report "interrupted"
  // for a still-running turn. Treat the reconstructed status as provisional.
  private async terminal(turn?: {id?:string; status:string}) {
    if (!turn || !["completed","failed","interrupted"].includes(turn.status)) return false;
    const confirm = this.target.confirmTerminal;
    return !confirm || (!!turn.id && await confirm(turn.id,turn.status));
  }

  // A reconnecting owner's read may reconcile a receipt. It never grants send permission.
  async reconcile(v: View) {
    if (this.inflight || this.refreshing || !this.live(v, true)) return;
    const row = this.journal.active();
    if (!row) return;
    this.refreshing = true;
    try {
      const state = await v.adapter.inspectDesktop(this.target.thread, this.target.cwd, row.clientId);
      if (!state || !this.live(v, true)) return;
      const match = state.turns.filter(t => t.items.some(i => i.type === "userMessage" && i.clientId === row.clientId));
      const status = match[0]?.status;
      if (match.length === 1 && status && await this.terminal(match[0]) && this.live(v,true) &&
          await v.adapter.refreshDesktop(this.target.thread) && this.live(v, true)) this.journal.finish(row, status);
    } catch { /* leave the durable reservation intact */ }
    finally { this.refreshing = false; }
  }

  private async inspect(v: View, pendingId?: string) {
    if (!this.live(v)) return;
    const state = await v.adapter.inspectDesktop(this.target.thread, this.target.cwd, pendingId);
    if (this.live(v)) return state;
  }

  refresh(initial=false, displayed?:{id:string;status:string}):Promise<void> {
    if(this.pendingRefresh)return this.pendingRefresh;
    const task=this.refreshOnce(initial,displayed).finally(()=>{
      if(this.pendingRefresh===task)this.pendingRefresh=undefined;
    });
    this.pendingRefresh=task;
    return task;
  }

  private async refreshOnce(initial = false, displayed?: {id:string; status:string}) {
    const v = this.view;
    if (!v || !this.live(v) || this.refreshing || this.inflight) return;
    this.refreshing = true;
    const was = this.available;
    let updated = false;
    try {
      const row = this.journal.active();
      const state = await this.inspect(v, row?.clientId);
      if (this.view !== v) return;
      this.available = false;
      if (!state || !this.live(v)) return;
      if (state.queued || state.queueStale) this.dirty.add(v.adapter);
      if (row) {
        const match = state.turns.filter(t => t.items.some(i => i.type === "userMessage" && i.clientId === row.clientId));
        const status = match[0]?.status;
        if (match.length !== 1 || !status || !await this.terminal(match[0]) || !this.live(v) ||
            !await v.adapter.refreshDesktop(this.target.thread) || !this.live(v)) return;
        this.journal.finish(row, status);
        if (match[0]?.id) this.synced.set(v.adapter,match[0].id);
        updated = true;
      } else {
        // Desktop-originated turns have no AA journal row. A capability update alone
        // leaves an already-open mobile view on the previous timeline.
        const latest = state.turns[0];
        if (this.target.confirmTerminal && latest?.id && this.synced.get(v.adapter) !== latest.id) {
          if (!await this.terminal(latest) || !this.live(v)) return;
          if (displayed?.id !== latest.id || displayed.status !== latest.status) {
            if (!await v.adapter.refreshDesktop(this.target.thread) || !this.live(v)) return;
            updated = true;
          }
          this.synced.set(v.adapter,latest.id);
        }
      }
      if(this.dirty.has(v.adapter) && (state.queueStale || !state.queued)) {
        if(!updated && (!await v.adapter.refreshDesktop(this.target.thread) || !this.live(v)))return;
        if(!state.queued)this.dirty.delete(v.adapter);
        updated=true;
      }
      const latest = state.turns[0];
      if (!latest?.id || latest.status !== "completed" || latest.id === this.refusedTurn) return;
      this.available = !this.draining && !state.queued &&
        await this.target.desktopReady(latest.id, state.status) === true && this.live(v);
      if (this.available) {
        this.offeredTurn = latest.id;
        this.refusedTurn = undefined;
      }
    } catch { if (this.view === v) this.available = false; }
    finally {
      this.refreshing = false;
      if (!initial && this.live(v) && (was !== this.available || updated)) v.changed();
    }
  }

  async send(p: Input, caller?: CallerIdentity, signal?: AbortSignal): Promise<Result> {
    const v = this.viewer(caller);
    if (!v || signal?.aborted || p.session_id !== this.id) throw blocked();
    const id = p.client_msg_id;
    const part = p.parts[0];
    if (!uuid.test(id) || p.slot_id !== undefined || p.command !== undefined ||
        ![undefined,"auto","queue"].includes(p.delivery) || p.parts.length !== 1 ||
        part?.type !== "text" || typeof part.text !== "string" || !part.text.trim() ||
        !ordinaryText(part.text))
      throw new AapError("invalid_argument", "桌面排队仅支持普通文字");
    if (this.target.allowText && !this.target.allowText(part.text))
      throw new AapError("invalid_argument", "本次测试仅接受「禁止调用工具，只回复 AA23-WIFI」或「禁止调用工具，只回复 AA23-5G」，不区分大小写");
    const t = this.target;
    const key = digest(t.profile, t.user, t.peer, t.pairedAt, t.thread, id, part.text);
    if(this.pendingRefresh){
      await this.pendingRefresh;
      if(this.viewer(caller)!==v || signal?.aborted)throw blocked();
    }
    const previous = this.journal.lookup(id, key);
    if (previous) return ack(previous, true);
    if (this.inflight) {
      if (this.inflight.key !== key) throw blocked();
      const done = await this.inflight.promise;
      return { ...done, deduplicated: true };
    }
    if (this.draining || this.refreshing || !this.available || this.journal.active()) throw blocked();
    const offered = this.offeredTurn;
    if (!offered) throw blocked();
    const promise = this.submit(v, id, key, part.text, signal).catch(error => {
      this.available = false;
      // A reserved (possibly sent) message still goes through the receipt journal.
      if (this.target.confirmOwner && !this.journal.active()) this.refusedTurn = offered;
      throw error;
    });
    this.inflight = { key, promise };
    try { return await promise; }
    finally {
      this.inflight = undefined;
      if (this.live(v)) v.changed();
    }
  }

  private async submit(v: View, id: string, key: string, text: string, signal?: AbortSignal) {
    const state = await this.inspect(v);
    if (!state || state.queued || state.turns[0]?.status !== "completed" ||
        state.turns[0].id !== this.offeredTurn ||
        state.turns.some(t => t.items.some(i => i.clientId === id)) ||
        await this.target.desktopReady(state.turns[0].id, state.status) !== true ||
        signal?.aborted || !this.live(v)) throw blocked();
    if (this.target.confirmOwner) {
      const ready = await this.target.confirmOwner(state.turns[0].id).catch(()=>false);
      if (!ready || signal?.aborted || !this.live(v)) {
        this.available = false;
        throw blocked();
      }
    }
    if (this.target.bindingLive) {
      const current = await this.inspect(v);
      if (!current || current.queued || current.turns[0]?.status !== "completed" ||
          current.turns[0].id !== state.turns[0].id || current.status?.type !== state.status?.type ||
          current.status?.activeFlags?.length || signal?.aborted || !this.live(v)) throw blocked();
      if (this.target.confirmOwner && (await this.target.desktopReady(current.turns[0].id,current.status) !== true ||
          signal?.aborted || !this.live(v))) throw blocked();
    }
    if(this.draining || signal?.aborted || !this.live(v))throw blocked();
    const prior = this.journal.reserve(id, key);
    if (prior) return ack(prior, true);
    this.available = false;
    try {
      const q = await v.adapter.queueText(this.target.thread, text, id);
      this.journal.acknowledge(id, key, q);
      return ack(q, false);
    } catch { throw new AapError("busy", "排队结果待核实，勿重复发送"); }
  }
}
