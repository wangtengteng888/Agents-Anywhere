// Desktop entry for bundled connector-v3, executed with Electron's Node (ELECTRON_RUN_AS_NODE=1).
// Strip ELECTRON_RUN_AS_NODE immediately so spawned ACP/AAP agent CLIs never inherit it.
import { existsSync as __aaExistsSync } from "node:fs";
import * as __aaPath from "node:path";
import { fileURLToPath as __aaFileURLToPath } from "node:url";

if (!process.env.AA_FRPC_BIN?.trim()) {
  const __aaFrpcBin = __aaPath.join(
    __aaPath.dirname(__aaFileURLToPath(import.meta.url)),
    "node_modules",
    "@corsair-dev",
    `frpc-${process.platform}-${process.arch}`,
    process.platform === "win32" ? "frpc.exe" : "frpc",
  );
  if (__aaExistsSync(__aaFrpcBin)) process.env.AA_FRPC_BIN = __aaFrpcBin;
}
if (!process.env.AA_CODEX_BRIDGE_BIN?.trim()) {
  const __aaCodexBridgeBin = __aaPath.join(
    __aaPath.dirname(__aaFileURLToPath(import.meta.url)),
    "bin",
    `codex-bridge-${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`,
  );
  if (__aaExistsSync(__aaCodexBridgeBin)) process.env.AA_CODEX_BRIDGE_BIN = __aaCodexBridgeBin;
}
delete process.env.ELECTRON_RUN_AS_NODE;
if (!process.env.MESHCALL_ROUTER_VERSION) process.env.MESHCALL_ROUTER_VERSION = "0.5.2";

// Backup watchdog in case Desktop dies abruptly without closing stdin.
const parent = process.ppid;
const watchdog = setInterval(() => {
  try {
    process.kill(parent, 0);
  } catch {
    clearInterval(watchdog);
    process.kill(process.pid, "SIGTERM");
  }
}, 5000);
watchdog.unref();

const { runCli } = await import("./dist/src/cli-bundle.mjs");
const code = await runCli(process.argv.slice(2));
process.exit(code);
