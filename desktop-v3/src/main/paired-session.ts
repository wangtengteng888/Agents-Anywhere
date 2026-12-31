import { existsSync, lstatSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { recoveryThread } from "./queue-recovery.js";

export const pairedLimitMs = 30 * 60 * 1000;

export function pairedRemaining(dir: string, digest: string, now = Date.now()): number {
  try {
    const file = path.join(dir, "desktop-paired.json");
    const stat = lstatSync(file);
    if (!stat.isFile() || !stat.size || stat.size > 16384 ||
        createHash("sha256").update(readFileSync(file)).digest("hex") !== digest) return 0;
    const age = now - stat.mtimeMs;
    return age < -1000 ? 0 : Math.max(0, pairedLimitMs - Math.max(0, age));
  } catch { return 0; }
}

// End only this trial. Never start stock or delete a receipt on shutdown.
export function watchPairedSession(dir: string, digest: string, profile: string,
    close: () => Promise<void>, report: (msg:string) => void) {
  const deadline = performance.now() + pairedRemaining(dir, digest);
  const timer = setInterval(() => {
    const remaining = Math.min(deadline - performance.now(), pairedRemaining(dir, digest));
    if (remaining > 0 && !existsSync(path.join(profile, "end-trial"))) return;
    clearInterval(timer);
    let dirty = true;
    try { dirty = !!recoveryThread(dir); } catch { /* keep state for inspection */ }
    report(dirty ? "closing-with-unverified-receipt" : "closing");
    void close().catch(() => report("shutdown-failed"));
  }, 1000);
  timer.unref();
  return () => clearInterval(timer);
}
