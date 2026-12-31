import assert from "node:assert/strict";
import test from "node:test";
import { CodexWatchMonitor } from "../src/runtime/agents/codex-watch-monitor.js";
import type { LabHandoff } from "../src/runtime/agents/codex-handoff-lab.js";
import type { StateDb } from "../src/storage/state-db.js";
import type { CallerIdentity } from "../src/common/caller.js";

const owner: CallerIdentity = { kind: "remote_e2e_client", surface: "remote", clientId: "e2e:key",
  role: "owner", e2ePeerKey: "key", tunnelId: "t", tunnelSealed: true, clientPlatform: "ios" };
const id = "codex:a";
function fixture(mode: "observe" | "release" = "release", iosReloadTrial = false, firstPcThread?: string) {
  const state = { now: 1, live: true, idle: true, paired: 1, tunnel: new AbortController(),
    status: "owned", calls: 0, confirms: 0, before: () => {}, trace: [] as string[] };
  const db = { getActiveProfileId: () => "p",
    getPairedClient: () => ({ pairedAt: state.paired, role: "owner" }) } as unknown as StateDb;
  const monitor = new CodexWatchMonitor({ mode, iosReloadTrial, firstPcThread, trace: event => state.trace.push(event) },
    db, () => state.tunnel.signal, () => state.now, true);
  const adapter = {
    handoffStatus: () => state.status,
    take: async () => { state.trace.push("take"); return "owned"; },
    giveBack: async (native: string, valid: () => boolean) => {
      assert.equal(native, "a");
      await Promise.resolve();
      state.before();
      if (!valid() || !monitor.allowed(id)) return "busy";
      state.calls++;
      return "pending";
    },
    confirm: async () => { state.confirms++; return "released"; },
  } as unknown as LabHandoff;
  const binding = { adapter, changed: () => state.trace.push("notify"), current: () => state.live, idle: () => state.idle };
  function view(c = owner) {
    const w = monitor.watch(id, c)!;
    w.snapshot(binding);
    return w;
  }
  const after = async (ms = 45_000) => { state.now += ms; await monitor.sweep(); };
  return { monitor, state, view, after, binding, adapter };
}

test("observe only, with a live paired view, never calls the adapter", async () => {
  const t = fixture("observe");
  t.view().end(true);
  await t.after();
  assert.equal(t.state.calls, 0);
  assert.ok(t.state.trace.includes("observe-only"));
});

test("no release while watching, before grace, during activity or on another agent", async () => {
  const t = fixture();
  const w = t.view();
  assert.equal(t.monitor.watch("dsh:a", owner), undefined);
  await t.after(100_000);
  w.end(true);
  await t.after(44_999);
  t.state.idle = false;
  await t.after();
  assert.equal(t.state.calls, 0);
  t.state.idle = true;
  await Promise.all([t.after(), t.monitor.sweep()]);
  assert.equal(t.state.calls, 1);
  assert.equal(t.monitor.allowed(id), false);
  await t.after(); await t.after();
  assert.equal(t.state.confirms, 1);
  assert.equal(t.state.trace.filter(x => x === "notify").length, 2);
});

test("a reconnect that fails before its snapshot invalidates the old deadline", async () => {
  const t = fixture();
  t.view().end(true);
  await t.after(44_999);
  t.monitor.watch(id, owner)!.end(true);
  await t.after(90_000);
  assert.equal(t.state.calls, 0);
  assert.ok(t.state.trace.includes("cancel-grace"));
});

test("out-of-order exits, stream errors and untrusted identities fail closed", async () => {
  for (const reason of ["duplicate", "error", "unknown", "collaborator", "no-key"]) {
    const t = fixture();
    const w = t.view({ ...owner, role: reason === "collaborator" ? "collaborator" : "owner",
      clientPlatform: reason === "unknown" ? undefined : "web",
      e2ePeerKey: reason === "no-key" ? undefined : "key" });
    if (reason === "duplicate") t.view().end(true);
    w.end(reason !== "error"); w.end(true);
    await t.after();
    assert.equal(t.state.calls, 0, reason);
  }
});

test("revalidate identity, transport, session, runtime and generation immediately before unsubscribe", async () => {
  for (const risk of ["pair", "tunnel", "closed", "new-watch", "work", "runtime", "disposed"]) {
    const t = fixture();
    t.view().end(true);
    t.state.before = () => {
      if (risk === "pair") t.state.paired++;
      if (risk === "tunnel") t.state.tunnel = new AbortController();
      if (risk === "closed") t.state.tunnel.abort();
      if (risk === "new-watch") t.view();
      if (risk === "work") t.state.idle = false;
      if (risk === "runtime") t.state.live = false;
      if (risk === "disposed") t.monitor.dispose();
    };
    await t.after();
    assert.equal(t.state.calls, 0, risk);
    assert.equal(t.monitor.allowed(id), false);
  }
});

test("activity during preflight restarts a full grace window", async () => {
  const t = fixture();
  t.view().end(true);
  t.state.before = () => t.monitor.activity(id);
  await t.after();
  t.state.before = () => {};
  await t.after(44_999);
  assert.equal(t.state.calls, 0);
  await t.after(1);
  assert.equal(t.state.calls, 1);
});

test("a lost tunnel invalidates a grace period even if the peer reconnects", async () => {
  const t = fixture();
  t.view().end(true);
  await t.after(16_000);
  t.state.tunnel.abort();
  t.state.tunnel = new AbortController();
  await t.after();
  assert.equal(t.state.calls, 0);
  assert.ok(t.state.trace.includes("invalidated"));
});

test("manual reload needs explicit trial, original iOS owner, current idle view and a fresh release", async () => {
  for (const risk of ["disabled", "poll", "web", "wrong-key", "replaced-tunnel", "expired", "overlap",
    "before-snapshot", "busy", "aborted", "different-runtime", "ok"]) {
    const t = fixture("release", risk !== "disabled");
    t.view().end(true);
    await t.after(); await t.after(2000);
    if (risk === "replaced-tunnel") t.state.tunnel = new AbortController();
    if (risk === "expired") await t.after(600_001);
    const signal = new AbortController();
    const c: CallerIdentity = { ...owner };
    if (risk === "web") c.clientPlatform = "web";
    if (risk === "wrong-key") { c.clientId = "e2e:y"; c.e2ePeerKey = "y"; }
    const w = t.monitor.watch(id, c, signal.signal)!;
    if (risk !== "before-snapshot") w.snapshot(t.binding);
    if (risk === "overlap") t.view();
    if (risk === "aborted") signal.abort();
    const adapter = risk === "different-runtime" ? fixture().adapter : t.adapter;
    const reload = () => t.monitor.iosReload(id, c, adapter, "reload",
      risk === "poll" ? "poll" : undefined, () => risk !== "busy", signal.signal);
    await reload();
    await reload();
    assert.equal(t.state.trace.filter(x => x === "take").length, risk === "ok" ? 1 : 0, risk);
  }
});

test("first PC thread is opt-in, pinned, single-use, and only accepts an active iOS owner", async () => {
  for (const risk of ["off", "other", "observe", "disabled", "busy", "pending", "poll", "web",
    "lan", "wrong-caller", "revoked", "stale", "no-snapshot", "overlap", "aborted", "ok"]) {
    const t = fixture(risk === "observe" ? "observe" : "release", risk !== "disabled",
      risk === "off" ? undefined : risk === "other" ? "b" : "a");
    t.state.status = risk === "pending" ? "pending" : "read_only";
    const c = { ...owner };
    if (risk === "web") c.clientPlatform = "web";
    if (risk === "lan") c.tunnelSealed = false;
    const signal = new AbortController();
    const w = t.monitor.watch(id, c, signal.signal)!;
    if (risk !== "no-snapshot") w.snapshot(t.binding);
    if (risk === "overlap") t.view();
    if (risk === "revoked") t.state.paired++;
    if (risk === "stale") t.state.live = false;
    if (risk === "aborted") signal.abort();
    const reload = () => t.monitor.iosReload(id, risk === "wrong-caller" ? { ...c, tunnelId: "other" } : c,
      t.adapter, "reload", risk === "poll" ? "poll" : undefined, () => risk !== "busy", signal.signal);
    await Promise.all([reload(), reload()]);
    await reload();
    assert.equal(t.state.trace.filter(x => x === "take").length, risk === "ok" ? 1 : 0, risk);
    assert.equal(t.monitor.allowed(id), false);
  }
});
