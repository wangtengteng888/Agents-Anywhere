import test from "node:test";
import assert from "node:assert/strict";
import type { CallerIdentity } from "../src/common/caller.js";
import type { StateDb } from "../src/storage/state-db.js";
import type { LabHandoff } from "../src/runtime/agents/codex-handoff-lab.js";
import { HandoffPresence } from "../src/runtime/agents/handoff-presence.js";

const owner: CallerIdentity = { clientId: "e2e:k", role: "owner", surface: "remote",
  kind: "remote_e2e_client", e2ePeerKey: "k", tunnelId: "t", tunnelSealed: true };
const lan: CallerIdentity = { clientId: "lan:k", role: "owner", surface: "lan",
  kind: "lan_e2e_client", e2ePeerKey: "k" };

function setup(user = owner) {
  const data = { pairedAt: 1, idle: true, profile: "a", time: 0, releases: 0 };
  const read = () => data.pairedAt ? { role: "owner", pairedAt: data.pairedAt } : undefined;
  const db = { getPairedClient: read, getLanPairedClient: read, getActiveProfileId: () => data.profile };
  const presence = new HandoffPresence(db as unknown as StateDb, () => data.time);
  const ctrl = new AbortController();
  const close = presence.watch("a", user, ctrl.signal);
  const adapter = {
    async giveBack(_id: string, valid: () => boolean) {
      await Promise.resolve();
      if (!valid() || !presence.allowed("a")) return "busy";
      data.releases++;
      return "pending";
    },
    confirm: async () => "not_pending", handoffStatus: () => "owned",
  } as unknown as LabHandoff;
  const call = async (op: string, value?: string, signal?: AbortSignal) =>
    (await presence.action("a", "child", user, adapter, op, value, () => data.idle, signal)).notice;
  return { data, presence, ctrl, close, call };
}

test("remote and LAN require the original pairing, session and active owner", async () => {
  for (const who of [owner, lan]) {
    for (const pairedAt of [0, 2]) {
      const { data, call } = setup(who);
      const offer = await call("prepare", "give");
      data.pairedAt = pairedAt;
      await assert.rejects(call("give", offer), /唯一/);
      assert.equal(data.releases, 0);
    }
  }
  const { data, call } = setup();
  const offer = await call("prepare", "give");
  data.profile = "b";
  await assert.rejects(call("give", offer), /唯一/);
});

test("late join even if transient, unpair, disconnect, abort or approval cancels preflight", async () => {
  for (const event of ["join", "unpair", "disconnect", "abort", "approval", "rewatch"]) {
    const { call, data, ctrl, presence, close } = setup();
    const action = new AbortController();
    const sent = call("give", await call("prepare", "give"), action.signal);
    if (event === "join") presence.watch("a", owner)();
    if (event === "unpair") data.pairedAt = 0;
    if (event === "disconnect") ctrl.abort();
    if (event === "abort") action.abort();
    if (event === "approval") data.idle = false;
    if (event === "rewatch") { close(); presence.watch("a", owner); }
    assert.equal(await sent, "busy", event);
    assert.equal(data.releases, 0);
    assert.equal(presence.allowed("a"), false);
  }
});

test("tickets expire, bind direction, are consumed once and status does not mutate", async () => {
  const { data, call } = setup();
  assert.equal(await call("status"), "owned");
  const old = await call("prepare", "give");
  data.time = 15000;
  await assert.rejects(call("give", old), /失效/);
  const ticket = await call("prepare", "give");
  await assert.rejects(call("take", ticket), /失效/);
  const sent = call("give", ticket);
  assert.equal(await call("status"), "busy");
  assert.equal(await sent, "pending");
  await assert.rejects(call("give", ticket), /失效/);
  assert.equal(data.releases, 1);
});
