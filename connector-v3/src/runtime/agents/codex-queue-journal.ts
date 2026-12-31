import { createHash } from "node:crypto";
import { AapError } from "@anywhere-labs/aap";
import type { StateDb } from "../../storage/state-db.js";

type Receipt = { clientId: string; fingerprint: string; queueId?: string; terminal?: string };
export const digest = (...values: string[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");
const uncertain = () => new AapError("busy", "上一条消息结果未确认，请查看电脑，勿重复发送");

// One active submission per native thread, even across re-pairing or connector restart.
// Never use a timeout or disappearance from queue/list as proof of completion.
export class QueueJournal {
  private readonly key: string;
  constructor(private readonly db: StateDb, id: string) {
    this.key = "codex-queue-v1:" + digest(id);
  }

  private read(key:string) {
    const row = this.db.getKv<Receipt>(key,"strict");
    if (row === null) return null;
    if (typeof row?.clientId !== "string" || !row.clientId ||
        typeof row.fingerprint !== "string" || !row.fingerprint ||
        (row.queueId !== undefined && (typeof row.queueId !== "string" || !row.queueId))) throw uncertain();
    return row;
  }

  active() { return this.read(this.key); }

  // During restart a damaged receipt still protects its thread. Never
  // fabricate a client ID for reconciliation or clear the unreadable entry.
  needsQuarantine() {
    try { return this.active() !== null; }
    catch { return true; }
  }

  private receiptKey(id: string) { return this.key + ":" + digest(id); }

  hasReceipt(id:string) { return this.read(this.receiptKey(id))!==null; }

  lookup(id: string, fingerprint: string) {
    const found = this.read(this.receiptKey(id));
    if (!found) return;
    if (found.clientId !== id || found.fingerprint !== fingerprint)
      throw new AapError("invalid_argument", "消息编号已使用");
    if (found.terminal === "failed" || found.terminal === "interrupted")
      throw new AapError("busy", "原消息失败或被中断，未重发");
    if (!found.queueId) throw uncertain();
    return found.queueId;
  }

  reserve(clientId: string, fingerprint: string) {
    return this.db.transaction(() => {
      const prior = this.lookup(clientId, fingerprint);
      if (prior) return prior;
      if (this.active()) throw uncertain();
      const row: Receipt = { clientId, fingerprint };
      this.db.setKv(this.receiptKey(clientId), row);
      this.db.setKv(this.key, row);
      return undefined;
    });
  }

  private update(clientId: string, fingerprint: string, queueId?: string, terminal?: string) {
    this.db.transaction(() => {
      const row = this.active();
      if (!row || row.clientId !== clientId || row.fingerprint !== fingerprint) throw uncertain();
      if (queueId) {
        row.queueId = queueId;
        this.db.setKv(this.key, row);
      } else {
        row.terminal = terminal;
        this.db.setKv(this.key + ":last", terminal);
        this.db.setKv(this.key, null);
      }
      this.db.setKv(this.receiptKey(clientId), row);
    });
  }

  acknowledge(clientId: string, fingerprint: string, queueId: string) {
    if (!queueId) throw uncertain();
    this.update(clientId, fingerprint, queueId);
  }

  last() { return this.db.getKv<string>(this.key + ":last"); }
  finish(row: Receipt, status: string) { this.update(row.clientId, row.fingerprint, undefined, status); }
}
