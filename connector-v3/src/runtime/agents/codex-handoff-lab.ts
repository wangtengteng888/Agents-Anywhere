import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { AsyncLocalStorage } from "node:async_hooks";
import { CodexAdapter, type CodexAdapterOptions } from "@anywhere-labs/aap-adapter-codex";
import { AapError } from "@anywhere-labs/aap";

type Rpc = NonNullable<CodexAdapterOptions["rpc"]>;
const plainCwd=(cwd:string)=>cwd.replace(/^\\\\\?\\(?=[a-z]:\\)/i,"");
type Permit = { id: string; used: boolean; queue?: true };
type Base = CodexAdapter;
export type HandoffLab = {
  rpc?: Rpc;
  now?: () => number;
  simulatePresence?: boolean;
  persistentOnly?: boolean;
  queueOnlyThread?: string;
  observePage?: (thread:string, data:unknown)=>void;
  phoneGuard?: (thread: string) => boolean;
  queueHome?: string;
  queueExecutable?: string;
  activity?: (id: string) => void;
  // A host that cannot establish these facts must return false, including on reconnect.
  safe: (id: string) => boolean;
};

function gate(raw: Rpc, intent: AsyncLocalStorage<Permit>, queueOnly?: string, guard?: HandoffLab["phoneGuard"], observe?:HandoffLab["observePage"]): Rpc {
  const reads = new Set(["thread/read", "thread/queue/list", "thread/turns/list",
    "thread/backgroundTerminals/list", "thread/goal/get", "thread/attachment/list"]);
  return {
    get isClosed() { return raw.isClosed; },
    onClose: cb => raw.onClose(cb),
    onNotification: cb => raw.onNotification(cb),
    setServerRequestHandler: cb => raw.setServerRequestHandler(cb),
    close: () => raw.close(),
    notify: (m, p) => raw.notify(m, p),
    request<T=unknown>(method:string,params?:unknown,options?:Parameters<Rpc["request"]>[2]):Promise<T> {
      const tid = (params as { threadId?: string })?.threadId;
      if (tid && (tid === queueOnly || guard?.(tid)) && !reads.has(method)) {
        const grant = intent.getStore();
        if (method !== "thread/queue/add" || grant?.queue !== true || grant.id !== tid || grant.used)
          return Promise.reject(new AapError("busy", "Desktop queue only"));
        grant.used = true;
      }
      if (!queueOnly && !guard && method === "thread/resume") {
        const pass = intent.getStore();
        if (!pass || pass.used || pass.id !== (params as { threadId?: string })?.threadId)
          return Promise.reject(new AapError("busy", "Explicit takeover required"));
        pass.used = true;
      }
      const page=params as {cursor?:unknown;sortDirection?:string;itemsView?:string};
      if(observe && tid && method==="thread/turns/list" && !page.cursor &&
          page.sortDirection==="desc" && page.itemsView==="full") {
        return raw.request<T>(method,params,options).then(value=>{
          observe(tid,(value as {data?:unknown})?.data);
          return value;
        });
      }
      return raw.request(method, params, options);
    },
  };
}

// The Windows host may opt in to a single queue-only thread. No remote switch.
export class LabHandoff extends CodexAdapter {
  private readonly busy = new Set<string>();
  private readonly ownedProcess?: ChildProcess;
  private readonly releasing = new Map<string, number>();
  private readonly owners = new Set<string>();
  private readonly absent = new Map<string, number>();

  private constructor(options: CodexAdapterOptions, private readonly lab: HandoffLab,
    private readonly permit: AsyncLocalStorage<Permit>, raw: Rpc) {
    // Children and the parent must receive the same gate from the first instruction.
    super({ ...options, rpc: gate(raw, permit, lab.queueOnlyThread, lab.phoneGuard, lab.observePage) });
    if ((lab.queueOnlyThread || lab.phoneGuard) && !lab.rpc)
      this.ownedProcess = (raw as Rpc & {child?: ChildProcess}).child;
  }

  // The Windows AAP close operation schedules termination and returns immediately.
  // Wait only for the process created here, never the desktop writer.
  override async close() {
    await super.close();
    const child = this.ownedProcess;
    if (child?.pid && child.exitCode === null && child.signalCode === null)
      await once(child,"exit",{signal:AbortSignal.timeout(2500)}).catch(()=>{});

  }

  // Lab dependency pinned to the adapter layout in the v3.0.1 lockfile. No fallback
  // to an ungated transport if a future adapter changes this internal module.
  private static async managed(o: CodexAdapterOptions): Promise<Rpc> {
    const url = new URL("./rpc.js", import.meta.resolve("@anywhere-labs/aap-adapter-codex"));
    const { CodexRpc } = await import(url.href);
    return new CodexRpc({ executable: o.codexExecutable, args: o.codexArgs,
      cwd: o.defaultCwd ?? process.cwd(), env: o.env, onStderr: o.onStderr });
  }

  static async open(options: CodexAdapterOptions, lab: HandoffLab) {
    if (options.desktop || options.rpc) throw new Error("Managed lab transport only");
    if (lab.queueHome && (options.env?.CODEX_HOME !== lab.queueHome ||
        options.codexExecutable !== lab.queueExecutable ||
        (options.codexArgs?.length && options.codexArgs.join(" ") !== "app-server")))
      throw Error("Unexpected desktop queue host or command");
    const raw = lab.rpc ?? await this.managed(options);
    let adapter: LabHandoff;
    try {
      adapter = new LabHandoff(options, lab, new AsyncLocalStorage<Permit>(), raw);
      await adapter.initialize();
    } catch (error) {
      raw.close();
      throw error;
    }
    return adapter;
  }

  // Poll, snapshot and rewatch may read history but may never recover a writer.
  private stock(id: string) {
    if (this.lab.phoneGuard) return !this.lab.phoneGuard(id);
    return !!this.lab.queueOnlyThread && this.lab.queueOnlyThread !== id;
  }

  protected override async ensureResumed(...args: Parameters<Base["ensureResumed"]>): ReturnType<Base["ensureResumed"]> {
    return this.stock(args[0].threadId) ? super.ensureResumed(...args) : null;
  }

  // Unlisted threads and child histories have direct resume fallbacks in AAP ddfd305.
  // Keep these unavailable in the managed lab until they support read-only lookup.
  protected override async resolveStateDirect(...args: Parameters<Base["resolveStateDirect"]>): ReturnType<Base["resolveStateDirect"]> {
    if (this.stock(args[0])) return super.resolveStateDirect(...args);
    throw new AapError("unsupported_capability", "Unlisted history is unavailable in the lab");
  }

  private mainOnly(id: string, slot?: string) {
    if (this.stock(id)) return;
    if (slot?.startsWith("subagent:"))
      throw new AapError("unsupported_capability", "Child actions unavailable in the lab");
  }

  override async getSlot(...args: Parameters<Base["getSlot"]>) {
    this.mainOnly(args[0].session_id, args[0].slot_id);
    return super.getSlot(...args);
  }

  override async *watchSlot(...args: Parameters<Base["watchSlot"]>) {
    this.mainOnly(args[0].session_id, args[0].slot_id);
    yield* super.watchSlot(...args);
  }

  override async runSessionAction(...args: Parameters<Base["runSessionAction"]>) {
    if (!this.stock(args[0].session_id) && args[0].action_id !== "reload")
      throw new AapError("unsupported_capability", "Only viewing history is supported in this lab");
    return super.runSessionAction(...args);
  }

  override async createSession(...args: Parameters<Base["createSession"]>) {
    const r = await super.createSession(...args);
    if (this.stateByThread(r.session.id)?.resumed && !this.releasing.has(r.session.id))
      this.owners.add(r.session.id);
    return r;
  }

  private async exclusive<T>(id: string, work: () => Promise<T>): Promise<T> {
    if (this.busy.has(id)) throw new AapError("busy", "Handoff in progress");
    this.busy.add(id);
    try { return await work(); } finally { this.busy.delete(id); }
  }

  private write<T>(id: string, work: () => Promise<T>) {
    if (this.stock(id)) return work();
    return this.exclusive(id, async () => {
      if (!this.owners.has(id) || this.releasing.has(id) || !this.stateByThread(id)?.resumed)
        throw new AapError("busy", "Take over before sending");
      this.absent.delete(id);
      this.lab.activity?.(id);
      return work();
    });
  }

  override async forkSession(...args: Parameters<Base["forkSession"]>) {
    if (this.stock(args[0].session_id)) return super.forkSession(...args);
    throw new AapError("unsupported_capability", "Forking unavailable in this lab");
  }

  override async runCommand(...args: Parameters<Base["runCommand"]>) {
    if (this.stock(args[0].session_id)) return super.runCommand(...args);
    throw new AapError("unsupported_capability", "Commands unavailable in this lab");
  }

  override send(...args: Parameters<Base["send"]>) {
    this.mainOnly(args[0].session_id, args[0].slot_id);
    return this.write(args[0].session_id, () => super.send(...args));
  }
  override interact(...args: Parameters<Base["interact"]>) {
    return this.write(args[0].session_id, () => super.interact(...args));
  }
  override interrupt(...args: Parameters<Base["interrupt"]>) {
    this.mainOnly(args[0].session_id, args[0].slot_id);
    return this.write(args[0].session_id, () => super.interrupt(...args));
  }
  override renameSession(...args: Parameters<Base["renameSession"]>) {
    return this.write(args[0].session_id, () => super.renameSession(...args));
  }
  override deleteSession(...args: Parameters<Base["deleteSession"]>) {
    return this.write(args[0].session_id, () => super.deleteSession(...args));
  }
  override rewindSession(...args: Parameters<Base["rewindSession"]>) {
    return this.write(args[0].session_id, () => super.rewindSession(...args));
  }
  override setSelections(...args: Parameters<Base["setSelections"]>) {
    return this.write(args[0].session_id, () => super.setSelections(...args));
  }
  override cancelQueued(...args: Parameters<Base["cancelQueued"]>) {
    return this.write(args[0].session_id, () => super.cancelQueued(...args));
  }
  override promoteQueued(...args: Parameters<Base["promoteQueued"]>) {
    return this.write(args[0].session_id, () => super.promoteQueued(...args));
  }

  private expired(id: string) {
    const start = this.releasing.get(id);
    return start !== undefined && this.clock() - start >= 90_000;
  }

  private async loaded(id: string) {
    const page = await this.rpc.request<{ data: string[]; nextCursor: string | null }>("thread/loaded/list", {})
      .catch(() => null);
    if (!page || !Array.isArray(page.data) || page.nextCursor !== null ||
        page.data.some(x => typeof x !== "string")) return "unknown";
    return page.data.includes(id) ? "loaded" : "absent";
  }

  handoffStatus(id: string) {
    if (this.releasing.has(id)) return this.expired(id) ? "uncertain" : "pending";
    return this.owners.has(id) && this.stateByThread(id)?.resumed ? "owned" : "read_only";
  }

  // A successful resume and a synchronized timeline are separate facts.
  private readonly awaitingHistory = new WeakSet<object>();

  // A previously unseen desktop thread must be persisted and have a finished turn.
  // Reading its timeline does not confer ownership. Codex arbitrates the single resume.
  private async pcHistoryReady(id: string) {
    if (!this.lab.persistentOnly || !this.lab.safe(id) || await this.loaded(id) !== "absent") return false;
    try {
      type History = { thread: { id: string; ephemeral: boolean; turns: { status: string }[] } };
      const { thread } = await this.rpc.request<History>("thread/read", { threadId: id, includeTurns: true });
      return thread.id === id && thread.ephemeral === false && Array.isArray(thread.turns) &&
        thread.turns.at(-1)?.status === "completed" && this.lab.safe(id);
    } catch { return false; }
  }

  async take(id: string, firstPc = false) {
    return this.exclusive(id, async () => {
      if (firstPc && (this.handoffStatus(id) !== "read_only" || !(await this.pcHistoryReady(id)))) return "busy";
      const recovering = this.releasing.has(id);
      if (recovering && !this.expired(id)) return "pending";
      if (this.rpc.isClosed || (recovering && !this.lab.safe(id))) return "unknown";
      if (recovering) {
        const loaded = await this.loaded(id);
        if (loaded === "unknown") return "uncertain";
        if (loaded === "loaded" && !(await this.remoteIdle(id))) return "uncertain";
        if (!this.lab.safe(id)) return "unknown";
      }
      const st = await this.resolveState(id);
      if (st.resumed && this.owners.has(id)) return "owned";
      if (st.turn || st.startingTurn || st.compacting || st.resuming || st.providerUnavailable || this.pending.size)
        return "busy";
      try {
        if (!this.lab.safe(id)) return "busy";
        if (!this.awaitingHistory.has(st) || !st.resumed) {
          const result = await this.permit.run({ id, used: false },
            () => super.ensureResumed(st, { force: true, excludeTurns: true }));
          if (result?.thread?.id !== id || !st.resumed) throw new Error("Cannot confirm writer");
          this.awaitingHistory.add(st);
          this.releasing.delete(id);
        }
        // Never reuse an older poll started before the takeover. Outside the
        // permit, even the adapter's resume fallback cannot reacquire a writer.
        try {
          if (st.syncing) await st.syncing;
          if (!this.lab.safe(id) || !st.resumed || st.turn || st.compacting) return "unknown";
          await this.syncThreadState(st, { forceEmit: true });
        } catch {
          const released = await this.releaseIfIdle(id, () => this.stateByThread(id) === st, true);
          return released === "pending" ? "pending" : "unknown";
        }
        if (!this.lab.safe(id) || !st.resumed || st.lockedByOtherWriter || st.providerUnavailable ||
            this.rpc.isClosed || this.stateByThread(id) !== st || st.turn || st.compacting) return "unknown";
        this.awaitingHistory.delete(st);
        this.owners.add(id);
        this.absent.delete(id);
        this.syncHeader(st);
        return "owned";
      } catch (e) {
        this.owners.delete(id);
        if (e instanceof Error && /already has an active writer/i.test(e.message)) {
          this.releasing.delete(id);
          this.markLocked(st);
          return "locked";
        }
        // Local write authorization was revoked above. Do not infer transport state.
        return "unknown";
      }
    });
  }

  // This route is offered only for an unloaded reader. The host verifies the actual lock holder.
  async phoneContext(id: string) {
    const s = this.stateByThread(id);
    if (!this.lab.phoneGuard || !s || s.resumed || s.resuming ||
        !s.exists || s.providerUnavailable || s.threadId !== id || this.rpc.isClosed) return;
    const {thread} = await this.rpc.request<{thread:{id:string; cwd:string; path?:string;
      parentThreadId?:string|null; forkedFromId?:string|null; source:unknown; ephemeral:boolean}}>(
      "thread/read",{threadId:id});
    if (this.stateByThread(id)!==s || s.resumed || s.resuming ||
        thread.id!==id || thread.source!=="vscode" || thread.ephemeral!==false ||
        thread.parentThreadId!==null || thread.forkedFromId!==null || !thread.path ||
        !path.isAbsolute(thread.cwd) || path.relative(plainCwd(thread.cwd),plainCwd(s.cwd))!=="") return;
    return {cwd:thread.cwd, rollout:thread.path, command:this.options.codexExecutable,
      args:this.options.codexArgs, home:this.options.env?.CODEX_HOME};
  }

  // Read only. No ensureResumed, turn/start or queue/start.
  async inspectDesktop(id: string, cwd: string, pendingId?: string) {
    const st = this.stateByThread(id);
    if (!st || st.threadId !== id || !st.exists || st.resumed || st.providerUnavailable ||
        this.handoffStatus(id) !== "read_only" || this.rpc.isClosed || this.pending.size ||
        st.turn || st.startingTurn || st.compacting || st.resuming || st.reverting ||
        await this.loaded(id) !== "absent") return;
    const { thread: t } = await this.rpc.request<{ thread: {
      id: string; cwd: string; ephemeral: boolean; source: unknown; status?: {type: string; activeFlags?: string[]};
      parentThreadId?: string | null; forkedFromId?: string | null;
    } }>("thread/read", { threadId: id });
    if (t.id !== id || t.ephemeral !== false || !path.isAbsolute(cwd) || !path.isAbsolute(t.cwd) ||
        path.relative(plainCwd(cwd), plainCwd(t.cwd)) !== "" || t.parentThreadId !== null ||
        t.forkedFromId !== null || t.source !== "vscode") return;
    const page = await this.rpc.request<{data: unknown[]; nextCursor: string | null}>(
      "thread/queue/list", { threadId: id });
    if (!Array.isArray(page.data) || page.nextCursor !== null) return;
    type Turn = { id?: string; status: string; items: { type: string; clientId?: string; status?: string }[] };
    const turns: Turn[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const batch: {data: Turn[]; nextCursor: string | null} = await this.rpc.request("thread/turns/list", {
        threadId: id, limit: 16, sortDirection: "desc", itemsView: "full", cursor,
      });
      if (!Array.isArray(batch.data) || !batch.data.length || this.stateByThread(id) !== st) return;
      turns.push(...batch.data);
      if (!pendingId || batch.data.some(t => t.items.some(i => i.type === "userMessage" && i.clientId === pendingId))) break;
      if (!batch.nextCursor || seen.has(batch.nextCursor) || seen.size >= 63) break;
      cursor = batch.nextCursor;
      seen.add(cursor);
    } while (cursor);
    if (turns[0]?.items.some(item => item.status && !["completed","failed","declined","interrupted"].includes(item.status)))
      return;
    const cached=st.features.queuedInput;
    const queueStale=cached.size!==page.data.length ||
      page.data.some(x=>!cached.has((x as {id:string}).id));
    return { turns, queued: page.data.length, queueStale, status: t.status };
  }

  async queueText(id: string, text: string, clientId: string) {
    const st = this.stateByThread(id);
    if (!st || st.threadId !== id || st.resumed || this.handoffStatus(id) !== "read_only")
      throw new AapError("busy", "桌面状态改变");
    if (this.lab.queueOnlyThread !== id && !this.lab.phoneGuard?.(id)) throw new AapError("busy", "Queue route unavailable");
    const result = await this.permit.run({ id, queue: true, used: false },
      () => st.features.add(id, [{ type: "text", text, text_elements: [] }], clientId));
    return result.queue_id;
  }

  async refreshDesktop(id: string) {
    const st = this.stateByThread(id);
    if (!st || st.resumed) return false;
    if (st.syncing) await st.syncing;
    if (this.stateByThread(id) !== st || st.resumed) return false;
    if (this.lab.queueOnlyThread === id || this.lab.phoneGuard?.(id)) {
      // The desktop owns this thread. Its dequeue may never notify our reader.
      // Refresh AAP metadata too, without issuing any queue mutation.
      await st.features.refreshQueue(id);
      if (this.stateByThread(id) !== st || st.resumed) return false;
    }
    await this.syncThreadState(st, { forceEmit: true });
    return this.stateByThread(id) === st && !st.resumed;
  }

  // Host supplies monotone, per-thread presence revisions. Unknown cancels the timer.
  private readonly revision = new Map<string, number>();
  private readonly online = new Set<string>();
  presence(id: string, rev: number, users: number | null) {
    if (!Number.isSafeInteger(rev) || rev < 0) {
      this.absent.delete(id);
      this.online.delete(id);
      return;
    }
    if (rev <= (this.revision.get(id) ?? -1)) return;
    this.revision.set(id, rev);
    if (users === null || !Number.isSafeInteger(users) || users < 0) {
      this.online.delete(id);
      this.absent.delete(id);
    } else if (users > 0) {
      this.online.add(id);
      this.absent.delete(id);
    } else if (this.online.delete(id) && this.owners.has(id)) {
      this.absent.set(id, this.clock());
    }
  }

  private clock() { return this.lab.now?.() ?? performance.now(); }

  // Driven by a host tick. No global timer or persistent worker is installed.
  async checkAbsence(id: string) {
    if (!this.lab.simulatePresence) return "disabled";
    const since = this.absent.get(id);
    if (since === undefined || this.clock() - since < 90_000) return "waiting";
    const rev = this.revision.get(id);
    return this.giveBack(id, () => this.revision.get(id) === rev &&
      this.absent.get(id) === since && this.clock() - since >= 90_000);
  }

  private idle(id: string, rollback: boolean) {
    const st = this.stateByThread(id);
    return !!st && (rollback ? this.awaitingHistory.has(st) && !this.owners.has(id) : this.owners.has(id)) &&
      st.resumed && !st.lockedByOtherWriter &&
      !st.turn && !st.startingTurn && !st.compacting && !st.resuming && !st.reverting &&
      !st.syncing && !st.steering?.size && !st.autoTitle && !st.olderLoading &&
      this.engine.hasSession(id) && this.engine.getSession(id).status === "idle" &&
      this.engine.getTurns(id).length > 0 && !this.engine.getQueued(id).length &&
      !this.engine.getInteractions(id).length && !this.pending.size &&
      !this.engine.getSlots(id).some(s => s.id.startsWith("subagent:") || s.status === "running") &&
      !this.rpc.isClosed && this.lab.safe(id);
  }

  private async remoteIdle(id: string) {
    const p = { threadId: id };
    type Page = { data: unknown[]; nextCursor: string | null };
    try {
      for (const method of ["thread/queue/list", "thread/backgroundTerminals/list"]) {
        const page = await this.rpc.request<Page>(method, p);
        if (!Array.isArray(page.data) || page.data.length || page.nextCursor !== null) return false;
      }
      const { thread } = await this.rpc.request<{thread: {id: string; ephemeral?: boolean; status: {type: string}}}>("thread/read", p);
      if (this.lab.persistentOnly && thread.ephemeral !== false) return false;
      if (thread.id !== id || thread.status.type !== "idle") return false;
    } catch { return null; }
    return true;
  }

  async giveBack(id: string, stillAbsent: () => boolean = () => true) {
    return this.exclusive(id, async () => {
      if (this.releasing.has(id)) return this.expired(id) ? "uncertain" : "pending";
      return this.releaseIfIdle(id, stillAbsent, false);
    });
  }

  // Called only inside exclusive(). A failed takeover may undo its own
  // confirmed resume, never another writer, with the same idle preflight.
  private async releaseIfIdle(id: string, stillAbsent: () => boolean, rollback: boolean) {
    if (!this.idle(id, rollback) || !stillAbsent()) return "busy";
    const idle = await this.remoteIdle(id);
    if (!idle) return idle === null ? "unknown" : "busy";
    const p = { threadId: id };
    if (!this.idle(id, rollback) || !stillAbsent()) return "busy";
    this.releasing.set(id, this.clock());
    this.owners.delete(id);
    const st = this.stateByThread(id);
    if (st) this.awaitingHistory.delete(st);
    this.absent.delete(id);
    try {
      const r = await this.rpc.request<{status: string}>("thread/unsubscribe", p);
      return r.status === "unsubscribed" ? "pending" : "unknown";
    } catch { return "unknown"; }
  }

  async confirm(id: string) {
    return this.exclusive(id, async () => {
      if (!this.releasing.has(id)) return "not_pending";
      if (await this.loaded(id) !== "absent") return this.expired(id) ? "uncertain" : "pending";
      const st = this.stateByThread(id);
      if (st) this.markLocked(st);
      this.releasing.delete(id);
      return "released";
    });
  }
}
