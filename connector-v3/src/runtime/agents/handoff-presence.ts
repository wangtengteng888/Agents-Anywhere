import { randomUUID } from "node:crypto";
import { AapError } from "@anywhere-labs/aap";
import type { CallerIdentity } from "../../common/caller.js";
import type { StateDb } from "../../storage/state-db.js";
import type { LabHandoff } from "./codex-handoff-lab.js";

export const HANDOFF = "aa.handoff.v1.";
type View = { identity?: string; signal?: AbortSignal };
type Offer = { id: string; intent: string; adapter: LabHandoff; view: View; until: number };
type Presence = { views: Set<View>; offer?: Offer; active?: () => boolean; epoch: number };

// Lab only. A watch is evidence of a subscription, never proof of foreground focus.
// Starting a new watch counts immediately, including while its first snapshot loads.
export class HandoffPresence {
  private readonly sessions = new Map<string, Presence>();

  constructor(private readonly db: StateDb, private readonly now = () => performance.now()) {}

  private identity(c?: CallerIdentity): string | undefined {
    const key = c?.e2ePeerKey;
    if (!c || !key || c.role !== "owner" || c.shareId) return;
    if (c.kind === "lan_e2e_client" && c.surface === "lan" && c.clientId === "lan:" + key) {
      const pair = this.db.getLanPairedClient(key);
      if (pair) return JSON.stringify(["lan", key, pair.pairedAt]);
    }
    if (c.kind !== "remote_e2e_client" || c.surface !== "remote" || c.clientId !== "e2e:" + key ||
        !c.tunnelSealed || !c.tunnelId) return;
    const profile = this.db.getActiveProfileId();
    const pair = profile && this.db.getPairedClient(profile, key);
    if (pair && pair.role === "owner" && !pair.shareId)
      return JSON.stringify(["remote", profile, key, pair.pairedAt, c.tunnelId]);
  }

  watch(id: string, caller?: CallerIdentity, signal?: AbortSignal) {
    const p: Presence = this.sessions.get(id) ?? { views: new Set(), epoch: 0 };
    const view = { identity: this.identity(caller), signal };
    this.sessions.set(id, p);
    p.views.add(view);
    p.offer = undefined;
    p.epoch++;
    return () => {
      if (!p.views.delete(view)) return;
      p.epoch++;
      p.offer = undefined;
      if (!p.views.size) this.sessions.delete(id);
    };
  }

  allowed(id: string) {
    return this.sessions.get(id)?.active?.() === true;
  }

  async action(id: string, nativeId: string, caller: CallerIdentity | undefined, adapter: LabHandoff,
    method: string, input: string | undefined, hostIdle: () => boolean, signal?: AbortSignal) {
    const p = this.sessions.get(id);
    const identity = this.identity(caller);
    const view = p?.views.values().next().value;
    if (!identity || !p || !view || view.identity !== identity || view.signal?.aborted ||
        signal?.aborted || p.views.size !== 1)
      throw new AapError("busy", "请使用唯一在线的已配对所有者页面，关闭其他页面后再试");
    const epoch = p.epoch;
    const valid = () => !signal?.aborted && !view.signal?.aborted &&
      this.sessions.get(id) === p && p.epoch === epoch && this.identity(caller) === identity;
    const safe = () => valid() && hostIdle();
    if (method === "status") {
      if (p.active) return { notice: "busy" };
      const state = await adapter.confirm(nativeId);
      if (!valid()) return { notice: "unknown" };
      return { notice: state === "not_pending" ? adapter.handoffStatus(nativeId) : state };
    }
    if (p.active) throw new AapError("busy", "交还操作仍在进行");
    if (method === "prepare" && (input === "give" || input === "take")) {
      if (!safe()) throw new AapError("busy", "当前任务或审批尚未结束");
      p.offer = { id: randomUUID(), intent: input, adapter, view, until: this.now() + 15_000 };
      return { notice: p.offer.id };
    }
    const offer = p.offer;
    if (!offer || input !== offer.id || method !== offer.intent || offer.adapter !== adapter ||
        offer.view !== view || this.now() >= offer.until)
      throw new AapError("busy", "操作已失效，请重新确认");
    p.offer = undefined;
    if (!safe()) throw new AapError("busy", "会话状态已变化");
    p.active = safe;
    try {
      const notice = method === "give" ? await adapter.giveBack(nativeId, safe) : await adapter.take(nativeId);
      return { notice };
    } finally {
      p.active = undefined;
    }
  }
}
