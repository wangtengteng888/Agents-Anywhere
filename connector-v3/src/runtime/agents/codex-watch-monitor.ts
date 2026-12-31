import type { CallerIdentity } from "../../common/caller.js";
import type { StateDb } from "../../storage/state-db.js";
import type { LabHandoff } from "./codex-handoff-lab.js";

import { DesktopQueue, type DesktopQueueTarget } from "./codex-desktop-queue.js";

import { PhoneRoute,type PhoneResolver } from "./codex-phone-route.js";

export interface WatchTrial {
  phoneResolver?:PhoneResolver;
  desktopQueue?: DesktopQueueTarget;
  quarantinedThread?: string;
  mode: "observe" | "release";
  iosReloadTrial?: boolean;
  // Host-selected native ID of a fresh PC-first test thread. Never taken from the caller.
  firstPcThread?: string;
  trace: (event: string, count: number, platform: string) => void;
}
const GRACE = 45_000;
type Binding = { changed: () => void; adapter: LabHandoff; current: () => boolean; idle: () => boolean };
type Entry = { count: number; ambiguous: boolean; valid: () => boolean; due?: number;
  binding?: Binding; platform: string; running?: boolean;
  origin?: string; signal?: AbortSignal; restartUntil?: number };
type Confirmation = { binding: Binding; running: boolean; until: number; source: Entry };

// Laboratory only. Watch activity never implies intent to acquire a writer.
export class CodexWatchMonitor {
  private readonly entries = new Map<string, Entry>();
  private readonly confirmations = new Map<string, Confirmation>();
  private readonly released = new Map<string, Confirmation>();
  private readonly grants = new Map<string, () => boolean>();
  private readonly timer?: ReturnType<typeof setInterval>;
  private readonly fixedQueue?: DesktopQueue;
  private readonly fixedId?: string;
  readonly phone?:PhoneRoute;
  get queue(){return this.fixedQueue ?? this.phone?.queue;}
  get protectedId(){return this.fixedId ?? this.phone?.protectedId;}
  private stopped = false;
  private firstUsed = false;

  constructor(private readonly trial: WatchTrial, private readonly db: StateDb,
    private readonly tunnel: (tid: string) => AbortSignal | undefined,
    private readonly now: () => number = () => performance.now(), manualClock = false) {
    if(trial.phoneResolver){
      if(trial.desktopQueue || trial.mode!=="release" || trial.iosReloadTrial || trial.firstPcThread)
        throw Error("Invalid phone queue mode");
      this.phone=new PhoneRoute(db,trial.phoneResolver,trial.quarantinedThread);
      if(!manualClock)this.timer=setInterval(()=>void this.sweep(),2000).unref();
      return;
    }
    if (trial.quarantinedThread) {
      if (trial.desktopQueue || trial.mode !== "release" || trial.iosReloadTrial || trial.firstPcThread)
        throw Error("Quarantine cannot be combined with takeover or queueing");
      this.fixedId = "codex:" + trial.quarantinedThread;
      return;
    }
    if (trial.desktopQueue) {
      if (trial.mode !== "release" || trial.iosReloadTrial || trial.firstPcThread)
        throw Error("Queue trial requires the guarded adapter without takeover");
      this.fixedQueue = new DesktopQueue(db, trial.desktopQueue);
      this.fixedId = this.fixedQueue.id;
    }
    if (!manualClock) this.timer = setInterval(() => void this.sweep(), 2000).unref();
  }

  private report(event: string, e?: Entry) {
    try { this.trial.trace(event, e?.count ?? 0, e?.platform ?? "none"); } catch { /* diagnostics only */ }
  }

  // A closed, rotated, revoked or evicted tunnel is not evidence of departure.
  private guard(c?: CallerIdentity): () => boolean {
    const key = c?.e2ePeerKey, tid = c?.tunnelId;
    if (!c || !key || !tid || c.kind !== "remote_e2e_client" || c.surface !== "remote" ||
        c.clientId !== "e2e:" + key || !c.tunnelSealed || c.role !== "owner" || c.shareId ||
        !["ios", "web", "web_mobile"].includes(c.clientPlatform ?? "")) return () => false;
    const profile = this.db.getActiveProfileId();
    const pair = profile && this.db.getPairedClient(profile, key);
    const signal = this.tunnel(tid);
    if (!profile || !pair || !signal || signal.aborted) return () => false;
    const since = pair.pairedAt;
    return () => {
      try {
        const live = this.db.getPairedClient(profile, key);
        return !this.stopped && !signal.aborted && this.tunnel(tid) === signal &&
          this.db.getActiveProfileId() === profile && live?.role === "owner" &&
          !live.shareId && live.pairedAt === since;
      } catch { return false; }
    };
  }

  private origin(c?: CallerIdentity) {
    return c?.clientPlatform === "ios" ? JSON.stringify([c.clientId, c.tunnelId]) : undefined;
  }

  async readQueue(id: string, c: CallerIdentity | undefined, adapter: LabHandoff, signal?: AbortSignal) {
    if (this.queue?.id !== id || !c?.tunnelId || !this.queue.authorized(c)) return;
    const valid = this.guard(c);
    await this.queue.reconcile({ adapter, tunnel: c.tunnelId, changed: () => {},
      valid: () => !signal?.aborted && valid() });
  }

  watch(id: string, caller?: CallerIdentity, signal?: AbortSignal) {
    if(this.phone)return this.phone.watch(id,caller,signal,this.guard(caller));
    if (this.stopped || !id.startsWith("codex:") || (this.protectedId && this.queue?.id !== id)) return;
    if (this.queue?.id === id) {
      const queue = this.queue;
      if (!caller?.tunnelId || !signal || !queue.authorized(caller)) return;
      const tunnel = caller.tunnelId;
      const current = this.guard(caller);
      let detach: (() => void) | undefined;
      return {
        snapshot: (b?: Binding) => {
          if (!b || detach || signal.aborted || !current()) return;
          detach = queue.bind({ adapter: b.adapter, tunnel, changed: b.changed,
            valid: () => !signal.aborted && current() && b.current() });
        },
        end: (_cancelled: boolean) => detach?.(),
      };
    }
    const old = this.entries.get(id);
    // Retire only an already cancelled predecessor after one successful iOS reload.
    const restart = old?.count === 1 && old.signal?.aborted && !old.ambiguous &&
      old.restartUntil !== undefined && this.now() < old.restartUntil && old.valid() &&
      old.origin !== undefined && old.origin === this.origin(caller);
    const e: Entry = old?.count && !restart ? old : { count: 0, ambiguous: false, valid: () => false,
      origin: this.origin(caller), signal,
      platform: caller?.clientPlatform ?? "unknown" };
    if (old && !old.count) this.report("cancel-grace", old);
    this.entries.set(id, e);
    if (++e.count > 1) e.ambiguous = true;
    else {
      try { e.valid = this.guard(caller); } catch { e.ambiguous = true; }
    }
    this.report(e.valid() ? "watch" : "unverified", e);
    let ready = false, left = false;
    return {
      snapshot: (binding?: Binding) => {
        if (ready || left) return;
        ready = true;
        e.binding = binding;

        this.report("snapshot", e);
      },
      end: (cancelled: boolean) => {
        if (left || this.stopped || this.entries.get(id) !== e) return;
        left = true;

        if (!ready || !cancelled || !e.valid()) e.ambiguous = true;
        if (--e.count) return;
        if (e.ambiguous || this.confirmations.has(id)) {
          this.entries.delete(id);
          this.report("skip", e);
          return;
        }
        e.due = this.now() + GRACE;
        this.report("grace", e);
      },
    };
  }

  // Separate opt-in experiment. A reload is never a send and never steals an active desktop writer.
  async iosReload(id: string, caller: CallerIdentity | undefined, adapter: LabHandoff,
    action: string, input: string | undefined, idle: () => boolean, signal?: AbortSignal) {
    const e = this.entries.get(id);
    const p = this.released.get(id);
    const native = id.slice("codex:".length);
    const first = !p && !this.firstUsed && !!native && native === this.trial.firstPcThread &&
      adapter.handoffStatus(native) === "read_only";
    if (this.trial.mode !== "release" || !this.trial.iosReloadTrial || action !== "reload" ||
        input !== undefined || caller?.clientPlatform !== "ios" || !e || !signal ||
        !e.origin || e.origin !== this.origin(caller) || e.binding?.adapter !== adapter ||
        (p ? e.origin !== p.source.origin || p.binding.adapter !== adapter : !first) ||
        this.grants.has(id) || this.confirmations.has(id)) return;
    const valid = this.guard(caller);
    const safe = () => this.entries.get(id) === e && e.count === 1 && !e.ambiguous &&
      e.signal?.aborted === false && !signal.aborted && valid() && e.valid() &&
      this.released.get(id) === p && e.binding?.current() === true && idle() &&
      (!p || (this.now() < p.until && p.source.valid() && p.binding.current()));
    if (!safe()) return;
    this.grants.set(id, safe);
    try {
      const result = await adapter.take(native, first);
      if (first && result !== "locked" && result !== "busy") this.firstUsed = true;
      if (result === "owned") {
        this.released.delete(id);
        e.restartUntil = this.now() + 5_000;
        e.binding.changed();
      }
      this.report("reload-" + result, e);
      return result;
    } finally {
      this.grants.delete(id);
    }
  }

  activity(id: string) {
    const e = this.entries.get(id);
    if (e?.due !== undefined) e.due = this.now() + GRACE;
  }

  allowed(id: string) { return this.grants.get(id)?.() === true; }

  private async evaluate(id: string, e: Entry) {
    if (e.running || e.due === undefined) return;
    const b = e.binding;
    const current = () => this.entries.get(id) === e && e.count === 0 && e.valid();
    if (!current() || (b && !b.current())) {
      this.entries.delete(id);
      this.report("invalidated", e);
      return;
    }
    if (b && !b.idle()) {
      e.due = this.now() + GRACE;
      return;
    }
    if (this.now() < e.due) return;
    if (this.trial.mode === "observe" || !b) {
      this.entries.delete(id);
      this.report("observe-only", e);
      return;
    }
    const native = id.slice("codex:".length);
    const due = e.due;
    if (native === this.trial.firstPcThread && b.adapter.handoffStatus(native) === "owned")
      this.firstUsed = true;
    const safe = () => current() && b.current() && b.idle() && e.due === due;
    if (b.adapter.handoffStatus(native) !== "owned") {
      this.entries.delete(id);
      this.report("not-owned", e);
      return;
    }
    if (!safe()) return;
    e.running = true;
    this.grants.set(id, safe);
    try {
      const result = await b.adapter.giveBack(native, safe);
      if (result === "pending" && !this.stopped) {
        this.confirmations.set(id, { binding: b, running: false, source: e, until: this.now() + 90_000 });
      }
      if (result === "busy") e.due = this.now() + GRACE;
      else {
        if (this.entries.get(id) === e) this.entries.delete(id);
        if (b.current()) b.changed();
      }
      this.report(result, e);
    } finally {
      if (this.grants.get(id) === safe) this.grants.delete(id);
      e.running = false;
    }
  }

  private async verify(id: string, pending: Confirmation) {
    if (pending.running) return;
    pending.running = true;
    try {
      const b = pending.binding;
      const status = this.now() >= pending.until || !b.current() ? "uncertain" :
        await b.adapter.confirm(id.slice("codex:".length));
      if (status === "pending") return;
      this.confirmations.delete(id);
      if (this.trial.iosReloadTrial && status === "released" && b.current() &&
          pending.source.origin && pending.source.valid()) {
        pending.until = this.now() + 600_000;
        this.released.set(id, pending);
      }
      if (b.current()) b.changed();
      this.report(status === "released" && b.current() ? "released" : "uncertain");
    } finally { pending.running = false; }
  }

  async sweep() {
    const work: Promise<void>[] = [];
    this.phone?.retire();
    if (this.queue) work.push(this.queue.refresh().catch(() => {}));
    for (const [id, p] of this.released) {
      if (this.now() >= p.until || !p.source.valid() || !p.binding.current()) this.released.delete(id);
    }
    for (const [id, p] of this.confirmations) work.push(this.verify(id, p).catch(() => {
      this.confirmations.delete(id);
      this.report("uncertain");
    }));
    for (const [id, e] of this.entries) work.push(this.evaluate(id, e).catch(() => {
      if (this.entries.get(id) === e) this.entries.delete(id);
      this.report("blocked", e);
    }));
    await Promise.all(work);
  }

  dispose() {
    this.stopped = true;
    this.phone?.dispose();
    this.queue?.clear();
    clearInterval(this.timer);
    this.entries.clear();
    this.confirmations.clear();
    this.grants.clear();
    this.released.clear();
  }
}
